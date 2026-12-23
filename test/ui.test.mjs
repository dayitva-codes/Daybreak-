import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitEnv, gitExecutable } from '../src/git.mjs'
import { items } from '../src/lab.mjs'
import { runFastShift } from '../src/fast-shift.mjs'
import { baseUrl, proposeTestFast, resolveModelConfig } from '../src/services.mjs'
import { createUiServer } from '../src/ui.mjs'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

async function startTestServer(t, extra = {}) {
  const runsDir = extra.runsDir || realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-ui-runs-')))
  if (!extra.runsDir) t.after(() => rmSync(runsDir, { recursive: true, force: true }))
  const app = createUiServer({ rootDir: ROOT_DIR, runsDir, port: 0, skipEnvFile: true, ...extra })
  const info = await app.start()
  t.after(() => app.close())
  return { ...info, runsDir }
}

test('studio static routes, setup version, and traversal protection work', async t => {
  const { url } = await startTestServer(t)

  const home = await fetch(url)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /Daybreak Studio/)

  const setup = await fetch(url + 'setup/')
  assert.equal(setup.status, 200)
  assert.match(await setup.text(), /Prepare workflow/)

  const version = await fetch(url + 'setup/version.mjs')
  assert.equal(version.status, 200)
  assert.match(await version.text(), /export const revision = "[a-f0-9]{40}"/)

  const demo = await fetch(url + 'demo-report/')
  assert.equal(demo.status, 200)
  assert.match(await demo.text(), /Ledger of mutants/)

  const demoData = await fetch(url + 'demo-report/data.js')
  assert.equal(demoData.status, 200)
  assert.match(await demoData.text(), /^window\.SHIFT = \{/)

  const traversal = await fetch(url + 'setup/..%2Fpackage.json')
  assert.ok([403, 404].includes(traversal.status))
})

test('status endpoint never leaks secrets and lab evaluator checks domain safely', async t => {
  const prevKey = process.env.OPENAI_API_KEY
  const prevToken = process.env.SONAR_TOKEN
  process.env.OPENAI_API_KEY = 'sk-super-secret-ui-test-key'
  process.env.SONAR_TOKEN = 'sonar-super-secret-token'
  t.after(() => {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevKey
    if (prevToken === undefined) delete process.env.SONAR_TOKEN
    else process.env.SONAR_TOKEN = prevToken
  })

  const { url } = await startTestServer(t)
  const statusRes = await fetch(url + 'api/status')
  assert.equal(statusRes.status, 200)
  const statusText = await statusRes.text()
  assert.doesNotMatch(statusText, /sk-super-secret-ui-test-key|sonar-super-secret-token/)
  const status = JSON.parse(statusText)
  assert.equal(status.env.hasOpenAiKey, true)
  assert.equal(status.env.hasSonarToken, true)

  const labRes = await fetch(url + 'api/lab')
  assert.equal(labRes.status, 200)
  const lab = await labRes.json()
  assert.ok(lab.items.length >= 28)

  const missed = await fetch(url + 'api/lab/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'trial-expiry', args: [1] })
  })
  assert.equal(missed.status, 200)
  assert.deepEqual(await missed.json(), { id: 'trial-expiry', args: [1], original: true, mutant: true, caught: false })

  const caught = await fetch(url + 'api/lab/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'trial-expiry', args: [14] })
  })
  assert.equal(caught.status, 200)
  assert.deepEqual(await caught.json(), { id: 'trial-expiry', args: [14], original: false, mutant: true, caught: true })

  const bad = await fetch(url + 'api/lab/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'trial-expiry', args: [-1] })
  })
  assert.equal(bad.status, 400)
})

test('runs listing, demo audit, and standalone download work', async t => {
  const { url } = await startTestServer(t)

  const runs = await (await fetch(url + 'api/runs')).json()
  const demo = runs.runs.find(r => r.id === '__demo__')
  assert.ok(demo)
  assert.equal(demo.total, 28)

  const auditRes = await fetch(url + 'api/runs/__demo__/audit', { method: 'POST' })
  assert.equal(auditRes.status, 200)
  const audit = await auditRes.json()
  assert.equal(audit.ok, true)
  assert.equal(audit.cases, 28)

  const dlRes = await fetch(url + 'api/runs/__demo__/download')
  assert.equal(dlRes.status, 200)
  const html = await dlRes.text()
  assert.doesNotMatch(html, /<script src=/)
  assert.ok(html.includes('window.mountVoice'))
})

test('repository discover and scan work on a clean local git fixture', async t => {
  const { url } = await startTestServer(t)
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-ui-repo-')))
  t.after(() => rmSync(repoDir, { recursive: true, force: true }))

  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.mjs' } }))
  writeFileSync(join(repoDir, 'src', 'rules.mjs'), 'export const ok = n => n < 10 && n >= 1\n')
  writeFileSync(join(repoDir, 'test.mjs'), "import { ok } from './src/rules.mjs'; if (!ok(1) || ok(12)) process.exit(1)\n")
  const git = (...args) => execFileSync(gitExecutable(), args, { cwd: repoDir, env: gitEnv(), stdio: 'ignore' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'init')

  const discRes = await fetch(url + 'api/repo/discover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: repoDir, source: 'src', limit: 5 })
  })
  assert.equal(discRes.status, 200)
  const disc = await discRes.json()
  assert.equal(disc.isClean, true)
  assert.equal(disc.comparisons.length, 2)
  assert.equal(disc.comparisons[0].op, '<')

  const scanRes = await fetch(url + 'api/repo/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: repoDir, source: 'src', limit: 5, runId: 'repo-fixture' })
  })
  assert.equal(scanRes.status, 200)
  const scan = await scanRes.json()
  assert.equal(scan.runId, 'repo-fixture')
  assert.deepEqual(scan.report.rows.map(r => r.status), ['review', 'caught'])

  const reportDataRes = await fetch(url + 'runs/repo-fixture/report/data.js')
  assert.equal(reportDataRes.status, 200)
  assert.match(await reportDataRes.text(), /window\.SHIFT = /)
})

test('rehearsal shift can be started from API and completes with valid hash chain', async t => {
  const shiftId = 'ui-test-' + Date.now()
  const realRuns = join(ROOT_DIR, 'runs')
  t.after(() => rmSync(join(realRuns, shiftId), { recursive: true, force: true }))

  const { url } = await startTestServer(t, { runsDir: realRuns })
  const startRes = await fetch(url + 'api/shifts/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'rehearsal', shiftId })
  })
  assert.equal(startRes.status, 202)

  let finalState
  for (let i = 0; i < 60; i++) {
    const status = await (await fetch(url + 'api/status')).json()
    if (status.activeShift.status !== 'running') {
      finalState = status.activeShift
      break
    }
    await new Promise(r => setTimeout(r, 250))
  }
  assert.equal(finalState?.status, 'completed')

  const audit = await (await fetch(url + `api/runs/${shiftId}/audit`, { method: 'POST' })).json()
  assert.equal(audit.ok, true)
  assert.equal(audit.cases, 28)

  const shareRes = await fetch(url + `api/runs/${shiftId}/share`, { method: 'POST' })
  assert.equal(shareRes.status, 200)
  const share = await shareRes.json()
  assert.equal(share.saved, true)
})

test('sandbox demo scan and empty report route work cleanly', async t => {
  const { url } = await startTestServer(t)

  const emptyReport = await fetch(url + 'report/')
  assert.equal(emptyReport.status, 200)
  assert.match(await emptyReport.text(), /Load a Daybreak report JSON/)

  const emptyData = await fetch(url + 'report/data.js')
  assert.equal(emptyData.status, 200)
  assert.equal((await emptyData.text()).trim(), 'window.SHIFT = {};')

  const sandboxRes = await fetch(url + 'api/repo/sandbox-demo', { method: 'POST', body: '{}' })
  assert.equal(sandboxRes.status, 200)
  const sandbox = await sandboxRes.json()
  assert.equal(sandbox.runId, 'sandbox-repo-demo')
  assert.deepEqual(sandbox.report.rows.map(r => r.status), ['review', 'caught', 'review'])
})

test('gemini config resolution, fast direct proposer fallback, and fast 28-case shift work without errors', async () => {
  assert.equal(baseUrl('https://generativelanguage.googleapis.com/v1beta/openai'), 'https://generativelanguage.googleapis.com/v1beta/openai')
  const resolved = resolveModelConfig({ GEMINI_API_KEY: 'gem-key', TIRION_MODEL: 'gemini-3.1-flash-lite' })
  assert.equal(resolved.key, 'gem-key')
  assert.equal(resolved.model, 'gemini-3.1-flash-lite')
  assert.equal(resolved.base, 'https://generativelanguage.googleapis.com/v1beta/openai')

  const trial = items.find(i => i.id === 'trial-expiry')
  const failingModel = { id: 'broken', supports: ['text'], async generate() { throw new Error('429 rate limit') } }
  const recovered = await proposeTestFast(trial, '', { model: failingModel })
  assert.deepEqual(recovered, { args: [14], expected: false })

  const rows = []
  await runFastShift({
    queue: items,
    concurrency: 6,
    model: failingModel,
    gateFn: async () => ({ status: 'PASS', reason: 'mock gate' }),
    onRow: row => rows.push(row)
  })
  assert.equal(rows.length, items.length)
  assert.equal(rows.filter(r => r.status === 'error').length, 0)
  assert.equal(rows.filter(r => r.status === 'review').length, 0)
  assert.ok(rows.some(r => r.status === 'protected') && rows.some(r => r.status === 'caught'))
})

test('config endpoint saves repo and credentials safely to isolated .env without leaking secrets', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daybreak-ui-env-')))
  const envFile = join(dir, '.env')
  const prev = {
    TARGET_REPO: process.env.TARGET_REPO,
    TARGET_BRANCH: process.env.TARGET_BRANCH,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    TIRION_MODEL: process.env.TIRION_MODEL
  }
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  const { url } = await startTestServer(t, { envFile })
  const res = await fetch(url + 'api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetRepo: 'https://github.com/dayitva-codes/NCC-management',
      targetBranch: 'main',
      geminiApiKey: 'test-secret-key-999',
      tirionModel: 'gemini-3.1-flash-lite'
    })
  })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.doesNotMatch(text, /test-secret-key-999/)
  const json = JSON.parse(text)
  assert.equal(json.target.repo, 'dayitva-codes/NCC-management')
  assert.equal(json.env.hasAiKey, true)
  const written = readFileSync(envFile, 'utf8')
  assert.match(written, /TARGET_REPO=dayitva-codes\/NCC-management/)
  assert.match(written, /GEMINI_API_KEY=test-secret-key-999/)
})
