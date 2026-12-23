[![Daybreak. Overnight mutation testing with Tirion and Omega. A sunrise over forested hills.](docs/images/daybreak.png)](https://github.com/dayitva-codes/Daybreak-)

<p align="center">
  <a href="https://github.com/dayitva-codes/Daybreak-/actions/workflows/checks.yml"><img alt="Daybreak checks" src="https://github.com/dayitva-codes/Daybreak-/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  <img alt="Node.js >= 24" src="https://img.shields.io/badge/node-%3E%3D24-234b41">
  <img alt="License: ISC" src="https://img.shields.io/badge/license-ISC-b83b11">
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick Start</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#features"><strong>Features</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#daybreak-studio-interactive-ui"><strong>Daybreak Studio</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-reference"><strong>CLI Reference</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="docs/daybreak-walkthrough.mp4"><strong>Walkthrough Video</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="runs/evidence/night-shift.jsonl"><strong>Night Shift Log</strong></a>
</p>

# Daybreak

**Which bugs can your green test suite miss?**  
Daybreak is an automated **mutation testing crew, crash-safe workflow engine, and interactive web studio** for SaaS billing logic and real-world JavaScript, TypeScript, and Python repositories.

Instead of trusting passing tests at face value, Daybreak flips one boundary operator or rule at a time, checks whether your existing suite notices, asks an AI coding agent (**Gemini**, **OpenAI-compatible**, or **Tirion**) for a missing regression input when a mutant survives, mathematically verifies the proof **three times** inside a deterministic allow-listed interpreter, checks an independent **SonarQube Cloud** quality gate, and delivers a tamper-evident **Morning Handover Report**.

---

## Why Daybreak?

Suppose a trial rule ends access after 14 days. Baseline tests for days `1` and `15` pass on both sides of a one-character off-by-one bug:

```diff
- elapsedDays < 14
+ elapsedDays <= 14
```

Daybreak deliberately simulates changes like this and checks whether your tests catch them. When a mutant survives, Daybreak pinpoints the exact untested boundary (`elapsedDays = 14`, expecting `false`), verifies that the original and mutant disagree three times in a row, and queues the proven test for human review. **Nothing is ever auto-merged.**

[![The Daybreak report with 18 proposals, nine existing catches and one incomplete case](docs/images/report.png)](docs/images/report.png)

---

## Architecture

```mermaid
flowchart LR
    A["Baseline Probe<br/>(src/lab.mjs / repo tests)"] -->|Killed by existing tests| G["Status: Caught"]
    A -->|Mutant Survived| B["AI Proposer / Scout<br/>(Gemini / OpenAI / Tirion)"]
    B -->|Numeric boundary vector| C["3x Deterministic Verifier<br/>(Allow-listed AST interpreter)"]
    B -->|Rate limit / timeout fallback| F["Boundary Witness Search"]
    F --> C
    C -->|Verified kill| H["Status: Protected<br/>(Queued for human review)"]
    C -->|Unproven| I["Status: Review"]
    G & H & I --> D["Independent SonarCloud Gate<br/>+ SHA-256 Event Chain"]
    D --> E["Daybreak Studio / Morning Report<br/>/ Standalone Daybreak.html"]
```

---

## Features

### 1. Daybreak Studio (`npm start`)
Launch a local zero-framework web workbench on `http://127.0.0.1:4173/` (auto-selecting the next open port if busy) with real-time **Server-Sent Events (`SSE`)** updates across four views (see the [narrated walkthrough video](docs/daybreak-walkthrough.mp4)):
- **Analyze Repository:** Paste any GitHub URL or branch (e.g., `https://github.com/dayitva-codes/sandbox.git`), track the 6-stage plain-English **Working Process Brief** live across JS/TS (`npm test`) and Python (`pytest`) checks, inspect **SonarCloud** metrics, and get deterministic copy-ready catching tests for survivors.
- **Billing Lab & Runs:** Launch **Offline Rehearsals** (all 28 rules in ~2s, zero credentials) or **Live AI Shifts**, watch step-by-step live logs, verify SHA-256 hash chains (**Audit**), open interactive Morning Reports, or download self-contained `Daybreak.html` bundles.
- **Rule Sandbox:** Inspect all **28 SaaS billing rules** (`trial-expiry`, `seat-limit`, `proration`, `tax-rounding`, `compute-block`, `metered-overage`, etc.), compare **Original vs. Simulated Bug**, and test custom inputs safely inside the allow-listed interpreter.
- **How It Works & CI:** Plain-English glossary, environment readiness indicator, and isolated `.env` / GitHub CI setup (secrets are never leaked back to the browser).

### 2. Two Execution Engines for the Billing Lab
- **Fast Live Shift Engine (`src/fast-shift.mjs`):** Default for `npm run live`. Evaluates all 28 billing cases in bounded concurrent batches (`DAYBREAK_CONCURRENCY=1..8`), skips LLM calls on baseline catches, calls Gemini or OpenAI-compatible Chat Completions directly over HTTPS, and falls back to deterministic boundary witness search if an API call rate-limits or misses.
- **Crash-Safe Omega Crew (`src/crew.mjs`):** Sequential `@future-agi/omega-core` workflow (`probe -> scout -> propose -> verify -> editor -> gate`) with atomic `checkpoint.json` and `candidate.json` persistence. If interrupted (`SIGKILL`, verified by `npm run crash`), resuming continues from the exact committed step without re-running `probe`, `scout`, or `writeTest`.

### 3. JS/TS & Python Repository Mutation Scanner (`src/repository.mjs`)
- Parses tracked source files cleanly using the **TypeScript compiler AST** (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`) and **Python `ast` + `tokenize`** (`.py`), ignoring comments, strings, tests, and vendor folders.
- Requires a **clean Git working tree** (`git status --porcelain`), runs baseline tests first, flips up to 20 `<`, `<=`, `>`, `>=` comparison operators one by one, enforces a 60-second timeout per test run, and always restores every file in a `finally` block.
- Supports GitHub Actions CI scanning via [web/setup/](web/setup/index.html) (`/setup/`).

### 4. Morning Handover Report, Review Queue & Audio Brief
- **Interactive Ledger & Review Queue ([web/index.html](web/index.html)):** Prioritizes `error` → `review` → `protected`, renders side-by-side **Expected vs. Original vs. Simulated** comparison tables, supports local review marks (which never auto-merge), and provides 1-click JSON test copy.
- **Tamper-Evident Audit Chain ([src/edition.mjs](src/edition.mjs) & [src/audit.mjs](src/audit.mjs)):** Every step and row digest is chained by SHA-256 hashes across `shift.json` and `events.jsonl`.
- **Fail-Closed SonarQube Gate ([src/services.mjs](src/services.mjs) & [src/export.mjs](src/export.mjs)):** `gate()` returns `PASS` only when `git HEAD` is clean, matches the exact latest SonarQube Cloud analysis revision, and has status `OK`.
- **Neural Voice Brief ([src/voice.mjs](src/voice.mjs)):** Generates spoken morning handovers via local `kokoro-js` or OpenAI `/audio/speech`, with browser speech fallback when personalized.

![Day 14 in the review queue. Expected false, original false, simulated true.](docs/images/review.png)

---

## Quick Start

### Prerequisites
- **Node.js `>= 24`** (uses built-in `node --test` and `--env-file`)
- **Git** (cross-platform support on Windows, macOS, and Linux)
- *(Optional)* **Python 3 + `pytest`** if scanning Python repositories
- *(Optional)* **[Tirion CLI](https://www.tirioncode.com/docs/quickstart/)** if running sequential `DAYBREAK_ENGINE=omega` live shifts

### 1. Install & Verify Locally (No API Keys Needed)
```sh
git clone https://github.com/dayitva-codes/Daybreak-.git
cd Daybreak-
npm ci --ignore-scripts
npm test
```

### 2. Run Offline Rehearsal & Open Daybreak Studio
```sh
npm run demo       # Runs all 28 billing rules offline -> runs/rehearsal/
npm run share      # Bundles standalone runs/rehearsal/Daybreak.html
npm start          # Launches Daybreak Studio at http://127.0.0.1:4173/
```

### 3. Configure `.env` for Live AI, SonarCloud & Target Repos
```sh
# Windows (PowerShell)
Copy-Item .env.example .env

# macOS / Linux
cp .env.example .env
```
Fill in either **Gemini** (`GEMINI_API_KEY` + `TIRION_MODEL=gemini-3.1-flash-lite`) or **OpenAI-compatible** (`OPENAI_API_KEY` + `OPENAI_MODEL` + optional `OPENAI_BASE_URL`), then run:
```sh
npm run live
npm run audit -- runs/live
npm run share -- runs/live
```

*(For a full 6-hour distributed run across 28 rules, run `npm run night`, then `npm run audit -- runs/night --night` and `npm run review` on a clean Git checkout.)*

---

## CLI Reference

| Command | Purpose |
| --- | --- |
| `npm start` / `npm run ui` | Start **Daybreak Studio** local server & open browser |
| `npm test` | Run all 55 unit & Studio integration tests (`node --test`) |
| `npm run demo` | Run all 28 billing rules in offline rehearsal mode |
| `npm run live` | Run billing rules live using configured `.env` provider |
| `npm run night` | Spread 28 live rules over ~370 minutes (`runs/night`) |
| `npm run crash` | Run deterministic `SIGKILL` crash-recovery proof (`crew.test.mjs`) |
| `npm run audit -- <run-dir>` | Verify SHA-256 event hash chain and row evidence digests |
| `npm run review` | Re-verify Sonar gate & replay proposals before writing `review.json` |
| `npm run share -- <run-dir>` | Export self-contained offline `Daybreak.html` report |
| `npm run voice -- <run-dir>` | Generate spoken `voice.json` narration (Kokoro or OpenAI TTS) |
| `npm run build` | Assemble static showcase site into `runs/pages/` |

---

## Environment Variables

| Variable | Default / Required | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | Optional (or OpenAI) | Google AI Studio API key (auto-routes to Gemini OpenAI endpoint) |
| `TIRION_MODEL` / `GEMINI_MODEL` | e.g. `gemini-3.1-flash-lite` | Model used when `GEMINI_API_KEY` is configured |
| `OPENAI_API_KEY` | Optional (or Gemini) | API key for any OpenAI-compatible Chat Completions endpoint |
| `OPENAI_MODEL` | Required with OpenAI key | Model identifier supported by your OpenAI-compatible endpoint |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | HTTPS (or loopback) base URL for Chat Completions / TTS |
| `OPENAI_TTS_MODEL` / `OPENAI_TTS_VOICE` | Optional (`coral`) | Enables remote MP3 narration via `/audio/speech` in `npm run voice` |
| `SONAR_PROJECT_KEY` | Optional | SonarQube Cloud project key for quality gate & Studio metrics |
| `SONAR_TOKEN` | Optional | Bearer token for private SonarQube Cloud projects |
| `SONAR_ORG` / `SONAR_BASE_URL` | `https://sonarcloud.io` | SonarCloud organization slug and base API URL |
| `TARGET_REPO` / `TARGET_BRANCH` | Optional (`main`) | Default GitHub repository (`owner/repo`) and branch for Studio Autopilot |
| `TARGET_REPO_PATH` / `GITHUB_TOKEN` | Optional | Local checkout override and optional token for private clones |
| `SHIFT_ID` | Mode name | Custom folder under `runs/<SHIFT_ID>` to separate shift runs |
| `DAYBREAK_LIMIT` | `28` | Limit number of cases (`1..28`) or repo comparisons (`1..20`) |
| `DAYBREAK_CONCURRENCY` | `4` | Batch concurrency (`1..8`) for fast live shifts |
| `DAYBREAK_ENGINE` | `fast` | Set to `omega` to force sequential Omega workflow + Tirion CLI |
| `PORT` / `DAYBREAK_NO_OPEN` | `4173` / unset | Custom Studio port or disable auto-opening browser |

---

## Project Structure

```text
.
├── .github/
│   ├── ISSUE_TEMPLATE/         # Bug report & feature request templates
│   ├── pull_request_template.md
│   └── workflows/              # CI checks (checks.yml) & Pages deploy (deploy.yml)
├── demo/                       # Recorded Dec 19 Night Shift snapshot & brief.mp3
├── docs/
│   ├── daybreak-walkthrough.mp4 # Narrated Studio walkthrough using dayitva-codes/sandbox
│   └── images/                 # README screenshots and header artwork
├── runs/
│   └── evidence/               # Archived 958-event hash-chained night-shift.jsonl
├── src/
│   ├── lab.mjs                 # Allow-listed AST evaluator & 28 SaaS billing cases
│   ├── crew.mjs                # Omega workflow orchestrator & atomic checkpointing
│   ├── fast-shift.mjs          # Concurrent live shift runner with fallback search
│   ├── repository.mjs          # JS/TS (TypeScript AST) & Python AST mutation scanner
│   ├── services.mjs            # Gemini/OpenAI HTTP client, Tirion wrapper, Sonar gate, redaction
│   ├── ui.mjs                  # Daybreak Studio HTTP + SSE backend
│   ├── bridge.mjs              # Formula pretty-printer, witness search & summaries
│   ├── edition.mjs             # SHA-256 hash-chained shift.json & events.jsonl writer
│   ├── audit.mjs               # Chain & digest integrity verifier
│   ├── export.mjs              # Fail-closed review.json exporter
│   ├── share.mjs & standalone.mjs  # Single-file HTML bundler
│   ├── voice.mjs               # Kokoro / OpenAI TTS narration generator
│   ├── site.mjs                # Static site builder (runs/pages/)
│   ├── git.mjs & run-folder.mjs # Cross-platform Git resolver & safe path checks
│   └── shift.mjs & configure.mjs  # Shift CLI entrypoint & isolated Tirion profile setup
├── test/                       # Node built-in test suite (55 tests)
├── web/                        # Studio UI, Morning Report, Alerts, Queue, Voice & CI Setup
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE                     # ISC License
```

---

## Overnight Evidence & Security

On December 19, TeamX ran [revision `3fb86ed`](https://github.com/Prince2347X/daybreak/tree/3fb86ed) for **6 hours and 10 minutes**, recording **958 hash-chained events** across 28 billing rules (**18 new tests verified, 9 baseline catches, 1 interrupted check**) with zero process restarts.

See [SECURITY.md](SECURITY.md) for how Daybreak enforces safe AST evaluation, secret redaction, clean-repo checks, and path-traversal protection, and [CONTRIBUTING.md](CONTRIBUTING.md) if you want to add billing cases or improvements.

---

## License & Credits

Licensed under the [ISC License](LICENSE).  
Originally built by **TeamX** for [WeMakeDevs Night Shift](https://www.wemakedevs.org/hackathons/nightshift) (upstream [`Prince2347X/daybreak`](https://github.com/Prince2347X/daybreak)), expanded and maintained in [`dayitva-codes/Daybreak-`](https://github.com/dayitva-codes/Daybreak-) with Daybreak Studio, fast hybrid Gemini/OpenAI execution, Python AST repository scanning, and full Windows compatibility.
