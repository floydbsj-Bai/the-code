# 私有基础工具来源

这些工具独立下载到应用自己的 `tools/bin`，不复制官方 Codex、Kimi 或其他 Agent 安装目录中的程序。构建通过 `node scripts/prepare-native-tools.mjs` 准备，下载缓存留在 `tools/cache`，发行包仅使用 `tools/bin` 和 `tools/manifest.json`，并附带本目录的许可证。

| 工具 | 固定官方来源 | ZIP SHA-256 | 可执行文件 SHA-256 |
| --- | --- | --- | --- |
| ripgrep 15.2.0 Windows x64 MSVC | <https://github.com/BurntSushi/ripgrep/releases/tag/15.2.0> | `71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5` | `14231169855ec5205cf5a1b6f1db358ff4aed4247c86b69ce8aae647c77f6680` |
| Node.js 24.16.0 Windows x64 | <https://nodejs.org/dist/v24.16.0/> | `edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56` | `b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3` |

ripgrep 的 `COPYING`、`LICENSE-MIT` 和 `UNLICENSE` 直接取自已校验 ZIP，保存在 `ripgrep/`。Node 的 `LICENSE`（含捆绑第三方许可证）直接取自已校验 ZIP，官方校验列表保存在 `node/SHASUMS256.txt`。程序运行版本和最终文件大小由 `tools/manifest.json` 记录。

PowerShell 7、Git、Python、Rust 是固定安装位置的可选本机开发工具，未作为此包的一部分复制。默认终端仍使用 Windows 自带的 Windows PowerShell；安装在 `Program Files/PowerShell/7` 的 PowerShell 7 可通过 `pwsh` 显式调用。
