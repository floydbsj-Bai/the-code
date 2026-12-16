# Third-Party Notices

**The Code** is licensed under the [Apache License, Version 2.0](./LICENSE).

This project includes or dynamically depends on the following open-source third-party components, all distributed under permissive licenses (Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Zlib, or Python-2.0). No strong-copyleft (`AGPL` / `GPL`-only) production dependencies and no proprietary commercial font files are included.

## Runtime & Core Dependencies

| Component | License | Attribution / Notes |
| --- | --- | --- |
| **Electron** & **Chromium** | MIT / BSD-3-Clause | Desktop shell runtime (`LICENSE` and `LICENSES.chromium.html` shipped in binary releases). |
| **Preact** & **@preact/signals** | MIT | Lightweight reactive UI runtime bundled into `ui/app.mjs`. |
| **@lydell/node-pty** | MIT | Cross-platform pseudoterminal (ConPTY / PTY) bindings. |
| **@modelcontextprotocol/sdk** | MIT | Model Context Protocol stdio/HTTP transport and schema primitives. |
| **@mozilla/readability** | Apache-2.0 | Main-article HTML extraction for built-in web reader. |
| **linkedom** | ISC | Lightweight server-side DOM parser. |
| **ipaddr.js** | MIT | IP address parsing and private/loopback network guardrails. |
| **docx** | MIT | Local DOCX document creation. |
| **exceljs** | MIT | Local XLSX spreadsheet read/write support. |
| **mammoth** | BSD-2-Clause | Local DOCX text extraction. |
| **pdf-lib** | MIT | Local PDF creation. |
| **pdfjs-dist** | Apache-2.0 | Local PDF text extraction. |
| **yaml** | ISC | YAML frontmatter and configuration parsing. |
| **markdown-it** (vendored in `ui/vendor/`) | MIT | Audited Markdown renderer (`ui/vendor/markdown-it.LICENSE`). |
| **@xterm/xterm** & **@xterm/addon-fit** (vendored in `ui/vendor/`) | MIT | Embedded terminal renderer (`ui/vendor/xterm.mjs.LICENSE`, `ui/vendor/addon-fit.mjs.LICENSE`). |

## Dual-Licensed Transitive Packages

- **jszip** (`MIT OR GPL-3.0-or-later`): Used and redistributed strictly under the **MIT** license option.

## Optional On-Demand External Components (Not Bundled in `lite` Releases)

When users opt in to download optional heavy components into their local shared cache (`THECODE_COMPONENTS_DIR`), each component remains governed by its own upstream license:

- **OpenAI Codex (`codex-app-server`)**: Apache-2.0 (official upstream release binary; `bundled` profile includes upstream `LICENSE` and `NOTICE` under `licenses/`).
- **Chromium / Playwright (`playwright-chromium` / `@playwright/mcp`)**: BSD-3-Clause / Apache-2.0.
- **ripgrep (`rg`)**: MIT / Unlicense (when present).

## Supplemental Transitive Notices

Additional transitive license texts and provenance metadata are preserved under `licenses/third-party/` and included in packaged builds.
