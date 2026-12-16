import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 60_000 };

async function startBrowserApp(t) {
  const { host, root, settings } = await testHost(t);
  const projectDir = path.join(root, 'demo-project');
  await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(projectDir, '.gitignore'), 'node_modules/\n', 'utf8');
  await fs.writeFile(path.join(projectDir, 'README.md'), '# Batch 2.12 Demo\n', 'utf8');
  await fs.writeFile(path.join(projectDir, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');

  await host.invoke('configure', { ...settings, workspacePath: projectDir });
  await host.invoke('projectCreate', { name: 'Demo 212', path: projectDir });
  await host.invoke('connect');
  const { activeThread } = await host.invoke('newThread');
  const profileId = host.state().profileId;
  host.recordTokenUsage(profileId, activeThread, {
    total: { totalTokens: 126_000, inputTokens: 100_000, outputTokens: 26_000 },
    last: { totalTokens: 126_000, inputTokens: 126_000, outputTokens: 0 },
    modelContextWindow: 200_000,
    turnId: 'turn-212',
  });
  host.publish();

  const server = await createPreviewServer(host);
  let browser;
  t.after(async () => {
    await browser?.close().catch(() => {});
    await server.close().catch(() => {});
  });

  const { executable } = await assertBrowserInstallation(CLIENT_ROOT, root);
  browser = await chromium.launch({ executablePath: executable, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(12_000);
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err?.message || String(err)));

  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await page.locator('#message-input').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));

  return { host, projectDir, page, pageErrors };
}

test('Batch 2.12 E2E (real ConPTY): terminal open -> run cmd -> close -> reopen preserves history & runs 2nd cmd + solid light/dark colors', windowsOnly, async t => {
  const { page, pageErrors } = await startBrowserApp(t);

  // 1. Open bottom terminal
  await page.locator('#btn-terminal').click();
  await page.locator('#bottom-terminal').waitFor({ state: 'visible' });
  await page.locator('#bottom-terminal .xterm-rows').waitFor({ state: 'visible' });

  // Verify solid opaque light background (not translucent Mica)
  const lightBg = await page.evaluate(() => {
    const term = document.querySelector('#bottom-terminal');
    const canvas = document.querySelector('.bottom-terminal-canvas');
    const vp = document.querySelector('.bottom-terminal-canvas .xterm-viewport');
    return {
      term: term ? getComputedStyle(term).backgroundColor : '',
      canvas: canvas ? getComputedStyle(canvas).backgroundColor : '',
      viewport: vp ? getComputedStyle(vp).backgroundColor : '',
    };
  });
  assert.equal(lightBg.term, 'rgb(250, 250, 251)');
  assert.equal(lightBg.canvas, 'rgb(250, 250, 251)');
  assert.equal(lightBg.viewport, 'rgb(250, 250, 251)');

  // Wait for real PowerShell ConPTY prompt
  await waitFor(async () => {
    const text = await page.locator('#bottom-terminal .xterm-rows').innerText();
    return text.includes('PS ');
  }, 15_000);

  // 2. Run first command via real xterm keyboard input
  await page.locator('.bottom-terminal-canvas').click();
  await page.keyboard.type('Write-Output ("FIRST" + "_ECHO_212")');
  await page.keyboard.press('Enter');

  await waitFor(async () => {
    const text = await page.locator('#bottom-terminal .xterm-rows').innerText();
    return text.includes('FIRST_ECHO_212');
  }, 12_000);

  // 3. Close terminal completely
  await page.locator('#bottom-terminal-close').click();
  await page.locator('#bottom-terminal').waitFor({ state: 'detached' });

  // 4. Reopen terminal: must rebuild xterm, replay history (FIRST_ECHO_212), focus & run 2nd command!
  await page.locator('#btn-terminal').click();
  await page.locator('#bottom-terminal').waitFor({ state: 'visible' });
  await page.locator('#bottom-terminal .xterm-rows').waitFor({ state: 'visible' });

  await waitFor(async () => {
    const text = await page.locator('#bottom-terminal .xterm-rows').innerText();
    return text.includes('FIRST_ECHO_212');
  }, 8_000);

  // Type second command directly (reopen must auto-focus or accept immediate input)
  await page.waitForTimeout(200);
  await page.keyboard.type('Write-Output ("SECOND" + "_ECHO_212")');
  await page.keyboard.press('Enter');

  await waitFor(async () => {
    const text = await page.locator('#bottom-terminal .xterm-rows').innerText();
    return text.includes('FIRST_ECHO_212') && text.includes('SECOND_ECHO_212');
  }, 12_000);

  // 5. Switch to dark theme and confirm solid dark terminal background syncs live
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(100);
  const darkBg = await page.evaluate(() => ({
    term: getComputedStyle(document.querySelector('#bottom-terminal')).backgroundColor,
    viewport: getComputedStyle(document.querySelector('.bottom-terminal-canvas .xterm-viewport')).backgroundColor,
  }));
  assert.equal(darkBg.term, 'rgb(21, 21, 20)');
  assert.equal(darkBg.viewport, 'rgb(21, 21, 20)');

  assert.deepEqual(pageErrors, []);
});

test('Batch 2.12 E2E: compact 6-10px footer, zero overlap, closable right tabs, + menu, Plan B dock & soft file tree', { timeout: 45_000 }, async t => {
  const { page, pageErrors } = await startBrowserApp(t);

  // 1. Composer footer sits 6-10px from bottom edge with zero overlap against #window-build across narrow/boundary/wide widths
  for (const vp of [
    { width: 812, height: 680 },
    { width: 960, height: 720 },
    { width: 1004, height: 740 },
    { width: 1020, height: 740 },
    { width: 1280, height: 800 },
    { width: 1600, height: 900 },
  ]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(60);
    const metrics = await page.evaluate(() => {
      const area = document.querySelector('.composer-area');
      const bar = document.querySelector('.composer-meta-bar');
      const right = document.querySelector('.composer-meta-right');
      const build = document.querySelector('#window-build');
      const barRect = bar.getBoundingClientRect();
      const rightRect = right ? right.getBoundingClientRect() : barRect;
      const buildRect = build.getBoundingClientRect();
      const intersects = (a, b) => a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
      return {
        paddingBottom: parseFloat(getComputedStyle(area).paddingBottom),
        bottomGap: window.innerHeight - barRect.bottom,
        barOverlapsBuild: intersects(barRect, buildRect),
        rightOverlapsBuild: intersects(rightRect, buildRect),
        rightInViewport: rightRect.left >= 0 && rightRect.right <= window.innerWidth,
        hasMetaRight: Boolean(right),
      };
    });
    assert.equal(metrics.hasMetaRight, true, `Qoder context right slot must render at ${vp.width}px`);
    assert.equal(metrics.paddingBottom, 8, `padding-bottom at ${vp.width}px must be 8px`);
    assert.ok(metrics.bottomGap >= 6 && metrics.bottomGap <= 10, `meta-bar gap at ${vp.width}px must be 6-10px, got ${metrics.bottomGap}`);
    assert.equal(metrics.barOverlapsBuild, false, `meta-bar must not overlap #window-build at ${vp.width}px`);
    assert.equal(metrics.rightOverlapsBuild, false, `meta-right must not overlap #window-build at ${vp.width}px`);
    assert.equal(metrics.rightInViewport, true, `meta-right must stay inside viewport at ${vp.width}px`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 2. Open RightPane: verify all 3 default tabs have hover-only close buttons & soft file tree
  await page.locator('#btn-right-pane').click();
  await page.locator('#right-pane').waitFor({ state: 'visible' });
  await page.locator('[data-tree-path="README.md"]').waitFor({ state: 'visible' });

  const treeAudit = await page.evaluate(() => ({
    orangeCarets: document.querySelectorAll('.right-tree-caret').length,
    heavyBadges: document.querySelectorAll('#right-explorer-view .right-ext-badge').length,
    softChevs: document.querySelectorAll('#right-explorer-view .right-tree-chev').length,
    treeIcons: document.querySelectorAll('#right-explorer-view .right-tree-ico').length,
    subbarRefreshIcon: Boolean(document.querySelector('#right-explorer-refresh svg')),
    subbarOpenIcon: Boolean(document.querySelector('#right-explorer-open-dir svg')),
    treeScrollPaddingBottom: parseFloat(getComputedStyle(document.querySelector('.right-tree-scroll')).paddingBottom),
    closeOpacityResting: parseFloat(getComputedStyle(document.querySelector('[data-close-tab="explorer"]')).opacity),
  }));
  assert.equal(treeAudit.orangeCarets, 0);
  assert.equal(treeAudit.heavyBadges, 0);
  assert.ok(treeAudit.softChevs >= 2);
  assert.ok(treeAudit.treeIcons >= 3);
  assert.equal(treeAudit.subbarRefreshIcon, true);
  assert.equal(treeAudit.subbarOpenIcon, true);
  assert.equal(treeAudit.treeScrollPaddingBottom, 14);
  assert.equal(treeAudit.closeOpacityResting, 0);

  // Hovering a tab reveals its × smoothly
  await page.locator('[data-right-tab-wrap="explorer"]').hover();
  await waitFor(async () => {
    const op = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('[data-close-tab="explorer"]')).opacity));
    return op > 0.9;
  }, 2000);

  // 3. "+" quick menu shows 4 items with teal dots for open tabs; Escape closes menu without closing RightPane
  await page.locator('#right-plus-btn').click();
  await page.locator('#right-plus-menu').waitFor({ state: 'visible' });
  const plusItems = await page.evaluate(() => Array.from(document.querySelectorAll('#right-plus-menu [role="menuitem"]')).map(el => ({
    id: el.dataset.plusItem,
    label: el.innerText.trim(),
    isOpen: el.classList.contains('is-open'),
  })));
  assert.deepEqual(plusItems, [
    { id: 'explorer', label: '文件资源管理器', isOpen: true },
    { id: 'diff', label: '改动审阅', isOpen: true },
    { id: 'snapshots', label: '恢复点', isOpen: true },
    { id: 'web', label: '本地网页预览', isOpen: false },
  ]);
  await page.keyboard.press('Escape');
  await page.locator('#right-plus-menu').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#right-pane').isVisible(), true, 'Escape on + menu must not close RightPane');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'right-plus-btn', 'Escape should return focus to + button');

  // 4. Close all 3 tabs one by one -> RightPane auto-collapses cleanly; clicking ◫ restores default explorer tab
  for (const id of ['explorer', 'diff', 'snapshots']) {
    await page.locator(`[data-right-tab-wrap="${id}"]`).hover();
    await page.locator(`[data-close-tab="${id}"]`).click();
  }
  await page.locator('#right-pane').waitFor({ state: 'detached' });

  await page.locator('#btn-right-pane').click();
  await page.locator('#right-pane').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#right-tab-explorer').isVisible(), true);
  assert.equal(await page.locator('#right-tab-diff').count(), 0);
  assert.equal(await page.locator('#right-tab-snapshots').count(), 0);

  // Reopen Diff via "+" menu
  await page.locator('#right-plus-btn').click();
  await page.locator('#right-plus-diff').click();
  await page.locator('#right-tab-diff').waitFor({ state: 'visible' });
  await page.locator('#right-diff-view').waitFor({ state: 'visible' });

  // 5. Plan B dock boundary when both RightPane and BottomTerminal are open (scroll bottom clearance >= 24px > 18px fade)
  await page.locator('#right-tab-explorer').click();
  await page.locator('#btn-terminal').click();
  await page.locator('#bottom-terminal').waitFor({ state: 'visible' });
  const planB = await page.evaluate(() => {
    const main = document.querySelector('.main-panel');
    const rp = document.querySelector('#right-pane');
    const term = document.querySelector('#bottom-terminal');
    const treeScroll = document.querySelector('.right-tree-scroll');
    const rpRect = rp.getBoundingClientRect();
    const termRect = term.getBoundingClientRect();
    const afterStyle = getComputedStyle(rp, '::after');
    return {
      dock: main.dataset.dock,
      terminalOpen: main.dataset.terminalOpen,
      rightAboveTerminal: rpRect.bottom <= termRect.top + 1,
      terminalFullWidth: Math.abs(termRect.width - main.clientWidth) <= 2,
      fadeHeight: parseFloat(afterStyle.height),
      fadePointerEvents: afterStyle.pointerEvents,
      treePadBottomWithTerminal: parseFloat(getComputedStyle(treeScroll).paddingBottom),
    };
  });
  assert.equal(planB.dock, 'full');
  assert.equal(planB.terminalOpen, 'true');
  assert.equal(planB.rightAboveTerminal, true);
  assert.equal(planB.terminalFullWidth, true);
  assert.equal(planB.fadeHeight, 18);
  assert.equal(planB.fadePointerEvents, 'none');
  assert.ok(planB.treePadBottomWithTerminal >= 24, `scroll padding-bottom must exceed 18px fade, got ${planB.treePadBottomWithTerminal}`);

  assert.deepEqual(pageErrors, []);
});
