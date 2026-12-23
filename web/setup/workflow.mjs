// Return only values that are safe as workflow literals or GitHub path segments.
export function project(input) {
  const match = /^(?:https:\/\/github\.com\/)?([a-z0-9-]{1,39})\/([a-z0-9._-]{1,100})\/?$/i.exec(input.trim())
  const name = match?.[2].replace(/\.git$/i, '')
  if (!name || name === '.' || name === '..') throw Error('Enter a GitHub repository URL or owner/repository.')
  return match[1] + '/' + name
}

export function sonarKey(input) {
  if (!input.trim()) return ''
  const url = URL.parse(input.trim())
  const id = url?.searchParams.get('id')
  if (url?.origin !== 'https://sonarcloud.io' || !id || !/^[a-z0-9._:-]{1,400}$/i.test(id)) {
    throw Error('Use a sonarcloud.io project dashboard link containing ?id= or leave this field empty.')
  }
  return id
}

function buildStandaloneWorkflow({ source, limit, sonar, nightly, stack }) {
  const schedule = nightly ? "\n  schedule:\n    - cron: '17 1 * * *'" : ''
  const sonarId = sonarKey(sonar)
  const installNode = stack === 'node' || stack === 'hybrid'
    ? `      - name: Install Node dependencies (if package-lock.json exists)
        run: if [ -f package-lock.json ]; then npm ci --ignore-scripts; fi\n`
    : ''
  const setupPython = stack === 'python' || stack === 'hybrid'
    ? `      - uses: actions/setup-python@v7
        with:
          python-version: '3.11'
      - name: Install Python test dependencies
        run: |
          python -m pip install --upgrade pip pytest
          if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
          if [ -f api/requirements.txt ]; then pip install -r api/requirements.txt; fi\n`
    : ''

  return `name: Daybreak
on:
  workflow_dispatch: {}${schedule}
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
${installNode}${setupPython}      - name: Run self-contained Daybreak boundary check
        env:
          DAYBREAK_LIMIT: '${limit}'
          DAYBREAK_SOURCE: '${source}'
          SONAR_PROJECT_KEY: '${sonarId}'
        run: |
          cat << 'EOF' > "\${{ runner.temp }}/daybreak-ci.mjs"
          import { execFileSync, spawnSync } from 'node:child_process'
          import { existsSync, readFileSync, writeFileSync } from 'node:fs'
          const limit = Number(process.env.DAYBREAK_LIMIT || 5)
          const src = (process.env.DAYBREAK_SOURCE || '').replace(/\\/+$/, '')
          const prefix = src && src !== '.' ? src + '/' : ''
          const excluded = /(^|\\/)(\\.[^/]+|node_modules|vendor|coverage|dist|build|out|__pycache__|\\.venv|venv|tests?|specs?)(\\/|$)/i
          const swaps = { '<': '<=', '<=': '<', '>': '>=', '>=': '>' }
          const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\\0').filter(Boolean)
          const cases = []
          const pyScript = "import ast,io,json,sys,tokenize\\nSWAPS={'<':'<=','<=':'<','>':'>=','>=':'>'}\\np=json.load(sys.stdin);out=[]\\nfor e in p:\\n t,f,lim=e['text'],e['file'],e['limit']\\n if len(out)>=lim:break\\n try:tr=ast.parse(t)\\n except:continue\\n sp=[]\\n for n in ast.walk(tr):\\n  if isinstance(n,ast.Compare):\\n   pr=n.left\\n   for o,c in zip(n.ops,n.comparators):\\n    if isinstance(o,(ast.Lt,ast.LtE,ast.Gt,ast.GtE)):sp.append(((pr.end_lineno,pr.end_col_offset),(c.lineno,c.col_offset)))\\n    pr=c\\n if not sp:continue\\n ls=t.splitlines(keepends=True);offs=[0]\\n for l in ls:offs.append(offs[-1]+len(l))\\n for tok in tokenize.generate_tokens(io.StringIO(t).readline):\\n  if len(out)>=lim:break\\n  if tok.type==tokenize.OP and tok.string in SWAPS and any(a<=tok.start and tok.end<=b for a,b in sp):\\n   ln,cl=tok.start;off=offs[ln-1]+cl\\n   out.append({'file':f,'offset':off,'op':tok.string,'swapped':SWAPS[tok.string],'location':f'{f}:{ln}:{cl+1}'})\\nprint(json.dumps(out))"
          const pyFiles = []
          for (const file of files) {
            if (!file.startsWith(prefix) || excluded.test(file)) continue
            if (/\\.py$/i.test(file) && !/(?:^|\\/)(?:__init__|conftest|setup|test_[^/]+|[^/]+_test)\\.py$/i.test(file)) {
              pyFiles.push({ file, text: readFileSync(file, 'utf8') })
            } else if (/\\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) && !/(?:^|[./_-])(?:spec|test|tests|min|generated|d)\\.[^.]+$/i.test(file)) {
              const text = readFileSync(file, 'utf8')
              let line = 1, col = 1, i = 0
              while (i < text.length && cases.length < limit) {
                const c = text[i], n = text[i + 1]
                if (c === '\\n') { line++; col = 1; i++; continue }
                if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\\n') i++; continue }
                if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] === '\\n') line++; i++; } i += 2; continue }
                if (c === "'" || c === '"' || c === '\`') { const q = c; i++; while (i < text.length && text[i] !== q) { if (text[i] === '\\\\') i++; if (text[i] === '\\n') line++; i++; } i++; continue }
                const op2 = text.slice(i, i + 2)
                if ((op2 === '<=' || op2 === '>=') && text[i - 1] !== '=' && text[i + 2] !== '=') {
                  cases.push({ file, offset: i, op: op2, swapped: swaps[op2], location: \`\${file}:\${line}:\${col}\`, text })
                  i += 2; col += 2; continue
                }
                if ((c === '<' || c === '>') && n !== '=' && n !== c && text[i - 1] !== c && text[i - 1] !== '=') {
                  cases.push({ file, offset: i, op: c, swapped: swaps[c], location: \`\${file}:\${line}:\${col}\`, text })
                }
                i++; col++
              }
            }
            if (cases.length >= limit) break
          }
          if (cases.length < limit && pyFiles.length) {
            const found = JSON.parse(execFileSync('python3', ['-c', pyScript], { input: JSON.stringify(pyFiles.map(x => ({ ...x, limit: limit - cases.length }))), encoding: 'utf8' }))
            const byFile = new Map(pyFiles.map(x => [x.file, x.text]))
            for (const m of found) cases.push({ ...m, text: byFile.get(m.file) })
          }
          if (!cases.length) { console.log('No eligible comparisons found.'); process.exit(0) }
          const pkg = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null
          const usePy = !pkg?.scripts?.test || /\\bpytest\\b/.test(pkg.scripts.test)
          const runCmd = () => usePy
            ? spawnSync('python', ['-m', 'pytest', '-q'], { stdio: 'ignore', timeout: 60000 })
            : spawnSync('npm', ['test'], { stdio: 'ignore', timeout: 60000 })
          const base = runCmd()
          if (base.status !== 0) throw new Error('Baseline tests failed before mutation')
          const rows = []
          for (const ch of cases.slice(0, limit)) {
            const mod = ch.text.slice(0, ch.offset) + ch.swapped + ch.text.slice(ch.offset + ch.op.length)
            let status = 'error'
            try {
              writeFileSync(ch.file, mod)
              const res = runCmd()
              status = res.status === 0 ? 'review' : res.status === 1 || (!usePy && res.status > 0) ? 'caught' : 'error'
            } finally { writeFileSync(ch.file, ch.text) }
            rows.push({ location: ch.location, change: ch.op + ' -> ' + ch.swapped, status })
          }
          const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
          const html = \`<!doctype html><html><head><meta charset="utf-8"><title>Daybreak CI Report</title><style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;background:#f8f3e8;color:#211e19}table{width:100%;border-collapse:collapse;background:#fffaf1}th,td{padding:.6rem;border:1px solid #c9beaa;text-align:left}.review{color:#b83b11;font-weight:700}.caught{color:#234b41;font-weight:700}</style></head><body><h1>Daybreak Mutation Report</h1><p>Checked \${rows.length} comparison(s). <b>review</b> = bug survived tests; <b>caught</b> = tests failed as expected.</p><table><thead><tr><th>Location</th><th>Mutation</th><th>Status</th></tr></thead><tbody>\${rows.map(r=>\`<tr><td>\${esc(r.location)}</td><td><code>\${esc(r.change)}</code></td><td class="\${esc(r.status)}">\${esc(r.status)}</td></tr>\`).join('')}</tbody></table></body></html>\`
          writeFileSync(process.env.RUNNER_TEMP + '/Daybreak.html', html)
          console.log(JSON.stringify(rows, null, 2))
          EOF
          node "\${{ runner.temp }}/daybreak-ci.mjs"
      - uses: actions/upload-artifact@v7
        with:
          name: Daybreak
          path: \${{ runner.temp }}/Daybreak.html
          if-no-files-found: error
          retention-days: 7
`
}

export function buildWorkflow({
  revision,
  source = '',
  limit = 5,
  sonar = '',
  nightly = false,
  daybreakRepo = 'Prince2347X/daybreak',
  daybreakRef = '',
  privateDaybreak = false,
  stack = 'node',
  standaloneWorkflow = false
}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error('Choose 1 to 20 cases.')
  if (source && (source.length > 160 || !source.split('/').every(part => /^[a-z0-9_-]+$/i.test(part)))) {
    throw Error('Use a subfolder inside the repo like src or app, or leave it empty for the project root.')
  }
  if (!['node', 'python', 'hybrid'].includes(stack)) throw Error('Select node, python, or hybrid stack.')

  if (standaloneWorkflow) {
    return buildStandaloneWorkflow({ source, limit, sonar, nightly, stack })
  }

  const ref = (daybreakRef || revision || '').trim()
  if (!/^(?:[a-f0-9]{40}|[a-z0-9._/-]{1,100})$/i.test(ref) || ref.includes('..')) {
    throw Error('Daybreak version unavailable. Reload this page.')
  }
  const daybreakSlug = project(daybreakRepo)

  const schedule = nightly ? "\n  schedule:\n    - cron: '17 1 * * *'" : ''
  const tokenLine = privateDaybreak ? '\n          token: ${{ secrets.DAYBREAK_TOKEN }}' : ''
  const installNode = stack === 'node' || stack === 'hybrid'
    ? `      - name: Install project Node dependencies (if package-lock.json exists)
        working-directory: project
        run: if [ -f package-lock.json ]; then npm ci --ignore-scripts; fi\n`
    : ''
  const setupPython = stack === 'python' || stack === 'hybrid'
    ? `      - uses: actions/setup-python@v7
        with:
          python-version: '3.11'
      - name: Install Python test dependencies
        working-directory: project
        run: |
          python -m pip install --upgrade pip pytest
          if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
          if [ -f api/requirements.txt ]; then pip install -r api/requirements.txt; fi\n`
    : ''

  return `name: Daybreak
on:
  workflow_dispatch: {}${schedule}
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
        with:
          path: project
          persist-credentials: false
      - uses: actions/checkout@v7
        with:
          repository: ${daybreakSlug}
          ref: ${ref}
          path: daybreak
          persist-credentials: false${tokenLine}
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci --ignore-scripts
        working-directory: daybreak
${installNode}${setupPython}      - name: Check boundary mutations
        working-directory: project
        env:
          DAYBREAK_LIMIT: '${limit}'
          DAYBREAK_SOURCE: '${source}'
          DAYBREAK_OUTPUT: \${{ runner.temp }}/daybreak.json
        run: node ../daybreak/src/repository.mjs
      - name: Build the morning report
        working-directory: project
        env:
          SONAR_PROJECT_KEY: '${sonarKey(sonar)}'
        run: node ../daybreak/src/render-repository.mjs
      - uses: actions/upload-artifact@v7
        with:
          name: Daybreak
          path: \${{ runner.temp }}/Daybreak.html
          if-no-files-found: error
          retention-days: 7
`
}
