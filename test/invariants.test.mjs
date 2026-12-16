import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { FROZEN_ICON_IDS, FROZEN_ICONS, getFrozenIconSpec, renderFrozenIconSvgString } from '../ui-src/lib/icons.js';

const readText = (...parts) => fs.readFile(path.join(CLIENT_ROOT, ...parts), 'utf8');
async function readComponentStyles() {
  const manifest = await readText('ui-src', 'styles', 'components.css');
  const parts = [manifest];
  for (const m of manifest.matchAll(/@import\s+['"]\.\/([^'"]+)['"]\s*;/g)) {
    parts.push(await readText('ui-src', 'styles', ...m[1].split('/')));
  }
  return parts.join('\n');
}

test('Invariant 2.15: driver owns model dispatch and background boot leaves reveal to the user', async () => {
  const main = await readText('desktop', 'main.mjs');
  assert.match(main, /show:\s*false/);
  assert.match(main, /if \(!backgroundLaunch \|\| pendingFocus\) \{[\s\S]*?window\.show\(\)/);
  assert.match(main, /app\.on\('second-instance', \(_event, argv\).*if \(!isBackgroundLaunch\(argv\.slice\(1\)\)\) focusWindow\(\)/);
  assert.match(main, /tray\.on\('click', \(\) => focusWindow\(\)\)/);
  assert.match(main, /if \(backgroundLaunch\) void startBackgroundServices\(host,/);
  assert.match(main, /init\(\{ background: backgroundLaunch \}\)/);
  assert.match(main, /'steer', 'compactThread'/);
  const coordinator = await readText('src', 'host', 'turn-coordinator.mjs');
  assert.equal((coordinator.match(/\brpc\.startTurn\(/g) ?? []).length, 1);
  assert.doesNotMatch(coordinator.split('async createContinuation(')[1].split('rememberCompaction(')[0], /startTurn/);
  assert.match(await readText('src', 'local-bridge.mjs'), /server\.listen\(port, '127\.0\.0\.1'\)/);
});

test('Invariant 2.14: guarded spawn, bounded shutdown and explicit review', async () => {
  const { LOG_FILE_BYTES, LOG_FILE_COUNT, SHUTDOWN_MS, LOW_WATER_BYTES } = await import('../src/resource-guard.mjs');
  assert.deepEqual([LOG_FILE_BYTES, LOG_FILE_COUNT, SHUTDOWN_MS, LOW_WATER_BYTES],
    [5 * 1024 ** 2, 3, 8000, 512 * 1024 ** 2]);
  const guardSrc = await readText('src', 'process-guard.mjs');
  assert.doesNotMatch(guardSrc, /powershell\.exe|EncodedCommand|Add-Type/i, 'process-guard.mjs must not compile C# via PowerShell');
  assert.match(guardSrc, /reapProcessTree[\s\S]*killProcessTree|killProcessTree[\s\S]*reapProcessTree/);
  assert.match(await readText('src', 'rpc.mjs'), /spawnAppServer\s*=.+spawnManaged/);
  assert.match(await readText('src', 'workspace-terminal.mjs'), /await ensureProcessGuard\(\)[\s\S]*const pty = spawn/);
  const main = await readText('desktop', 'main.mjs');
  const openInApp = main.split("ipcMain.handle('agent:open-in-app'")[1].split("ipcMain.handle('agent:open-local-file'")[0];
  assert.match(openInApp, /await spawnExternalDetached\(file, args, \{ cwd: dir \}\)/);
  assert.equal((openInApp.match(/return openExternalApp\(/g) ?? []).length, 3);
  assert.doesNotMatch(openInApp, /\bspawn\(/);
  const shutdown = main.split('async function shutdown(reason)')[1].split('async function requestClose()')[0];
  assert.match(shutdown, /setTimeout[\s\S]*unlock\?\.now\(\)[\s\S]*app\.exit\(0\)[\s\S]*SHUTDOWN_MS/);
  assert.doesNotMatch(shutdown, /showErrorBox|sweepChildProcesses/);
  assert.match(await readText('ui-src', 'components', 'Composer.jsx'), /composer-notice notice-neutral[\s\S]*acknowledgeIntentReview[\s\S]*已核对，继续/);
});

test('Invariant: composer footer stays tightly docked (padding-bottom <= 10px, never 22px empty row)', async () => {
  const layoutCss = await readText('ui-src', 'styles', 'layout.css');
  const composerBlocks = [...layoutCss.matchAll(/\.composer-area\s*\{([^}]*)\}/g)];
  assert.ok(composerBlocks.length >= 1, 'layout.css must define .composer-area');
  for (const [, body] of composerBlocks) {
    for (const [, rawPx] of body.matchAll(/padding-bottom\s*:\s*(\d+(?:\.\d+)?)px/g)) {
      assert.ok(Number(rawPx) <= 10, `.composer-area padding-bottom must be <= 10px, got ${rawPx}px`);
    }
    for (const [, padVal] of body.matchAll(/(?:^|;)\s*padding\s*:\s*([^;]+)/g)) {
      const parts = padVal.trim().split(/\s+/);
      const bottomToken = parts.length === 1 ? parts[0] : parts.length === 2 ? parts[0] : parts[2];
      const pxMatch = /^(\d+(?:\.\d+)?)px$/.exec(bottomToken || '');
      if (pxMatch) {
        assert.ok(Number(pxMatch[1]) <= 10, `.composer-area shorthand padding bottom must be <= 10px, got ${pxMatch[1]}px`);
      }
    }
  }
});

test('Invariant: BottomTerminal disposes on hide/reopen and uses solid opaque theme + 16-color ANSI + contrast >= 5', async () => {
  const termJsx = await readText('ui-src', 'components', 'BottomTerminal.jsx');
  const tokensCss = await readText('ui-src', 'styles', 'tokens.css');
  const componentsCss = await readComponentStyles();

  // Never inherit translucent Mica --side into xterm background
  assert.doesNotMatch(termJsx, /getPropertyValue\(\s*['"]--side['"]\s*\)/, 'BottomTerminal must not read translucent --side');
  assert.match(tokensCss, /--term-bg:\s*#fafafb/i, 'light theme must define solid #fafafb --term-bg');
  assert.match(tokensCss, /--term-bg:\s*#151514/i, 'dark theme must define solid #151514 --term-bg');
  assert.match(termJsx, /#fafafb/i);
  assert.match(termJsx, /#151514/i);
  assert.match(termJsx, /minimumContrastRatio:\s*5\b/, 'xterm must enforce minimumContrastRatio >= 5');
  for (const ansiKey of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']) {
    assert.match(termJsx, new RegExp(`\\b${ansiKey}:`), `BottomTerminal must define ANSI color "${ansiKey}"`);
  }

  // Visible effect cleanup must dispose xterm and reset refs/cursor so reopen replays output cleanly
  assert.match(termJsx, /termRef\.current\?\.dispose\(\)/);
  assert.match(termJsx, /termRef\.current\s*=\s*null/);
  assert.match(termJsx, /fitRef\.current\s*=\s*null/);
  assert.match(termJsx, /metaRef\.current\.id\s*=\s*null/);
  assert.match(termJsx, /metaRef\.current\.end\s*=\s*0/);
  assert.match(componentsCss, /\.bottom-terminal\s*\{[^}]*background:\s*var\(--term-bg/);
});

test('Invariant: 12 frozen core icons remain locked (including home E & rounded-hex settings)', async () => {
  const indexHtml = await readText('ui', 'index.html');
  assert.deepEqual([...FROZEN_ICON_IDS], [
    'home', 'bot', 'memory', 'plugins', 'settings', 'sidebar',
    'search', 'menu', 'terminal', 'rightpane', 'git', 'dots',
  ]);
  for (const id of FROZEN_ICON_IDS) {
    assert.ok(FROZEN_ICONS[id], `missing frozen icon "${id}"`);
    assert.equal(FROZEN_ICONS[id].viewBox, '0 0 24 24');
  }

  // Home E exact geometry
  const home = getFrozenIconSpec('home');
  assert.equal(home.recipe, 'E');
  assert.equal(
    home.elements[0].d,
    'M4 10.2L11.1 4.1a1.4 1.4 0 0 1 1.8 0L20 10.2c.32.28.5.68.5 1.1V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18v-6.7c0-.42.18-.82.5-1.1Z',
  );
  assert.equal(home.elements[1].d, 'M9.5 15.5h5');

  // Rounded-hex settings synced with ui/index.html
  const settingsSvg = renderFrozenIconSvgString('settings');
  assert.equal(FROZEN_ICONS.settings.recipe, 'C-柔角');
  assert.match(settingsSvg, /M10\.4 4\.25a3\.2 3\.2 0 0 1 3\.2 0l4\.35 2\.52/);
  assert.match(indexHtml, /<symbol id="i-settings" viewBox="0 0 24 24"><path d="M10\.4 4\.25a3\.2 3\.2 0 0 1 3\.2 0l4\.35 2\.52/);

  // Signature teal accents preserved on plugins, menu, git
  for (const id of ['plugins', 'menu', 'git']) {
    assert.match(renderFrozenIconSvgString(id), /#0d9488/i, `frozen icon "${id}" must retain #0d9488 accent`);
  }
});

test('Invariant: light Mica unblocked, neutral gray user bubble, quiet disabled send cursor', async () => {
  const indexHtml = await readText('ui', 'index.html');
  const tokensCss = await readText('ui-src', 'styles', 'tokens.css');
  const componentsCss = await readComponentStyles();

  assert.doesNotMatch(indexHtml, /appearance-preview\.css|workspace\.css|history\.css/);
  assert.match(tokensCss, /:root\[data-mica=true\]\s*\{[^}]*--side:\s*rgba\(255,\s*255,\s*255,\s*0\.42\)/);
  assert.match(tokensCss, /:root\[data-mica=true\]\[data-theme=dark\]\s*\{[^}]*--side:\s*rgba\(19,\s*19,\s*18,\s*0\.86\)/);
  assert.match(tokensCss, /--user-bubble:\s*#f3f3f2/i);
  assert.match(tokensCss, /--user-bubble:\s*#262624/i);
  assert.match(componentsCss, /\.send-button:disabled\s*\{[^}]*cursor:\s*default/);
  assert.match(componentsCss, /\.composer \.send-button:disabled\s*\{[^}]*cursor:\s*default/);
});

test('Invariant: Batch 2.11 baseline preserved (52px rail, 16/12 concentric boxes, top-3/bottom-3 order, single-slot send, Qoder stripe)', async () => {
  const tokensCss = await readText('ui-src', 'styles', 'tokens.css');
  const layoutCss = await readText('ui-src', 'styles', 'layout.css');
  const componentsCss = await readComponentStyles();
  const railJsx = await readText('ui-src', 'components', 'IconRail.jsx');
  const composerJsx = await readText('ui-src', 'components', 'Composer.jsx');

  assert.match(tokensCss, /--rail-w:\s*52px/);
  assert.match(tokensCss, /--rail-outer-r:\s*16px/);
  assert.match(tokensCss, /--rail-pill-r:\s*12px/);
  assert.match(tokensCss, /--rail-icon:\s*18\.5px/);
  assert.match(tokensCss, /--tb-h:\s*40px/);
  assert.match(tokensCss, /--fs-chat:\s*15px/);
  assert.doesNotMatch(componentsCss, /font-size:\s*11px;/);
  assert.doesNotMatch(layoutCss, /\.icon-rail-capsule\s*\{[^}]*9999px/);

  // Top 3 + Bottom 3 order in IconRail
  const idsInOrder = ['nav-home', 'nav-bot', 'nav-knowledge', 'nav-extensions', 'nav-quota', 'open-settings']
    .map(id => railJsx.indexOf(`id="${id}"`));
  assert.ok(idsInOrder.every(idx => idx >= 0), 'IconRail must retain all 6 entry IDs');
  for (let i = 1; i < idsInOrder.length; i += 1) {
    assert.ok(idsInOrder[i] > idsInOrder[i - 1], 'IconRail top-3 + bottom-3 order must not drift');
  }

  // Single-slot primary run/stop button (no #composer-steer) + Qoder diagonal stripe bar
  assert.doesNotMatch(composerJsx, /id="composer-steer"/);
  assert.match(composerJsx, /ctx-qoder-track/);
  assert.match(componentsCss, /\.ctx-qoder-track\s*\{[^}]*width:\s*44px[^}]*height:\s*7px/s);
});

test('Invariant: RightPane all tabs hover-closable, Plan B clean boundary buffer, modern 6px arrowless scrollbars', async () => {
  const appJsx = await readText('ui-src', 'App.jsx');
  const storeJs = await readText('ui-src', 'store', 'app-store.js');
  const rightPaneJsx = await readText('ui-src', 'components', 'RightPane.jsx');
  const tokensCss = await readText('ui-src', 'styles', 'tokens.css');
  const componentsCss = await readComponentStyles();

  // All tabs closable, closing last hides pane, reopening empty restores default tab
  assert.match(storeJs, /RIGHT_PANE_BUILTIN_TABS/);
  assert.match(storeJs, /if \(!next\.length\)\s*\{[\s\S]*?rightPaneOpenSignal\.value\s*=\s*false/);
  assert.match(storeJs, /if \(!rightPaneTabsSignal\.value\.length\)\s*\{[\s\S]*?RIGHT_PANE_BUILTIN_TABS\.explorer/);

  // Hover/focus-within close button on all tabs + 4-item "+" quick menu + soft explorer tree
  assert.match(rightPaneJsx, /data-close-tab=\{tabItem\.id\}/);
  assert.match(rightPaneJsx, /id="right-plus-menu"/);
  for (const item of ['explorer', 'diff', 'snapshots', 'web']) {
    assert.match(rightPaneJsx, new RegExp(`id:\\s*'${item}'`));
  }
  assert.doesNotMatch(rightPaneJsx, /right-tree-caret/, 'orange caret must be removed from file tree');
  assert.match(componentsCss, /\.right-tab-close\s*\{[^}]*opacity:\s*0/);
  assert.match(componentsCss, /\.right-pane-tab-wrap:hover \.right-tab-close,\s*\.right-pane-tab-wrap:focus-within \.right-tab-close\s*\{[^}]*opacity:\s*1/);

  // Plan B clean dock boundary (full-width terminal, right pane bottom fade & 14px scroll padding)
  assert.match(appJsx, /data-dock="full"/);
  assert.match(appJsx, /data-terminal-open=/);
  assert.match(componentsCss, /\.main-panel\[data-terminal-open=true\] \.right-pane::after\s*\{[^}]*height:\s*18px[^}]*pointer-events:\s*none/s);
  assert.match(componentsCss, /\.right-tree-scroll\s*\{[^}]*padding:\s*6px 8px 14px/);

  // Global 6px arrowless hover-reveal scrollbars
  assert.match(tokensCss, /::-webkit-scrollbar\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px;/s);
  assert.match(tokensCss, /::-webkit-scrollbar-button\s*\{[^}]*display:\s*none/s);
  assert.doesNotMatch(tokensCss, /::-webkit-scrollbar\s*\{[^}]*width:\s*10px/);
});
test('Batch 2.13 guards silent exit, two-tier default and the scheduled workbench connection', async () => {
  const load = file => fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const [desktop, sidebar, composer, automations, settings, policy] = await Promise.all([
    'desktop/main.mjs', 'ui-src/components/Sidebar.jsx', 'ui-src/components/Composer.jsx',
    'ui-src/pages/AutomationsPage.jsx', 'ui-src/pages/SettingsPage.jsx', 'src/policy.mjs',
  ].map(load));
  const close = desktop.split('async function requestClose()')[1].split('function notifyMainError')[0];
  assert.doesNotMatch(close, /showMessageBox|CloseReport/);
  assert.match(close, /independentAgentFlushDrafts/);
  assert.match(sidebar, /<span>新的会话<\/span>[\s\S]*?id="nav-automations"/);
  assert.match(composer, /value !== 'read-only' \|\| showReadOnlyPermissionSignal\.value/);
  assert.match(automations, /permission: rule\.permission \?\? 'project'/);
  assert.match(automations, /showReadOnly && <option value="read-only"/);
  assert.match(settings, /label="在权限菜单中显示只读审批档位"/);
  assert.match(policy, /settings\.executionMode \?\? 'project'/);
});

test('Batch 2.13 guards dispatch scopes, missed runs and gateway recovery UI', async () => {
  const [automation, bridge, messages, styles, composer] = await Promise.all([
    'src/automations.mjs', 'src/local-bridge.mjs', 'ui/messages.mjs', 'ui/style.css', 'ui-src/components/Composer.jsx',
  ].map(file => fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  assert.match(automation, /nextAutomationRun/);
  for (const endpoint of ['dispatch_session', 'get_session_status', 'send_session_message']) assert.ok(bridge.includes(endpoint));
  assert.match(messages, /summary\.files\?\.length > 3/);
  assert.match(styles, /\.turn-summary-many-files \.turn-summary-file-rows\s*\{[^}]*max-height:\s*220px;[^}]*overflow-y:\s*auto;/);
  assert.match(composer, /压缩上下文并重试/);
  assert.match(composer, /直接重试/);
});

test('Batch 2.16 keeps managed Git actions in the review pane and both send paths behind the heavy slot', async () => {
  const [desktop, composer, pane, coordinator, background, automation] = await Promise.all([
    'desktop/main.mjs', 'ui-src/components/Composer.jsx', 'ui-src/components/RightPane.jsx',
    'src/host/turn-coordinator.mjs', 'src/host/background-sessions.mjs', 'src/automations.mjs',
  ].map(file => fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  assert.match(desktop, /\.\.\.WORKTREE_METHODS/);
  assert.match(composer, /在独立工作区运行/);
  const review = pane.slice(pane.indexOf('id="right-diff-view"'));
  assert.match(review, /<WorktreeReview state=\{state\} root=\{root\} Diff=\{UnifiedDiffMount\}/);
  const panel = await fs.readFile(new URL('../ui-src/components/WorktreeReview.jsx', import.meta.url), 'utf8');
  assert.match(panel, /审阅合并[\s\S]*移除工作树/);
  assert.match(panel, /worktreePreviewMerge[\s\S]*worktreePrepareMerge/);
  assert.match(panel, /if \(review\.conflict \|\| review\.shortcuts \|\| !\(verified \|\| skip\)\) return;[\s\S]*write\('worktreeMerge', reviewRequest\(review\)\)/);
  assert.doesNotMatch(panel, /window\.confirm|force: true/);
  assert.match(coordinator, /THECODE_HEAVY_SLOTS/);
  assert.match(coordinator, /this\.requireHeavySlot\(\)[\s\S]*await requireDiskBudget/);
  assert.match(coordinator, /if \(writer && writable\)/);
  assert.match(background, /requireHeavySlot\(\)[\s\S]*turnCoordinator\.newThread/);
  assert.match(automation, /scheduled && error\.code === 'HEAVY_SLOT_BUSY'/);
  for (const file of [composer, pane]) assert.doesNotMatch(file, /data-[\w-]+=\{(?:true|false|!![^}]+)\}/);
});
