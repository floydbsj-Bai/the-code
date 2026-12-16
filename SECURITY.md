# Security Policy

## Supported Versions

Security fixes are maintained on the latest active release line (`0.2.x` / V3 development branch). Older snapshots are not backported.

## Reporting a Vulnerability

**Please do not open public GitHub issues for suspected security vulnerabilities.**

Instead, report vulnerabilities privately through **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability** in this repository).

Please include:

- A concise description of the issue and potential impact.
- Exact reproduction steps or a minimal proof-of-concept.
- Affected OS, Node/Electron version, and packaging profile (`lite` / `bundled` / source).

### Response Expectations

- **Initial acknowledgment**: Within 72 hours.
- **Triage & fix plan**: Within 7 days for confirmed high-severity issues.
- **Coordinated disclosure**: We will credit reporters (unless anonymity is requested) once a patched release is available.

## Security Model & Boundaries

- **Local-user trust boundary**: Terminal commands and workspace file tools run with the permissions of the logged-in OS user. Isolating `--data-root` separates app data from other profiles, not from OS-level access by the same user.
- **Loopback-only local bridge**: The optional Local MCP Bridge binds exclusively to `127.0.0.1` with explicit per-client bearer tokens and fail-closed scope checks.
- **On-demand component integrity**: External heavy components (`playwright-chromium`, `codex-engine`) are verified via FD-bound `O_NOFOLLOW` streaming SHA-256 before atomic installation into the shared user cache directory.
- **Credential handling**: Relay API keys and bridge secrets are never written to plain-text logs, git snapshots, or exported archives.
