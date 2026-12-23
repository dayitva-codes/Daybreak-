# Security Policy

## Security Model & Safeguards

Daybreak evaluates AI-proposed test cases and mutates source comparisons under strict guardrails:

1. **Allow-Listed Billing Interpreter (`src/lab.mjs`):**  
   Billing rules and AI-proposed vectors are plain JSON structures evaluated by a strict interpreter (`+`, `-`, `*`, `/`, `<`, `<=`, `>`, `>=`, `min`, `max`, `ceil`, `floor`, `round`, `arg`) over bounded safe integers. Generated code is never compiled or executed.
2. **Candidate Validation (`src/crew.mjs`, `src/services.mjs`):**  
   Candidate objects are checked with `Object.getOwnPropertyDescriptor` and strict key validation (`args` and `expected` only) so getters or malformed prototypes cannot execute.
3. **Clean Checkout & File Restoration (`src/repository.mjs`):**  
   Repository mutation scans refuse dirty Git checkouts, verify realpaths (no symlinks escaping the checkout), cap execution timeouts (`60s` default), and restore mutated files inside `finally` blocks. **Only scan trusted repositories**, since running `npm test` or `pytest` executes that repository's own test script.
4. **Subprocess & Environment Isolation (`src/services.mjs`):**  
   `tirion` runs with `shell: false`, an empty temporary working directory, a strict `minimalEnv` allow-list (never forwarding `SONAR_TOKEN`), output size caps, and timeout termination.
5. **Secret Redaction & Path Safety (`src/services.mjs`, `src/ui.mjs`, `src/run-folder.mjs`):**  
   Logs, prompts, and HTTP errors mask known API tokens (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `SONAR_TOKEN`, `GITHUB_TOKEN`, `Bearer`, `sk-*`, `AIza*`, `ghp*`). `src/ui.mjs` validates realpaths to block directory traversal and never returns secret values from `/api/status` or `/api/config`.
6. **Fail-Closed Quality Gate (`src/services.mjs`, `src/export.mjs`):**  
   SonarQube checks return `PASS` only when Git `HEAD` is clean, matches the latest Sonar analysis revision, and reports `OK`. Nothing is ever merged automatically.

## Reporting a Vulnerability

If you discover a security issue in Daybreak:
- Do **not** open a public issue with exploit details or exposed secrets.
- Open a private security advisory on [dayitva-codes/Daybreak-](https://github.com/dayitva-codes/Daybreak-/security/advisories) or contact the repository owner directly with reproduction steps and affected file paths.
