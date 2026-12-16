import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { ProfileStore } from '../src/profile-store.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import {
  MODEL_DISPLAY_PRESETS,
  formatModelDisplayName,
  isPresetModelDisplay,
  resolvePresetModelDisplay,
} from '../ui-src/lib/model-display.js';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

test('Batch 2.8 unit: official model display mapping covers presets, vendor prefixes, date suffixes, catalog overrides, and raw-ID fallback', () => {
  assert.equal(formatModelDisplayName('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(formatModelDisplayName('gpt-6.1-sol'), 'GPT-6.1 Sol');
  assert.equal(formatModelDisplayName('gpt-5.4'), 'GPT-5.4');
  assert.equal(formatModelDisplayName('gpt-5.3-codex'), 'GPT-5.3 Codex');
  assert.equal(formatModelDisplayName('gpt-4o-mini'), 'GPT-4o Mini');
  assert.equal(formatModelDisplayName('o3'), 'o3');
  assert.equal(formatModelDisplayName('o4-mini'), 'o4-mini');
  assert.equal(formatModelDisplayName('claude-opus-4-6'), 'Claude Opus 4.6');
  assert.equal(formatModelDisplayName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
  assert.equal(formatModelDisplayName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(formatModelDisplayName('claude-3-7-sonnet'), 'Claude 3.7 Sonnet');
  assert.equal(formatModelDisplayName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelDisplayName('gemini-2.5-flash'), 'Gemini 2.5 Flash');
  assert.equal(formatModelDisplayName('deepseek-r1'), 'DeepSeek R1');
  assert.equal(formatModelDisplayName('deepseek-v3'), 'DeepSeek V3');
  assert.equal(formatModelDisplayName('qwen3-coder'), 'Qwen3 Coder');
  assert.equal(formatModelDisplayName('qwen-max'), 'Qwen Max');

  // Vendor prefixes (single & multi-segment) and date suffixes resolve cleanly
  assert.equal(formatModelDisplayName('openai/gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(formatModelDisplayName('openrouter/openai/gpt-5.4'), 'GPT-5.4');
  assert.equal(formatModelDisplayName('anthropic/claude-sonnet-4-5-20250929'), 'Claude Sonnet 4.5');
  assert.equal(formatModelDisplayName('gpt-4o-2024-11-20'), 'GPT-4o');
  assert.equal(formatModelDisplayName('deepseek/deepseek-r1-latest'), 'DeepSeek R1');
  assert.equal(isPresetModelDisplay('openai/gpt-6.2-sol'), true);

  // Unknown custom relay models fall back verbatim
  assert.equal(formatModelDisplayName('my-custom-relay-v2'), 'my-custom-relay-v2');
  assert.equal(resolvePresetModelDisplay('my-custom-relay-v2').matched, false);
  assert.equal(isPresetModelDisplay('my-custom-relay-v2'), false);

  // Explicit distinct catalog displayName wins; identical or prefixed raw-ID catalog displayName still upgrades to official name
  assert.equal(formatModelDisplayName('relay-B', 'Relay B'), 'Relay B');
  assert.equal(formatModelDisplayName('gpt-6.2-sol', 'gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(formatModelDisplayName('gpt-6.2-sol', 'openai/gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.ok(Object.keys(MODEL_DISPLAY_PRESETS).length >= 30);
});

test('Batch 2.8 backend: projectUpdate persists pinned & source path repoint safely, blocks running-turn repoint, and preserves B2 projectRemove protection', async t => {
  const { host, settings, root } = await testHost(t);
  const dirB = path.join(root, 'proj-b');
  const dirBMoved = path.join(root, 'proj-b-moved');
  const dirC = path.join(root, 'proj-c-removable');
  await fs.mkdir(dirB, { recursive: true });
  await fs.mkdir(dirBMoved, { recursive: true });
  await fs.mkdir(dirC, { recursive: true });

  await host.invoke('configure', settings);
  await host.invoke('connect');
  const projA = host.state().currentProject;

  // Create B & C
  await host.invoke('projectCreate', { path: dirB, name: '项目 B', icon: 'code', color: '#2563eb' });
  const projB = host.state().currentProject;
  await host.invoke('projectCreate', { path: dirC, name: '项目 C', icon: 'book', color: '#16a34a' });
  const projC = host.state().currentProject;

  // Switch back to A so B and C are inactive
  await host.invoke('projectSwitch', { projectId: projA.id });

  // 1. Pin & edit name/icon/color/path of B in one call
  const updated = await host.invoke('projectUpdate', {
    projectId: projB.id,
    name: '项目 B 改名',
    icon: 'spark',
    color: '#d97706',
    pinned: true,
    path: dirBMoved,
  });
  const bView = updated.projects.find(p => p.id === projB.id);
  assert.equal(bView.name, '项目 B 改名');
  assert.equal(bView.icon, 'spark');
  assert.equal(bView.color, '#d97706');
  assert.equal(bView.pinned, true);
  assert.equal(bView.path, await fs.realpath(dirBMoved));

  // Verify persistence on cold ProfileStore reload
  const reloaded = await new ProfileStore(host.store.root).init();
  const persistedB = reloaded.listProjectsView().find(p => p.id === projB.id);
  assert.equal(persistedB.pinned, true);
  assert.equal(persistedB.path, await fs.realpath(dirBMoved));

  // Reject invalid pinned value, duplicate path, protected directory (.codex), and over-long/control names without poisoning lastError
  const fakeCodexDir = path.join(root, '.codex');
  await fs.mkdir(fakeCodexDir, { recursive: true });
  await assert.rejects(() => host.invoke('projectUpdate', { projectId: projB.id, pinned: 'yes' }), /置顶参数无效/);
  await assert.rejects(() => host.invoke('projectUpdate', { projectId: projB.id, path: projA.path }), /已被项目/);
  await assert.rejects(() => host.invoke('projectUpdate', { projectId: projB.id, path: fakeCodexDir }), /受保护配置目录/);
  await assert.rejects(() => host.invoke('projectUpdate', { projectId: projB.id, name: 'x'.repeat(121) }), /不能超过 120/);
  assert.equal(host.state().lastError, null);

  // Reject path repoint when a turn is running in the project
  const threadA = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId: threadA, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.state().runningThreads.some(x => x.threadId === threadA));
  await assert.rejects(
    () => host.invoke('projectUpdate', { projectId: projA.id, path: dirB }),
    /正在运行任务/
  );
  await host.invoke('interrupt');
  await waitFor(() => host.state().runningThreads.length === 0);

  // Unreferenced project C removes cleanly from list while leaving disk folder untouched
  await host.invoke('projectRemove', { projectId: projC.id });
  assert.equal(host.state().projects.some(p => p.id === projC.id), false);
  const diskStat = await fs.stat(dirC);
  assert.equal(diskStat.isDirectory(), true, 'removing from list must NEVER delete files on disk');

  // Referenced project A still protected by B2
  await assert.rejects(() => host.invoke('projectRemove', { projectId: projA.id }), /仍被连接引用/);
});

test('Batch 2.8 E2E: all 9 visual & interaction polish items verified end-to-end', { timeout: 60_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  const dirB = path.join(root, 'alpha-project');
  const dirBMoved = path.join(root, 'alpha-project-v2');
  const dirRemovable = path.join(root, 'removable-project');
  await fs.mkdir(dirB, { recursive: true });
  await fs.mkdir(dirBMoved, { recursive: true });
  await fs.mkdir(dirRemovable, { recursive: true });

  await host.invoke('configure', { ...settings, model: 'gpt-6.2-sol' });
  await host.invoke('connect');
  const turns = [];
  const origRpcRequest = host.rpc.request.bind(host.rpc);
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') turns.push(params);
    return origRpcRequest(method, params);
  };

  await host.invoke('projectCreate', { path: dirB, name: 'Alpha 工程', icon: 'code', color: '#2563eb' });
  const projBId = host.state().currentProject.id;
  await host.invoke('projectCreate', { path: dirRemovable, name: '待移除演示', icon: 'inbox', color: '#0d9488' });
  const projRemovableId = host.state().currentProject.id;

  // Switch back to main project & create one completed conversation
  const projA = host.state().projects.find(p => p.id !== projBId && p.id !== projRemovableId);
  await host.invoke('projectSwitch', { projectId: projA.id });
  const thread1 = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: thread1, title: '已完成测试对话' });
  await host.invoke('send', { threadId: thread1, text: 'hello batch 2.8', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);

  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(CLIENT_ROOT, root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));

    // --- Item 6 (active conversation = 4 buttons) + terminology check ---
    await page.locator('.thread-row', { hasText: '已完成测试对话' }).locator('.thread-button').click();
    await page.locator('#messages .message').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('#topbar .topbar-actions button.ghost-icon-btn').count(), 4);
    await page.locator('#btn-more').click();
    await page.locator('#more-menu').getByRole('menuitem', { name: /置顶会话/ }).waitFor({ state: 'visible' });
    await page.locator('#more-menu').getByRole('menuitem', { name: /创建会话分叉/ }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');

    // Switch to New Conversation Welcome Page -> strictly 2 right topbar buttons + original vertical layout
    await page.locator('#new-thread').click();
    await page.locator('#welcome').waitFor({ state: 'visible' });
    const welcomeCheck = await page.evaluate(() => {
      const topBtns = [...document.querySelectorAll('#topbar .topbar-actions button.ghost-icon-btn')].map(b => b.id);
      const welcomeRect = document.getElementById('welcome').getBoundingClientRect();
      const composerRect = document.querySelector('.composer-area').getBoundingClientRect();
      const mainRect = document.querySelector('.main-panel').getBoundingClientRect();
      return {
        topBtns,
        hasMore: Boolean(document.getElementById('btn-more')),
        hasMonitor: Boolean(document.getElementById('btn-monitor')),
        composerAtBottom: Math.abs(composerRect.bottom - mainRect.bottom) < 20,
        welcomeAboveComposer: welcomeRect.bottom <= composerRect.top + 4,
      };
    });
    assert.deepEqual(welcomeCheck.topBtns, ['btn-terminal', 'btn-right-pane']);
    assert.equal(welcomeCheck.hasMore, false);
    assert.equal(welcomeCheck.hasMonitor, false);
    assert.equal(welcomeCheck.composerAtBottom, true, 'welcome page composer must stay anchored at bottom');
    assert.equal(welcomeCheck.welcomeAboveComposer, true);

    // --- Item 8: Model display name, zero clipping, vertical alignment, raw ID preserved ---
    const modelCheck = await page.evaluate(() => {
      const btn = document.getElementById('composer-model-button');
      const label = document.getElementById('model-button-label');
      const icon = btn.querySelector('.engine-brand-icon');
      const effortBtn = document.getElementById('composer-reasoning');
      const labelStyle = getComputedStyle(label);
      const labelRect = label.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const effortRect = effortBtn.getBoundingClientRect();
      const lineHeightRatio = parseFloat(labelStyle.lineHeight) / parseFloat(labelStyle.fontSize);
      return {
        text: label.textContent.trim(),
        title: btn.title,
        lineHeightRatio,
        height: labelRect.height,
        iconCenterY: iconRect.top + iconRect.height / 2,
        labelCenterY: labelRect.top + labelRect.height / 2,
        effortCenterY: effortRect.top + effortRect.height / 2,
      };
    });
    assert.equal(modelCheck.text, 'GPT-6.2 Sol');
    assert.match(modelCheck.title, /gpt-6\.2-sol/);
    assert.ok(modelCheck.lineHeightRatio >= 1.35, `expected generous line-height ratio >= 1.35, got ${modelCheck.lineHeightRatio}`);
    assert.ok(modelCheck.height >= 18, `expected unclipped label height >= 18px, got ${modelCheck.height}`);
    assert.ok(Math.abs(modelCheck.iconCenterY - modelCheck.labelCenterY) <= 2, `icon/label vertical mismatch: ${JSON.stringify(modelCheck)}`);
    assert.ok(Math.abs(modelCheck.labelCenterY - modelCheck.effortCenterY) <= 2, `label/effort vertical mismatch: ${JSON.stringify(modelCheck)}`);

    // Verify dropdown shows official name + raw ID subtitle, and custom model falls back verbatim
    await page.locator('#composer-model-button').click();
    await page.locator('#model-menu').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#model-menu .menu-raw-id', { hasText: 'gpt-6.2-sol' }).isVisible(), true);
    await page.locator('#composer-manual-model').fill('my-custom-relay-v2');
    await page.locator('#composer-manual-model').press('Enter');
    await waitFor(() => host.state().conversationDefaults.model === 'my-custom-relay-v2');
    assert.equal(await page.locator('#model-button-label').textContent(), 'my-custom-relay-v2');
    // Switch back to gpt-6.2-sol and confirm raw ID is sent in turn/start
    await page.locator('#composer-model-button').click();
    await page.locator('#model-menu .menu-label', { hasText: /^GPT-6\.2 Sol$/ }).click();
    await waitFor(() => host.state().conversationDefaults.model === 'gpt-6.2-sol');
    assert.equal(await page.locator('#model-button-label').textContent(), 'GPT-6.2 Sol');
    await page.locator('#message-input').fill('verify raw model id');
    await page.locator('#send').click();
    await waitFor(() => turns.length >= 2 && !host.state().activeTurn);
    assert.equal(turns.at(-1).model, 'gpt-6.2-sol', 'underlying RPC turn/start must receive raw model ID');

    // --- Item 3 & Item 9: Topbar 5 pure-icon left buttons + WinUI 3 10x10 SVG right window controls ---
    const titlebarCheck = await page.evaluate(() => {
      const leftIds = [...document.querySelectorAll('.window-titlebar .titlebar-left button')].map(b => b.id);
      const toggleNav = document.getElementById('toggle-nav').getBoundingClientRect();
      const homeBtn = document.getElementById('nav-home').getBoundingClientRect();
      const brandEl = document.getElementById('navigation-title');
      const winBtns = [...document.querySelectorAll('#window-controls .window-btn')].map(btn => ({
        id: btn.id,
        width: Math.round(btn.getBoundingClientRect().width),
        height: Math.round(btn.getBoundingClientRect().height),
        viewBoxes: [...btn.querySelectorAll('svg')].map(s => s.getAttribute('viewBox')),
      }));
      return {
        leftIds,
        centerDelta: Math.abs((toggleNav.left + toggleNav.width / 2) - (homeBtn.left + homeBtn.width / 2)),
        brandText: brandEl?.textContent?.trim(),
        brandWeight: brandEl ? Number(getComputedStyle(brandEl).fontWeight) : 0,
        oldSidebarFilterBtn: Boolean(document.getElementById('filter-toggle')),
        winBtns,
      };
    });
    assert.deepEqual(titlebarCheck.leftIds, ['toggle-nav', 'go-back', 'go-forward', 'titlebar-search-btn', 'titlebar-menu-btn']);
    assert.ok(titlebarCheck.centerDelta <= 1, `toggle-nav must stay aligned with nav-home, delta=${titlebarCheck.centerDelta}`);
    assert.equal(titlebarCheck.brandText, 'The Code');
    assert.equal(titlebarCheck.brandWeight, 500);
    assert.equal(titlebarCheck.oldSidebarFilterBtn, false, 'duplicate sidebar search button must be removed');
    for (const wb of titlebarCheck.winBtns) {
      assert.equal(wb.width, 46);
      assert.equal(wb.height, 40);
      assert.ok(wb.viewBoxes.every(vb => vb === '0 0 10 10'), `all Win11 control SVGs must use 10x10 viewBox, got ${JSON.stringify(wb)}`);
    }
    // Verify maximize/restore icon swap on data-maximized
    const restoreToggle = await page.evaluate(() => {
      const header = document.querySelector('.window-titlebar');
      const maxIcon = document.querySelector('#tb-max .tb-icon-max');
      const resIcon = document.querySelector('#tb-max .tb-icon-restore');
      const before = { max: getComputedStyle(maxIcon).display, res: getComputedStyle(resIcon).display };
      header.setAttribute('data-maximized', '');
      const after = { max: getComputedStyle(maxIcon).display, res: getComputedStyle(resIcon).display };
      header.removeAttribute('data-maximized');
      return { before, after };
    });
    assert.equal(restoreToggle.before.max, 'block');
    assert.equal(restoreToggle.before.res, 'none');
    assert.equal(restoreToggle.after.max, 'none');
    assert.equal(restoreToggle.after.res, 'block');

    // Click topbar 🔍 -> opens global search popover, verifies no-drag (Red-Team P0-1), focuses input, searches project & closes on Escape
    await page.locator('#titlebar-search-btn').click();
    await page.locator('#top-search-popover').waitFor({ state: 'visible' });
    const searchNoDrag = await page.locator('#top-search-popover').evaluate(el => getComputedStyle(el).webkitAppRegion);
    assert.equal(searchNoDrag, 'no-drag', 'top-search-popover must set -webkit-app-region: no-drag');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'top-search-input');
    await page.locator('#top-search-input').fill('Alpha 工程');
    await page.locator('#top-search-popover [data-search-project]', { hasText: 'Alpha 工程' }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('#top-search-popover').waitFor({ state: 'detached' });

    // --- Item 2: Sidebar "项目" header deduplication (only 2 right tools: sort + add) ---
    const projHeadTools = await page.evaluate(() => ({
      hasOldCollapseAll: Boolean(document.getElementById('sidebar-toggle-all-projects')),
      toolIds: [...document.querySelectorAll('.sidebar-projects-tools button')].map(b => b.id),
    }));
    assert.equal(projHeadTools.hasOldCollapseAll, false);
    assert.deepEqual(projHeadTools.toolIds, ['sidebar-sort-projects', 'add-project']);

    // --- Item 4: Crisp ··· + full 5-item project menu (pin, edit, copy, explorer, remove) ---
    const alphaRow = page.locator('.sidebar-folder-row', { hasText: 'Alpha 工程' });
    await alphaRow.hover();
    const dotMetrics = await alphaRow.locator(`[data-project-more="${projBId}"] svg`).evaluate(svg => ({
      viewBox: svg.getAttribute('viewBox'),
      dots: [...svg.querySelectorAll('circle')].map(c => ({ cx: c.getAttribute('cx'), r: c.getAttribute('r') })),
    }));
    assert.equal(dotMetrics.viewBox, '0 0 24 24');
    assert.deepEqual(dotMetrics.dots, [
      { cx: '5.5', r: '1.35' },
      { cx: '12', r: '1.35' },
      { cx: '18.5', r: '1.35' },
    ]);

    await alphaRow.locator(`[data-project-more="${projBId}"]`).click();
    await page.locator('#sidebar-project-menu').waitFor({ state: 'visible' });
    const menuLabels = await page.locator('#sidebar-project-menu [role="menuitem"]').allTextContents();
    assert.deepEqual(menuLabels.map(s => s.trim()), [
      '置顶项目',
      '编辑项目…',
      '复制项目路径',
      '在资源管理器中打开',
      '从列表中移除',
    ]);

    // Pin project -> moves to first slot & toggles label to 取消置顶
    await page.locator('#sidebar-project-menu').getByRole('menuitem', { name: '置顶项目' }).click();
    await waitFor(() => host.state().projects.find(p => p.id === projBId)?.pinned === true);
    await page.waitForFunction(id => document.querySelector('.sidebar-project-group')?.dataset.projectId === id, projBId);
    const firstProjId = await page.locator('.sidebar-project-group').first().getAttribute('data-project-id');
    assert.equal(firstProjId, projBId, 'pinned project must sort to top');

    // Open menu again -> verify 取消置顶, then open 编辑项目… modal and edit name + path
    await alphaRow.hover();
    await alphaRow.locator(`[data-project-more="${projBId}"]`).click();
    await page.locator('#sidebar-project-menu').getByRole('menuitem', { name: '取消置顶' }).waitFor({ state: 'visible' });
    await page.locator('#sidebar-project-menu').getByRole('menuitem', { name: '编辑项目…' }).click();
    await page.locator('#project-modal').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#project-modal-title').textContent(), '编辑项目');
    await page.locator('#project-modal-path-input').fill(dirBMoved);
    await page.locator('#project-modal-name-input').fill('Alpha 工程已迁移');
    await page.locator('#project-modal-submit').click();
    await page.locator('#project-modal').waitFor({ state: 'detached' });
    await waitFor(() => host.state().projects.find(p => p.id === projBId)?.name === 'Alpha 工程已迁移');

    // Remove unused project via menu -> confirmation dialog -> Esc cancels first (Red-Team P1-5), then confirm removes from list while folder stays intact on disk
    const removableRow = page.locator('.sidebar-folder-row', { hasText: '待移除演示' });
    await removableRow.hover();
    await removableRow.locator(`[data-project-more="${projRemovableId}"]`).click();
    await page.locator('#sidebar-project-menu').getByRole('menuitem', { name: '从列表中移除' }).click();
    await page.locator('#project-remove-confirm').waitFor({ state: 'visible' });
    await page.keyboard.press('Control+,');
    assert.equal(await page.evaluate(() => document.body.dataset.page), 'conversation', 'alertdialog must block Ctrl+, shortcut');
    await page.keyboard.press('Escape');
    await page.locator('#project-remove-confirm').waitFor({ state: 'detached' });
    await removableRow.hover();
    await removableRow.locator(`[data-project-more="${projRemovableId}"]`).click();
    await page.locator('#sidebar-project-menu').getByRole('menuitem', { name: '从列表中移除' }).click();
    await page.locator('#project-remove-confirm').waitFor({ state: 'visible' });
    await page.locator('#project-remove-confirm').getByRole('button', { name: '从列表中移除' }).click();
    await page.locator('#project-remove-confirm').waitFor({ state: 'detached' });
    await waitFor(() => !host.state().projects.some(p => p.id === projRemovableId));
    assert.equal((await fs.stat(dirRemovable)).isDirectory(), true);

    // --- Item 5: Left 52px symmetric 3+3 concentric squircle rail capsules (16/12) + Bot placeholder + shared real pages ---
    const railCheck = await page.evaluate(() => {
      const caps = [...document.querySelectorAll('.icon-rail-capsule')];
      const topIds = [...caps[0].querySelectorAll('button')].map(b => b.id);
      const bottomIds = [...caps[1].querySelectorAll('button')].map(b => b.id);
      const settingsBtn = document.getElementById('open-settings');
      return {
        capsuleRadius: parseFloat(getComputedStyle(caps[0]).borderTopLeftRadius),
        topIds,
        bottomIds,
        settingsBorderWidth: parseFloat(getComputedStyle(settingsBtn).borderTopWidth),
      };
    });
    assert.equal(railCheck.capsuleRadius, 16);
    assert.deepEqual(railCheck.topIds, ['nav-home', 'nav-bot', 'nav-knowledge']);
    assert.deepEqual(railCheck.bottomIds, ['nav-extensions', 'nav-quota', 'open-settings']);
    assert.equal(railCheck.settingsBorderWidth, 0, 'bottom settings button must have no outer border ring');

    // Click Bot entry -> enters Bot placeholder page -> Esc returns to conversation
    await page.locator('#nav-bot').click();
    await page.locator('#bot-page').waitFor({ state: 'visible' });
    assert.match(await page.locator('#bot-page-title').textContent(), /自主助手 Bot/);
    await page.keyboard.press('Escape');
    await page.locator('#conversation-view').waitFor({ state: 'visible' });

    // Click Knowledge & Extensions directly from rail -> reuse true pages without duplicating DOM
    await page.locator('#nav-knowledge').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#knowledge-page').count(), 1);
    await page.locator('#nav-extensions').click();
    await page.locator('#extensions-page').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#extensions-page').count(), 1);

    // --- Item 1: All 8 Settings pages + search page horizontally centered, Model & API Key inputs aligned ---
    const checkCentered = async (selector, expectedMaxWidth) => {
      const m = await page.evaluate(sel => {
        const hostEl = document.querySelector('.main-panel');
        const inner = document.querySelector(sel);
        const hRect = hostEl.getBoundingClientRect();
        const iRect = inner.getBoundingClientRect();
        return {
          leftGap: iRect.left - hRect.left,
          rightGap: hRect.right - iRect.right,
          maxWidth: parseFloat(getComputedStyle(inner).maxWidth),
        };
      }, selector);
      assert.equal(m.maxWidth, expectedMaxWidth, `${selector} expected maxWidth=${expectedMaxWidth}, got ${m.maxWidth}`);
      assert.ok(Math.abs(m.leftGap - m.rightGap) <= 2, `${selector} must be horizontally centered: ${JSON.stringify(m)}`);
    };

    // Extensions page (wide 760px)
    await checkCentered('#extensions-page .extensions-content', 760);

    // Knowledge page (680px)
    await page.locator('[data-settings-nav="knowledge"]').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    await checkCentered('#knowledge-page .s-canvas-inner', 680);

    // All 6 SettingsPage tabs (680px)
    for (const tab of ['general', 'appearance', 'connection', 'bridge', 'data', 'about']) {
      await page.locator(`[data-settings-nav="${tab}"]`).click();
      await page.locator('#settings-page').waitFor({ state: 'visible' });
      await checkCentered('#settings-page .s-canvas-inner', 680);
      if (tab === 'connection') {
        const inputAlign = await page.evaluate(() => {
          const m = document.getElementById('model').getBoundingClientRect();
          const k = document.getElementById('api-key').getBoundingClientRect();
          return {
            topDelta: Math.abs(m.top - k.top),
            bottomDelta: Math.abs(m.bottom - k.bottom),
            mHeight: Math.round(m.height),
            kHeight: Math.round(k.height),
          };
        });
        assert.ok(inputAlign.topDelta <= 1, `Model and API Key input top edges must align: ${JSON.stringify(inputAlign)}`);
        assert.ok(inputAlign.bottomDelta <= 1, `Model and API Key input bottom edges must align: ${JSON.stringify(inputAlign)}`);
        assert.equal(inputAlign.mHeight, 38);
        assert.equal(inputAlign.kHeight, 38);
      }
    }

    // Live search results page also horizontally centered
    await page.locator('#settings-search').fill('密钥');
    await page.locator('#settings-search-results').waitFor({ state: 'visible' });
    await checkCentered('#settings-page .s-canvas-inner', 680);

    // --- Item 7: Verify refined crisp SVG icons in sprite ---
    const spriteCheck = await page.evaluate(() => ({
      gitBranchCircles: document.querySelectorAll('#i-git-branch circle').length,
      moreRadius: document.querySelector('#i-more circle')?.getAttribute('r'),
      hasPermissionShield: Boolean(document.querySelector('#composer-permission .permission-shield-icon')),
    }));
    assert.equal(spriteCheck.gitBranchCircles, 3);
    assert.equal(spriteCheck.moreRadius, '1.35');
    assert.equal(spriteCheck.hasPermissionShield, true);

    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
