import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scriptedModel } from '@future-agi/omega-core/testing'
import { runCase } from '../src/crew.mjs'
import { items } from '../src/lab.mjs'

const item = items.find(item => item.id === 'trial-expiry')
const vector = { args: [14], expected: false }
const advice = 'Try day 14.'
const brief = 'Add the day-14 regression if verified.'
const model = (...turns) => scriptedModel({ id: 'daybreak-test', turns })
const unexpected = () => assert.fail('unexpected integration call')
const status = { status: 'FAIL', reason: 'independent result', detail: { count: 2 } }
const gate = async () => status
const prompt = request => request.messages.findLast(message => message.role === 'user').content

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'daybreak-case-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function checkpoint(dir) {
  return JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')).data
}

test('workflow hands off real evidence, verifies three times, and reports the gate independently', async t => {
  const dir = directory(t)
  const calls = []
  const events = []
  const result = await runCase({ dir, item, log: event => events.push(event), model: model(
    request => {
      calls.push('scout')
      assert.match(prompt(request), /trial-expiry/)
      assert.match(prompt(request), /"status":"survived"/)
      return { content: advice }
    },
    request => {
      calls.push('editor')
      assert.match(prompt(request), /verified-kill/)
      assert.match(prompt(request), /"args":\[14\]/)
      return { content: brief }
    }
  ), writeTest: async (received, suggestion) => {
    calls.push('tirion')
    assert.deepEqual(received, item)
    assert.equal(suggestion, advice)
    received.title = 'no mutation of the case in progress'
    return vector
  }, gate: async (...args) => {
    calls.push('gate')
    assert.deepEqual(args, [])
    return status
  } })
  assert.deepEqual(calls, ['scout', 'tirion', 'editor', 'gate'])
  assert.deepEqual(Object.keys(result).sort(), ['advice', 'brief', 'candidate', 'gate', 'item', 'probe', 'proof'])
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  assert.deepEqual(result.item, item)
  assert.equal(result.probe.status, 'survived')
  assert.deepEqual(result.candidate, vector)
  assert.deepEqual(result.proof, { status: 'verified-kill', trials: Array(3).fill({ original: false, mutant: true }) })
  assert.equal(result.advice, advice)
  assert.equal(result.brief, brief)
  assert.deepEqual(result.gate, status)
  assert.ok(events.every(e => e.itemId === item.id))
  assert.ok(events.some(e => e.kind === 'workflow.handoff' && e.from === 'scout' && e.to === 'propose'))
  assert.ok(events.some(e => e.kind === 'workflow.step.finished' && e.step === 'verify'))
  assert.equal(checkpoint(dir).phase, 'finished')

  const replay = []
  assert.deepEqual(await runCase({ dir, item, model: model(unexpected), writeTest: unexpected, gate: unexpected,
    log: event => replay.push(event) }), result)
  assert.deepEqual(replay.map(event => event.kind), ['workflow.recovered'])
  await assert.rejects(runCase({ dir, item: { ...item, title: 'new rule' }, model: model(unexpected) }), /mismatched/)
  await assert.rejects(runCase({ dir, item, model: scriptedModel({ id: 'other', turns: [unexpected] }) }), /mismatched/)
  writeFileSync(join(dir, 'checkpoint.json'), '{')
  await assert.rejects(runCase({ dir, item, model: model(unexpected) }), SyntaxError)
})

test('existing kills and unhealthy baselines never reach Tirion', async t => {
  const killed = items.find(item => item.id === 'seat-limit')
  const wrong = { ...killed, baseline: [{ args: [25], expected: false }] }
  for (const [labItem, expectedStatus] of [[killed, 'killed'], [wrong, 'invalid-baseline']]) {
    const result = await runCase({ dir: directory(t), item: labItem, model: model(advice, brief), writeTest: unexpected, gate })
    assert.equal(result.probe.status, expectedStatus)
    assert.equal(result.candidate, null)
    assert.deepEqual(result.proof, { status: 'not-needed', trials: [] })
  }
})

test('numeric expectations work for a two-argument billing rule', async t => {
  const numeric = items.find(item => item.id === 'proration')
  const candidate = { args: [59, 1], expected: 2 }
  const result = await runCase({ dir: directory(t), item: numeric, model: model(advice, brief),
    writeTest: async () => candidate, gate })
  assert.deepEqual(result.candidate, candidate)
  assert.deepEqual(result.proof, { status: 'verified-kill', trials: Array(3).fill({ original: 2, mutant: 1 }) })
})

test('verification rejects false claims and never runs proposal code', async t => {
  const trap = { args: [14], get expected() { assert.fail('candidate getter was called') } }
  const bad = [null, '() => false', { ...vector, execute: unexpected }, { args: [], expected: false },
    { args: [NaN], expected: false }, { args: [14], expected: Infinity }, { args: [-1], expected: false },
    { args: new Array(1), expected: true }, trap]
  const checks = [
    ...bad.map(candidate => [candidate, 'invalid-candidate']),
    [{ args: [14], expected: true }, 'original-mismatch'],
    [{ args: [14], expected: 0 }, 'original-mismatch'],
    [{ args: [15], expected: false }, 'mutant-survived']
  ]
  for (const [candidate, expectedStatus] of checks) {
    const result = await runCase({ dir: directory(t), item, model: model('Trust me.', 'The mutant was killed!'),
      writeTest: async () => candidate, gate: async () => ({ status: 'PASS' }) })
    assert.equal(result.proof.status, expectedStatus)
    assert.equal(result.candidate === null, expectedStatus === 'invalid-candidate')
    assert.equal(result.proof.trials.length, result.candidate ? 3 : 0)
  }
})

test('resume a process interruption between proposal cache and Omega checkpoint', async t => {
  const dir = directory(t)
  const fixture = fileURLToPath(new URL('crew-crash.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [fixture], { cwd: dir, encoding: 'utf8', timeout: 30_000 })
  assert.ifError(child.error)
  if (process.platform === 'win32') {
    assert.equal(child.status, 1, child.stderr)
    assert.equal(child.signal, null)
    assert.equal(child.stderr, '')
  } else {
    assert.equal(child.signal, 'SIGKILL', child.stderr)
  }
  assert.deepEqual(checkpoint(dir).nextNodeIds, ['propose'])
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'candidate.json'), 'utf8')).data, vector)
  const events = []
  const result = await runCase({ dir, item, model: model(brief), writeTest: unexpected, gate,
    log: event => events.push(event) })
  assert.equal(result.advice, advice)
  assert.equal(result.brief, brief)
  assert.equal(result.proof.status, 'verified-kill')
  assert.deepEqual(events[0].next, ['propose'])
  assert.ok(events.some(event => event.kind === 'candidate.recovered'))
  assert.ok(!events.some(event => ['probe', 'scout'].includes(event.step)))
})

test('a failed gate does not checkpoint past the failing node', async t => {
  const dir = directory(t)
  await assert.rejects(runCase({ dir, item, model: model(advice, brief), writeTest: async () => vector,
    gate: async () => ({ status: '' }) }), /workflow .*gate/)
  assert.deepEqual(checkpoint(dir).nextNodeIds, ['gate'])
  const result = await runCase({ dir, item, model: model(unexpected), writeTest: unexpected, gate })
  assert.equal(result.proof.status, 'verified-kill')
  assert.deepEqual(result.gate, status)
})
