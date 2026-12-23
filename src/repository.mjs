// Run only in a disposable or clean checkout of a trusted project. Its tests execute locally.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { gitEnv, gitExecutable } from './git.mjs'

const git = (cwd, ...args) => execFileSync(gitExecutable(), args, {
  cwd, encoding: 'utf8', env: gitEnv(), timeout: 15_000, maxBuffer: 16_000_000, stdio: ['ignore', 'pipe', 'ignore']
})
const now = () => new Date().toISOString()
const swaps = new Map([['<', '<='], ['<=', '<'], ['>', '>='], ['>=', '>']])
const excluded = /(^|\/)(?:\.[^/]+|node_modules|vendor|coverage|dist|build|out|__pycache__|__tests__|__fixtures__|__mocks__|venv|\.venv|env|tests?|specs?|fixtures?|e2e)(\/|$)/i

function isJsTs(file) {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) &&
    !/(?:^|[./_-])(?:spec|test|tests|min|generated|d)\.[^.]+$/i.test(file)
}

function isPython(file) {
  return /\.py$/i.test(file) &&
    !/(?:^|\/)(?:__init__|conftest|setup)\.py$/i.test(file) &&
    !/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i.test(file)
}

function eligible(file, prefix) {
  return file.startsWith(prefix) && !excluded.test(file) && (isJsTs(file) || isPython(file))
}

function comparisons(file, text, limit) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  if (tree.parseDiagnostics.length) return []
  const matches = []
  function visit(node) {
    if (matches.length >= limit) return
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.getText(tree)
      if (swaps.has(op)) {
        const offset = node.operatorToken.getStart(tree)
        const { line, character } = tree.getLineAndCharacterOfPosition(offset)
        matches.push({ file, offset, op, swapped: swaps.get(op), location: file + ':' + (line + 1) + ':' + (character + 1) })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return matches
}

const PY_DISCOVER_SCRIPT = `
import ast, io, json, sys, tokenize
SWAPS = {"<": "<=", "<=": "<", ">": ">=", ">=": ">"}
payload = json.load(sys.stdin)
out = []
for entry in payload:
    text = entry["text"]
    file = entry["file"]
    limit = entry["limit"]
    if len(out) >= limit:
        break
    try:
        tree = ast.parse(text)
    except SyntaxError:
        continue
    spans = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Compare):
            prev = node.left
            for op, comp in zip(node.ops, node.comparators):
                if isinstance(op, (ast.Lt, ast.LtE, ast.Gt, ast.GtE)):
                    spans.append(((prev.end_lineno, prev.end_col_offset), (comp.lineno, comp.col_offset)))
                prev = comp
    if not spans:
        continue
    lines = text.splitlines(keepends=True)
    line_offsets = [0]
    for ln in lines:
        line_offsets.append(line_offsets[-1] + len(ln))
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
    except tokenize.TokenError:
        continue
    for tok in tokens:
        if len(out) >= limit:
            break
        if tok.type == tokenize.OP and tok.string in SWAPS:
            if any(start <= tok.start and tok.end <= end for start, end in spans):
                line, col = tok.start
                offset = line_offsets[line - 1] + col
                if text[offset:offset + len(tok.string)] == tok.string:
                    out.append({
                        "file": file,
                        "offset": offset,
                        "op": tok.string,
                        "swapped": SWAPS[tok.string],
                        "location": f"{file}:{line}:{col + 1}",
                    })
print(json.dumps(out))
`

let cachedPython
function pythonExecutable() {
  if (cachedPython !== undefined) return cachedPython
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 })
      cachedPython = cmd
      return cachedPython
    } catch {}
  }
  cachedPython = null
  return null
}

function pythonComparisons(pyEntries, limit) {
  if (!pyEntries.length || limit <= 0) return []
  const py = pythonExecutable()
  if (!py) return []
  const payload = pyEntries.map(({ file, text }) => ({ file, text, limit }))
  try {
    const raw = execFileSync(py, ['-c', PY_DISCOVER_SCRIPT], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 16_000_000,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    const byFile = new Map(pyEntries.map(e => [e.file, e.text]))
    return JSON.parse(raw).slice(0, limit).map(match => ({ ...match, text: byFile.get(match.file) }))
  } catch {
    return []
  }
}

function sourcePrefix(source) {
  if (!source || source === '.') return ''
  const parts = source.split('/')
  if (parts.at(-1) === '') parts.pop()
  if (!parts.length || parts.some(p => !p || p === '..' || p === '.')) throw Error('Use a repository-relative source folder')
  return parts.join('/') + '/'
}

export function discover(cwd, limit, source) {
  cwd = realpathSync.native(cwd)
  const prefix = sourcePrefix(source)
  const preferPython = !source && detectTestRunner(cwd) === 'pytest'
  const cases = []
  const jsEntries = []
  const pyEntries = []
  for (const file of git(cwd, 'ls-files', '-z').split('\0')) {
    if (!eligible(file, prefix)) continue
    const path = join(cwd, file)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_000_000 || realpathSync.native(path) !== path) continue
    const text = readFileSync(path, 'utf8')
    if (text.includes('\uFFFD')) continue
    if (isPython(file)) {
      pyEntries.push({ file, text })
    } else if (preferPython) {
      jsEntries.push({ file, text })
    } else {
      for (const match of comparisons(file, text, limit - cases.length)) cases.push({ ...match, text })
      if (cases.length === limit) break
    }
  }
  if (preferPython && pyEntries.length) {
    for (const match of pythonComparisons(pyEntries, limit - cases.length)) {
      cases.push(match)
      if (cases.length === limit) break
    }
    for (const { file, text } of jsEntries) {
      if (cases.length >= limit) break
      for (const match of comparisons(file, text, limit - cases.length)) cases.push({ ...match, text })
    }
  } else if (cases.length < limit && pyEntries.length) {
    for (const match of pythonComparisons(pyEntries, limit - cases.length)) {
      cases.push(match)
      if (cases.length === limit) break
    }
  }
  return cases
}

function checkClean(cwd) {
  if (git(cwd, 'status', '--porcelain', '--untracked-files=no').trim()) {
    throw Error('Tracked files changed. Run in a fresh, disposable Git checkout.')
  }
}

export function repoPython(cwd) {
  const venvPy = process.platform === 'win32'
    ? join(cwd, '.venv', 'Scripts', 'python.exe')
    : join(cwd, '.venv', 'bin', 'python')
  if (existsSync(venvPy)) return venvPy
  return pythonExecutable()
}

function detectTestRunner(cwd) {
  const pkgPath = join(cwd, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const testScript = String(pkg?.scripts?.test || '')
      if (/\bpytest\b/.test(testScript)) return 'pytest'
      if (testScript) return 'npm'
    } catch {}
  }
  const hasPy = existsSync(join(cwd, 'pyproject.toml')) ||
    existsSync(join(cwd, 'pytest.ini')) ||
    existsSync(join(cwd, 'tests'))
  if (hasPy && repoPython(cwd)) return 'pytest'
  return 'npm'
}

// Spawn the project test command and stop its whole process group on timeout.
export function runTests(cwd, timeoutMs = 60_000, runnerKind = 'npm') {
  return new Promise(resolveResult => {
    let cmd, args, env
    const venvBin = join(cwd, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin')
    const venvPrefix = existsSync(venvBin) ? venvBin + delimiter : ''
    if (runnerKind === 'pytest') {
      const py = repoPython(cwd)
      if (!py) return resolveResult('error')
      cmd = py
      args = ['-m', 'pytest', '-q']
      env = { ...process.env, PATH: venvPrefix + (process.env.PATH || ''), PYTHONDONTWRITEBYTECODE: '1', CI: 'true' }
    } else {
      const bin = dirname(process.execPath)
      const npmCli = process.platform === 'win32' && join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      ;[cmd, args] = npmCli && existsSync(npmCli) ? [process.execPath, [npmCli, 'test']] : [join(bin, 'npm'), ['test']]
      const envPath = venvPrefix + (process.platform === 'win32' ? bin + delimiter + (process.env.PATH || '') : bin + ':/usr/bin:/bin')
      env = { ...process.env, PATH: envPath, CI: 'true' }
    }
    const child = spawn(cmd, args, {
      cwd, detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore', shell: false, env
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      if (!child.pid) return
      if (process.platform === 'win32') {
        try {
          execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
        } catch { child.kill('SIGKILL') }
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }, timeoutMs)
    child.once('error', () => { clearTimeout(timer); resolveResult('error') })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (timedOut || signal || code == null || code >= 126) resolveResult('error')
      else if (runnerKind === 'pytest') resolveResult(code === 0 ? 'pass' : code === 1 ? 'fail' : 'error')
      else resolveResult(code === 0 ? 'pass' : 'fail')
    })
  })
}

async function probe(cwd, change, run) {
  const { file, text, offset, op, swapped } = change
  const path = join(cwd, file)
  checkClean(cwd)
  if (realpathSync.native(path) !== path || readFileSync(path, 'utf8') !== text) throw Error('Source changed before mutation')
  const modified = text.slice(0, offset) + swapped + text.slice(offset + op.length)
  try {
    writeFileSync(path, modified)
    const outcome = await run(cwd)
    return readFileSync(path, 'utf8') === modified ? outcome : 'error'
  } finally {
    writeFileSync(path, text)
  }
}

function notesFor(runnerKind) {
  const cmdLabel = runnerKind === 'pytest' ? 'pytest' : 'npm test'
  return {
    review: [`${cmdLabel} exited successfully with both versions.`, 'The simulated change survived.', 'Inspect the equality boundary and verify the test command exercises this file.'],
    caught: [`${cmdLabel} passed on the original and failed on the simulated change.`, 'The command detected a difference. Compilation or a flaky test can also cause failure.', 'Reproduce before treating this as an assertion failure.'],
    error: ['The modified test run did not produce a usable result.', 'No conclusion about coverage.', 'Check the timeout, test process and build steps.']
  }
}

export async function runRepository({ cwd = process.cwd(), env = process.env, run, onProgress = () => {} } = {}) {
  cwd = realpathSync.native(cwd)
  const limit = Number(env.DAYBREAK_LIMIT ?? 5)
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error('DAYBREAK_LIMIT must be an integer from 1 to 20')
  if (relative(cwd, realpathSync.native(git(cwd, 'rev-parse', '--show-toplevel').trim()))) throw Error('Run from the Git repository root')
  checkClean(cwd)
  const revision = git(cwd, 'rev-parse', 'HEAD').trim()
  const cases = discover(cwd, limit, env.DAYBREAK_SOURCE)
  if (!cases.length) throw Error('No eligible comparisons in tracked JavaScript, TypeScript, or Python source')
  const runnerKind = detectTestRunner(cwd)
  const execRun = run ?? (dir => runTests(dir, 60_000, runnerKind))
  const notes = notesFor(runnerKind)
  const started = now()
  const events = [{ time: started, label: 'Shift opened' }]
  const rows = []
  onProgress({ phase: 'baseline', runner: runnerKind, total: cases.length })
  if (await execRun(cwd) !== 'pass') throw Error(`Baseline ${runnerKind === 'pytest' ? 'pytest' : 'npm test'} failed or timed out. Check it before mutating source.`)
  events.push({ time: now(), label: `Baseline ${runnerKind === 'pytest' ? 'pytest' : 'npm test'} passed` })
  onProgress({ phase: 'baseline-passed', runner: runnerKind, total: cases.length })
  for (const change of cases) {
    const id = 'comparison-' + (rows.length + 1)
    events.push({ time: now(), label: id + ' / start' })
    onProgress({ phase: 'checking', index: rows.length + 1, total: cases.length, location: change.location, op: change.op, swapped: change.swapped })
    const result = await probe(cwd, change, execRun)
    const status = { pass: 'review', fail: 'caught' }[result] ?? 'error'
    const [proof, brief, advice] = notes[status]
    const time = now()
    const row = {
      id, title: change.location, change: change.op + ' to ' + change.swapped,
      status, proof, brief, advice, candidate: null, gate: { status: 'UNKNOWN', reason: 'No gate queried' }, time
    }
    rows.push(row)
    events.push({ time, label: id + ' / ' + status })
    onProgress({ phase: 'checked', index: rows.length, total: cases.length, row })
  }
  checkClean(cwd)
  const updated = now()
  events.push({ time: updated, label: 'Shift closed' })
  return {
    mode: 'repository', repository: env.GITHUB_REPOSITORY || 'Local repository', revision,
    runner: runnerKind, started, updated, finished: true, total: cases.length, rows, events
  }
}

export async function main() {
  const output = process.env.DAYBREAK_OUTPUT
  if (!output || !isAbsolute(output) || existsSync(output)) throw Error('Set DAYBREAK_OUTPUT to a new absolute JSON path')
  const report = await runRepository()
  writeFileSync(resolve(output), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 })
  console.log('Daybreak checked %d comparisons. Review the report for failures and survivors.', report.total)
}

if (import.meta.main) await main()
