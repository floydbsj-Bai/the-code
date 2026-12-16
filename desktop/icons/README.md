# The Code · 折光环图标

原创程序化图标：一条连续翻折的莫比乌斯曲面，暖金与青绿映在深墨底座上。采用单一主体、透明圆角边缘，缩小后保留开口与翻折轮廓，为 The Code 独立桌面客户端原创制作。

- `independent-agent.svg`：可编辑的矢量三角网格源文件。
- `independent-agent.png`：512×512 透明背景母图。
- `independent-agent.ico`：16 / 20 / 24 / 32 / 40 / 48 / 64 / 96 / 128 / 256 像素，32 位 RGBA。
- `independent-agent-16.png` / `20.png` / `24.png`：小尺寸独立光学校正，主体放大、压平光照并去掉阴影；ICO 对应帧使用这些版本。界面品牌使用 `ui/brand-mark.png`。
- 生成：`python scripts/build-brand-icon.py`，使用本机 Pillow、NumPy；正常启动或打包无需 Python 绘图依赖。
- 窗口使用同目录 ICO；便携构建通过 `scripts/set-windows-icon.ps1` 原生 Windows 资源 API 嵌入全部尺寸，并逐帧读回核验。
- 应用快捷方式使用同目录图标资源，不依赖临时目录文件。

公开设计参考：[Microsoft — App icon design](https://learn.microsoft.com/en-us/windows/apps/design/style/iconography/app-icon-design)。采纳清楚轮廓、简单主体和小尺寸可辨识的原则。图形由本项目数学曲面与光照代码生成，没有下载或套用第三方品牌图标。
