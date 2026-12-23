import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formula, witness } from './bridge.mjs'
import { digest, save, verify } from './edition.mjs'
import { gitEnv, gitExecutable } from './git.mjs'
import { inDomain, items, runRule } from './lab.mjs'
import { discover, repoPython, runRepository, runTests } from './repository.mjs'
import { baseUrl, gate, makeModel, redact, resolveModelConfig, sonarOverview } from './services.mjs'
import { standalone } from './standalone.mjs'

const VALID_ID = /^[a-z0-9_-]{1,64}$/i
const MAX_BODY = 1_048_576
const DEMO_ID = '__demo__'
const IGNORED_RUN_DIRS = new Set(['evidence', 'pages', 'tirion'])

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.mp3', 'audio/mpeg']
])

function safeRealpath(target) {
  return realpathSync.native(target)
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(text)
}

function serveFile(res, baseDir, relPath) {
  const baseReal = safeRealpath(baseDir)
  const target = resolve(baseReal, relPath)
  const rel = relative(baseReal, target)
  if (!rel || rel.startsWith('..') || rel.includes(':')) {
    return sendJson(res, 403, { error: 'Forbidden path' })
  }
  if (!existsSync(target)) return sendJson(res, 404, { error: 'Not found' })
  const realTarget = safeRealpath(target)
  const relReal = relative(baseReal, realTarget)
  if (relReal.startsWith('..') || relReal.includes(':')) {
    return sendJson(res, 403, { error: 'Forbidden path' })
  }
  const stat = statSync(realTarget)
  if (!stat.isFile()) return sendJson(res, 404, { error: 'Not found' })
  const mime = MIME_TYPES.get(extname(realTarget).toLowerCase()) || 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  })
  createReadStream(realTarget).pipe(res)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY) {
      const error = new Error('Request body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object')
    }
    return parsed
  } catch {
    const error = new Error('Invalid JSON payload')
    error.statusCode = 400
    throw error
  }
}

function classifyRule(item) {
  const op = Array.isArray(item.original) ? item.original[0] : ''
  if (['<', '<=', '>', '>='].includes(op)) return 'Comparison Boundary'
  if (['ceil', 'floor', 'round'].includes(op)) return 'Rounding & Proration'
  if (['min', 'max'].includes(op)) return 'Caps & Clamps'
  return 'Arithmetic'
}

function buildLabCatalog() {
  return items.map(item => {
    const baselineResults = item.baseline.map(vector => {
      const original = runRule(item, 'original', vector.args)
      const mutant = runRule(item, 'mutant', vector.args)
      return {
        args: vector.args,
        expected: vector.expected,
        original,
        mutant,
        caught: original !== mutant
      }
    })
    const baselineCaught = baselineResults.some(row => row.caught)
    const hint = baselineCaught ? null : witness(item)
    return {
      id: item.id,
      title: item.title,
      category: classifyRule(item),
      parameters: item.parameters,
      originalFormula: formula(item.original, item.parameters),
      mutantFormula: formula(item.mutant, item.parameters),
      baselineResults,
      baselineCaught,
      witnessHint: hint
    }
  })
}

function readGitInfo(cwd) {
  try {
    const git = gitExecutable()
    const env = gitEnv()
    const revision = execFileSync(git, ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', env, timeout: 5000 }).trim()
    const dirty = Boolean(execFileSync(git, ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', env, timeout: 5000 }).trim())
    const branch = execFileSync(git, ['branch', '--show-current'], { cwd, encoding: 'utf8', env, timeout: 5000 }).trim()
    return { available: true, revision, dirty, branch }
  } catch {
    return { available: false, revision: '', dirty: false, branch: '' }
  }
}

function checkTirionAvailable(env) {
  try {
    if (process.platform === 'win32') {
      execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), ['tirion'], { stdio: 'ignore', timeout: 3000 })
      return true
    }
    const localBin = join(homedir(), '.local', 'bin', 'tirion')
    if (existsSync(localBin)) return true
    execFileSync('/usr/bin/which', ['tirion'], { stdio: 'ignore', timeout: 3000 })
    return true
  } catch {
    return Boolean(env.TIRION_HOME && existsSync(env.TIRION_HOME))
  }
}

function countStatuses(rows = []) {
  const counts = { protected: 0, caught: 0, review: 0, error: 0 }
  for (const row of rows) {
    if (row && Object.hasOwn(counts, row.status)) counts[row.status] += 1
  }
  return counts
}

function buildDemoState(rootDir) {
  const demoPath = join(rootDir, 'demo', 'report.json')
  if (!existsSync(demoPath)) return null
  const state = JSON.parse(readFileSync(demoPath, 'utf8'))
  const mp3Path = join(rootDir, 'demo', 'brief.mp3')
  if (state.voice && existsSync(mp3Path)) {
    state.voice = {
      ...state.voice,
      audio: 'data:audio/mpeg;base64,' + readFileSync(mp3Path).toString('base64')
    }
  }
  return state
}

function assembleRunState(rootDir, runsDir, id) {
  if (id === DEMO_ID) {
    const demo = buildDemoState(rootDir)
    if (!demo) return null
    return { id: DEMO_ID, dir: null, state: demo }
  }
  if (!VALID_ID.test(id) || IGNORED_RUN_DIRS.has(id) || id.startsWith('site-')) return null
  const dir = join(runsDir, id)
  const shiftPath = join(dir, 'shift.json')
  if (!existsSync(shiftPath)) return null
  let state
  try {
    state = JSON.parse(readFileSync(shiftPath, 'utf8'))
  } catch {
    return null
  }
  const reviewPath = join(dir, 'review.json')
  let exported = state.exported
  if (!exported && state.finished && state.mode === 'live' && existsSync(reviewPath)) {
    try {
      const { check, tests } = JSON.parse(readFileSync(reviewPath, 'utf8'))
      const time = statSync(reviewPath).mtime
      if (check?.status === 'PASS' && check.revision === state.revision && time >= new Date(state.started) && Array.isArray(tests)) {
        exported = { time: time.toISOString(), count: tests.length }
      }
    } catch {}
  }
  const voicePath = join(dir, 'voice.json')
  let voice = state.voice
  if (!voice && existsSync(voicePath)) {
    try {
      const recording = JSON.parse(readFileSync(voicePath, 'utf8'))
      if (recording?.started === state.started) voice = recording
    } catch {}
  }
  return {
    id,
    dir,
    state: { ...state, ...(exported ? { exported } : {}), ...(voice ? { voice } : {}) }
  }
}

function summarizeRun(id, dir, state, labelOverride) {
  const rows = Array.isArray(state.rows) ? state.rows : []
  const events = Array.isArray(state.events) ? state.events : []
  const counts = countStatuses(rows)
  const firstStamp = Date.parse(state.started || events[0]?.time || '')
  const lastStamp = Date.parse(state.updated || events.at(-1)?.time || '')
  const durationMs = Number.isFinite(firstStamp) && Number.isFinite(lastStamp) ? Math.max(0, lastStamp - firstStamp) : 0
  return {
    id,
    label: labelOverride || (state.repository ? `${id} · ${state.repository}` : id),
    mode: state.mode || 'unknown',
    repository: state.repository || null,
    revision: state.revision || null,
    started: state.started || null,
    updated: state.updated || null,
    finished: Boolean(state.finished),
    total: Number.isSafeInteger(state.total) ? state.total : rows.length,
    completedCount: rows.length,
    counts,
    eventCount: events.length,
    durationMs,
    exported: state.exported || null,
    hasVoice: Boolean(state.voice),
    hasStandaloneHtml: Boolean(dir && existsSync(join(dir, 'Daybreak.html'))),
    hasReportDir: Boolean(dir && existsSync(join(dir, 'report')))
  }
}

function auditRun(rootDir, runsDir, id) {
  const entry = assembleRunState(rootDir, runsDir, id)
  if (!entry) return null
  const { dir, state } = entry
  const rows = Array.isArray(state.rows) ? state.rows : []
  const events = Array.isArray(state.events) ? state.events : []

  if (state.mode === 'repository') {
    return {
      id,
      kind: 'repository',
      ok: Boolean(state.finished),
      mode: 'repository',
      revision: state.revision || null,
      cases: rows.length,
      events: events.length,
      restarts: 0,
      minutes: 0,
      results: countStatuses(rows),
      checks: [
        { name: 'Repository scan finished', ok: Boolean(state.finished), detail: state.finished ? 'Scan completed and restored tracked files.' : 'Scan incomplete.' },
        { name: 'Git revision recorded', ok: Boolean(state.revision), detail: state.revision || 'Missing revision' },
        { name: 'Comparisons recorded', ok: rows.length > 0, detail: `${rows.length} comparison${rows.length === 1 ? '' : 's'} checked` }
      ]
    }
  }

  const hasHashes = events.length > 0 && events.every(e => typeof e?.hash === 'string')
  let chainValid = hasHashes ? verify(events) : false
  let eventsJsonlValid = null
  let rowsMatched = true
  const missingRowDigests = []

  if (dir && existsSync(join(dir, 'events.jsonl'))) {
    try {
      const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      eventsJsonlValid = JSON.stringify(lines) === JSON.stringify(events)
    } catch {
      eventsJsonlValid = false
    }
  }

  if (hasHashes) {
    for (const row of rows) {
      const rowWithoutTime = { ...row }
      const fullMatch = events.some(e => e.evidence === digest(row))
      delete rowWithoutTime.time
      const baseMatch = events.some(e => e.evidence === digest(rowWithoutTime))
      if (!fullMatch && !baseMatch) {
        rowsMatched = false
        missingRowDigests.push(row.id)
      }
    }
  } else {
    rowsMatched = false
  }

  const restarts = events.filter(e => e.label === 'Process restarted').length
  const t0 = Date.parse(events[0]?.time || state.started || '')
  const t1 = Date.parse(events.at(-1)?.time || state.updated || '')
  const minutes = Number.isFinite(t0) && Number.isFinite(t1) ? Number(((t1 - t0) / 60000).toFixed(2)) : 0

  if (id === DEMO_ID) {
    return {
      id,
      kind: 'demo-snapshot',
      ok: Boolean(state.finished && state.exported),
      mode: state.mode,
      revision: null,
      cases: rows.length,
      events: events.length,
      restarts,
      minutes,
      results: countStatuses(rows),
      lastHash: null,
      checks: [
        { name: 'Recorded snapshot complete', ok: Boolean(state.finished), detail: `${rows.length} of ${state.total} cases finished` },
        { name: 'Export metadata present', ok: Boolean(state.exported), detail: state.exported ? `${state.exported.count} tests exported` : 'Not exported' },
        { name: 'Note on cryptographic log', ok: true, detail: 'Full hash-chained JSONL is archived in runs/evidence/night-shift.jsonl.' }
      ]
    }
  }

  const ok = Boolean(chainValid && rowsMatched && (eventsJsonlValid !== false))
  return {
    id,
    kind: 'shift',
    ok,
    mode: state.mode,
    revision: state.revision || null,
    cases: rows.length,
    events: events.length,
    restarts,
    minutes,
    results: countStatuses(rows),
    lastHash: events.at(-1)?.hash || null,
    checks: [
      { name: 'SHA-256 event hash chain', ok: chainValid, detail: chainValid ? `${events.length} linked events verified` : 'Chain missing or broken' },
      ...(eventsJsonlValid !== null ? [{ name: 'events.jsonl parity', ok: eventsJsonlValid, detail: eventsJsonlValid ? 'Matches shift.json identically' : 'Mismatch with shift.json' }] : []),
      { name: 'Row evidence digests', ok: rowsMatched, detail: rowsMatched ? `All ${rows.length} rows match signed event evidence` : `Missing digests for: ${missingRowDigests.join(', ')}` },
      { name: 'Process restarts', ok: true, detail: `${restarts} restart${restarts === 1 ? '' : 's'} recorded across ${minutes} min` }
    ]
  }
}

function buildStandaloneForRun(rootDir, runsDir, id) {
  const entry = assembleRunState(rootDir, runsDir, id)
  if (!entry) return null
  const { state, dir } = entry
  const payload = {
    rows: state.rows || [],
    total: state.total ?? (state.rows?.length || 0),
    mode: state.mode,
    repository: state.repository,
    revision: state.revision,
    started: state.started,
    updated: state.updated,
    finished: state.finished,
    exported: state.exported,
    voice: state.voice,
    events: (state.events || []).map(({ time, label }) => ({ time, label }))
  }
  const html = standalone(payload)
  if (dir) save(join(dir, 'Daybreak.html'), html)
  return { html, path: dir ? join(dir, 'Daybreak.html') : null }
}

function snippetAround(text, offset) {
  const lines = text.split(/\r?\n/)
  const before = text.slice(0, offset)
  const targetLineIdx = before.split(/\r?\n/).length - 1
  const lastNl = before.lastIndexOf('\n')
  const column = offset - (lastNl === -1 ? 0 : lastNl + 1) + 1
  const start = Math.max(0, targetLineIdx - 1)
  const end = Math.min(lines.length, targetLineIdx + 2)
  return {
    line: targetLineIdx + 1,
    column,
    startLine: start + 1,
    lines: lines.slice(start, end).map((content, idx) => ({
      number: start + idx + 1,
      text: content.slice(0, 240),
      active: start + idx === targetLineIdx
    }))
  }
}

function parseShiftStdoutLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return null
  const space = trimmed.indexOf(' ')
  if (space === -1) return { time: new Date().toISOString(), label: trimmed }
  const maybeTime = trimmed.slice(0, space)
  if (!Number.isFinite(Date.parse(maybeTime))) return { time: new Date().toISOString(), label: trimmed }
  return { time: maybeTime, label: trimmed.slice(space + 1) }
}

function runSandboxRepo(cwd) {
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'daybreak-sandbox-sample',
    type: 'module',
    scripts: { test: 'node test.mjs' }
  }, null, 2))
  writeFileSync(join(cwd, 'src', 'billing.mjs'), [
    'export function trialAllowed(elapsedDays) { return elapsedDays < 14 }',
    'export function teamSeatsAllowed(seats) { return seats <= 25 }',
    'export function meetsCardMinimum(cents) { return cents >= 50 }',
    ''
  ].join('\n'))
  writeFileSync(join(cwd, 'test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import { trialAllowed, teamSeatsAllowed, meetsCardMinimum } from './src/billing.mjs'",
    '// Notice: trialAllowed only tests days 1 and 15 (misses boundary 14!).',
    'assert.equal(trialAllowed(1), true)',
    'assert.equal(trialAllowed(15), false)',
    '// teamSeatsAllowed tests exact boundary 25 and 26 (catches <= -> <!).',
    'assert.equal(teamSeatsAllowed(25), true)',
    'assert.equal(teamSeatsAllowed(26), false)',
    '// meetsCardMinimum only tests 10 and 90 (misses boundary 50!).',
    'assert.equal(meetsCardMinimum(10), false)',
    'assert.equal(meetsCardMinimum(90), true)',
    ''
  ].join('\n'))
  const git = gitExecutable()
  const env = gitEnv()
  execFileSync(git, ['init', '-q'], { cwd, env, stdio: 'ignore' })
  execFileSync(git, ['add', '.'], { cwd, env, stdio: 'ignore' })
  execFileSync(git, ['-c', 'user.name=Daybreak', '-c', 'user.email=daybreak@example.local', 'commit', '--no-gpg-sign', '-qm', 'sandbox sample'], { cwd, env, stdio: 'ignore' })
}

export function createUiServer(options = {}) {
  const rootDir = resolve(options.rootDir || join(dirname(fileURLToPath(import.meta.url)), '..'))
  const webDir = join(rootDir, 'web')
  const runsDir = resolve(options.runsDir || join(rootDir, 'runs'))
  const envFile = resolve(options.envFile || join(rootDir, '.env'))
  const host = options.host || '127.0.0.1'
  const explicitPort = options.port !== undefined || Boolean(process.env.PORT)
  const port = options.port ?? (process.env.PORT ? Number(process.env.PORT) : 4173)

  if (!options.skipEnvFile && existsSync(envFile) && typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(envFile) } catch {}
  }

  const sseClients = new Set()
  let activeShift = null
  let activeRepoScan = null
  let activeAutopilot = null

  function broadcast(type, data) {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      try { res.write(frame) } catch { sseClients.delete(res) }
    }
  }

  function listRuns() {
    const list = []
    if (existsSync(runsDir)) {
      const entries = readdirSync(runsDir, { withFileTypes: true })
        .filter(d => d.isDirectory() && VALID_ID.test(d.name) && !IGNORED_RUN_DIRS.has(d.name) && !d.name.startsWith('site-'))
      for (const entry of entries) {
        const assembled = assembleRunState(rootDir, runsDir, entry.name)
        if (assembled) list.push(summarizeRun(entry.name, assembled.dir, assembled.state))
      }
      list.sort((a, b) => (Date.parse(b.updated || b.started || '') || 0) - (Date.parse(a.updated || a.started || '') || 0))
    }
    const demo = buildDemoState(rootDir)
    if (demo) list.push(summarizeRun(DEMO_ID, null, demo, 'Recorded Night Shift Demo (Dec 19)'))
    return list
  }

  function currentShiftSnapshot() {
    if (!activeShift) return { status: 'idle' }
    return {
      id: activeShift.id,
      mode: activeShift.mode,
      status: activeShift.status,
      startedAt: activeShift.startedAt,
      finishedAt: activeShift.finishedAt,
      total: activeShift.total,
      completed: activeShift.completed,
      currentRuleId: activeShift.currentRuleId,
      currentStep: activeShift.currentStep,
      error: activeShift.error,
      logs: activeShift.logs.slice(-80)
    }
  }

  function startShift({ mode, shiftId, reset, limit }) {
    if (!['rehearsal', 'live', 'night'].includes(mode)) {
      const err = new Error('Mode must be rehearsal, live, or night.')
      err.statusCode = 400
      throw err
    }
    if (activeShift?.status === 'running') {
      const err = new Error('A shift is already running. Stop it or wait for it to finish.')
      err.statusCode = 409
      throw err
    }
    const env = { ...process.env }
    const resolvedModel = resolveModelConfig(env)
    if (mode !== 'rehearsal' && (!resolvedModel.key || !resolvedModel.model)) {
      const err = new Error('Live and Night shifts require GEMINI_API_KEY + TIRION_MODEL or OPENAI_API_KEY + OPENAI_MODEL in .env.')
      err.statusCode = 400
      throw err
    }

    let id = (shiftId || '').trim()
    if (!id) {
      if (mode === 'rehearsal' || mode === 'live') {
        const existing = join(runsDir, mode, 'shift.json')
        id = (!existsSync(existing) || reset) ? mode : `${mode}-${new Date().toISOString().slice(11, 19).replaceAll(':', '')}`
      } else {
        id = mode
      }
    }
    if (!VALID_ID.test(id) || IGNORED_RUN_DIRS.has(id) || id === DEMO_ID || id.startsWith('site-')) {
      const err = new Error('Shift ID must be 1–64 alphanumeric, dash, or underscore characters.')
      err.statusCode = 400
      throw err
    }

    const targetDir = join(runsDir, id)
    if (reset && existsSync(targetDir)) {
      const lockPath = join(targetDir, 'pid')
      if (existsSync(lockPath)) {
        try {
          const pid = Number(readFileSync(lockPath, 'utf8').trim())
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, 0)
            const err = new Error('This run folder is locked by another running Daybreak process.')
            err.statusCode = 409
            throw err
          }
        } catch (e) {
          if (e.statusCode) throw e
        }
      }
      const shiftFile = join(targetDir, 'shift.json')
      if (existsSync(shiftFile)) {
        const prior = JSON.parse(readFileSync(shiftFile, 'utf8'))
        if (prior.mode && !['rehearsal', 'live'].includes(prior.mode)) {
          const err = new Error('Only rehearsal or live folders can be overwritten from the UI. Pick a new Shift ID.')
          err.statusCode = 400
          throw err
        }
      }
      rmSync(targetDir, { recursive: true, force: true })
    }

    const parsedLimit = Number(limit)
    const total = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= items.length
      ? parsedLimit
      : items.length
    activeShift = {
      id,
      mode,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      total,
      completed: 0,
      currentRuleId: null,
      currentStep: 'opening',
      error: null,
      logs: [],
      child: null
    }

    const child = spawn(process.execPath, [join(rootDir, 'src', 'shift.mjs'), mode], {
      cwd: rootDir,
      env: { ...env, SHIFT_ID: id, ...(Number.isInteger(parsedLimit) && parsedLimit >= 1 ? { DAYBREAK_LIMIT: String(parsedLimit) } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    activeShift.child = child
    broadcast('shift', currentShiftSnapshot())

    let stdoutBuffer = ''
    const handleLine = line => {
      const parsed = parseShiftStdoutLine(line)
      if (!parsed) return
      activeShift.logs.push(parsed)
      if (activeShift.logs.length > 250) activeShift.logs.shift()

      const slash = parsed.label.indexOf(' / ')
      if (slash !== -1) {
        const ruleId = parsed.label.slice(0, slash)
        const action = parsed.label.slice(slash + 3)
        activeShift.currentRuleId = ruleId
        if (action.startsWith('workflow.step.started ')) {
          activeShift.currentStep = action.slice('workflow.step.started '.length).split(' ')[0]
        } else if (action.startsWith('workflow.handoff ')) {
          const parts = action.split(' ')
          activeShift.currentStep = parts[2] || activeShift.currentStep
        } else if (['protected', 'caught', 'review', 'error'].includes(action)) {
          activeShift.currentStep = action
          activeShift.completed += 1
        }
      }
      broadcast('shift', currentShiftSnapshot())
    }

    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      const text = chunk.trim()
      if (!text) return
      activeShift.logs.push({ time: new Date().toISOString(), label: 'stderr: ' + text.slice(0, 300) })
      broadcast('shift', currentShiftSnapshot())
    })
    child.once('error', error => {
      activeShift.status = 'failed'
      activeShift.error = error.message
      activeShift.finishedAt = new Date().toISOString()
      activeShift.child = null
      broadcast('shift', currentShiftSnapshot())
    })
    child.once('close', (code, signal) => {
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer)
      const assembled = assembleRunState(rootDir, runsDir, id)
      if (assembled) activeShift.completed = assembled.state.rows?.length || activeShift.completed
      if (activeShift.status === 'stopping') {
        activeShift.status = 'stopped'
      } else if (code === 0) {
        activeShift.status = 'completed'
        activeShift.currentStep = 'finished'
      } else {
        activeShift.status = 'failed'
        activeShift.error = activeShift.error || `Exited with ${code ?? signal}`
      }
      activeShift.finishedAt = new Date().toISOString()
      activeShift.child = null
      broadcast('shift', currentShiftSnapshot())
    })

    return currentShiftSnapshot()
  }

  function resolveRepoInput(rawPath) {
    const raw = String(rawPath || '').trim()
    if (!raw) {
      const err = new Error('Enter a local Git repository folder path.')
      err.statusCode = 400
      throw err
    }
    return isAbsolute(raw) ? raw : resolve(rootDir, raw)
  }

  function inspectRepo(rawPath, rawSource = '', rawLimit = 5) {
    const repoInput = resolveRepoInput(rawPath)
    const limit = Number(rawLimit ?? 5)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      const err = new Error('Limit must be an integer between 1 and 20.')
      err.statusCode = 400
      throw err
    }
    if (!existsSync(repoInput)) {
      const err = new Error(`Path does not exist: ${repoInput}`)
      err.statusCode = 400
      throw err
    }
    const cwd = safeRealpath(repoInput)
    if (!lstatSync(cwd).isDirectory()) {
      const err = new Error('Path must be a directory.')
      err.statusCode = 400
      throw err
    }
    const git = gitExecutable()
    const env = gitEnv()
    let toplevel
    try {
      toplevel = safeRealpath(execFileSync(git, ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', env, timeout: 10_000 }).trim())
    } catch {
      const err = new Error('This folder is not inside a Git repository.')
      err.statusCode = 400
      throw err
    }
    if (toplevel !== cwd) {
      const err = new Error(`Run from the Git repository root: ${toplevel}`)
      err.statusCode = 400
      throw err
    }
    const revision = execFileSync(git, ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', env, timeout: 10_000 }).trim()
    const branch = execFileSync(git, ['branch', '--show-current'], { cwd, encoding: 'utf8', env, timeout: 10_000 }).trim()
    const isClean = !execFileSync(git, ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', env, timeout: 10_000 }).trim()
    const pkgPath = join(cwd, 'package.json')
    let runnerType = 'none'
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (pkg?.scripts?.test) runnerType = 'npm'
      } catch {}
    }
    if (runnerType === 'none' && (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'pytest.ini')) || existsSync(join(cwd, 'tests')))) {
      runnerType = 'pytest'
    }
    const hasTestScript = runnerType !== 'none'
    const source = String(rawSource || '').trim()
    const cases = discover(cwd, limit, source)
    return {
      cwd,
      revision,
      branch,
      isClean,
      hasTestScript,
      runnerType,
      source,
      limit,
      comparisons: cases.map((item, idx) => ({
        index: idx + 1,
        file: item.file,
        location: item.location,
        op: item.op,
        swapped: item.swapped,
        snippet: snippetAround(item.text, item.offset)
      }))
    }
  }

  function saveRepositoryRun(runId, report) {
    const dir = join(runsDir, runId)
    mkdirSync(join(dir, 'report'), { recursive: true })
    save(join(dir, 'shift.json'), JSON.stringify(report, null, 2))
    save(join(dir, 'events.jsonl'), report.events.map(e => JSON.stringify(e)).join('\n') + '\n')
    save(join(dir, 'report', 'data.js'), 'window.SHIFT = ' + JSON.stringify(report).replaceAll('<', '\\u003c') + ';\n')
    return dir
  }

  function parseGitHubSlug(raw) {
    const match = /^(?:https:\/\/github\.com\/)?([a-z0-9-]{1,39})\/([a-z0-9._-]{1,100})\/?$/i.exec(String(raw || '').trim())
    const name = match?.[2]?.replace(/\.git$/i, '')
    if (!name || name === '.' || name === '..') return ''
    return `${match[1]}/${name}`
  }

  function parseSonarInput(raw) {
    const txt = String(raw || '').trim()
    if (!txt) return ''
    if (/^https?:\/\//i.test(txt)) {
      const parsed = URL.parse(txt)
      return parsed?.searchParams?.get('id') || ''
    }
    return /^[a-z0-9._:-]{1,400}$/i.test(txt) ? txt : ''
  }

  function updateEnvEntries(updates) {
    const current = new Map()
    if (existsSync(envFile)) {
      for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = /^([^#=]+)=(.*)$/.exec(line)
        if (m) current.set(m[1].trim(), m[2].trim())
      }
    }
    for (const [key, val] of Object.entries(updates)) {
      if (val === undefined) continue
      const clean = String(val).replace(/[\r\n]/g, '').trim()
      if (clean === '') continue
      current.set(key, clean)
      process.env[key] = clean
    }
    const serialized = [...current.entries()].map(([k, v]) => `${k}=${v}`).join('\n') + '\n'
    save(envFile, serialized)
  }

  function syncTargetCheckout({ targetRepo, targetBranch, dest }) {
    const git = gitExecutable()
    const env = { ...gitEnv(), GIT_TERMINAL_PROMPT: '0' }
    const token = process.env.GITHUB_TOKEN?.trim()
    const authArgs = token
      ? ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]
      : []
    const remoteUrl = `https://github.com/${targetRepo}.git`
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true })
      execFileSync(git, [...authArgs, 'clone', '--branch', targetBranch, '--single-branch', remoteUrl, dest], {
        encoding: 'utf8', env, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe']
      })
    } else {
      const dirty = execFileSync(git, ['status', '--porcelain', '--untracked-files=no'], { cwd: dest, encoding: 'utf8', env, timeout: 10_000 }).trim()
      if (!dirty) {
        execFileSync(git, [...authArgs, 'fetch', 'origin', targetBranch], { cwd: dest, encoding: 'utf8', env, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync(git, ['checkout', targetBranch], { cwd: dest, encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
        execFileSync(git, ['merge', '--ff-only', `origin/${targetBranch}`], { cwd: dest, encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
      }
    }
  }

  async function ensureRepoDeps(cwd, runnerType) {
    if (runnerType === 'pytest') {
      if (await runTests(cwd, 60_000, 'pytest') === 'pass') return { installed: false, detail: 'Existing pytest environment ready' }
      const basePy = repoPython(cwd)
      if (!basePy) throw new Error('Python executable not found on PATH')
      const venvDir = join(cwd, '.venv')
      if (!existsSync(venvDir)) {
        execFileSync(basePy, ['-m', 'venv', '.venv'], { cwd, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
      }
      const venvPy = repoPython(cwd)
      execFileSync(venvPy, ['-m', 'pip', 'install', '--quiet', 'pytest'], { cwd, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
      for (const reqFile of ['requirements.txt', 'api/requirements.txt']) {
        if (existsSync(join(cwd, reqFile))) {
          execFileSync(venvPy, ['-m', 'pip', 'install', '--quiet', '-r', reqFile], { cwd, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] })
        }
      }
      return { installed: true, detail: 'Installed isolated .venv + pytest dependencies' }
    }
    if (runnerType === 'npm' && existsSync(join(cwd, 'package-lock.json')) && !existsSync(join(cwd, 'node_modules'))) {
      const bin = dirname(process.execPath)
      const npmCli = process.platform === 'win32' && join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      if (npmCli && existsSync(npmCli)) {
        execFileSync(process.execPath, [npmCli, 'ci', '--ignore-scripts'], { cwd, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
      } else {
        execFileSync(join(bin, 'npm'), ['ci', '--ignore-scripts'], { cwd, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
      }
      return { installed: true, detail: 'Installed Node dependencies (scripts disabled)' }
    }
    return { installed: false, detail: 'Dependencies already available' }
  }

  async function suggestTestForMutation({ cwd, location, change }) {
    const resolvedModel = resolveModelConfig(process.env)
    if (!resolvedModel.key || !resolvedModel.model) {
      const err = new Error('Configure GEMINI_API_KEY + TIRION_MODEL or OPENAI_API_KEY + OPENAI_MODEL to generate AI tests.')
      err.statusCode = 400
      throw err
    }
    const realRoot = safeRealpath(cwd)
    const loc = String(location || '')
    const filePart = loc.split(':')[0] || ''
    const lineNum = Number(loc.split(':')[1] || 1)
    const targetFile = resolve(realRoot, filePart)
    const rel = relative(realRoot, targetFile)
    if (!rel || rel.startsWith('..') || rel.includes(':') || !existsSync(targetFile)) {
      const err = new Error('Invalid source file location.')
      err.statusCode = 400
      throw err
    }
    const lines = readFileSync(safeRealpath(targetFile), 'utf8').split(/\r?\n/)
    const start = Math.max(0, lineNum - 18)
    const excerpt = lines.slice(start, start + 36).map((l, idx) => `${start + idx + 1}: ${l}`).join('\n')
    const isPy = /\.py$/i.test(filePart)
    const model = makeModel({ env: process.env, timeoutMs: 25_000, retries: 1 })
    const prompt = [
      `A mutation (${change || ''}) at ${loc} survived the existing test suite.`,
      `Language: ${isPy ? 'Python (pytest)' : 'JavaScript/TypeScript (node/vitest/jest)'}.`,
      'Source excerpt:',
      excerpt,
      'Return ONLY JSON with keys {"explanation": string, "testCode": string}:',
      '- explanation: 1-2 sentences explaining the untested boundary input.',
      `- testCode: a clean, minimal ${isPy ? 'pytest function' : 'unit test'} that passes on the original and fails on the mutant.`
    ].join('\n')
    const reply = await model.generate({
      agent: {},
      messages: [
        { role: 'system', content: 'Return valid JSON {"explanation": "...", "testCode": "..."} only.' },
        { role: 'user', content: prompt }
      ],
      tools: [],
      modalities: ['text'],
      temperature: 0,
      maxOutputTokens: 500
    })
    let parsed = null
    try {
      const cleaned = String(reply.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      parsed = JSON.parse(cleaned)
    } catch {
      parsed = { explanation: 'AI suggestion returned raw text.', testCode: String(reply.content || '') }
    }
    return {
      location: loc,
      language: isPy ? 'python' : 'javascript',
      explanation: String(parsed?.explanation || ''),
      testCode: String(parsed?.testCode || '')
    }
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET'
    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      return sendJson(res, 400, { error: 'Invalid URL' })
    }
    const pathname = decodeURIComponent(url.pathname)

    try {
      // ------------------------------------------------ API routes
      const buildStatusPayload = () => {
        const git = readGitInfo(rootDir)
        const resolvedModel = resolveModelConfig(process.env)
        let normalizedBaseUrl = 'https://api.openai.com/v1'
        try { normalizedBaseUrl = baseUrl(resolvedModel.base) } catch {}
        const targetRepo = process.env.TARGET_REPO?.trim() || ''
        const targetBranch = process.env.TARGET_BRANCH?.trim() || 'main'
        const targetPathRaw = process.env.TARGET_REPO_PATH?.trim() || ''
        const targetPath = targetPathRaw ? (isAbsolute(targetPathRaw) ? targetPathRaw : resolve(rootDir, targetPathRaw)) : ''
        return {
          nodeVersion: process.version,
          platform: process.platform,
          git,
          env: {
            hasOpenAiKey: Boolean(resolvedModel.key),
            hasAiKey: Boolean(resolvedModel.key),
            aiProvider: resolvedModel.provider,
            openAiModel: resolvedModel.model,
            aiModel: resolvedModel.model,
            openAiBaseUrl: normalizedBaseUrl,
            aiBaseUrl: normalizedBaseUrl,
            sonarProjectKey: process.env.SONAR_PROJECT_KEY?.trim() || '',
            sonarOrg: process.env.SONAR_ORG?.trim() || '',
            sonarBaseUrl: process.env.SONAR_BASE_URL?.trim() || 'https://sonarcloud.io',
            hasSonarToken: Boolean(process.env.SONAR_TOKEN?.trim()),
            hasGithubToken: Boolean(process.env.GITHUB_TOKEN?.trim()),
            hasTtsModel: Boolean(process.env.OPENAI_TTS_MODEL?.trim()),
            tirionAvailable: checkTirionAvailable(process.env),
            kokoroAvailable: existsSync(join(rootDir, 'node_modules', 'kokoro-js'))
          },
          target: {
            repo: targetRepo,
            branch: targetBranch,
            rawPath: targetPathRaw,
            path: targetPath,
            existsLocally: Boolean(targetPath && existsSync(targetPath)),
            nightsmithMode: process.env.NIGHTSMITH_MODE?.trim() || ''
          },
          activeShift: currentShiftSnapshot(),
          activeRepoScan,
          activeAutopilot
        }
      }

      if (method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, buildStatusPayload())
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req)
        const updates = {}
        if (body.targetRepo !== undefined) {
          const slug = parseGitHubSlug(body.targetRepo)
          if (body.targetRepo && !slug) {
            return sendJson(res, 400, { error: 'Target repository must be owner/repo or a https://github.com/owner/repo URL.' })
          }
          if (slug) updates.TARGET_REPO = slug
        }
        if (body.targetBranch !== undefined && String(body.targetBranch).trim()) {
          const br = String(body.targetBranch).trim()
          if (!/^[a-z0-9._/-]{1,120}$/i.test(br) || br.includes('..')) {
            return sendJson(res, 400, { error: 'Invalid target branch name.' })
          }
          updates.TARGET_BRANCH = br
        }
        if (body.sonarProjectKey !== undefined && String(body.sonarProjectKey).trim()) {
          const key = parseSonarInput(body.sonarProjectKey)
          if (!key) return sendJson(res, 400, { error: 'Invalid SonarCloud project key or URL.' })
          updates.SONAR_PROJECT_KEY = key
        }
        if (body.sonarOrg !== undefined) updates.SONAR_ORG = body.sonarOrg
        if (body.sonarBaseUrl !== undefined && String(body.sonarBaseUrl).trim()) {
          try { new URL(String(body.sonarBaseUrl).trim()) } catch {
            return sendJson(res, 400, { error: 'Invalid SONAR_BASE_URL.' })
          }
          updates.SONAR_BASE_URL = body.sonarBaseUrl
        }
        if (body.githubToken) updates.GITHUB_TOKEN = body.githubToken
        if (body.geminiApiKey) updates.GEMINI_API_KEY = body.geminiApiKey
        if (body.tirionModel) updates.TIRION_MODEL = body.tirionModel
        if (body.openaiApiKey) updates.OPENAI_API_KEY = body.openaiApiKey
        if (body.openaiModel) updates.OPENAI_MODEL = body.openaiModel
        if (body.openaiBaseUrl) {
          try { baseUrl(String(body.openaiBaseUrl).trim()) } catch (e) {
            return sendJson(res, 400, { error: e.message })
          }
          updates.OPENAI_BASE_URL = body.openaiBaseUrl
        }
        if (body.sonarToken) updates.SONAR_TOKEN = body.sonarToken
        updateEnvEntries(updates)
        return sendJson(res, 200, buildStatusPayload())
      }

      if (method === 'GET' && pathname === '/api/target/sonar') {
        return sendJson(res, 200, await sonarOverview({ env: process.env }))
      }

      if (method === 'POST' && pathname === '/api/target/sync') {
        const body = await readJsonBody(req)
        const targetRepo = parseGitHubSlug(body.repo || process.env.TARGET_REPO || '')
        const targetBranch = (body.branch || process.env.TARGET_BRANCH || 'main').trim()
        if (!targetRepo) return sendJson(res, 400, { error: 'TARGET_REPO must be owner/repo.' })
        if (!/^[a-z0-9._/-]{1,120}$/i.test(targetBranch) || targetBranch.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid TARGET_BRANCH.' })
        }
        const targetPathRaw = (body.path || (targetRepo === process.env.TARGET_REPO?.trim() ? process.env.TARGET_REPO_PATH : '') || '').trim()
        const dest = targetPathRaw
          ? (isAbsolute(targetPathRaw) ? resolve(targetPathRaw) : resolve(rootDir, targetPathRaw))
          : join(runsDir, 'repos', targetRepo.replace('/', '__'))
        if (dest === safeRealpath(rootDir)) {
          return sendJson(res, 400, { error: 'Target repo path cannot match Daybreak root.' })
        }
        try {
          syncTargetCheckout({ targetRepo, targetBranch, dest })
          const info = inspectRepo(dest, body.source || '', body.limit ?? 20)
          return sendJson(res, 200, { synced: true, targetRepo, ...info })
        } catch (error) {
          return sendJson(res, 400, { error: redact(error.message || 'Git sync failed', process.env) })
        }
      }

      if (method === 'POST' && pathname === '/api/autopilot') {
        if (activeRepoScan?.status === 'running' || activeAutopilot?.status === 'running') {
          return sendJson(res, 409, { error: 'A repository scan or autopilot run is already in progress.' })
        }
        const body = await readJsonBody(req)
        const repo = parseGitHubSlug(body.repo || process.env.TARGET_REPO || '')
        const branch = String(body.branch || process.env.TARGET_BRANCH || 'main').trim()
        const source = String(body.source || '').trim()
        const limit = Number(body.limit ?? 10)
        const installDeps = body.installDeps !== false
        const suggestTests = body.suggestTests !== false
        if (!repo) return sendJson(res, 400, { error: 'Enter a valid GitHub repository (owner/repo or URL).' })
        if (!/^[a-z0-9._/-]{1,120}$/i.test(branch) || branch.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid branch name.' })
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          return sendJson(res, 400, { error: 'Limit must be an integer between 1 and 20.' })
        }

        const customRaw = (repo === process.env.TARGET_REPO?.trim() && process.env.TARGET_REPO_PATH?.trim())
          ? process.env.TARGET_REPO_PATH.trim()
          : ''
        const dest = customRaw
          ? (isAbsolute(customRaw) ? resolve(customRaw) : resolve(rootDir, customRaw))
          : join(runsDir, 'repos', repo.replace('/', '__'))
        const runId = ('autopilot-' + repo.split('/')[1]).replace(/[^a-z0-9_-]/gi, '-').slice(0, 64)
        const narrative = []
        const liveRows = []
        const pushNote = (stage, title, detail, tone = 'info') => {
          narrative.push({ time: new Date().toISOString(), stage, title, detail, tone })
          if (narrative.length > 60) narrative.shift()
        }
        const emitAuto = (step, message, extra = {}) => {
          activeAutopilot = {
            status: extra.status || 'running',
            repo,
            branch,
            step,
            message,
            runId,
            completed: extra.completed ?? liveRows.length,
            total: extra.total ?? (activeAutopilot?.total || 0),
            currentLocation: extra.currentLocation || '',
            narrative: [...narrative],
            liveRows: [...liveRows],
            ...extra
          }
          broadcast('autopilot', activeAutopilot)
        }

        try {
          pushNote('sync', '1. Syncing repository from GitHub', `Cloning or updating ${repo} (branch: ${branch}) into a clean workspace.`)
          emitAuto('sync', `Cloning or updating ${repo} (${branch})…`, { total: limit })
          syncTargetCheckout({ targetRepo: repo, targetBranch: branch, dest })

          let info = inspectRepo(dest, source, limit)
          if (!info.isClean) {
            throw Object.assign(new Error('Target checkout has uncommitted tracked changes.'), { statusCode: 400 })
          }
          if (!info.hasTestScript) {
            throw Object.assign(new Error('No npm test or Python pytest setup detected in this repository.'), { statusCode: 400 })
          }

          if (installDeps) {
            pushNote('deps', '2. Preparing isolated test environment', `Detected ${info.runnerType} test runner. Ensuring dependencies are installed cleanly without modifying source files.`)
            emitAuto('deps', `Preparing isolated ${info.runnerType} test environment…`, { total: info.comparisons.length })
            const depRes = await ensureRepoDeps(info.cwd, info.runnerType)
            pushNote('deps', 'Test environment ready', depRes.detail, 'ok')
          }

          if (!info.comparisons.length) {
            throw Object.assign(new Error('No eligible comparison operators (<, <=, >, >=) found in tracked JS/TS or Python source.'), { statusCode: 400 })
          }

          let sonar = null
          const sonarKey = parseSonarInput(body.sonarProjectKey || process.env.SONAR_PROJECT_KEY || '')
          if (sonarKey) {
            pushNote('sonar', '3. Checking SonarCloud quality gate', `Fetching latest quality gate, coverage, and issues for ${sonarKey}.`)
            emitAuto('sonar', `Checking SonarCloud project ${sonarKey}…`, { total: info.comparisons.length })
            sonar = await sonarOverview({ env: process.env, projectKey: sonarKey })
            if (sonar && !sonar.error) {
              pushNote('sonar', `SonarCloud gate: ${sonar.qualityGate}`, `${sonar.metrics?.coverage ?? '—'}% coverage · ${sonar.metrics?.bugs ?? 0} bugs · ${sonar.totalIssues ?? 0} open issues.`, sonar.qualityGate === 'PASS' ? 'ok' : 'warn')
            }
          }

          pushNote('scan', '4. Running mutation tests', `Found ${info.comparisons.length} boundary comparison(s). Daybreak will flip one operator at a time, run ${info.runnerType}, and immediately restore the file.`)
          emitAuto('scan', `Running baseline ${info.runnerType} tests before injecting any bugs…`, { total: info.comparisons.length, completed: 0 })

          const report = await runRepository({
            cwd: info.cwd,
            env: {
              ...process.env,
              DAYBREAK_SOURCE: source,
              DAYBREAK_LIMIT: String(limit),
              GITHUB_REPOSITORY: repo
            },
            onProgress(ev) {
              if (ev.phase === 'baseline-passed') {
                pushNote('scan', 'Baseline tests passed', `Confirmed ${ev.runner} passes cleanly on unmodified code. Starting ${ev.total} boundary check(s)…`, 'ok')
                emitAuto('scan', `Baseline passed. Testing boundary 1 of ${ev.total}…`, { total: ev.total, completed: 0 })
              } else if (ev.phase === 'checking') {
                emitAuto('scan', `Testing ${ev.index}/${ev.total}: flipping ${ev.op} → ${ev.swapped} in ${ev.location}`, {
                  total: ev.total,
                  completed: ev.index - 1,
                  currentLocation: ev.location
                })
              } else if (ev.phase === 'checked') {
                liveRows.push(ev.row)
                const outcomeDesc = ev.row.status === 'caught'
                  ? `Caught! Your tests failed when ${ev.row.change} was injected.`
                  : ev.row.status === 'review'
                    ? `Gap found (Survivor)! Tests still passed even after flipping ${ev.row.change}.`
                    : `Timed out / errored during test run. File safely restored.`
                pushNote('scan', `${ev.index}/${ev.total} · ${ev.row.title}`, outcomeDesc, ev.row.status === 'caught' ? 'ok' : ev.row.status === 'review' ? 'warn' : 'err')
                emitAuto('scan', `${ev.index}/${ev.total} checked: ${ev.row.title} → ${ev.row.status}`, {
                  total: ev.total,
                  completed: ev.index,
                  currentLocation: ev.row.title
                })
              }
            }
          })

          if (sonarKey) {
            const git = gitExecutable()
            const gEnv = gitEnv()
            const check = await gate({
              env: { ...process.env, SONAR_PROJECT_KEY: sonarKey },
              git: async args => execFileSync(git, args, { cwd: info.cwd, encoding: 'utf8', env: gEnv, timeout: 10_000 })
            })
            for (const row of report.rows) row.gate = check
          }

          const resolvedModel = resolveModelConfig(process.env)
          const suggestions = []
          const survivors = report.rows.filter(r => r.status === 'review').slice(0, 10)
          if (suggestTests && resolvedModel.key && resolvedModel.model && survivors.length) {
            pushNote('ai-tests', '5. Generating AI catching tests', `Asking ${resolvedModel.model} to write ready-to-paste unit tests for ${survivors.length} surviving boundary(s).`)
            emitAuto('ai-tests', `Writing AI catching tests for ${survivors.length} missed boundary(s)…`, { total: report.rows.length, completed: report.rows.length })
            for (let i = 0; i < survivors.length; i += 3) {
              const batch = survivors.slice(i, i + 3)
              await Promise.all(batch.map(async row => {
                try {
                  const s = await suggestTestForMutation({ cwd: info.cwd, location: row.title, change: row.change })
                  row.aiSuggestion = s
                  row.advice = `${row.advice}\n\nAI boundary insight: ${s.explanation}\n\nSuggested ${s.language} test:\n${s.testCode}`
                  suggestions.push(s)
                } catch {}
              }))
            }
            pushNote('ai-tests', `Generated ${suggestions.length} catching test(s)`, 'Review and copy any suggested test below into your test suite.', 'ok')
          }

          pushNote('save', '6. Building interactive & standalone reports', 'Writing verified report JSON and self-contained Daybreak.html.', 'ok')
          emitAuto('save', 'Saving verified report & standalone Daybreak.html…', { total: report.rows.length, completed: report.rows.length })
          saveRepositoryRun(runId, report)
          buildStandaloneForRun(rootDir, runsDir, runId)
          emitAuto('done', `Finished checking ${report.rows.length} boundaries in ${repo}.`, {
            status: 'completed',
            total: report.rows.length,
            completed: report.rows.length,
            finishedAt: new Date().toISOString()
          })
          return sendJson(res, 200, { runId, repo, branch, cwd: info.cwd, sonar, report, suggestions, narrative })
        } catch (error) {
          const msg = redact(error.message || 'Autopilot failed', process.env)
          pushNote('error', 'Analysis stopped', msg, 'err')
          emitAuto('error', msg, { status: 'failed' })
          return sendJson(res, error.statusCode || 400, { error: msg })
        }
      }

      if (method === 'POST' && pathname === '/api/repo/suggest-test') {
        const body = await readJsonBody(req)
        const cwd = resolveRepoInput(body.path)
        if (!existsSync(cwd)) return sendJson(res, 404, { error: 'Repository path not found.' })
        const suggestion = await suggestTestForMutation({ cwd, location: body.location, change: body.change })
        return sendJson(res, 200, suggestion)
      }

      if (method === 'GET' && pathname === '/api/lab') {
        return sendJson(res, 200, { items: buildLabCatalog() })
      }

      if (method === 'POST' && pathname === '/api/lab/evaluate') {
        const body = await readJsonBody(req)
        const item = items.find(entry => entry.id === body.id)
        if (!item) return sendJson(res, 404, { error: 'Unknown billing rule ID.' })
        const args = body.args
        if (!Array.isArray(args) || args.length !== item.parameters.length) {
          return sendJson(res, 400, { error: `Expected ${item.parameters.length} numeric argument(s).` })
        }
        const parsed = args.map(Number)
        if (!inDomain(item, parsed)) {
          const bounds = item.parameters.map(p => `${p.name} (${p.min}..${p.max})`).join(', ')
          return sendJson(res, 400, { error: `Arguments must be safe integers within domain: ${bounds}.` })
        }
        const original = runRule(item, 'original', parsed)
        const mutant = runRule(item, 'mutant', parsed)
        return sendJson(res, 200, {
          id: item.id,
          args: parsed,
          original,
          mutant,
          caught: original !== mutant
        })
      }

      if (method === 'GET' && pathname === '/api/runs') {
        return sendJson(res, 200, { runs: listRuns() })
      }

      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        })
        sseClients.add(res)
        res.write(`event: shift\ndata: ${JSON.stringify(currentShiftSnapshot())}\n\n`)
        if (activeAutopilot) res.write(`event: autopilot\ndata: ${JSON.stringify(activeAutopilot)}\n\n`)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (method === 'POST' && pathname === '/api/shifts/start') {
        const body = await readJsonBody(req)
        const snapshot = startShift({
          mode: body.mode || 'rehearsal',
          shiftId: body.shiftId,
          reset: Boolean(body.reset),
          limit: body.limit
        })
        return sendJson(res, 202, snapshot)
      }

      if (method === 'POST' && pathname === '/api/shifts/stop') {
        if (!activeShift || activeShift.status !== 'running' || !activeShift.child) {
          return sendJson(res, 200, { status: 'idle' })
        }
        activeShift.status = 'stopping'
        activeShift.child.kill('SIGTERM')
        broadcast('shift', currentShiftSnapshot())
        return sendJson(res, 200, currentShiftSnapshot())
      }

      if (method === 'POST' && pathname === '/api/repo/discover') {
        const body = await readJsonBody(req)
        const info = inspectRepo(body.path, body.source, body.limit)
        return sendJson(res, 200, info)
      }

      if (method === 'POST' && pathname === '/api/repo/scan') {
        if (activeRepoScan?.status === 'running') {
          return sendJson(res, 409, { error: 'A repository scan is already in progress.' })
        }
        const body = await readJsonBody(req)
        const info = inspectRepo(body.path, body.source, body.limit)
        if (!info.isClean) {
          return sendJson(res, 400, { error: 'Tracked files have uncommitted changes. Commit or stash them before running a mutation scan.' })
        }
        if (!info.comparisons.length) {
          return sendJson(res, 400, { error: 'No eligible comparisons (<, <=, >, >=) found in tracked JavaScript, TypeScript, or Python files.' })
        }
        const runId = body.runId && VALID_ID.test(body.runId) ? body.runId : `repo-${new Date().toISOString().slice(11, 19).replaceAll(':', '')}`
        activeRepoScan = { status: 'running', cwd: info.cwd, runId, startedAt: new Date().toISOString() }
        broadcast('repo', activeRepoScan)
        try {
          const repoName = (process.env.TARGET_REPO_PATH && resolveRepoInput(process.env.TARGET_REPO_PATH) === info.cwd && process.env.TARGET_REPO)
            ? process.env.TARGET_REPO
            : (info.cwd.split(/[\\/]/).at(-1) || 'Local repository')
          const report = await runRepository({
            cwd: info.cwd,
            env: {
              ...process.env,
              DAYBREAK_SOURCE: info.source,
              DAYBREAK_LIMIT: String(info.limit),
              GITHUB_REPOSITORY: repoName
            }
          })
          if (process.env.SONAR_PROJECT_KEY?.trim()) {
            const git = gitExecutable()
            const gEnv = gitEnv()
            const check = await gate({
              env: process.env,
              git: async args => execFileSync(git, args, { cwd: info.cwd, encoding: 'utf8', env: gEnv, timeout: 10_000 })
            })
            for (const row of report.rows) row.gate = check
          }
          saveRepositoryRun(runId, report)
          activeRepoScan = { status: 'completed', cwd: info.cwd, runId, finishedAt: new Date().toISOString() }
          broadcast('repo', activeRepoScan)
          return sendJson(res, 200, { runId, report })
        } catch (error) {
          activeRepoScan = { status: 'failed', cwd: info.cwd, runId, error: error.message, finishedAt: new Date().toISOString() }
          broadcast('repo', activeRepoScan)
          return sendJson(res, 400, { error: error.message })
        }
      }

      if (method === 'POST' && pathname === '/api/repo/sandbox-demo') {
        if (activeRepoScan?.status === 'running') {
          return sendJson(res, 409, { error: 'A repository scan is already in progress.' })
        }
        const tempRoot = mkdtempSync(join(tmpdir(), 'daybreak-ui-sandbox-'))
        const runId = 'sandbox-repo-demo'
        activeRepoScan = { status: 'running', cwd: tempRoot, runId, startedAt: new Date().toISOString() }
        broadcast('repo', activeRepoScan)
        try {
          runSandboxRepo(tempRoot)
          const report = await runRepository({
            cwd: tempRoot,
            env: {
              ...process.env,
              DAYBREAK_SOURCE: 'src',
              DAYBREAK_LIMIT: '5',
              GITHUB_REPOSITORY: 'daybreak/sandbox-billing-demo'
            }
          })
          saveRepositoryRun(runId, report)
          activeRepoScan = { status: 'completed', cwd: tempRoot, runId, finishedAt: new Date().toISOString() }
          broadcast('repo', activeRepoScan)
          return sendJson(res, 200, { runId, report })
        } catch (error) {
          activeRepoScan = { status: 'failed', cwd: tempRoot, runId, error: error.message, finishedAt: new Date().toISOString() }
          broadcast('repo', activeRepoScan)
          return sendJson(res, 500, { error: error.message })
        } finally {
          rmSync(tempRoot, { recursive: true, force: true })
        }
      }

      const runMatch = /^\/api\/runs\/([^/]+)(?:\/(audit|share|download))?$/.exec(pathname)
      if (runMatch) {
        const [, id, action] = runMatch
        if (!action && method === 'GET') {
          const entry = assembleRunState(rootDir, runsDir, id)
          if (!entry) return sendJson(res, 404, { error: 'Run not found' })
          const { state, dir } = entry
          const light = {
            ...state,
            voice: state.voice ? { started: state.voice.started, text: state.voice.text, hasAudio: Boolean(state.voice.audio) } : undefined
          }
          return sendJson(res, 200, {
            summary: summarizeRun(id, dir, state),
            audit: auditRun(rootDir, runsDir, id),
            shift: light
          })
        }
        if (action === 'audit' && method === 'POST') {
          const report = auditRun(rootDir, runsDir, id)
          if (!report) return sendJson(res, 404, { error: 'Run not found' })
          return sendJson(res, 200, report)
        }
        if (action === 'share' && method === 'POST') {
          const built = buildStandaloneForRun(rootDir, runsDir, id)
          if (!built) return sendJson(res, 404, { error: 'Run not found' })
          return sendJson(res, 200, {
            id,
            saved: Boolean(built.path),
            path: built.path,
            downloadUrl: `/api/runs/${encodeURIComponent(id)}/download`
          })
        }
        if (action === 'download' && method === 'GET') {
          const built = buildStandaloneForRun(rootDir, runsDir, id)
          if (!built) return sendJson(res, 404, { error: 'Run not found' })
          const filename = `Daybreak-${id.replace(/[^a-z0-9_-]/gi, '') || 'report'}.html`
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
          })
          return res.end(built.html)
        }
      }

      // ------------------------------------------------ Static & Report routes
      if (method === 'GET') {
        if (pathname === '/' || pathname === '/studio' || pathname === '/studio.html') {
          return serveFile(res, webDir, 'studio.html')
        }
        if (['/studio.css', '/studio.js', '/favicon.ico', '/favicon.svg', '/apple-touch-icon.png'].includes(pathname)) {
          return serveFile(res, webDir, pathname.slice(1))
        }

        if (pathname === '/setup') {
          res.writeHead(302, { Location: '/setup/' })
          return res.end()
        }
        if (pathname === '/setup/version.mjs') {
          const git = readGitInfo(rootDir)
          const rev = /^[a-f0-9]{40}$/i.test(git.revision) ? git.revision : '0'.repeat(40)
          return sendText(res, 200, `export const revision = ${JSON.stringify(rev)};\n`, 'text/javascript; charset=utf-8')
        }
        if (pathname === '/setup/' || pathname === '/setup/index.html') {
          return serveFile(res, webDir, 'setup/index.html')
        }
        if (pathname.startsWith('/setup/')) {
          return serveFile(res, webDir, pathname.slice(1))
        }

        if (pathname === '/demo-report' || pathname === '/report') {
          res.writeHead(302, { Location: `${pathname}/` })
          return res.end()
        }
        if (pathname.startsWith('/demo-report/')) {
          const asset = pathname.slice('/demo-report/'.length) || 'index.html'
          if (asset === 'data.js') {
            const demo = buildDemoState(rootDir) || {}
            return sendText(res, 200, 'window.SHIFT = ' + JSON.stringify(demo).replaceAll('<', '\\u003c') + ';\n', 'text/javascript; charset=utf-8')
          }
          if (['index.html', 'style.css', 'queue.js', 'alerts.js', 'voice.js', 'report.js'].includes(asset)) {
            return serveFile(res, webDir, asset)
          }
        }
        if (pathname.startsWith('/report/')) {
          const asset = pathname.slice('/report/'.length) || 'index.html'
          if (asset === 'data.js') {
            return sendText(res, 200, 'window.SHIFT = {};\n', 'text/javascript; charset=utf-8')
          }
          if (['index.html', 'style.css', 'queue.js', 'alerts.js', 'voice.js', 'report.js'].includes(asset)) {
            return serveFile(res, webDir, asset)
          }
        }

        const runReportPrefix = /^\/runs\/([^/]+)\/report(?:\/(.*))?$/.exec(pathname)
        if (runReportPrefix) {
          const [, id, rest = ''] = runReportPrefix
          if (pathname === `/runs/${id}/report`) {
            res.writeHead(302, { Location: `/runs/${id}/report/` })
            return res.end()
          }
          const asset = rest || 'index.html'
          if (asset === 'data.js') {
            const assembled = assembleRunState(rootDir, runsDir, id)
            if (!assembled) return sendJson(res, 404, { error: 'Run not found' })
            return sendText(res, 200, 'window.SHIFT = ' + JSON.stringify(assembled.state).replaceAll('<', '\\u003c') + ';\n', 'text/javascript; charset=utf-8')
          }
          if (['index.html', 'style.css', 'queue.js', 'alerts.js', 'voice.js', 'report.js'].includes(asset)) {
            return serveFile(res, webDir, asset)
          }
        }
      }

      sendJson(res, 404, { error: 'Route not found' })
    } catch (error) {
      const status = error.statusCode || 500
      sendJson(res, status, { error: error.message || 'Internal server error' })
    }
  })

  function close() {
    if (activeShift?.child) {
      try { activeShift.child.kill('SIGTERM') } catch {}
    }
    for (const client of sseClients) {
      try { client.end() } catch {}
    }
    sseClients.clear()
    return new Promise((resolveClose, rejectClose) => {
      server.close(err => err ? rejectClose(err) : resolveClose())
    })
  }

  return {
    server,
    close,
    start() {
      const listenOnce = targetPort => new Promise((resolveStart, rejectStart) => {
        const onError = err => {
          server.off('listening', onListening)
          rejectStart(err)
        }
        const onListening = () => {
          server.off('error', onError)
          const addr = server.address()
          const actualPort = typeof addr === 'object' && addr ? addr.port : targetPort
          resolveStart({ host, port: actualPort, url: `http://${host}:${actualPort}/` })
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(targetPort, host)
      })

      return (async () => {
        if (explicitPort) return listenOnce(port)
        for (let offset = 0; offset <= 10; offset++) {
          try {
            return await listenOnce(port + offset)
          } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error
          }
        }
        return listenOnce(0)
      })()
    }
  }
}

function openBrowserUrl(url) {
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {})
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}

if (import.meta.main) {
  const noOpen = process.argv.includes('--no-open') || process.env.DAYBREAK_NO_OPEN === '1'
  const app = createUiServer()
  const { url } = await app.start()
  console.log(`Daybreak Studio running at ${url}`)
  console.log('Press Ctrl+C to stop.')
  if (!noOpen) openBrowserUrl(url)
  const shutdown = async () => {
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
