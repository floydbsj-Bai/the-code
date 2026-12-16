# 依赖许可补充来源

此目录保存 npm 包没有随附独立 LICENSE 文件时使用的、已核对版本的完整原始许可。`manifest.json` 逐项固定名称、版本、文件、来源及 SHA-256，适用于该名称和该精确版本的所有嵌套副本。`provenance.json` 保存本次核对的已安装文件摘要和官方 Git blob 标识。

| 包 | 完整原文来源与核对方式 |
| --- | --- |
| isarray 1.0.0 | 已安装包 `README.md` 的 `## License` 至文件尾，逐字提取。包含 Julian Gruber 的版权和完整 MIT 条款。已发现的多个嵌套 README SHA-256 均为 `ff138e683771b187f3629c383db72ee7d632009010a36d08e18e8d2a34222ec7`。包内 repository 指向 `juliangruber/isarray`。原文中的 HTML 实体保留。 |
| hash.js 1.1.7 | 已安装包 `README.md` 的 `#### LICENSE` 至文件尾，逐字提取。包含 Fedor Indutny 的版权和完整 MIT 条款。README SHA-256 为 `5df660fe115c8ddcdb81c5d733c117b94abb706b91c26dac3ab7dc817dd9ba71`；包内 repository 指向 `indutny/hash.js`。 |
| boolbase 1.0.0 | 包内和 npm registry 的 repository 均指向 `fb55/boolbase`。该仓库没有 v1.0.0 tag；采用作者官方仓库于 2015-10-14 引入 LICENSE 的不可变 commit `be0bcd8a4e917a0a5895e95b523fbbed05a64871`，当时 package.json 仍为 1.0.0/ISC。该 commit 的唯一运行源码 `index.js` 为 125 bytes，Git blob SHA-1 为 `8799fd95dbe31a85c48b956eb19f3625da9f8fb1`，与已安装 1.0.0 字节完全相同。完整 ISC 原文直接下载，无填改作者或年份。 |
| saxes 5.0.1 | npm/已装 package 指向 `lddubeau/saxes`。官方 tag v5.0.1 对应不可变 commit `6ef6a275b20f19cb67808daf0d8f64e06aaf5b0e`，package.json 版本5.0.1/ISC。已安装 README Git blob SHA-1 为 `f863763153a84a72372c72e06a0fa88232b98622`，与该 tag 完全相同。LICENSE 全文3011 bytes，Git blob 为 `187f3ba399862022f4e670b2a3a1dbc6d7e6a800`，保留原 SAX 及历史 Mathias Bynens 附加许可。 |

官方证据入口：

- <https://registry.npmjs.org/boolbase/1.0.0>
- <https://api.github.com/repos/fb55/boolbase/commits/be0bcd8a4e917a0a5895e95b523fbbed05a64871>
- <https://raw.githubusercontent.com/fb55/boolbase/be0bcd8a4e917a0a5895e95b523fbbed05a64871/package.json>
- <https://registry.npmjs.org/saxes/5.0.1>
- <https://api.github.com/repos/lddubeau/saxes/git/ref/tags/v5.0.1>
- <https://raw.githubusercontent.com/lddubeau/saxes/6ef6a275b20f19cb67808daf0d8f64e06aaf5b0e/package.json>

hash.js 1.1.7 的 `lib/hash/utils.js` 还明确标注其 UTF-8 转换逻辑源自 Google Closure Library，并给出官方不可变 commit `8598d87242af59aac233270742c8984e2b2bdbe0` 与 Apache 2.0 许可链接。因此另附该 commit 的完整 LICENSE，以及 `closure/goog/crypt/crypt.js` 最初13行版权/许可头。二者列在 manifest 的 `additionalNotices` 中，原包保留的相关注释也随生产源码分发；不把包整体 MIT 元数据解释为覆盖此附带通知。

曾检查但未取得完整可验证许可的 binary 0.3.0、buffers 0.1.1、chainsaw 0.1.0 不列入 manifest：包内原仓库均为 substack 旧仓库，2026-10-22 访问404；其中 buffers 无明确许可声明，不能据同作者其他软件推定 MIT。这些依赖应从生产闭包中移除或另行取得授权，不能凭本目录的其他许可通过。
