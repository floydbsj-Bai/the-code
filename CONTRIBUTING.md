# Contributing to The Code

Thank you for helping improve **The Code**. We keep contributions focused, verifiable, and free of bloat.

## Development Setup

1. Install **Node.js >= 24**.
2. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
3. Build the UI bundle when editing files under `ui-src/`:
   ```bash
   npm run build:ui
   ```
4. Launch the desktop client locally:
   ```bash
   npm run desktop
   ```

## Quality & Compliance Checks

Before opening a pull request, make sure the full compliance gate passes locally:

```bash
npm run verify:oss
```

`npm run verify:oss` runs `scripts/check-gate.mjs` and enforces:

- **Zero personal paths, private domains, or secret literals** across source, config, and docs.
- **Zero proprietary commercial font bundles** (system native font stacks only).
- **Zero strong-copyleft (`AGPL` / `GPL`) production dependencies** (Apache-2.0 / MIT / BSD / ISC / compatible permissive licenses only).
- **Clean static syntax, valid relative imports, and well-formed JSDoc type blocks** across all `.mjs`/`.cjs` modules.
- **Deterministic core regression tests** passing with zero failures.

## Contribution Guidelines

- **Small, focused PRs**: Keep refactoring separate from behavioral changes whenever practical.
- **Tests for behavior changes**: Add or update deterministic offline tests under `test/*.test.mjs` (no live paid API calls in unit tests).
- **Security & privacy first**:
  - Never commit API keys, tokens, `.env` files, personal home paths, or local runtime state.
  - Validate absolute paths and reject symlinks/junctions on security-sensitive filesystem operations.
- **UI discipline**: Reuse design tokens from `ui-src/styles/tokens.css` and follow the spacing ladder (`npm run check:ui-style`).

## Licensing

By submitting a contribution to this repository, you agree that your work is licensed under the [Apache License 2.0](./LICENSE).
