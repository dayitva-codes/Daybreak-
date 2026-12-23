import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseUrl, gate, makeModel, parseAnswer, redact, validateAnswer, writeTest } from '../src/services.mjs'

const SHA = 'a'.repeat(40)
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init })
const noSleep = async () => {}

// ------------------------------------------------------------ model

const modelEnv = (extra = {}) => ({ OPENAI_API_KEY: 'sk-test-secret-123', OPENAI_MODEL: 'm1', OPENAI_BASE_URL: 'https://llm.example/api', ...extra })
const request = (extra = {}) => ({ agent: {}, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }], tools: [], modalities: ['text'], ...extra })

test('baseUrl appends /v1 once and rejects unsafe URLs', () => {
  assert.equal(baseUrl('https://x.test'), 'https://x.test/v1')
  assert.equal(baseUrl('https://x.test/v1/'), 'https://x.test/v1')
  assert.equal(baseUrl('https://x.test/api//v1///'), 'https://x.test/api//v1')
  assert.equal(baseUrl('https://x.test////'), 'https://x.test/v1')
  assert.equal(baseUrl('https://x.test/api'), 'https://x.test/api/v1')
  assert.equal(baseUrl(undefined), 'https://api.openai.com/v1')
  assert.equal(baseUrl('http://localhost:8080'), 'http://localhost:8080/v1')
  assert.throws(() => baseUrl('http://x.test'), /HTTPS/)
  assert.throws(() => baseUrl('https://u:p@x.test'), /clean/)
})

test('makeModel requires key and model', () => {
  assert.throws(() => makeModel({ env: { OPENAI_MODEL: 'm' } }), /required/)
  assert.throws(() => makeModel({ env: { OPENAI_API_KEY: 'k' } }), /required/)
})

test('makeModel sends a Chat Completions request and maps the response', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return json({
      choices: [{ message: { content: 'hello', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'look_up', arguments: '{"a":1}' } }] } }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }
    })
  }
  const model = makeModel({ env: modelEnv(), fetch })
  assert.equal(typeof model.id, 'string')
  assert.deepEqual(model.supports, ['text'])
  const tools = [{ name: 'look.up', description: 'd', inputSchema: { type: 'object' } }]
  const response = await model.generate(request({ tools, temperature: 0.2, maxOutputTokens: 50 }))
  const [{ url, init, body }] = calls
  assert.equal(url, 'https://llm.example/api/v1/chat/completions')
  assert.equal(init.headers.authorization, 'Bearer sk-test-secret-123')
  assert.equal(body.model, 'm1')
  assert.equal(body.stream, false)
  assert.equal(body.temperature, 0.2)
  assert.equal(body.max_tokens, 50)
  assert.deepEqual(body.messages, [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }])
  assert.equal(body.tools[0].function.name, 'look_up')
  assert.equal(response.content, 'hello')
  assert.deepEqual(response.toolCalls, [{ id: 'c1', name: 'look.up', arguments: { a: 1 } }])
  assert.deepEqual(response.usage, { inputTokens: 5, outputTokens: 7, totalTokens: 12 })
})

test('makeModel replays tool turns and flags bad tool arguments', async () => {
  let body
  const fetch = async (_url, init) => {
    body = JSON.parse(init.body)
    return json({ choices: [{ message: { content: null, tool_calls: [{ id: 'c2', function: { name: 't', arguments: '[1]' } }] } }] })
  }
  const model = makeModel({ env: modelEnv(), fetch })
  const messages = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 't', arguments: { x: 1 } }] },
    { role: 'tool', content: [{ type: 'text', text: 'done' }], toolCallId: 'c1' }
  ]
  const response = await model.generate(request({ messages, tools: [{ name: 't', description: '', inputSchema: {} }] }))
  assert.equal(body.messages[1].tool_calls[0].function.arguments, '{"x":1}')
  assert.deepEqual(body.messages[2], { role: 'tool', tool_call_id: 'c1', content: 'done' })
  assert.equal(response.content, '')
  assert.match(response.toolCalls[0].argumentsError, /JSON object/)
})

test('makeModel retries 429 and 5xx then succeeds, honoring the bound', async () => {
  const statuses = [429, 503, 200]
  const waits = []
  const fetch = async () => {
    const status = statuses.shift()
    return status === 200 ? json({ choices: [{ message: { content: 'ok' } }] }) : new Response('busy', { status, headers: { 'retry-after': '1' } })
  }
  const model = makeModel({ env: modelEnv(), fetch, retries: 2, sleep: async ms => { waits.push(ms) } })
  assert.equal((await model.generate(request())).content, 'ok')
  assert.deepEqual(waits, [1000, 1000])

  let n = 0
  const always = makeModel({ env: modelEnv(), fetch: async () => { n++; return new Response('x', { status: 500 }) }, retries: 2, sleep: noSleep })
  await assert.rejects(always.generate(request()), /HTTP 500/)
  assert.equal(n, 3)
})

test('makeModel does not retry client errors and redacts secrets', async () => {
  let n = 0
  const fetch = async () => { n++; return new Response('bad key sk-test-secret-123 Bearer abc.def', { status: 401 }) }
  const model = makeModel({ env: modelEnv(), fetch, sleep: noSleep })
  await assert.rejects(model.generate(request()), error => {
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /sk-test|abc\.def/)
    return true
  })
  assert.equal(n, 1)
})

test('makeModel retries network errors, times out, and stops on caller abort', async () => {
  let n = 0
  const flaky = async () => { if (n++ === 0) throw new TypeError('fetch failed'); return json({ choices: [{ message: { content: 'back' } }] }) }
  assert.equal((await makeModel({ env: modelEnv(), fetch: flaky, sleep: noSleep }).generate(request())).content, 'back')

  const hang = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  await assert.rejects(makeModel({ env: modelEnv(), fetch: hang, timeoutMs: 20, retries: 0 }).generate(request()), /timed out/)

  const controller = new AbortController()
  let calls = 0
  const abortable = (_url, { signal }) => { calls++; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) }
  const pending = makeModel({ env: modelEnv(), fetch: abortable, retries: 3, sleep: noSleep }).generate(request({ signal: controller.signal }))
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, /aborted/)
  assert.equal(calls, 1)
})

test('makeModel rejects malformed responses', async () => {
  const bad = makeModel({ env: modelEnv(), fetch: async () => json({ choices: [] }), retries: 0 })
  await assert.rejects(bad.generate(request()), /no choices/)
  const html = makeModel({ env: modelEnv(), fetch: async () => new Response('<html>', { status: 200 }), retries: 0 })
  await assert.rejects(html.generate(request()), /failed/)
})

test('redact masks configured secrets and credential shapes', () => {
  const text = redact('k=sk-abcdefgh12345 Bearer tok.en token: zzz mine=hunter22', { OPENAI_API_KEY: 'hunter22' })
  assert.doesNotMatch(text, /sk-abcdefgh|tok\.en|zzz|hunter22/)
})

// ------------------------------------------------------------ writeTest

async function fakeTirion(script) {
  const dir = await mkdtemp(join(tmpdir(), 'daybreak-fake-'))
  const file = join(dir, process.platform === 'win32' ? 'tirion.cjs' : 'tirion')
  await writeFile(file, `#!/usr/bin/env node\n${script}`)
  await chmod(file, 0o755)
  return { file, dir, done: () => rm(dir, { recursive: true, force: true }) }
}

const item = { id: 'proration', title: 'Prorated upgrade', mutation: 'a > b  ->  a >= b' }

test('writeTest runs tirion in a fresh empty dir with minimal env and returns validated JSON', async t => {
  const fake = await fakeTirion(`
const fs = require('node:fs')
const out = process.argv.slice(2)
const env = Object.keys(process.env).sort()
console.log(JSON.stringify({ result: JSON.stringify({ args: [3, 5], expected: 2.5 }), seen: { out, cwd: process.cwd(), entries: fs.readdirSync('.'), env, home: process.env.TIRION_HOME, key: process.env.OPENAI_API_KEY } }))
`)
  t.after(fake.done)
  const env = { PATH: process.env.PATH, TIRION_HOME: '/tmp/th', OPENAI_API_KEY: 'sk-secret-xyz', SONAR_TOKEN: 'sonar-secret', OTHER: 'x', HOME: '/tmp/home' }
  const result = await writeTest(item, 'think about boundaries', { command: fake.file, env })
  assert.deepEqual(result, { args: [3, 5], expected: 2.5 })
})

test('writeTest passes a spawn-safe argv, no secrets in the prompt, and cleans up', async t => {
  const fake = await fakeTirion(`
const fs = require('node:fs')
fs.writeFileSync(process.env.TIRION_HOME + '/seen.json', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), entries: fs.readdirSync('.'), env: Object.keys(process.env).sort(), key: process.env.OPENAI_API_KEY }))
console.log(JSON.stringify({ args: [1], expected: true }))
`)
  t.after(fake.done)
  const home = await mkdtemp(join(tmpdir(), 'daybreak-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, TIRION_HOME: home, OPENAI_API_KEY: 'sk-secret-xyz', SONAR_TOKEN: 'sonar-secret', OTHER: 'x' }
  const poisoned = { ...item, note: 'leak sk-secret-xyz here' }
  assert.deepEqual(await writeTest(poisoned, 'advice $(whoami); `id`', { command: fake.file, env }), { args: [1], expected: true })
  const seen = JSON.parse(await readFile(join(home, 'seen.json'), 'utf8'))
  assert.deepEqual(seen.argv.slice(0, 2), ['--mode', 'ask'])
  assert.equal(seen.argv[2], '--prompt')
  assert.deepEqual(seen.argv.slice(4), ['--format', 'result-json'])
  assert.doesNotMatch(seen.argv[3], /sk-secret-xyz|sonar-secret/)
  assert.match(seen.argv[3], /whoami/)
  assert.deepEqual(seen.entries, [])
  assert.notEqual(seen.cwd, process.cwd())
  assert.equal(seen.key, 'sk-secret-xyz')
  assert.ok(!seen.env.includes('SONAR_TOKEN') && !seen.env.includes('OTHER'))
  await assert.rejects(readFile(join(seen.cwd, '.')).then(() => { throw new Error('still exists') }, () => { throw new Error('gone') }), /gone/)
})

test('writeTest rejects timeouts, failing exits and bad output', async t => {
  const env = { PATH: process.env.PATH }
  const cases = [
    ['setInterval(() => {}, 1000)', /timed out/, { timeoutMs: 100 }],
    ['console.error("boom sk-leak-12345678"); process.exit(3)', /exited with 3: boom \[redacted\]/, {}],
    ['console.log("not json")', /not JSON/, {}],
    ['console.log(JSON.stringify({ result: "no answer" }))', /no \{args, expected\}/, {}]
  ]
  for (const [script, pattern, options] of cases) {
    const fake = await fakeTirion(script)
    t.after(fake.done)
    await assert.rejects(writeTest(item, '', { command: fake.file, env, ...options }), pattern)
  }
})

test('writeTest rejects a missing tirion binary', async () => {
  await assert.rejects(writeTest(item, '', { command: '/nonexistent/tirion', env: { PATH: '' } }), /ENOENT/)
})

test('parseAnswer accepts wrappers and fenced JSON', () => {
  const direct = { args: [1, 2], expected: 3 }
  assert.deepEqual(parseAnswer(JSON.stringify(direct)), direct)
  assert.deepEqual(parseAnswer(JSON.stringify({ result: direct })), direct)
  assert.deepEqual(parseAnswer(JSON.stringify({ result: { text: '```json\n{"args":[0],"expected":false}\n```' } })), { args: [0], expected: false })
  const body = JSON.stringify(direct)
  const fence = '```'
  for (const label of ['', 'JSON']) {
    assert.deepEqual(parseAnswer(JSON.stringify(`  ${fence}${label}\n${body}\n${fence}  `)), direct)
  }
  assert.throws(() => parseAnswer(JSON.stringify('```json\n' + body)), /no \{args, expected\}/)
})

test('validateAnswer is strict', () => {
  assert.deepEqual(validateAnswer({ args: [1], expected: 0 }), { args: [1], expected: 0 })
  const bad = [
    null, [], {}, { args: [1] }, { expected: 1 },
    { args: [1], expected: 1, extra: 1 },
    { args: [], expected: 1 },
    { args: '1', expected: 1 },
    { args: ['1'], expected: 1 },
    { args: [Infinity], expected: 1 },
    { args: [null], expected: 1 },
    { args: new Array(17).fill(1), expected: 1 },
    { args: [1], expected: '1' },
    { args: [1], expected: NaN },
    { args: [1], expected: null },
    { args: [1], expected: [1] }
  ]
  for (const answer of bad) assert.throws(() => validateAnswer(answer), /Tirion answer/, JSON.stringify(answer))
})

// ------------------------------------------------------------ gate

const analysisBody = (revision = SHA) => ({ analyses: [{ key: 'AX1', revision }] })
const gitOf = ({ head = SHA, dirty = '' } = {}) => async args => (args[0] === 'rev-parse' ? `${head}\n` : dirty)

function sonar({ analyses = analysisBody(), status = 'OK', failOn } = {}) {
  const seen = []
  const fetch = async (url, init) => {
    const u = new URL(url)
    seen.push({ u, init })
    if (failOn === u.pathname) throw new TypeError('fetch failed')
    if (u.pathname === '/api/project_analyses/search') return json(analyses)
    if (u.pathname === '/api/qualitygates/project_status') return json({ projectStatus: { status } })
    return new Response('nope', { status: 404 })
  }
  return { fetch, seen }
}

const gateEnv = (extra = {}) => ({ SONAR_PROJECT_KEY: 'org_proj', ...extra })

test('gate passes for the exact clean HEAD with a passing quality gate', async () => {
  const { fetch, seen } = sonar()
  const result = await gate({ env: gateEnv(), fetch, git: gitOf() })
  assert.deepEqual(result, { status: 'PASS', reason: result.reason, revision: SHA, url: 'https://sonarcloud.io/project/overview?id=org_proj' })
  assert.equal(seen[0].u.searchParams.get('project'), 'org_proj')
  assert.equal(seen[1].u.searchParams.has('projectKey'), false)
  assert.equal(seen[1].u.searchParams.get('analysisId'), 'AX1')
  assert.equal(seen[0].init.headers.authorization, undefined)
})

test('gate sends the optional token as a bearer header', async () => {
  const { fetch, seen } = sonar()
  await gate({ env: gateEnv({ SONAR_TOKEN: 'tok123' }), fetch, git: gitOf() })
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok123')
})

test('gate fails when the quality gate is ERROR', async () => {
  const result = await gate({ env: gateEnv(), fetch: sonar({ status: 'ERROR' }).fetch, git: gitOf() })
  assert.equal(result.status, 'FAIL')
  assert.equal(result.revision, SHA)
})

test('gate is UNKNOWN for other quality gate statuses', async () => {
  for (const status of ['NONE', 'WARN', null]) {
    const result = await gate({ env: gateEnv(), fetch: sonar({ status }).fetch, git: gitOf() })
    assert.equal(result.status, 'UNKNOWN', String(status))
  }
})

test('gate fails closed on missing or invalid config without any network call', async () => {
  const never = async () => { throw new Error('network used') }
  for (const env of [{}, { SONAR_PROJECT_KEY: '' }, { SONAR_PROJECT_KEY: 'bad key&x=1' }]) {
    const result = await gate({ env, fetch: never, git: gitOf() })
    assert.equal(result.status, 'UNKNOWN')
    assert.match(result.reason, /SONAR_PROJECT_KEY/)
    assert.equal(result.revision, null)
    assert.equal(result.url, null)
  }
})

test('gate is UNKNOWN when the analysis is stale or missing', async () => {
  const stale = await gate({ env: gateEnv(), fetch: sonar({ analyses: analysisBody('b'.repeat(40)) }).fetch, git: gitOf() })
  assert.equal(stale.status, 'UNKNOWN')
  assert.match(stale.reason, /stale/)
  const unset = await gate({ env: gateEnv(), fetch: sonar({ analyses: { analyses: [{ key: 'AX1' }] } }).fetch, git: gitOf() })
  assert.match(unset.reason, /stale/)
  const none = await gate({ env: gateEnv(), fetch: sonar({ analyses: { analyses: [] } }).fetch, git: gitOf() })
  assert.equal(none.status, 'UNKNOWN')
  const garbage = await gate({ env: gateEnv(), fetch: sonar({ analyses: {} }).fetch, git: gitOf() })
  assert.equal(garbage.status, 'UNKNOWN')
})

test('gate is UNKNOWN when tracked sources are dirty and does not call the network', async () => {
  const never = async () => { throw new Error('network used') }
  const result = await gate({ env: gateEnv(), fetch: never, git: gitOf({ dirty: ' M src/services.mjs\n' }) })
  assert.equal(result.status, 'UNKNOWN')
  assert.match(result.reason, /uncommitted/)
  assert.equal(result.revision, SHA)
})

test('gate is UNKNOWN on git failures and malformed HEAD', async () => {
  const fetch = sonar().fetch
  const broken = await gate({ env: gateEnv(), fetch, git: async () => { throw new Error('not a repo') } })
  assert.equal(broken.status, 'UNKNOWN')
  const malformed = await gate({ env: gateEnv(), fetch, git: gitOf({ head: 'HEAD' }) })
  assert.equal(malformed.status, 'UNKNOWN')
  assert.equal(malformed.revision, null)
})

test('gate is UNKNOWN on network errors, HTTP errors and bad JSON, with secrets redacted', async () => {
  const env = gateEnv({ SONAR_TOKEN: 'tok-secret-1' })
  for (const failOn of ['/api/project_analyses/search', '/api/qualitygates/project_status']) {
    const result = await gate({ env, fetch: sonar({ failOn }).fetch, git: gitOf() })
    assert.equal(result.status, 'UNKNOWN', failOn)
    assert.match(result.reason, /Gate check failed/)
  }
  const http = await gate({ env, fetch: async () => new Response('x', { status: 503 }), git: gitOf() })
  assert.match(http.reason, /HTTP 503/)
  const html = await gate({ env, fetch: async () => new Response('<html>', { status: 200 }), git: gitOf() })
  assert.equal(html.status, 'UNKNOWN')
  const leaky = await gate({ env, fetch: async () => { throw new Error('bad tok-secret-1 here') }, git: gitOf() })
  assert.doesNotMatch(leaky.reason, /tok-secret-1/)
})

test('gate times out a hanging request', async () => {
  const hang = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const result = await gate({ env: gateEnv(), fetch: hang, git: gitOf(), timeoutMs: 20 })
  assert.equal(result.status, 'UNKNOWN')
  assert.equal(result.revision, SHA)
})
