import { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, session, screen, Menu, shell, safeStorage, nativeTheme, Tray, nativeImage, Notification } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolveRuntimeLayout } from '../src/runtime-layout.mjs';
import { isBackgroundLaunch, startBackgroundServices, sendWakeSignal, watchWakeSignal } from './startup-mode.mjs';
import { readWindowState, saveWindowState, relocateIfHidden, readDesktopPrefs, saveDesktopPrefs, normalizeDesktopPrefs, stepZoom, normalizeZoom, cssColorToHex, DEFAULT_BACKGROUND, MICA_FALLBACK_BACKGROUND, resolveLaunchWindowOptions } from './window-state.mjs';
import { createDiagnosticsLog } from './diagnostics-log.mjs';
import { describeStartupFailure, describeMissingEngine } from './startup-errors.mjs';
import { SHUTDOWN_MS } from '../src/resource-guard.mjs';
import { spawnExternalDetached } from '../src/process-guard.mjs';
import { externalUrl } from '../ui/markdown.mjs';
import { assertSafeAbsolutePath, isProtectedWorkspaceName } from '../src/workspace-files.mjs';
import { writeDiagnosticBundleFile } from '../src/diagnostic-bundle.mjs';

const HTML_PREVIEW_SCHEME = 'thecode-preview';
const HTML_PREVIEW_HOST = 'sandbox';
const HTML_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const HTML_PREVIEW_MAX_ENTRIES = 24;
const HTML_PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

protocol.registerSchemesAsPrivileged([
  {
    scheme: HTML_PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: false,
    },
  },
]);

// 启动顺序：先只用无副作用的 runtime-layout 判定数据根——这一步不合法时
// 不能让 agent-host 在 import 阶段抛出一个看不懂的原生错误框，而要在 ready
// 之后给出可读的对话框。userData 必须在 ready 之前定好，单实例锁按它区分，
// 所以“同一数据根重复启动”会把已有窗口带到前台。
const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_AS_NODE_FLAG = '--thecode-run-as-node';
const runAsNodeIdx = process.argv.indexOf(RUN_AS_NODE_FLAG);
if (runAsNodeIdx >= 0) {
  // Controlled Electron-as-Node MCP trampoline: runs strictly allowlisted built-in MCP entrypoints
  // via ELECTRON_RUN_AS_NODE=1 without creating any GUI window or taking the single-instance lock.
  const targetScript = process.argv[runAsNodeIdx + 1];
  const restArgs = process.argv.slice(runAsNodeIdx + 2);
  const normKey = value => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  const unpackedRoot = CLIENT_ROOT.toLowerCase().endsWith(`${path.sep}app.asar`) ? `${CLIENT_ROOT}.unpacked` : CLIENT_ROOT;
  const allowedTargets = new Set([
    normKey(path.join(CLIENT_ROOT, 'src', 'foundation-server.mjs')),
    normKey(path.join(CLIENT_ROOT, 'src', 'builtin-browser.mjs')),
    normKey(path.join(CLIENT_ROOT, 'src', 'v3', 'daemon-entry.mjs')),
    normKey(path.join(unpackedRoot, 'src', 'foundation-server.mjs')),
    normKey(path.join(unpackedRoot, 'src', 'builtin-browser.mjs')),
    normKey(path.join(unpackedRoot, 'src', 'v3', 'daemon-entry.mjs')),
  ]);
  if (!targetScript || !path.isAbsolute(targetScript) || !allowedTargets.has(normKey(targetScript))) {
    process.stderr.write('Refused untrusted --thecode-run-as-node target.\n');
    app.exit(1);
  } else {
    const child = spawn(process.execPath, [path.resolve(targetScript), ...restArgs], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    const forward = signal => { try { child.kill(signal); } catch { /* best-effort */ } };
    process.once('SIGTERM', () => forward('SIGTERM'));
    process.once('SIGINT', () => forward('SIGINT'));
    child.once('error', error => {
      process.stderr.write(`Failed to launch managed Node worker: ${error.message}\n`);
      app.exit(1);
    });
    child.once('exit', (code, signal) => {
      app.exit(code ?? (signal ? 1 : 0));
    });
  }
  await new Promise(() => {});
}
const resolveUnpackedAsset = (...parts) => {
  const packed = path.join(CLIENT_ROOT, ...parts);
  if (CLIENT_ROOT.toLowerCase().endsWith(`${path.sep}app.asar`)) {
    const unpacked = path.join(`${CLIENT_ROOT}.unpacked`, ...parts);
    if (existsSync(unpacked)) return unpacked;
  }
  return packed;
};
const rawArgv = process.argv.slice(1);
const backgroundLaunch = isBackgroundLaunch(rawArgv);
const trialMode = rawArgv.includes('--trial-mode');
const seedReadonlyFrom = (() => {
  for (let i = 0; i < rawArgv.length; i++) {
    if (rawArgv[i] === '--seed-readonly-from' && rawArgv[i + 1]) return rawArgv[i + 1];
    if (rawArgv[i].startsWith('--seed-readonly-from=')) return rawArgv[i].slice('--seed-readonly-from='.length);
  }
  return null;
})();
let layout = null, layoutError = null;
try { layout = resolveRuntimeLayout({ clientRoot: CLIENT_ROOT, argv: rawArgv }); }
catch (error) { layoutError = Object.assign(error instanceof Error ? error : new Error(String(error)), { code: 'LAYOUT' }); }
const RUNTIME_ROOT = layout?.runtimeRoot ?? null;

app.setName(trialMode ? 'The Code V3 临时试用' : 'The Code');
app.setAppUserModelId(trialMode ? 'com.thecode.desktop.v3trial' : 'com.thecode.desktop');
if (RUNTIME_ROOT) {
  app.setPath('userData', path.join(RUNTIME_ROOT, 'desktop'));
  app.setPath('sessionData', path.join(RUNTIME_ROOT, 'desktop', 'browser'));
} else {
  // 数据根不合法：浏览器缓存放到临时目录，绝不落进用户给的那个路径。
  app.setPath('userData', path.join(app.getPath('temp'), 'TheCode-startup-error'));
}
const log = createDiagnosticsLog(RUNTIME_ROOT ? path.join(RUNTIME_ROOT, 'desktop', 'logs', 'main.log') : null);
const windowStateFile = RUNTIME_ROOT ? path.join(RUNTIME_ROOT, 'desktop', 'window-state.json') : null;
const prefsFile = RUNTIME_ROOT ? path.join(RUNTIME_ROOT, 'desktop', 'desktop-prefs.json') : null;
const index = path.join(CLIENT_ROOT, 'ui', 'index.html');
const indexUrl = pathToFileURL(index).href;

let host, unlock, window, tray = null, wakeWatcher = null, build = null, ENGINE_PATH = null;
const processStartedAtMs = Date.now();
let invokeMethods = new Set(), expectedRendererExit = false;
let closing = false, explicitQuit = false, shutdownStarted = false, shutdownComplete = false, pendingFocus = false, windowShown = false;
let prefs = normalizeDesktopPrefs(null);
let themeSyncSeq = 0;
let onNativeThemeUpdated = null;
const crashTimes = [];
const htmlPreviewStore = new Map(); // token -> { tabId, html }
const activeWebPreviewOrigins = new Set(); // exact origin string e.g. http://127.0.0.1:5173
const pickedWorkspacePaths = new Set(); // normalized paths explicitly picked via native folder dialog

function normalizePathKey(target) {
  const normalized = path.normalize(target);
  const root = path.parse(normalized).root;
  const trailingRe = process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const trimmed = normalized.length > root.length ? normalized.replace(trailingRe, '') : normalized;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSubpathRelative(rel) {
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function parseHtmlPreviewToken(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== `${HTML_PREVIEW_SCHEME}:` || parsed.hostname !== HTML_PREVIEW_HOST) return null;
    if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const match = /^\/([a-f0-9-]{36})$/.exec(parsed.pathname);
    if (!match) return null;
    const canonical = `${HTML_PREVIEW_SCHEME}://${HTML_PREVIEW_HOST}/${match[1]}`;
    return rawUrl === canonical ? match[1] : null;
  } catch {
    return null;
  }
}

function isActiveHtmlPreviewUrl(rawUrl) {
  const token = parseHtmlPreviewToken(rawUrl);
  return Boolean(token && htmlPreviewStore.has(token));
}

function isActiveWebPreviewOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || !activeWebPreviewOrigins.size) return false;
  try {
    return activeWebPreviewOrigins.has(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

function clearPreviewRegistries() {
  htmlPreviewStore.clear();
  activeWebPreviewOrigins.clear();
}

const withTimeout = (promise, ms, fallback) => new Promise(resolve => {
  const timer = setTimeout(() => resolve(fallback), ms);
  Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(fallback); });
});
const liveWindow = () => window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
const runInPage = (code, ms = 3000, fallback = null) => liveWindow() ? withTimeout(window.webContents.executeJavaScript(code), ms, fallback) : Promise.resolve(fallback);

function focusWindow() {
  const target = liveWindow();
  // 注意：最小化的窗口 isVisible() 也是 false，所以用“是否已完成首次显示”判断启动中。
  if (!target || !windowShown) { pendingFocus = true; return; }
  if (target.isMinimized()) target.restore();
  if (!target.isVisible()) target.show();
  // Windows 默认不允许后台进程抢前台；短暂置顶再取消是常用且无副作用的做法。
  target.setAlwaysOnTop(true); target.focus(); target.moveTop(); target.setAlwaysOnTop(false);
}

async function persistWindowState() {
  const target = liveWindow();
  if (!target || !windowStateFile) return;
  try { await saveWindowState(windowStateFile, { bounds: target.getNormalBounds(), maximized: target.isMaximized() }); }
  catch (error) { log.warn('window-state.save', error); }
}

// 偏好保存串行化：缩放与外观可能同时变化，后一次写入总以最新值为准。
let prefsQueue = Promise.resolve();
function persistPrefs() {
  if (!prefsFile) return prefsQueue;
  prefsQueue = prefsQueue.then(() => saveDesktopPrefs(prefsFile, prefs)).catch(error => log.warn('prefs.save', error));
  return prefsQueue;
}

// --- 退出：草稿确认 → 宿主关闭（引擎、终端）→ 子进程兜底清理 → 释放数据根锁 ---

async function shutdown(reason) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  const deadline = setTimeout(() => {
    try { unlock?.now(); } finally { app.exit(0); }
  }, SHUTDOWN_MS);
  log.info('exit.begin', { reason });
  try { await persistWindowState(); } catch (error) { log.warn('exit.window-state-failed', error); }
  try { await host?.close(); } catch (error) { log.error('exit.host-close-failed', error); }
  liveWindow()?.hide();
  if (onNativeThemeUpdated) {
    nativeTheme.removeListener('updated', onNativeThemeUpdated);
    onNativeThemeUpdated = null;
  }
  try { wakeWatcher?.close(); wakeWatcher = null; } catch { /* 忽略唤醒监听清理错误 */ }
  try { tray?.destroy(); tray = null; } catch { /* 忽略托盘清理错误 */ }
  try { unlock?.now(); } catch (error) { log.warn('exit.unlock-failed', error); }
  shutdownComplete = true;
  log.info('exit.done', { reason });
  clearTimeout(deadline);
  app.exit(0);
}

async function requestClose() {
  if (closing || shutdownStarted || shutdownComplete) return;
  closing = true;
  try {
    if (liveWindow()) {
      const draftsSaved = await runInPage('typeof window.independentAgentFlushDrafts === "function" ? window.independentAgentFlushDrafts().then(() => true) : false', 4000, false);
      if (!draftsSaved) log.warn('exit.draft-flush-unconfirmed');
      liveWindow()?.hide();
    }
    await shutdown('user');
  } catch (error) {
    explicitQuit = false;
    log.error('exit.request-failed', error);
    dialog.showErrorBox('暂时无法关闭', error.message);
  } finally { closing = false; }
}

// --- 未捕获异常：写日志（已脱敏），必要时提示，不吞掉也不刷屏 ---

let lastMainErrorNotice = 0;
function notifyMainError(error) {
  if (!app.isReady() || shutdownStarted || Date.now() - lastMainErrorNotice < 15000) return;
  lastMainErrorNotice = Date.now();
  const options = { type: 'error', title: 'The Code 内部错误', message: '程序内部出现了一个意外错误。',
    detail: `${error?.message ?? error}\n\n错误已记入诊断日志${log.file ? `：${log.file}` : ''}。可以继续使用；若界面表现异常，建议先保存手头的内容再重新启动。`,
    buttons: ['继续使用', '退出 The Code'], defaultId: 0, cancelId: 0, noLink: true };
  const shown = liveWindow() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
  void shown.then(({ response }) => { if (response === 1) void shutdown('main-error'); }).catch(() => {});
}
process.on('uncaughtException', error => { log.error('main.uncaught-exception', error); notifyMainError(error); });
process.on('unhandledRejection', reason => { log.error('main.unhandled-rejection', reason); });

// Update manifest: JSON with at least { "version": "x.y.z" }. Configured via
// THECODE_UPDATE_MANIFEST_URL (with silent fallback to legacy BAI_UPDATE_MANIFEST_URL).
// Never hardcode a personal or private domain in open-source builds.
const DEFAULT_UPDATE_MANIFEST_URL = '';
async function fetchUpdateStatus() {
  const manifestUrl = (process.env.THECODE_UPDATE_MANIFEST_URL || process.env.BAI_UPDATE_MANIFEST_URL || DEFAULT_UPDATE_MANIFEST_URL).trim();
  if (!manifestUrl) {
    return { status: 'unconfigured', source: null, downloadUrl: null, notesUrl: null, publishUrl: null, message: '尚未配置更新源地址。如需开启版本检查，请在环境变量 THECODE_UPDATE_MANIFEST_URL 中指定公开更新清单地址。' };
  }
  // S2-11（第四轮）：清单只有 version、连 url 都没有时的固定发布
  // 位置就是清单地址本身——它不是由域名推导的「主页」：第三轮把
  // origin 根地址当发布位置被复验否决（实测根地址 HTTP 400，且
  // 任意镜像的根地址也不会自动成为发布页）。清单地址是本函数
  // 刚刚成功抓取（HTTP 200 且含版本信息）的那个地址，可用性由
  // 本次请求自证；文案明说这是更新清单的固定发布地址。
  const publishUrl = manifestUrl;
  try {
    const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`更新源返回 ${response.status}`);
    const manifest = await response.json();
    const latest = String(manifest?.version ?? '');
    if (!latest) throw new Error('更新清单缺少 version 字段');
    const current = app.getVersion();
    const newer = latest.localeCompare(current, undefined, { numeric: true }) > 0;
    // S2-11: report where the update lives so the page can offer a real
    // link instead of a dead-end message. `url` is the documented
    // manifest field (see updates.sample.json); downloadUrl/notesUrl
    // are accepted as explicit alternatives.
    const downloadUrl = typeof manifest.downloadUrl === 'string' ? manifest.downloadUrl : typeof manifest.url === 'string' ? manifest.url : null;
    const notesUrl = typeof manifest.notesUrl === 'string' ? manifest.notesUrl : typeof manifest.releaseNotes === 'string' ? manifest.releaseNotes : null;
    return { status: newer ? 'available' : 'current', source: manifestUrl, downloadUrl, notesUrl, publishUrl, message: newer ? `有新版本可用：${latest}（当前 ${current}）。本应用不会自动下载，请按项目流程手动更新。${!downloadUrl && !notesUrl ? `新版信息在更新清单固定发布地址发布：${publishUrl}` : ''}` : `已经是最新版本（${current}）。` };
  } catch (error) { return { status: 'error', source: manifestUrl, downloadUrl: null, notesUrl: null, publishUrl: null, message: `暂时连不上更新源：${error.message}。请检查网络后重试；本应用不会自动下载更新。` }; }
}

// --- 缩放：Ctrl + = / - / 0 与 Ctrl + 滚轮，按固定档位，记住设置 ---

function applyZoom(factor, { persist = true } = {}) {
  prefs.zoomFactor = normalizeZoom(factor);
  liveWindow()?.webContents.setZoomFactor(prefs.zoomFactor);
  if (persist) { void persistPrefs(); buildMenu(); }
}
const zoomBy = direction => applyZoom(direction === 0 ? 1 : stepZoom(prefs.zoomFactor, direction));
function zoomKey(input) {
  if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return null;
  if (['=', '+'].includes(input.key) || input.code === 'NumpadAdd') return 1;
  if (['-', '_'].includes(input.key) || input.code === 'NumpadSubtract') return -1;
  if (input.key === '0' || input.code === 'Numpad0') return 0;
  return null;
}

const openSettings = section => { void runInPage(`window.independentAgentOpenSettings?.(${JSON.stringify(section)})`); };
function toggleMaximize() {
  const target = liveWindow();
  if (!target) return false;
  if (target.isFullScreen()) target.setFullScreen(false);
  else if (target.isMaximized()) target.unmaximize(); else target.maximize();
  return target.isMaximized();
}

// 菜单顺序与界面标题栏一致：文件(0) 编辑(1) 视图(2) 帮助(3)。
// 界面里的标题栏菜单按这些下标弹出同一份原生子菜单。
function buildMenu() {
  const percent = Math.round(prefs.zoomFactor * 100);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件', submenu: [
      { label: '程序与数据位置', click: () => openSettings('data') },
      { type: 'separator' },
      { label: '关闭窗口', accelerator: 'CommandOrControl+W', click: () => { liveWindow()?.close(); } },
      { label: '退出', click: () => { explicitQuit = true; void requestClose(); } },
    ] },
    { label: '编辑', submenu: [{ label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' }, { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' }] },
    { label: '视图', submenu: [
      // 快捷键由 before-input-event 统一处理（含小键盘），菜单只显示提示，避免重复触发。
      { label: '放大', accelerator: 'CommandOrControl+=', registerAccelerator: false, click: () => zoomBy(1) },
      { label: '缩小', accelerator: 'CommandOrControl+-', registerAccelerator: false, click: () => zoomBy(-1) },
      { label: '实际大小', accelerator: 'CommandOrControl+0', registerAccelerator: false, click: () => zoomBy(0) },
      { label: `当前缩放 ${percent}%`, enabled: false },
      { type: 'separator' },
      { label: '全屏', role: 'togglefullscreen' },
    ] },
    { label: '帮助', submenu: [
      { label: '关于 The Code', click: () => openSettings('about-settings') },
      { label: '检查更新', click: async () => {
        const status = await fetchUpdateStatus();
        if (liveWindow()) dialog.showMessageBox(window, { type: status.status === 'error' ? 'warning' : 'info', title: '检查更新', message: status.message, detail: build ? `当前构建：${build.display}` : undefined, buttons: ['关闭'], noLink: true });
      } },
      { label: '快捷键一览', click: () => openSettings('shortcuts') },
      { type: 'separator' },
      { label: '复制版本信息', enabled: Boolean(build), click: () => { if (build) clipboard.writeText(versionReport()); } },
      { label: '打开诊断日志文件夹', enabled: Boolean(log.file), click: async () => {
        const directory = path.dirname(log.file);
        await fs.mkdir(directory, { recursive: true }).catch(() => {});
        const failure = await shell.openPath(directory);
        if (failure) log.warn('menu.open-logs', failure);
      } },
    ] },
  ]));
}

function versionReport() {
  return [`The Code ${build.display}`, `版本 ${build.version}（${build.channelLabel}）`, `构建号 ${build.buildId ?? '无（源码直接运行）'}`,
    `构建时间 ${build.builtAt ?? '未知'}`, `源码提交 ${build.git.commit ?? '未知'}${build.git.dirty ? '（含未提交修改）' : ''}`,
    `Electron ${process.versions.electron} · ${process.platform}-${process.arch}`, `运行方式 ${layout?.mode === 'portable' ? '发行包' : '开发模式'}`].join('\n');
}

// --- 安全基线：主窗口禁止任意导航、开新窗口、挂 webview、下载；子帧仅允许受控本机回环预览 ---

function isAllowedLoopbackPreviewUrl(rawUrl, blockedPorts = []) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
    if (blockedPorts.includes(port)) return false;
    return true;
  } catch {
    return false;
  }
}

function blockedLocalPreviewPorts() {
  return [
    host?.localBridge?.actualPort,
    host?.localBridge?.config?.port,
    47891,
    host?.daemon?.actualPort,
    47892,
  ].filter(Number.isSafeInteger);
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-redirect', details => {
    const url = typeof details?.url === 'string' ? details.url : '';
    const allowed = details?.isMainFrame === false
      && isAllowedLoopbackPreviewUrl(url, blockedLocalPreviewPorts())
      && isActiveWebPreviewOrigin(url);
    if (!allowed) details.preventDefault();
  });
  contents.on('will-frame-navigate', details => {
    const url = typeof details?.url === 'string' ? details.url : '';
    const allowedHtml = details?.isMainFrame === false && isActiveHtmlPreviewUrl(url);
    const allowedWeb = details?.isMainFrame === false
      && isAllowedLoopbackPreviewUrl(url, blockedLocalPreviewPorts())
      && isActiveWebPreviewOrigin(url);
    if (!allowedHtml && !allowedWeb) details.preventDefault();
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  // 零副作用拒绝：所有外链严格走主帧验证的 agent:open-external IPC，绝不在新窗口钩子中触发外部打开。
  contents.setWindowOpenHandler(() => { return { action: 'deny' }; });
});

if (layoutError) {
  // 数据根参数不合法：不取单实例锁、不加载宿主，直接说明并退出。
  app.whenReady().then(() => startupFailed(layoutError));
} else if (!app.requestSingleInstanceLock()) {
  if (!backgroundLaunch && RUNTIME_ROOT) sendWakeSignal(RUNTIME_ROOT);
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => { log.info('second-instance'); if (!isBackgroundLaunch(argv.slice(1))) focusWindow(); });
  app.on('child-process-gone', (_event, details) => log.warn('child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name }));
  app.whenReady().then(startApp).catch(startupFailed);
  app.on('window-all-closed', () => { if (explicitQuit || !tray) app.quit(); });
  app.on('before-quit', event => {
    explicitQuit = true;
    if (shutdownComplete || !host) return;
    event.preventDefault(); void requestClose();
  });
}

async function startupFailed(error) {
  log.error('startup.failed', error);
  const info = describeStartupFailure(error, { runtimeRoot: RUNTIME_ROOT, mode: layout?.mode });
  try {
    liveWindow()?.hide();
    const buttons = ['退出', '复制错误信息'];
    if (info.canOpenRoot) buttons.push('打开数据目录');
    const { response } = await dialog.showMessageBox({ type: 'error', title: info.title, message: info.message, detail: info.detail, buttons, defaultId: 0, cancelId: 0, noLink: true });
    if (response === 1) clipboard.writeText(`${info.title}\n${info.message}\n\n${info.detail}${build ? `\n\n构建：${build.display}` : ''}`);
    if (response === 2 && RUNTIME_ROOT) await shell.openPath(RUNTIME_ROOT);
  } catch { dialog.showErrorBox(info.title, `${info.message}\n\n${info.detail}`); }
  try { wakeWatcher?.close(); wakeWatcher = null; } catch { /* 尽力清理 */ }
  try { await withTimeout(host?.close(), 10000, null); } catch { /* 尽力清理 */ }
  try { if (unlock) await unlock(); } catch { /* 尽力清理 */ }
  shutdownComplete = true;
  liveWindow()?.destroy();
  app.quit();
}

async function startApp() {
  const [hostModule, { conversationToMarkdown }, { WORKSPACE_METHODS }, { HISTORY_METHODS }, { LOCAL_CONVERSATION_METHODS }, { PROJECT_SNAPSHOT_METHODS }, { WORKTREE_METHODS }] = await Promise.all([
    import('../src/agent-host.mjs'), import('../src/conversation-export.mjs'), import('../src/workspace.mjs'),
    import('../src/history-archives.mjs'), import('../src/local-conversations.mjs'), import('../src/project-snapshots.mjs'),
    import('../src/worktree-manager.mjs'),
  ]);
  const { AgentHost } = hostModule;
  build = hostModule.BUILD_IDENTITY; ENGINE_PATH = hostModule.ENGINE_PATH;
  // 渲染进程可调用的宿主方法白名单（test/desktop-methods.test.mjs 按此文本核对）。
  const methods = new Set(['draftList', 'draftSave', 'draftDelete', 'followupList', 'followupSave', 'followupDelete', 'followupHold', 'state', 'configure', 'selectProfile', 'projectCreate', 'projectRename', 'projectUpdate', 'projectRepoint', 'projectSwitch', 'projectRemove', 'connect', 'disconnect', 'forgetKey', 'newThread', 'resumeThread', 'send', 'steer', 'compactThread', 'modelPreferences', 'setThreadModel', 'setThreadPermission', 'modelsRefresh', 'relayModels', 'reviewSubmission', 'interrupt', 'approve', 'saveRules', 'saveMemory', 'deleteMemory', 'extensionPreview', 'extensionImport', 'extensionSetEnabled', 'extensionRemove', 'mcpSave', 'mcpRemove', 'mcpSetToken', 'extensionsRefresh', ...WORKSPACE_METHODS, ...HISTORY_METHODS, ...LOCAL_CONVERSATION_METHODS]);
  for (const method of ['answerQuestions', 'acknowledgeIntentReview', 'conversationDefaults', 'saveComposerPreference', 'autoMemorySetEnabled', 'autoMemoryUndoBatch', 'extensionSkillBody', 'pluginCatalog', 'pluginSources', 'pluginProbe', 'pluginProbeRemote', 'pluginInstall', 'pluginRemove', 'pluginReport', 'modelChoices', 'setModelChoice']) methods.add(method);
  for (const method of [...PROJECT_SNAPSHOT_METHODS, ...WORKTREE_METHODS, 'saveChatPosition', 'openLocalThread', 'allowChat', 'threadMoveProject', 'threadFork']) methods.add(method);
  for (const method of ['localBridgeGetState', 'localBridgeSetEnabled', 'localBridgeCreateToken', 'localBridgeUpdateToken', 'localBridgeRevokeToken', 'localBridgeClearLogs', 'localBridgeListClients', 'localBridgeConnectClient', 'localBridgeDisconnectClient', 'localBridgeSetTrustedRoots', 'resolveDirectoryGrant', 'remoteNodeGetState', 'remoteNodeConfigure', 'remoteNodeSetEnabled', 'remoteNodeDisconnect', 'sqliteStats', 'sqliteImportLegacy', 'projectResumeSummary', 'dismissRecoveryNotice', 'retryLastTurn', 'nativeReadOnlyTool']) methods.add(method);
  for (const method of ['providerList', 'providerUpsert', 'providerDelete', 'acpConfigList', 'acpConfigUpsert', 'acpConfigDelete', 'engineCapabilities', 'pluginIsolationStatus', 'pluginRuntimeStatus', 'pluginRuntimeStart', 'pluginRuntimeStop', 'pluginSecretSet', 'pluginSecretDelete', 'pluginSecretKeys', 'componentsStatus', 'componentInstall', 'componentCancel', 'componentVerify']) methods.add(method);
  for (const method of ['setExternalPreferenceFile', 'searchMemories', 'readMemories', 'probeRelayHealth', 'probeAllRelaysHealth', 'dismissRelayHealthWarning', 'generateDiagnosticBundle']) methods.add(method);
  for (const method of hostModule.AUTOMATION_METHODS) methods.add(method);
  invokeMethods = methods;
  log.info('start', { build: build.display, mode: layout.mode, dataMode: layout.dataMode, electron: process.versions.electron, pid: process.pid });

  wakeWatcher = watchWakeSignal(RUNTIME_ROOT, () => { log.info('wake-signal'); focusWindow(); }, { minTimestampMs: processStartedAtMs });
  // 同一 codec（Electron safeStorage / DPAPI）供两处使用：中转凭据存储与
  // 设备身份私钥加密存储（S2-1）——宿主在装配身份时用它做一次性迁移与日常加载。
  const credentialCodec = {
    available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: value => safeStorage.encryptString(value),
    decrypt: value => safeStorage.decryptString(value),
  };
  const envBridgePort = process.env.BAI_BRIDGE_PORT !== undefined && process.env.BAI_BRIDGE_PORT !== ''
    ? Number.parseInt(process.env.BAI_BRIDGE_PORT, 10)
    : null;
  const explicitLocalBridgePort = trialMode
    ? 0
    : (Number.isSafeInteger(envBridgePort) && envBridgePort >= 0 && envBridgePort <= 65535 ? envBridgePort : undefined);
  const autoSyncBridgeClients = !trialMode && process.env.BAI_NO_BRIDGE_SYNC !== '1';
  const localBridgeLauncherSpec = trialMode ? null : {
    mode: 'electron-background',
    execPath: process.execPath,
    args: app.isPackaged
      ? ['--bai-data-root', RUNTIME_ROOT, '--background']
      : [CLIENT_ROOT, '--bai-data-root', RUNTIME_ROOT, '--background'],
    envFlags: {},
    dataRoot: RUNTIME_ROOT,
  };
  host = await new AgentHost({
    runtimeRoot: RUNTIME_ROOT,
    credentialCodec,
    enableUserQuestions: true,
    enableRelaySelection: true,
    enableDirectoryGrant: true,
    directoryGrantGetUiMode: () => {
      const target = liveWindow();
      return (target && target.isVisible() && !target.isMinimized()) ? 'interactive' : 'tray';
    },
    directoryGrantOnNotification: ({ caller, projectName, projectPath }) => {
      if (!Notification.isSupported?.()) return false;
      try {
        const notice = new Notification({
          title: 'The Code · 目录访问待确认',
          body: `${caller} 请求访问「${projectName || projectPath}」，点击打开窗口确认授权。`,
        });
        notice.on('click', () => focusWindow());
        notice.show();
        return true;
      } catch (error) {
        log.warn('directory-grant.notify-failed', error);
        return false;
      }
    },
    localBridgeLauncherSpec,
    manageDaemonLock: true,
    enableDaemonHttp: !trialMode,
    daemonPort: trialMode ? 0 : 47892,
    autoSyncBridgeClients,
    ...(explicitLocalBridgePort !== undefined ? { localBridgePort: explicitLocalBridgePort } : {}),
  }).init({ background: backgroundLaunch });
  unlock = host.daemon?.runtimeUnlock ?? null;
  if (host.daemonPortFallback) {
    log.warn('daemon.port-fallback', host.daemonPortFallback);
  }
  if (trialMode && seedReadonlyFrom && host.primaryDb) {
    try {
      const { importLegacyDataReadOnly, projectSeededCatalogToProfileStore } = await import('../src/v3/legacy-importer.mjs');
      const stats = host.primaryDb.stats();
      if ((stats?.sessions ?? 0) === 0) {
        const rep = await importLegacyDataReadOnly({
          sourceDataRoot: seedReadonlyFrom,
          store: host.primaryDb,
          secrets: host.secrets(),
        });
        log.info('trial.seed-readonly', {
          importedSessions: rep.importedSessions,
          partialSessions: rep.partialSessions,
          totalMessages: rep.totalMessages,
        });
      }
      if (Object.keys(host.store.index.profiles).length === 0 && Object.keys(host.store.index.projects).length === 0) {
        const projRep = await projectSeededCatalogToProfileStore({
          sourceDataRoot: seedReadonlyFrom,
          store: host.store,
          primaryDb: host.primaryDb,
          secrets: host.secrets(),
        });
        if (projRep.projected) {
          host.publish();
          log.info('trial.seed-catalog', projRep);
        }
      }
    } catch (seedErr) {
      log.warn('trial.seed-readonly-failed', seedErr);
    }
  }
  prefs = await readDesktopPrefs(prefsFile);
  nativeTheme.themeSource = prefs.theme;
  const restored = await readWindowState(windowStateFile, screen.getAllDisplays().map(display => display.workArea));
  buildMenu();

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setDevicePermissionHandler(() => false);
  session.defaultSession.on('will-download', (event, item) => { event.preventDefault(); log.warn('download.blocked', { mime: item.getMimeType() }); });
  // The renderer only loads packaged local assets; it never connects to the relay itself.
  const allowedFiles = ['index.html', 'style.css', 'brand-mark.png', 'brand-mark-dark.png', 'app.mjs', 'workflow.mjs', 'draft-persistence.mjs', 'appearance.mjs', 'quick-connect.mjs', 'relay-models.mjs', 'quick-connect.css', 'conversation-find.mjs', 'conversation-find.css', 'messages.mjs', 'markdown.mjs', 'keymap.mjs', 'extensions.mjs', 'extensions.css', 'vendor/markdown-it.mjs', 'vendor/terminal.mjs', 'vendor/xterm.mjs', 'vendor/addon-fit.mjs', 'vendor/xterm.css'].map(name => pathToFileURL(path.join(CLIENT_ROOT, 'ui', name)).href);
  allowedFiles.push(pathToFileURL(path.join(CLIENT_ROOT, 'ui', 'preference-command.mjs')).href);
  session.defaultSession.protocol.handle(HTML_PREVIEW_SCHEME, request => {
    if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
    const token = parseHtmlPreviewToken(request.url);
    const entry = token ? htmlPreviewStore.get(token) : null;
    if (!entry) return new Response('Not Found', { status: 404 });
    return new Response(entry.html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': HTML_PREVIEW_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      },
    });
  });
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const targetWin = liveWindow();
    const mainFrame = targetWin?.webContents?.mainFrame ?? null;
    const sameWebContents = !details.webContentsId || (targetWin && details.webContentsId === targetWin.webContents.id);
    if (allowedFiles.includes(details.url)) {
      const allowedContext = sameWebContents && (
        details.resourceType === 'mainFrame'
        || Boolean(mainFrame && details.frame === mainFrame)
      );
      callback({ cancel: !allowedContext });
      return;
    }
    // 默认拒绝缺少来源帧信息（!details.frame）或无法识别主帧的未知请求（fail-closed），严防绕过子帧来源隔离。
    if (!details.frame || !mainFrame || !sameWebContents) { callback({ cancel: true }); return; }
    const isSubframeRequest = details.resourceType !== 'mainFrame' && details.frame !== mainFrame;
    if (details.resourceType === 'subFrame' && isSubframeRequest && isActiveHtmlPreviewUrl(details.url)) {
      callback({ cancel: false });
      return;
    }
    const allowLoopbackSubframe = isSubframeRequest
      && isAllowedLoopbackPreviewUrl(details.url, blockedLocalPreviewPorts())
      && isActiveWebPreviewOrigin(details.url);
    callback({ cancel: !allowLoopbackSubframe });
  });

  const launchVisual = resolveLaunchWindowOptions({
    theme: prefs.theme,
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    savedBackground: prefs.background,
  });
  const appDisplayTitle = trialMode ? 'The Code · V3 临时试用' : 'The Code';
  const appIconPath = resolveUnpackedAsset('desktop', 'icons', 'independent-agent.ico');
  window = new BrowserWindow({
    title: appDisplayTitle, frame: false, ...restored.bounds, minWidth: Math.min(860, restored.bounds.width), minHeight: Math.min(640, restored.bounds.height),
    icon: appIconPath,
    // Win11 启用原生 Mica 云母透底（不开启无边框透明窗口），并保留极净微白 #f9f9fa / 深色 #131312 兜底色。
    backgroundColor: launchVisual.backgroundColor,
    ...(launchVisual.mica ? { backgroundMaterial: 'mica' } : {}),
    show: false, autoHideMenuBar: true,
    webPreferences: { preload: path.join(CLIENT_ROOT, 'desktop', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, navigateOnDragDrop: false, spellcheck: false },
  });
  // Applying the saved outer bounds also avoids constructor rounding drift at Windows DPI scaling.
  window.setBounds(restored.bounds);
  // 系统托盘常驻：点窗口右上角 × 直接收进托盘不打断后台任务；彻底退出只在托盘菜单或应用退出。
  const initTray = () => {
    if (process.env.BAI_DISABLE_TRAY === '1' || tray) return;
    try {
      const iconPath = appIconPath;
      const fallbackPath = path.join(CLIENT_ROOT, 'ui', 'brand-mark.png');
      let icon = nativeImage.createFromPath(iconPath);
      if (icon.isEmpty()) icon = nativeImage.createFromPath(fallbackPath);
      tray = new Tray(icon);
      tray.setToolTip(appDisplayTitle);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: `打开 ${appDisplayTitle}`, click: () => focusWindow() },
        { type: 'separator' },
        { label: `退出 ${appDisplayTitle}`, click: () => { explicitQuit = true; void requestClose(); } },
      ]));
      tray.on('click', () => focusWindow());
      tray.on('double-click', () => focusWindow());
    } catch (error) {
      log.warn('tray.init-failed', error);
      tray = null;
    }
  };
  const updateTrayTooltip = state => {
    if (!tray || tray.isDestroyed()) return;
    const approvals = state?.approvalThreads?.length || state?.approvals?.length || 0;
    const running = host?.runningConversationCount ?? (state?.activeTurn ? 1 : 0);
    const tip = approvals ? `${appDisplayTitle} · 等待审批（${approvals}）` : running ? `${appDisplayTitle} · 任务运行中（${running}）` : appDisplayTitle;
    try { tray.setToolTip(tip); } catch { /* ignore */ }
  };
  const hideToTray = () => {
    const target = liveWindow();
    if (!target) return;
    void runInPage('typeof window.independentAgentFlushDrafts === "function" ? window.independentAgentFlushDrafts() : null', 2000, null);
    void persistWindowState();
    target.hide();
    log.info('window.hidden-to-tray');
  };
  initTray();

  window.on('close', event => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (!explicitQuit && prefs.closeAction !== 'quit' && tray && process.env.BAI_DISABLE_TRAY !== '1') {
      hideToTray();
      return;
    }
    void requestClose();
  });
  window.on('session-end', () => { log.info('session-end'); void shutdown('session-end'); });
  const sendMaximized = () => { if (liveWindow()) window.webContents.send('agent:window-maximized', window.isMaximized()); };
  for (const name of ['maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) window.on(name, sendMaximized);
  let boundsTimer = null;
  const scheduleBoundsSave = () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(() => { void persistWindowState(); }, 800); };
  for (const name of ['resized', 'moved', 'maximize', 'unmaximize']) window.on(name, scheduleBoundsSave);
  const keepOnScreen = () => {
    const target = liveWindow();
    if (!target || target.isMaximized() || target.isFullScreen() || target.isMinimized()) return;
    const next = relocateIfHidden(target.getBounds(), screen.getAllDisplays().map(display => display.workArea));
    if (next) { log.info('window.relocated', next); target.setBounds(next); }
  };
  for (const name of ['display-removed', 'display-metrics-changed']) screen.on(name, () => setTimeout(keepOnScreen, 300));

  const contents = window.webContents;
  const fallbackCanvasHex = theme => {
    const effective = theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme;
    return effective === 'dark' ? MICA_FALLBACK_BACKGROUND.dark : MICA_FALLBACK_BACKGROUND.light;
  };
  let micaActive = launchVisual.mica;
  const effectiveThemeNow = () => (prefs.theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : prefs.theme);
  const injectVisualAttributes = () => {
    const themeVal = JSON.stringify(effectiveThemeNow());
    const modeVal = JSON.stringify(prefs.theme);
    const micaSnippet = micaActive
      ? 'document.documentElement.dataset.mica = "true";'
      : 'delete document.documentElement.dataset.mica;';
    return runInPage(`document.documentElement.dataset.theme = ${themeVal}; document.documentElement.dataset.themeMode = ${modeVal}; ${micaSnippet}`, 1000, null);
  };
  const syncWindowMaterial = backgroundHex => {
    const target = liveWindow();
    if (!target) return;
    if (micaActive) {
      try {
        target.setBackgroundMaterial('mica');
        return;
      } catch {
        micaActive = false;
        void runInPage('delete document.documentElement.dataset.mica', 1000, null);
      }
    }
    target.setBackgroundColor(backgroundHex);
  };
  if (micaActive) {
    // 启动前验证原生 Mica 材质是否真可用，降级时立刻切回兜底底色防止黑屏。
    syncWindowMaterial(launchVisual.fallbackBackground);
  }
  contents.on('before-input-event', (event, input) => {
    const direction = zoomKey(input);
    if (direction === null) return;
    event.preventDefault(); zoomBy(direction);
  });
  contents.on('zoom-changed', (_event, direction) => zoomBy(direction === 'in' ? 1 : -1));
  contents.on('dom-ready', () => {
    void injectVisualAttributes();
  });
  contents.on('did-finish-load', () => {
    applyZoom(prefs.zoomFactor, { persist: false });
    void injectVisualAttributes();
  });
  contents.on('render-process-gone', (_event, details) => { clearPreviewRegistries(); void rendererGone(details); });
  contents.on('unresponsive', () => { void rendererUnresponsive(); });
  contents.on('responsive', () => { unresponsiveDialog?.abort(); unresponsiveDialog = null; log.info('renderer.responsive'); });
  contents.on('preload-error', (_event, preloadPath, error) => log.error('renderer.preload-error', error));

  window.on('closed', () => { clearPreviewRegistries(); });
  const trusted = event => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === indexUrl;
  if (onNativeThemeUpdated) {
    nativeTheme.removeListener('updated', onNativeThemeUpdated);
  }
  onNativeThemeUpdated = () => {
    if (prefs.theme !== 'system' || closing || shutdownStarted || !liveWindow()) return;
    const background = fallbackCanvasHex('system');
    syncWindowMaterial(background);
    if (prefs.background !== background) {
      prefs = { ...prefs, background };
      void persistPrefs();
    }
  };
  nativeTheme.on('updated', onNativeThemeUpdated);
  ipcMain.handle('agent:set-theme', async (event, theme) => {
    if (closing || shutdownStarted || !trusted(event) || !['light', 'dark', 'system'].includes(theme)) throw new Error('外观选择无效。');
    const seq = ++themeSyncSeq;
    // 先写 prefs.theme 再切 nativeTheme，避免同步触发 onNativeThemeUpdated 时读到旧模式
    prefs = { ...prefs, theme };
    nativeTheme.themeSource = theme;
    let background = fallbackCanvasHex(theme);
    if (theme !== 'system') {
      const rawBg = await runInPage('getComputedStyle(document.documentElement).getPropertyValue("--shell-fallback").trim() || getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim()', 1000, null);
      if (seq !== themeSyncSeq || closing || shutdownStarted || !liveWindow()) return theme;
      background = cssColorToHex(rawBg) ?? background;
    }
    syncWindowMaterial(background);
    if (prefs.background !== background) { prefs = { ...prefs, background }; }
    void persistPrefs();
    return theme;
  });
  ipcMain.handle('agent:get-desktop-prefs', event => {
    if (!trusted(event)) throw new Error('来源无效。');
    return { closeAction: prefs.closeAction, theme: prefs.theme };
  });
  ipcMain.handle('agent:set-close-action', (event, closeAction) => {
    if (closing || !trusted(event) || !['tray', 'quit'].includes(closeAction)) throw new Error('关闭行为选项无效。');
    if (prefs.closeAction !== closeAction) {
      prefs = { ...prefs, closeAction };
      void persistPrefs();
    }
    return prefs.closeAction;
  });
  ipcMain.handle('agent:window-minimize', event => {
    if (!trusted(event)) throw new Error('来源无效。');
    window.minimize();
  });
  ipcMain.handle('agent:window-toggle-maximize', event => {
    if (!trusted(event)) throw new Error('来源无效。');
    return toggleMaximize();
  });
  ipcMain.handle('agent:window-close', event => {
    if (!trusted(event)) throw new Error('来源无效。');
    // Goes through the same 'close' interception as the native frame button:
    // requestClose() flushes drafts and shuts the host down before quitting.
    window.close();
  });
  ipcMain.handle('agent:window-state', event => {
    if (!trusted(event)) throw new Error('来源无效。');
    return { maximized: window.isMaximized(), minimized: window.isMinimized() };
  });
  ipcMain.handle('agent:window-menu', (event, index, x, y) => {
    if (closing || !trusted(event) || ![0, 1, 2, 3].includes(index)
      || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error('菜单请求无效。');
    const [width, height] = window.getContentSize();
    // 页面坐标是 CSS 像素；缩放后要换算回窗口坐标，菜单才会出现在按钮下方。
    const zoom = window.webContents.getZoomFactor() || 1;
    Menu.getApplicationMenu()?.items[index]?.submenu?.popup({
      window, x: Math.max(0, Math.min(width - 1, Math.round(x * zoom))),
      y: Math.max(0, Math.min(height - 1, Math.round(y * zoom))),
    });
  });
  ipcMain.handle('agent:menu-action', async (event, actionName) => {
    if (!trusted(event) || typeof actionName !== 'string') throw new Error('菜单操作无效。');
    if (actionName === 'quit') {
      if (closing || shutdownStarted || shutdownComplete) return false;
      explicitQuit = true;
      void requestClose();
      return true;
    }
    if (closing || shutdownStarted || shutdownComplete) throw new Error('窗口正在关闭。');
    const target = liveWindow();
    if (!target) return false;
    switch (actionName) {
      case 'undo': target.webContents.undo(); return true;
      case 'redo': target.webContents.redo(); return true;
      case 'cut': target.webContents.cut(); return true;
      case 'copy': target.webContents.copy(); return true;
      case 'paste': target.webContents.paste(); return true;
      case 'selectAll': target.webContents.selectAll(); return true;
      case 'zoom-in': zoomBy(1); return { zoomPercent: Math.round(prefs.zoomFactor * 100) };
      case 'zoom-out': zoomBy(-1); return { zoomPercent: Math.round(prefs.zoomFactor * 100) };
      case 'zoom-reset': zoomBy(0); return { zoomPercent: Math.round(prefs.zoomFactor * 100) };
      case 'reload':
        await runInPage('typeof window.independentAgentFlushDrafts === "function" ? window.independentAgentFlushDrafts() : null', 1500, null);
        void reloadInterface();
        return true;
      case 'toggle-devtools': target.webContents.toggleDevTools(); return true;
      case 'toggle-fullscreen': target.setFullScreen(!target.isFullScreen()); return target.isFullScreen();
      case 'copy-version': if (build) clipboard.writeText(versionReport()); return Boolean(build);
      case 'open-logs': {
        if (!log.file) return false;
        const directory = path.dirname(log.file);
        await fs.mkdir(directory, { recursive: true }).catch(() => {});
        const failure = await shell.openPath(directory);
        if (failure) log.warn('menu.open-logs', failure);
        return !failure;
      }
      case 'check-update': {
        const status = await fetchUpdateStatus();
        if (liveWindow()) {
          await dialog.showMessageBox(window, {
            type: status.status === 'error' ? 'warning' : 'info',
            title: '检查更新',
            message: status.message,
            detail: build ? `当前构建：${build.display}` : undefined,
            buttons: ['关闭'],
            noLink: true,
          });
        }
        return status;
      }
      default:
        throw new Error('不支持的菜单操作。');
    }
  });
  ipcMain.handle('agent:open-external', async (event, value) => {
    const url = externalUrl(value);
    if (closing || !trusted(event) || !url) throw new Error('此链接无法打开。');
    await shell.openExternal(url);
  });
  ipcMain.handle('agent:preview-register-html', (event, params) => {
    if (closing || !trusted(event) || !params || typeof params !== 'object') throw new Error('来源无效。');
    const tabId = typeof params.tabId === 'string' && params.tabId.length > 0 && params.tabId.length <= 128 ? params.tabId : null;
    const html = typeof params.html === 'string' ? params.html : null;
    if (!tabId || html === null || Buffer.byteLength(html, 'utf8') > HTML_PREVIEW_MAX_BYTES) {
      throw new Error('预览内容无效或超过大小上限。');
    }
    for (const [existingToken, entry] of htmlPreviewStore.entries()) {
      if (entry.tabId === tabId) htmlPreviewStore.delete(existingToken);
    }
    while (htmlPreviewStore.size >= HTML_PREVIEW_MAX_ENTRIES) {
      const oldest = htmlPreviewStore.keys().next().value;
      if (!oldest) break;
      htmlPreviewStore.delete(oldest);
    }
    const token = randomUUID();
    htmlPreviewStore.set(token, { tabId, html });
    return { token, url: `${HTML_PREVIEW_SCHEME}://${HTML_PREVIEW_HOST}/${token}` };
  });
  ipcMain.handle('agent:preview-unregister-html', (event, params) => {
    if (!trusted(event)) throw new Error('来源无效。');
    if (!params || typeof params !== 'object') { htmlPreviewStore.clear(); return true; }
    if (typeof params.token === 'string' && params.token) htmlPreviewStore.delete(params.token);
    else if (typeof params.tabId === 'string' && params.tabId) {
      for (const [existingToken, entry] of htmlPreviewStore.entries()) {
        if (entry.tabId === params.tabId) htmlPreviewStore.delete(existingToken);
      }
    } else {
      htmlPreviewStore.clear();
    }
    return true;
  });
  ipcMain.handle('agent:preview-set-web-origins', (event, params) => {
    if (!trusted(event)) throw new Error('来源无效。');
    const list = Array.isArray(params?.origins) ? params.origins : [];
    const blocked = blockedLocalPreviewPorts();
    const next = new Set();
    for (const raw of list.slice(0, 16)) {
      if (typeof raw !== 'string' || !isAllowedLoopbackPreviewUrl(raw, blocked)) continue;
      next.add(new URL(raw).origin);
    }
    activeWebPreviewOrigins.clear();
    for (const origin of next) activeWebPreviewOrigins.add(origin);
    return [...activeWebPreviewOrigins];
  });
  const isTrustedProjectSelectionPath = async candidate => {
    assertSafeAbsolutePath(candidate, '请选择合法的本地项目目录。');
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real) return false;
    const realKey = normalizePathKey(real);
    if (pickedWorkspacePaths.has(realKey)) return true;
    const st = host.state();
    const existingRoots = [...(st.projects ?? []).map(p => p.path), st.settings?.workspacePath, st.defaultWorkspace].filter(Boolean);
    for (const root of existingRoots) {
      const realRoot = await fs.realpath(root).catch(() => null);
      if (realRoot && normalizePathKey(realRoot) === realKey) return true;
    }
    return false;
  };
  ipcMain.handle('agent:invoke', async (event, method, params) => {
    if ((closing && !['draftSave', 'draftDelete', 'saveChatPosition'].includes(method)) || !trusted(event) || typeof method !== 'string' || !invokeMethods.has(method)) throw new Error('此操作不受支持。');
    if (trialMode && ['localBridgeSetEnabled', 'localBridgeConnectClient', 'localBridgeDisconnectClient'].includes(method)) {
      throw new Error('临时试用模式下已隔离本地桥接，禁止抢占正式端口或改写外部客户端配置。');
    }
    if (['projectCreate', 'projectRepoint', 'projectUpdate', 'threadMoveProject'].includes(method) && typeof params?.path === 'string' && params.path.trim()) {
      const ok = await isTrustedProjectSelectionPath(params.path);
      if (!ok) throw new Error('请通过系统文件夹选择器选择项目目录。');
    }
    return host.invoke(method, params);
  });
  ipcMain.handle('agent:choose-workspace', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, { title: '选择工作目录', properties: ['openDirectory'], defaultPath: host.state().settings?.workspacePath ?? host.state().defaultWorkspace });
    if (result.canceled || !result.filePaths[0]) return null;
    const picked = result.filePaths[0];
    try {
      assertSafeAbsolutePath(picked);
      pickedWorkspacePaths.add(normalizePathKey(picked));
      const realPicked = await fs.realpath(picked).catch(() => null);
      if (realPicked) pickedWorkspacePaths.add(normalizePathKey(realPicked));
    } catch {
      return null;
    }
    return picked;
  });
  ipcMain.handle('agent:choose-extension-source', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, { title: '选择技能或插件文件夹', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('agent:choose-history-source', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, { title: '选择包含 sessions 的历史来源文件夹', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('agent:choose-attachments', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, { title: '选择附件文件', properties: ['openFile', 'multiSelections'] });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle('agent:choose-checksums-file', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, {
      title: '选择组件校验清单（JSON）',
      properties: ['openFile'],
      filters: [{ name: 'JSON 校验清单', extensions: ['json'] }],
    });
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
  ipcMain.handle('agent:choose-preference-file', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const result = await dialog.showOpenDialog(window, {
      title: '选择本机核心偏好 Markdown 文件（只读直连）',
      properties: ['openFile'],
      filters: [{ name: 'Markdown / 文本文件', extensions: ['md', 'markdown', 'txt'] }],
    });
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
  ipcMain.handle('agent:export-diagnostic-bundle', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const generated = await host.generateDiagnosticBundle();
    const saved = await dialog.showSaveDialog(window, {
      title: '导出脱敏诊断包（不含密钥、个人路径与对话正文）',
      defaultPath: generated.filename,
      filters: [{ name: 'JSON 诊断包', extensions: ['json'] }],
    });
    if (saved.canceled || !saved.filePath) return { canceled: true };
    const written = await writeDiagnosticBundleFile(saved.filePath, generated.json);
    return { canceled: false, path: written.path, bytes: written.bytes, hygiene: generated.hygiene };
  });
  ipcMain.handle('agent:paste-composer-text', event => {
    if (closing || !trusted(event) || !window.isFocused()) throw new Error('来源无效。');
    return clipboard.readText().slice(0, 50_000);
  });
  ipcMain.handle('agent:check-update', async event => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    return fetchUpdateStatus();
  });
  ipcMain.handle('agent:open-path', async (event, value) => {
    if (closing || !trusted(event) || typeof value !== 'string') throw new Error('来源无效。');
    // S2-10: only the app's own data root, default workspace, or components cache dir may be
    // opened from the renderer -- never an arbitrary path.
    const hostState = host.state();
    const allowed = [hostState.profileRoot, hostState.defaultWorkspace, hostState.components?.componentsDir].filter(Boolean);
    if (!allowed.includes(value)) throw new Error('只能打开应用的数据目录、默认工作目录或组件缓存目录。');
    const failure = await shell.openPath(value);
    if (failure) throw new Error(failure);
    return true;
  });
  const SAFE_LOCAL_OPEN_EXTS = new Set(['.md', '.markdown', '.txt', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.json', '.csv', '.log']);
  const resolveAllowedProjectTarget = async (rawPath, { allowFile = false } = {}) => {
    // 零 I/O 前统一拦截 UNC、设备命名空间、ADS 与控制字符，并复用 Workspace 唯一根授权集合。
    assertSafeAbsolutePath(rawPath, '路径无效。');
    const realTarget = await fs.realpath(rawPath).catch(() => null);
    if (!realTarget) throw new Error('目标路径不存在。');
    const stat = await fs.stat(realTarget).catch(() => null);
    if (!stat || (!stat.isDirectory() && !(allowFile && stat.isFile()))) {
      throw new Error('目标路径不可打开。');
    }
    const allowedCheck = await host.workspace.isRootAuthorized(realTarget);
    if (!allowedCheck) throw new Error('只能打开已登记项目目录或其内部文件。');
    const roots = [...(host.workspace.allowedRoots?.() ?? [])].filter(Boolean);
    let matchedRel = null;
    for (const root of roots) {
      try { assertSafeAbsolutePath(root); } catch { continue; }
      const realRoot = await fs.realpath(root).catch(() => null);
      if (!realRoot) continue;
      const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
      const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
      const rel = path.relative(cmpRoot, cmpTarget);
      if (isSubpathRelative(rel)) { matchedRel = path.relative(realRoot, realTarget); break; }
    }
    if (matchedRel === null) throw new Error('只能打开已登记项目目录或其内部文件。');
    const targetSegments = realTarget.slice(path.parse(realTarget).root.length).split(path.sep).filter(Boolean);
    const relSegments = matchedRel ? matchedRel.split(path.sep).filter(Boolean) : [];
    if (
      targetSegments.some(seg => /^\.codex(?:-switcher)?$/i.test(seg) || isProtectedWorkspaceName(seg))
      || relSegments.some(seg => isProtectedWorkspaceName(seg))
    ) {
      throw new Error('受保护的凭据或系统目录不允许直接打开。');
    }
    return { realTarget, isFile: stat.isFile() };
  };
  ipcMain.handle('agent:open-in-app', async (event, params) => {
    if (closing || !trusted(event) || !params || typeof params !== 'object') throw new Error('来源无效。');
    const { target, path: rawPath } = params;
    if (!['vscode', 'explorer', 'terminal'].includes(target)) throw new Error('不支持的打开方式。');
    const { realTarget, isFile } = await resolveAllowedProjectTarget(rawPath, { allowFile: target !== 'terminal' });
    const dir = isFile ? path.dirname(realTarget) : realTarget;
    if (target === 'explorer') {
      if (isFile) { shell.showItemInFolder(realTarget); return true; }
      const failure = await shell.openPath(realTarget);
      if (failure) throw new Error(failure);
      return true;
    }
    const openExternalApp = async (file, args) => {
      try {
        await spawnExternalDetached(file, args, { cwd: dir });
        return true;
      } catch (error) {
        log.warn('open-in-app.spawn-failed', error);
        throw error;
      }
    };
    if (target === 'vscode') {
      const candidates = [
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe') : '',
        'C:\\Program Files\\Microsoft VS Code\\Code.exe',
        'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
      ].filter(Boolean);
      const exe = candidates.find(candidate => existsSync(candidate));
      if (!exe) throw new Error('未在常见安装位置找到 VS Code。');
      return openExternalApp(exe, [realTarget]);
    }
    // target === 'terminal'
    const wtCandidates = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe') : '',
    ].filter(Boolean);
    const wt = wtCandidates.find(candidate => existsSync(candidate));
    if (wt) {
      // Pass '.' instead of raw path so semicolons in folder names cannot split wt.exe commands.
      return openExternalApp(wt, ['-d', '.']);
    }
    // 系统终端回退：直接拉起绝对路径 PowerShell，绝不经由 cmd /c start。
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!existsSync(ps)) throw new Error('未找到系统 Windows PowerShell。');
    return openExternalApp(ps, ['-NoLogo', '-NoExit']);
  });
  ipcMain.handle('agent:open-local-file', async (event, filePath) => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const { realTarget, isFile } = await resolveAllowedProjectTarget(filePath, { allowFile: true });
    const ext = path.extname(realTarget).toLowerCase();
    // Never ShellExecute arbitrary executable/script types; reveal them safely in Explorer instead.
    if (!isFile || !SAFE_LOCAL_OPEN_EXTS.has(ext)) {
      shell.showItemInFolder(realTarget);
      return true;
    }
    const failure = await shell.openPath(realTarget);
    if (failure) throw new Error(failure);
    return true;
  });
  ipcMain.handle('agent:export-conversation', async (event, params) => {
    if (closing || !trusted(event)) throw new Error('来源无效。');
    const { profileId, threadId } = params ?? {};
    const conversation = await host.invoke('conversationRead', { profileId, threadId });
    if (conversation.availability !== 'available') return { saved: false, reason: conversation.notice ?? '本机没有这条会话的阅读副本，无法导出。' };
    const markdown = conversationToMarkdown(conversation);
    // BAI_EXPORT_PATH (automation/tests) writes directly; otherwise the
    // user picks the destination in a save dialog.
    let target = process.env.BAI_EXPORT_PATH || null;
    if (!target) {
      const safeName = String(conversation.title ?? '会话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '会话';
      const picked = await dialog.showSaveDialog(window, { title: '导出会话为 Markdown', defaultPath: `${safeName}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (picked.canceled || !picked.filePath) return { saved: false, reason: '已取消。' };
      target = picked.filePath;
    }
    await fs.writeFile(target, markdown, 'utf8');
    return { saved: true, path: target };
  });
  host.on('state', state => {
    if (liveWindow()) window.webContents.send('agent:state', state);
    updateTrayTooltip(state);
  });
  host.onDelta(ev => {
    if (liveWindow()) window.webContents.send('agent:delta', ev);
  }, { uiDeltaConsumer: true });
  host.on('sendTiming', sample => log.info('chat.send-timing', sample));

  // 等页面脚本执行完（外观已套用）且首帧就绪后再显示，并在 show 前同步注入正确 data-theme 与 data-mica 消除深色首帧闪白。
  const firstFrame = new Promise(resolve => window.once('ready-to-show', resolve));
  if (backgroundLaunch) void startBackgroundServices(host, error => log.warn('background.connect-failed', error));
  await window.loadFile(index);
  await injectVisualAttributes();
  await withTimeout(firstFrame, 3000, null);
  if (!backgroundLaunch || pendingFocus) {
    if (restored.maximized) window.maximize();
    window.show();
  }
  windowShown = true;
  if (pendingFocus) { pendingFocus = false; focusWindow(); }
  log.info('ready', { engineAvailable: host.engineAvailable, zoom: prefs.zoomFactor, theme: prefs.theme });
  if (!host.engineAvailable && !backgroundLaunch) {
    const notice = describeMissingEngine({ mode: layout.mode, enginePath: host.enginePath || ENGINE_PATH });
    log.warn('engine.missing', { title: notice.title, enginePath: host.enginePath || ENGINE_PATH, mode: layout.mode });
  }
}

// --- 渲染进程崩溃 / 无响应：说明情况，给“重新加载”或“退出”，不弹死循环 ---

let unresponsiveDialog = null;
async function reloadInterface() {
  const target = liveWindow();
  if (!target) return;
  clearPreviewRegistries();
  log.info('renderer.reload');
  try { await target.loadFile(index); }
  catch (error) { log.error('renderer.reload-failed', error); }
}

async function rendererGone(details) {
  log.error('renderer.gone', { reason: details.reason, exitCode: details.exitCode, expected: expectedRendererExit });
  if (expectedRendererExit) { expectedRendererExit = false; return; }
  if (shutdownStarted || details.reason === 'clean-exit') return;
  const now = Date.now();
  crashTimes.push(now);
  while (crashTimes.length && now - crashTimes[0] > 120000) crashTimes.shift();
  const repeated = crashTimes.length >= 3;
  const { response } = await dialog.showMessageBox(window, { type: 'error', title: '界面意外退出',
    message: repeated ? '界面在短时间内多次退出。' : '界面意外退出了，本地数据没有受影响。',
    detail: `${repeated ? '建议先退出再重新启动 The Code；若仍反复出现，请保留诊断日志。\n\n' : ''}已保存的会话、草稿、规则与设置都在数据目录里，重新加载后会恢复；最后几秒内尚未自动保存的输入可能丢失。\n\n原因：${details.reason}${log.file ? `\n诊断日志：${log.file}` : ''}`,
    buttons: repeated ? ['退出 The Code', '重新加载界面'] : ['重新加载界面', '退出 The Code'], defaultId: 0, cancelId: repeated ? 0 : 1, noLink: true });
  const reload = repeated ? response === 1 : response === 0;
  if (reload) await reloadInterface(); else void shutdown('renderer-gone');
}

async function rendererUnresponsive() {
  if (shutdownStarted || unresponsiveDialog || !liveWindow()) return;
  log.warn('renderer.unresponsive');
  unresponsiveDialog = new AbortController();
  const { signal } = unresponsiveDialog;
  try {
    const { response } = await dialog.showMessageBox(window, { type: 'warning', title: '界面没有响应', signal,
      message: '界面暂时没有响应。',
      detail: '可能正在处理大量内容。可以再等一等；如果一直没有恢复，可以重新加载界面——已自动保存的草稿和会话不会丢失，最后几秒的输入可能来不及保存。',
      buttons: ['继续等待', '重新加载界面', '退出 The Code'], defaultId: 0, cancelId: 0, noLink: true });
    if (signal.aborted) return;
    if (response === 1) {
      // 先尽力让页面落盘草稿（卡死时会超时），再强制结束卡住的渲染进程并重载。
      await runInPage('window.independentAgentFlushDrafts?.()', 1500, null);
      if (liveWindow()) { expectedRendererExit = true; window.webContents.forcefullyCrashRenderer(); }
      await reloadInterface();
    } else if (response === 2) void shutdown('renderer-unresponsive');
  } finally { if (unresponsiveDialog?.signal === signal) unresponsiveDialog = null; }
}
