# AGENTS.md — The Code Repository Guide

**The Code** is an open-source, Apache-2.0, local-first multi-engine desktop AI workstation built on Node.js (`>= 24`), Electron, Preact + Signals, and SQLite.

## Repository Layout

- `desktop/` — Electron main process, sandboxed preload (`preload.cjs`), window state, and icons.
- `src/` — Core runtime services: profile/project/knowledge stores, component installer, local bridge, native tools, and workspace sandbox.
  - `src/host/` — Host coordinators (engine driver/verifier, turns, approvals, extensions, remote node).
  - `src/v3/` — V3 daemon, deterministic state machine, SQLite primary store (`WAL` + FTS5 CJK search), Git-tree snapshots, engine pool, and multi-engine adapters (`codex`, `light-chat`, `acp`).
- `ui-src/` -> `ui/` — Preact UI source bundled via Vite (`npm run build:ui`) into `ui/app.mjs` and `ui/style.css`.
- `remote-gateway/` — Zero-dependency optional remote companion gateway and mobile UI (`127.0.0.1`).
- `tools/` — Local stdio MCP bridge (`local-bridge-mcp.mjs`) and tool manifest.
- `config/component-checksums.json` — Pinned SHA-256 checksums manifest for optional on-demand components.
- `bundled-skills/` — Built-in offline skills shipped unpacked alongside `app.asar`.
- `scripts/` — Build, verification, style lint, checksum generator, compliance gate, and OSS export tools.
- `test/` — Offline deterministic `node:test` suites (`*.test.mjs`).

## Common Commands

```bash
npm install                                      # Install dependencies (Node.js >= 24)
npm run build:ui                                 # Rebuild Preact UI bundle into ui/
npm run desktop                                  # Launch desktop client locally
npm run verify:oss                               # Run full compliance & regression gate
npm run check:ui-style                           # Check CSS token & spacing-ladder rules
npm test                                         # Run deterministic Node test suite
npm run build:lite                               # Build lean ASAR portable package (default)
npm run build:bundled                            # Build offline package with bundled Codex engine
```

## Security & Privacy Invariants

1. **Zero secrets in code, logs, or snapshots**: Never write API keys, bearer tokens, private keys, or personal filesystem paths into source files, tests, SQLite tables, logs, or exported archives. Use OS credential storage or ephemeral session memory.
2. **Fail-closed filesystem safety**: Validate absolute paths and reject symlinks, directory junctions, hardlinks (`nlink !== 1`), and path traversal (`..`) across component installs, archive extraction, workspace tools, and data roots.
3. **Never touch third-party client stores**: Data roots must remain isolated from `.codex`, `.ssh`, `.aws`, `.azure`, and application install directories.
4. **On-demand heavy components**: `codex-engine` and `playwright-chromium` are never bundled into `lite` builds. Downloads must fail closed (`COMPONENT_CHECKSUM_REQUIRED`) unless a real pinned 64-char SHA-256 exists in `config/component-checksums.json` or an explicit manifest, followed by `O_NOFOLLOW` streaming verification and atomic commit.
5. **Privilege boundaries**: Local MCP bridge binds strictly to loopback (`127.0.0.1`). Remote mobile controls are capped to read-only inspection, follow-ups, and in-workspace edits—never `full` access escalation.

## UI & CSS Rules

- Reuse design tokens in `ui-src/styles/tokens.css` and keep `scripts/check-spacing-ladder.mjs` at 0 violations (no bare colors, no bare font sizes, minimum `12px`, container borders `<= 1px`, standard spacing ladder `{0,2,4,6,8,12,16,20,24,32,40,48,64}`).
- Use system native font stacks only; never bundle or reference proprietary commercial font packages.
- Preserve frozen icon definitions in `ui-src/lib/icons.js`, palette tokens in `ui-src/styles/tokens.css`, and core shell geometry in `ui-src/styles/layout.css` unless explicitly changing the design spec.

## Code Quality & Testing Discipline

- Every `.mjs`/`.cjs` file must pass `node --check`, use existing relative import paths, and close all `{...}` type braces in `/** ... */` JSDoc blocks.
- Keep unit tests offline, deterministic, and isolated: always use temporary directories and `port: 0`; never make live paid network calls or mutate user directories.
- Update `config/component-checksums.json` only from real measured artifacts using `scripts/generate-component-checksums.mjs`; leave unmeasured platforms as `null`.
- Keep all production dependencies strictly within the permissive SPDX allowlist enforced by `scripts/check-gate.mjs` (no `AGPL`/`GPL`-only runtime dependencies).

## Open-Source Export & Gate

- Use `node scripts/export-oss-repo.mjs --out <ABSOLUTE_DIR> [--clean]` to stage a clean allowlisted open-source tree and verify 0 hygiene violations across all source, config, and public tests.
- Export scripts must never run `git remote`, `git push`, or `gh` commands automatically.
- In an exported open-source repository (without internal `STATE.md`), run `node scripts/check-gate.mjs --oss-export`.
