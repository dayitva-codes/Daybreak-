import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitEnv, gitExecutable } from '../src/git.mjs'
import { discover, runRepository, runTests } from '../src/repository.mjs'

const original = 'export const eligible = age => age >= 18 && age < 60\n'

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-fixture-')))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const cwd = join(dir, 'checkout')
  mkdirSync(join(cwd, 'src'), {recursive: true})
  mkdirSync(join(cwd, 'vendor'))
  const write = (name, value) => writeFileSync(join(cwd, name), value)
  write('package.json', JSON.stringify({scripts: {test: 'node check.test.mjs'}}))
  write('check.test.mjs', "import {eligible} from './src/age.mjs'; console.log('private output'); if (!eligible(18) || 3 > 5) process.exit(1)")
  write('vendor/vendor.ts', 'const changed = 1 < 2')
  write('src/age.mjs', original)
  write('src/other.ts', 'const op = "<"; /* x < 4 */ const active = (n: number) => n <= 2 || n > 200')
  const git = (...args) => execFileSync(gitExecutable(), args, {cwd, env: gitEnv(), stdio: 'ignore'})
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'fixture')
  write('src/untracked.mjs', 'const unused = 1 < 2')
  return {cwd, output: join(dir, 'report.json'), source: join(cwd, 'src/age.mjs')}
}

test('repository CLI catches a tested edge and reports a survivor without leaking test output', t => {
  const {cwd, output, source} = fixture(t)
  const command = fileURLToPath(new URL('../src/repository.mjs', import.meta.url))
  execFileSync(process.execPath, [command], {cwd, timeout: 30_000, env: {
    ...process.env, DAYBREAK_SOURCE: 'src', DAYBREAK_OUTPUT: output, DAYBREAK_LIMIT: '2', GITHUB_REPOSITORY: 'team/project'
  }})
  const text = readFileSync(output, 'utf8')
  assert.doesNotMatch(text, /private output/)
  const report = JSON.parse(text)
  assert.equal(report.repository, 'team/project')
  assert.equal(report.mode, 'repository')
  assert.equal(report.finished, true)
  assert.deepEqual(report.rows.map(r => r.status), ['caught', 'review'])
  assert.equal(readFileSync(source, 'utf8'), original)
  assert.equal(report.events.at(-1).label, 'Shift closed')
})

test('discovery uses tracked JS and TS comparisons only, skipping strings and comments', t => {
  const {cwd} = fixture(t)
  assert.deepEqual(discover(cwd, 20).map(c => c.op), ['>=', '<', '<=', '>'])
  assert.deepEqual(discover(cwd, 3, 'nothing'), [])
  assert.throws(() => discover(cwd, 3, '../src'), /relative/)
})

test('bad baseline, invalid limits and local edits prevent mutation', async t => {
  const {cwd, source} = fixture(t)
  await assert.rejects(runRepository({cwd, env: {}, run: async () => 'fail'}), /Baseline/)
  assert.equal(readFileSync(source, 'utf8'), original)
  for (const value of ['0', '21', '2.5', 'abc']) {
    await assert.rejects(runRepository({cwd, env: {DAYBREAK_LIMIT: value}}), /DAYBREAK_LIMIT/)
  }
  writeFileSync(source, 'const local = true')
  await assert.rejects(runRepository({cwd, env: {}}), /Tracked files/)
  assert.equal(readFileSync(source, 'utf8'), 'const local = true')
})

test('source is restored even when a mutation run throws or times out', async t => {
  const {cwd, source} = fixture(t)
  const env = {DAYBREAK_LIMIT: '1'}
  const baseline = () => readFileSync(source, 'utf8') === original
  await assert.rejects(runRepository({cwd, env, run: async () => {
    if (baseline()) return 'pass'
    throw Error('interrupted')
  }}), /interrupted/)
  assert.ok(baseline())
  const report = await runRepository({cwd, env, run: () => baseline() ? 'pass' : runTests(cwd, 1)})
  assert.equal(report.rows[0].status, 'error')
  assert.ok(baseline())
})

test('python discovery skips comments/strings and mutates comparisons cleanly', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-py-fixture-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'app'), { recursive: true })
  mkdirSync(join(dir, 'tests'), { recursive: true })
  const origPy = '# x < 1\ndesc = "y <= 2"\ndef positive_even(n: int) -> bool:\n    return n > 0 and n % 2 == 0\n'
  writeFileSync(join(dir, 'pyproject.toml'), '[tool.pytest.ini_options]\npythonpath = ["."]\n')
  writeFileSync(join(dir, 'app', '__init__.py'), '')
  writeFileSync(join(dir, 'app', 'rules.py'), origPy)
  writeFileSync(join(dir, 'tests', 'test_rules.py'), 'from app.rules import positive_even\nassert positive_even(4)\n')
  const git = (...args) => execFileSync(gitExecutable(), args, { cwd: dir, env: gitEnv(), stdio: 'ignore' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'py fixture')

  const found = discover(dir, 10)
  assert.deepEqual(found.map(c => c.op), ['>'])
  assert.equal(found[0].file, 'app/rules.py')

  const phases = []
  const report = await runRepository({
    cwd: dir,
    env: { DAYBREAK_LIMIT: '5' },
    run: async () => (readFileSync(join(dir, 'app', 'rules.py'), 'utf8') === origPy ? 'pass' : 'pass'),
    onProgress: ev => phases.push(ev.phase)
  })
  assert.deepEqual(report.rows.map(r => r.status), ['review'])
  assert.ok(phases.includes('baseline') && phases.includes('checking') && phases.includes('checked'))
  assert.equal(readFileSync(join(dir, 'app', 'rules.py'), 'utf8'), origPy)
})

test('hybrid repo running pytest prioritizes python files over js helper scripts when source is blank', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-hybrid-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'app'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'python -m pytest tests/' } }))
  writeFileSync(join(dir, 'dev.js'), 'const x = 1 < 2\n')
  writeFileSync(join(dir, 'app', 'logic.py'), 'def check(v):\n    return v >= 10\n')
  const git = (...args) => execFileSync(gitExecutable(), args, { cwd: dir, env: gitEnv(), stdio: 'ignore' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'hybrid')

  const found = discover(dir, 1)
  assert.equal(found.length, 1)
  assert.equal(found[0].file, 'app/logic.py')
})
