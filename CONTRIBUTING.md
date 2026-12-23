# Contributing to Daybreak

Thank you for contributing to Daybreak! Follow these guidelines so changes stay safe, cross-platform, and well-tested.

## Development Setup

1. **Requirements:** Node.js `>= 24`, Git, and optionally Python 3 + `pytest` for Python repository-scanner tests.
2. **Install dependencies:**
   ```sh
   npm ci --ignore-scripts
   ```
3. **Run the verification suite:**
   ```sh
   npm test
   npm run crash
   npm run demo
   npm run audit -- runs/rehearsal
   npm run share
   ```

## Adding a SaaS Billing Case (`src/lab.mjs`)

1. Add a new declarative case using `boundary(...)` or `caseOf(...)` in `src/lab.mjs`.
2. Ensure:
   - `id` and `title` are unique.
   - All baseline vectors pass on `original` (`runRule(item, 'original', args) === expected`).
   - All expressions use only the allow-listed operators in `src/lab.mjs` (never execute generated JavaScript).
3. If the mutant is meant to survive the baseline, add a witness entry to `survivorBoundaries` in `test/lab.test.mjs` and verify `npm test` passes.

## Engineering & Security Standards

- **Zero dynamic code execution:** Never `eval` or `Function()` model outputs or rule expressions.
- **Cross-platform support:** Ensure paths, Git invocations (`src/git.mjs`), and child process timeouts work cleanly on Windows, macOS, and Linux.
- **Protect secrets:** Never commit `.env` or `runs/` artifacts (other than `runs/evidence/`). Pass any new error/log strings through `redact()` in `src/services.mjs`.
- **Preserve deterministic verification:** Agent prose, model notes, and gate metadata must never override deterministic `verify` / `runRule` outcomes.

## Pull Request Checklist

- [ ] `npm test` passes with zero failures or skipped assertions.
- [ ] `npm run demo` and `npm run audit -- runs/rehearsal` succeed.
- [ ] No credentials, `.env` files, or temporary `runs/` folders are staged.
- [ ] Documentation in `README.md` or `.env.example` is updated if you add CLI scripts or environment variables.
