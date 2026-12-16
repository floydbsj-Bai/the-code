# The Code

**Local-first, multi-engine AI coding workstation / 本地优先、多引擎桌面 AI 编程工作站**

The Code is an open-source, Apache-2.0 desktop client built for developers who want full ownership of their workspace, conversation history, credentials, and model endpoints. It runs on a local SQLite primary store, supports pluggable model engines (Codex App Server, OpenAI/Anthropic-compatible HTTP relays, ACP engines), and keeps the base installer lean by downloading heavy optional runtimes on demand.

> **Disclaimer**: The Code is an independent open-source project and is **not** an official OpenAI, Anthropic, or Google desktop client.

---

## Key Capabilities · 核心特性

- **Local-First Storage / 本地优先存储**：Single-file SQLite primary database (`WAL` + FTS5 trigram search) with millisecond full-text Chinese/English retrieval and offline project Git-tree restore points.
- **Multi-Engine & Relay Ready / 多引擎与中转适配**：Connect to OpenAI/Anthropic-compatible relays, local Ollama, or the Codex App Server engine without tying credentials to any vendor cloud.
- **Lean ASAR Distribution / 极简 ASAR 瘦身架构**：Packaged into `resources/app.asar` with minimal unpacked native binaries (`< 50` files in `lite` profile), pruned locales (`en-US`, `zh-CN`), and system native typography.
- **On-Demand Heavy Components / 重组件按需下载**：Playwright Chromium (`r1247`) and the Codex engine are excluded from the base `lite` package and downloaded into a user-writable shared cache on first use with streaming `O_NOFOLLOW` SHA-256 verification.
- **Fail-Closed Security / 最小权限安全边界**：OS-level encrypted credential storage, sandboxed renderer, loopback-only local MCP bridge (`127.0.0.1`), and strict directory isolation.

---

## Architecture · 架构概览

```mermaid
flowchart LR
  UI["Preact + Signals UI (ui-src -> ui/)"] <--> IPC["Electron Main + Preload Sandbox"]
  IPC <--> Host["AgentHost & Daemon State Machine"]
  Host <--> DB["SQLite Primary Store + Git Tree Snapshots"]
  Host <--> Engines["Multi-Engine Adapters (Codex / LightChat / ACP)"]
  Host <--> Comp["On-Demand Component Cache (THECODE_COMPONENTS_DIR)"]
  Host <--> Bridge["Loopback Local Bridge (127.0.0.1 MCP)"]
```

---

## Quick Start · 开发与打包

### Prerequisites

- **Node.js** `>= 24`
- **Git** (optional, required for Git diff review & worktree isolation)

### Development

```bash
npm install
npm run build:ui        # Bundle Preact UI into ui/
npm run desktop         # Launch Electron desktop app
```

### Verification & Compliance Gate

```bash
npm run verify:oss      # Run check:gate (hygiene, license audit, syntax, JSDoc, core tests)
npm test                # Run full Node test suite
```

### Packaging Profiles (`lite` vs `bundled`)

| Profile | Command | Contents | Best For |
| --- | --- | --- | --- |
| **`lite`** (default) | `npm run build:lite` | Electron + `resources/app.asar` + native PTY only (`< 50` files); Codex engine & Playwright Chromium download on demand | Public open-source releases & lightweight installs |
| **`bundled`** | `npm run build:bundled` | Everything in `lite` + verified offline `codex-app-server` engine unpacked beside `app.asar` | Air-gapped / offline workstation deployments |

Optional archive output and post-build verification:

```bash
node scripts/build-portable.mjs --profile=lite --archive
node scripts/verify-portable.mjs "<ABSOLUTE_PATH_TO_RELEASE_DIR>"
```

Cross-platform unsigned installers (`nsis`, `portable`, `dmg`, `zip`, `AppImage`, `deb`) are defined in [electron-builder.yml](./electron-builder.yml) and invoked via pinned `electron-builder` scripts:

```bash
npm run dist:win        # Windows x64 NSIS + portable (unsigned)
npm run dist:mac        # macOS arm64/x64 DMG + ZIP (unsigned)
npm run dist:linux      # Linux x64 AppImage + DEB
```

---

## On-Demand Components · 首次按需下载说明

Heavy optional runtimes are never bundled inside the `lite` installer and never block cold startup:

1. **Codex App Server Engine** (`codex-engine`, pinned to `v0.177.4`)
2. **Isolated Playwright Chromium** (`playwright-chromium`, pinned to revision `1247`)

Downloaded components are stored in the shared user cache directory (outside the read-only installation folder):

- **Windows**: `%LOCALAPPDATA%\TheCode\components`
- **macOS**: `~/Library/Caches/TheCode/components`
- **Linux**: `${XDG_CACHE_HOME:-~/.cache}/the-code/components`

Set `THECODE_COMPONENTS_DIR` to an absolute directory path to customize the cache location. Every download writes to an isolated staging directory, verifies streaming SHA-256 with symlink rejection (`O_NOFOLLOW`), and commits atomically (zero partial leftovers on failure).

---

## Unsigned Release Notice · 免签放行指引

Community releases are distributed **without paid commercial code-signing certificates** (`forceCodeSigning: false`).

- **Windows (SmartScreen)**: Click **More info → Run anyway** (点击「更多信息 → 仍要运行」).
- **macOS (Gatekeeper)**: Run `xattr -dr com.apple.quarantine "/Applications/The Code.app"` once before opening.

---

## Data Directory & Security Boundaries · 数据目录与安全边界

- **Custom data root**: Launch with `TheCode.exe --data-root "<ABSOLUTE_PATH>"` (legacy `--bai-data-root` remains silently supported). Never points to or modifies official Codex directories.
- **No telemetry / no bundled secrets**: Initial connection list is empty; API keys are stored only via OS credential encryption (DPAPI / Keychain / libsecret) or session memory.
- **Local privilege boundary**: Built-in terminal and project-write tools execute under your current OS user account. Remote mobile controls (when enabled) are strictly capped to viewing, follow-ups, and in-workspace edits—never full-access escalation.

---

## License & Notices

Licensed under the [Apache License 2.0](./LICENSE). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for upstream attributions and [SECURITY.md](./SECURITY.md) for vulnerability reporting.
