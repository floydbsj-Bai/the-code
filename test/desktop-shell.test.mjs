import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { relocateIfHidden, normalizeZoom, stepZoom, ZOOM_STEPS, cssColorToHex, readDesktopPrefs, saveDesktopPrefs, normalizeDesktopPrefs } from '../desktop/window-state.mjs';
import { redact, formatEntry, createDiagnosticsLog } from '../desktop/diagnostics-log.mjs';
import { describeStartupFailure, describeMissingEngine } from '../desktop/startup-errors.mjs';
import { strayChildren } from '../desktop/process-cleanup.mjs';

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-shell-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const primary = { x: 0, y: 0, width: 1920, height: 1040 };

test('zoom steps include exact 100/125/150% and clamp at both ends', () => {
  for (const value of [1, 1.25, 1.5]) assert.ok(ZOOM_STEPS.includes(value));
  assert.equal(stepZoom(1, 1), 1.1);
  assert.equal(stepZoom(1.1, 1), 1.25);
  assert.equal(stepZoom(1.25, 1), 1.5);
  assert.equal(stepZoom(1, -1), 0.9);
  assert.equal(stepZoom(2, 1), 2);
  assert.equal(stepZoom(0.67, -1), 0.67);
  assert.equal(stepZoom(1.75, 0), 1);
  assert.equal(normalizeZoom(1.2499999), 1.25);
  assert.equal(normalizeZoom(NaN), 1);
  assert.equal(normalizeZoom(9), 2);
});

test('launch background follows the saved canvas colour and rejects anything that is not an opaque colour', () => {
  assert.equal(cssColorToHex('rgb(32, 33, 35)'), '#202123');
  assert.equal(cssColorToHex('rgba(32, 33, 35, 1)'), '#202123');
  assert.equal(cssColorToHex('rgba(0, 0, 0, 0)'), null);
  assert.equal(cssColorToHex('#FFF'), '#ffffff');
  assert.equal(cssColorToHex(' #F5F4EE '), '#f5f4ee');
  assert.equal(cssColorToHex('red; background:url(x)'), null);
  assert.equal(cssColorToHex('rgb(300, 0, 0)'), null);
  assert.deepEqual(normalizeDesktopPrefs({ theme: 'dark' }), { zoomFactor: 1, theme: 'dark', background: '#131312', closeAction: 'tray' });
  assert.deepEqual(normalizeDesktopPrefs(null), { zoomFactor: 1, theme: 'light', background: '#f9f9fa', closeAction: 'tray' });
  assert.deepEqual(normalizeDesktopPrefs({ closeAction: 'quit' }).closeAction, 'quit');
});

test('desktop prefs survive concurrent saves and never store unrelated fields', async t => {
  const root = await directory(t), file = path.join(root, 'desktop', 'desktop-prefs.json');
  await Promise.all([1.1, 1.25, 1.5].map(zoomFactor => saveDesktopPrefs(file, { zoomFactor, theme: 'dark', background: '#181816', apiKey: 'sk-must-not-save' })));
  const saved = await readDesktopPrefs(file);
  assert.equal(saved.theme, 'dark');
  assert.equal(saved.background, '#181816');
  assert.ok([1.1, 1.25, 1.5].includes(saved.zoomFactor));
  assert.equal((await fs.readFile(file, 'utf8')).includes('sk-'), false);
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), []);
  await fs.writeFile(file, '{broken');
  assert.deepEqual(await readDesktopPrefs(file), normalizeDesktopPrefs(null));
});

test('a window stranded on an unplugged monitor is pulled back; a visible one is left alone', () => {
  assert.equal(relocateIfHidden({ x: 100, y: 100, width: 1200, height: 800 }, [primary]), null);
  const moved = relocateIfHidden({ x: 2200, y: 100, width: 1200, height: 800 }, [primary]);
  assert.deepEqual(moved, { x: 360, y: 120, width: 1200, height: 800 });
  // 标题栏跑到工作区上方，即使窗口主体可见也要拉回。
  assert.ok(relocateIfHidden({ x: 100, y: -300, width: 1200, height: 800 }, [primary]));
  // 负坐标的副屏仍在时不动。
  assert.equal(relocateIfHidden({ x: -1500, y: 50, width: 1200, height: 800 }, [primary, { x: -1920, y: 0, width: 1920, height: 1080 }]), null);
  assert.equal(relocateIfHidden({ x: 0, y: 0, width: 0, height: 0 }, [primary]), null);
});

test('diagnostics log redacts secrets, caps entries and rotates by size', async t => {
  const root = await directory(t), file = path.join(root, 'logs', 'main.log');
  const text = redact('Authorization: Bearer abcdefghijklmnop key sk-proj-1234567890abcdef {"apiKey":"secret-value"} https://user:pa55@relay.example/v1?token=xyz123 password=hunter2 ' + ['gh', 'p_abcdefghijklmnopqrstuvwxyz0123'].join(''));
  for (const secret of ['abcdefghijklmnop', '1234567890abcdef', 'secret-value', 'pa55', 'xyz123', 'hunter2', ['gh', 'p_abcdefghijklmnopqrstuvwxyz0123'].join('')]) assert.equal(text.includes(secret), false, secret);
  const error = new Error('relay rejected sk-live-abcdefghijkl');
  assert.equal(formatEntry('error', 'x', error).includes('abcdefghijkl'), false);
  assert.ok(formatEntry('info', 'x', 'y'.repeat(10000)).length < 4200);
  const log = createDiagnosticsLog(file, { maxBytes: 2000, keep: 2 });
  for (let index = 0; index < 60; index++) log.info('tick', { index, filler: 'z'.repeat(60) });
  const names = (await fs.readdir(path.dirname(file))).sort();
  assert.deepEqual(names, ['main.log', 'main.log.1', 'main.log.2']);
  for (const name of names) assert.ok((await fs.stat(path.join(path.dirname(file), name))).size <= 2000);
  assert.equal(createDiagnosticsLog(null).error('x', 'y'), false);
});

test('startup failures are explained with a concrete next step', () => {
  const invalid = describeStartupFailure(Object.assign(new Error('固定数据目录必须位于程序/源码目录之外'), { code: 'LAYOUT' }));
  assert.equal(invalid.kind, 'data-root-invalid');
  assert.match(invalid.detail, /下一步/);
  assert.equal(invalid.canOpenRoot, false);
  const busy = describeStartupFailure(new Error('独立客户端已经在运行，请使用已打开的窗口或先退出该实例。'), { runtimeRoot: 'D:\\data' });
  assert.equal(busy.kind, 'data-root-busy');
  assert.match(busy.detail, /D:\\data/);
  assert.equal(describeStartupFailure(new Error('此数据目录的版本或归属不兼容。')).kind, 'data-root-incompatible');
  assert.equal(describeStartupFailure(new Error('独立运行目录的版本不受支持。')).kind, 'data-root-incompatible');
  assert.equal(describeStartupFailure(new Error('独立运行目录不能是链接或普通文件。')).kind, 'data-root-invalid');
  assert.equal(describeStartupFailure(new Error('运行锁无效，请保留现场检查。')).kind, 'data-root-lock');
  assert.equal(describeStartupFailure(new Error("Cannot find module 'x'"), { mode: 'portable' }).kind, 'program-incomplete');
  assert.equal(describeStartupFailure(new Error('boom')).kind, 'unknown');
  assert.match(describeMissingEngine({ mode: 'portable' }).detail, /verify-portable/);
  assert.match(describeMissingEngine({ mode: 'development', enginePath: 'D:\\x\\bai-agent.exe' }).detail, /D:\\x\\bai-agent\.exe/);
});

test('exit sweep only targets direct non-Electron children', () => {
  const exe = 'C:\\app\\IndependentAgent.exe';
  const processes = [
    { pid: 10, parentPid: 1, name: 'IndependentAgent.exe', executablePath: exe },
    { pid: 11, parentPid: 1, name: 'IndependentAgent.exe', executablePath: 'c:\\APP\\independentagent.exe' },
    { pid: 12, parentPid: 1, name: 'bai-agent.exe', executablePath: 'C:\\app\\resources\\app\\engine\\bai-agent.exe' },
    { pid: 13, parentPid: 1, name: 'OpenConsole.exe', executablePath: null },
    { pid: 14, parentPid: 99, name: 'other.exe', executablePath: 'C:\\other.exe' },
    { pid: 1, parentPid: 1, name: 'self', executablePath: null },
  ];
  assert.deepEqual(strayChildren(processes, { parentPid: 1, electronExe: exe }).map(entry => entry.pid), [12, 13]);
  assert.deepEqual(strayChildren(null, { parentPid: 1, electronExe: exe }), []);
});

test('desktop shell keeps its security baseline', async () => {
  const main = await fs.readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  for (const required of ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', 'webSecurity: true', 'webviewTag: false',
    "contents.on('will-navigate', event => event.preventDefault())", "contents.on('will-attach-webview', event => event.preventDefault())",
    "return { action: 'deny' }", 'setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))',
    'setPermissionCheckHandler(() => false)', 'setDevicePermissionHandler(() => false)', "on('will-download'",
    'if (allowedFiles.includes(details.url))', 'isAllowedLoopbackPreviewUrl(details.url', 'const trusted = event => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === indexUrl']) {
    assert.ok(main.includes(required), required);
  }
  // 每个 IPC 处理器都先核对来源页面。
  const handlers = [...main.matchAll(/ipcMain\.handle\('([^']+)'[^\n]*\n([^\n]*\n[^\n]*)/g)];
  assert.ok(handlers.length >= 15);
  for (const [, channel, body] of handlers) assert.match(body, /trusted\(event\)/, channel);
  assert.equal(/shell\.openExternal\((?!url\)|target\))/.test(main), false, '外链只经 externalUrl 过滤后打开');
  const preload = await fs.readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  assert.equal(/exposeInMainWorld\([^)]*ipcRenderer\s*\)/.test(preload), false);
  assert.deepEqual([...new Set([...preload.matchAll(/'(agent:[a-z-]+)'/g)].map(match => match[1]))].sort(), [
    'agent:check-update', 'agent:choose-attachments', 'agent:choose-checksums-file', 'agent:choose-extension-source', 'agent:choose-history-source', 'agent:choose-workspace',
    'agent:delta', 'agent:export-conversation', 'agent:get-desktop-prefs', 'agent:invoke', 'agent:menu-action', 'agent:open-external', 'agent:open-in-app', 'agent:open-local-file', 'agent:open-path', 'agent:paste-composer-text',
    'agent:preview-register-html', 'agent:preview-set-web-origins', 'agent:preview-unregister-html',
    'agent:set-close-action', 'agent:set-theme', 'agent:state',
    'agent:window-close', 'agent:window-maximized', 'agent:window-menu', 'agent:window-minimize', 'agent:window-state', 'agent:window-toggle-maximize',
  ]);
});

test('desktop shell wires system tray hide-on-close and explicit tray quit', async () => {
  const main = await fs.readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  for (const snippet of ['new Tray(', '退出 ${appDisplayTitle}', '打开 ${appDisplayTitle}', 'hideToTray()', 'tray?.destroy()']) {
    assert.ok(main.includes(snippet), snippet);
  }
});
