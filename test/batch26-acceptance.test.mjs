import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { ProfileStore } from '../src/profile-store.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { cleanGeneratedTitle, parseRelayTitleResponse, buildProvisionalTitle, AutoTitleService } from '../src/auto-title.mjs';
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON, PROJECT_COLOR_HEXES, PROJECT_ICON_IDS } from '../src/project-appearance.mjs';
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  currentNavEntry,
  goBackHistory,
  goForwardHistory,
  pruneHistoryThread,
  pushNavHistory,
  stepHistorySkippingInvalid,
} from '../ui-src/lib/nav-history.js';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

test('Batch 2.6: browser-like navigation history stack supports back/forward, branch truncation, bounds, and thread pruning', () => {
  let hist = createNavHistory({ page: 'conversation', threadId: 't1', profileId: 'p1', composingNew: false });
  assert.equal(canGoBack(hist), false);
  assert.equal(canGoForward(hist), false);

  // Deduplicates identical consecutive entry
  hist = pushNavHistory(hist, { page: 'conversation', threadId: 't1', profileId: 'p1', composingNew: false });
  assert.equal(hist.entries.length, 1);

  // Visit settings -> t2 -> new conversation welcome
  hist = pushNavHistory(hist, { page: 'settings' });
  hist = pushNavHistory(hist, { page: 'conversation', threadId: 't2', profileId: 'p1', composingNew: false });
  hist = pushNavHistory(hist, { page: 'conversation', composingNew: true });
  assert.equal(hist.entries.length, 4);
  assert.equal(canGoBack(hist), true);
  assert.equal(canGoForward(hist), false);

  // Step back 3 times to t1
  let step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.threadId, 't2');
  step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.page, 'settings');
  step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.threadId, 't1');
  assert.equal(canGoBack(hist), false);
  assert.equal(canGoForward(hist), true);

  // Step forward once to settings, then push t3 -> forward tail truncated
  step = goForwardHistory(hist);
  hist = step.history;
  assert.equal(step.entry.page, 'settings');
  hist = pushNavHistory(hist, { page: 'conversation', threadId: 't3', profileId: 'p1', composingNew: false });
  assert.equal(canGoForward(hist), false);
  assert.deepEqual(hist.entries.map(e => e.key), [
    'conversation:thread:p1/t1',
    'page:settings',
    'conversation:thread:p1/t3',
  ]);

  // Prune archived/deleted thread t3 -> current shifts safely to settings without crashing
  hist = pruneHistoryThread(hist, 't3');
  assert.equal(currentNavEntry(hist).page, 'settings');
  assert.equal(hist.entries.some(e => e.threadId === 't3'), false);

  // Red-Team P0 regression: stepping back across a deleted/archived thread MUST land on t0_live (no off-by-one skip)
  let h2 = createNavHistory({ page: 'knowledge' });
  h2 = pushNavHistory(h2, { page: 'conversation', threadId: 't0_live', profileId: 'p1', composingNew: false });
  h2 = pushNavHistory(h2, { page: 'conversation', threadId: 't1_deleted', profileId: 'p1', composingNew: false });
  h2 = pushNavHistory(h2, { page: 'settings' });
  const stepped = stepHistorySkippingInvalid(h2, -1, entry => entry.threadId !== 't1_deleted');
  assert.equal(stepped.entry?.threadId, 't0_live', 'must land on t0_live rather than skipping to knowledge');
  assert.equal(currentNavEntry(stepped.history)?.threadId, 't0_live');
  assert.equal(stepped.history.entries.some(e => e.threadId === 't1_deleted'), false);

  // When no valid entry exists behind a deleted entry, index stays anchored on origin
  let h3 = createNavHistory({ page: 'conversation', threadId: 't_dead', profileId: 'p1', composingNew: false });
  h3 = pushNavHistory(h3, { page: 'settings' });
  const noneBack = stepHistorySkippingInvalid(h3, -1, entry => entry.threadId !== 't_dead');
  assert.equal(noneBack.entry, null);
  assert.equal(currentNavEntry(noneBack.history)?.page, 'settings');
});

test('Batch 2.6: project icon & color persist across restarts, reject invalid values, and stay 100% compatible with legacy profiles.json', async t => {
  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'data');
  const dirA = path.join(root, 'legacy-proj');
  const dirB = path.join(root, 'styled-proj');
  await fs.mkdir(dirA, { recursive: true });
  await fs.mkdir(dirB, { recursive: true });

  // Create legacy project without icon/color fields
  const store1 = await new ProfileStore(dataRoot).init();
  const rec = await store1.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: dirA });
  const legacyPid = rec.projectId;
  // Explicitly verify legacy JSON has no icon/color keys on disk
  const rawBefore = JSON.parse(await fs.readFile(path.join(dataRoot, 'profiles.json'), 'utf8'));
  assert.equal(rawBefore.projects[legacyPid].icon, undefined);
  assert.equal(rawBefore.projects[legacyPid].color, undefined);

  // Restart with legacy data -> must load cleanly and fallback to defaults
  const store2 = await new ProfileStore(dataRoot).init();
  const legacyView = store2.listProjectsView().find(p => p.id === legacyPid);
  assert.equal(legacyView.icon, DEFAULT_PROJECT_ICON);
  assert.equal(legacyView.color, DEFAULT_PROJECT_COLOR);

  // Create styled project with custom icon & color via AgentHost
  const host = new AgentHost({ runtimeRoot: dataRoot, engineVerifier: async () => {} });
  t.after(() => host.close());
  await host.init();

  const created = await host.invoke('projectCreate', {
    path: dirB,
    name: '核心实验仓',
    icon: 'flask',
    color: '#7c3aed',
  });
  const styled = created.projects.find(p => p.name === '核心实验仓');
  assert.ok(styled);
  assert.equal(styled.icon, 'flask');
  assert.equal(styled.color, '#7c3aed');

  // Reject invalid icon / color / unknown fields
  await assert.rejects(
    () => host.invoke('projectUpdate', { projectId: styled.id, icon: 'hacked-icon' }),
    /图标选择无效/
  );
  await assert.rejects(
    () => host.invoke('projectUpdate', { projectId: styled.id, color: '#123456' }),
    /颜色选择无效/
  );
  await assert.rejects(
    () => host.invoke('projectUpdate', { projectId: styled.id, extra: true }),
    /不支持的字段/
  );
  assert.equal(host.state().lastError, null, 'validation failure must not poison connection lastError');

  // Update appearance via projectUpdate & verify persistence on fresh reload
  const updated = await host.invoke('projectUpdate', {
    projectId: styled.id,
    name: '智能体实验仓',
    icon: 'spark',
    color: '#0d9488',
  });
  const updatedView = updated.projects.find(p => p.id === styled.id);
  assert.equal(updatedView.name, '智能体实验仓');
  assert.equal(updatedView.icon, 'spark');
  assert.equal(updatedView.color, '#0d9488');

  const store3 = await new ProfileStore(dataRoot).init();
  const persisted = store3.listProjectsView().find(p => p.id === styled.id);
  assert.equal(persisted.name, '智能体实验仓');
  assert.equal(persisted.icon, 'spark');
  assert.equal(persisted.color, '#0d9488');
  assert.equal(PROJECT_ICON_IDS.length, 10);
  assert.equal(PROJECT_COLOR_HEXES.length, 8);
});

test('Batch 2.6: auto short title cleans formatting, runs zero-blocking with dedup/silent-failure, and strictly obeys titleLockedByUser hard lock', async t => {
  // 1. Unit tests for title cleaning & SSE/JSON parsing
  assert.equal(cleanGeneratedTitle('标题：「排查开机自启与旧目录臃肿」。'), '排查开机自启与旧目录臃肿');
  assert.equal(cleanGeneratedTitle('1. 《修复登录态超时问题》！\n第二行解释忽略'), '修复登录态超时问题');
  assert.equal(cleanGeneratedTitle('`优化侧栏悬停交互与归档按钮`'), '优化侧栏悬停交互与归档按钮');
  assert.equal(cleanGeneratedTitle('这是一段故意非常非常非常非常非常长需要被安全截断的标题文案'), '这是一段故意非常非常非常非常非常');
  assert.equal(cleanGeneratedTitle('   '), null);
  assert.equal(cleanGeneratedTitle('标题：sk-secretkey12345678 清理', ['sk-secretkey12345678']).includes('sk-secretkey12345678'), false);
  assert.equal(parseRelayTitleResponse('data: {"type":"response.output_text.delta","delta":"优化"}\ndata: {"type":"response.output_text.delta","delta":"顶栏交互"}\n', 'text/event-stream'), '优化顶栏交互');

  // Red-Team P1/P2 regressions: provisional title scrubs third-party secrets, reasoning items skipped, oversized response rejected
  const scrubbedProvisional = buildProvisionalTitle('sk-ant-api03-secret999999 password=Hunter2 排查登录报错');
  assert.equal(scrubbedProvisional.includes('sk-ant-api03-secret999999'), false);
  assert.equal(scrubbedProvisional.includes('Hunter2'), false);
  assert.match(scrubbedProvisional, /\[已隐藏密钥\]/);
  const reasoningSkipped = parseRelayTitleResponse(JSON.stringify({
    output: [
      { type: 'reasoning', text: '内部思考链不应该出现在标题里' },
      { type: 'message', content: [{ type: 'output_text', text: '精炼标题结果' }] },
    ],
  }), 'application/json');
  assert.equal(reasoningSkipped, '精炼标题结果');
  const hugeService = new AutoTitleService({
    resolveUpstream: () => ({ baseUrl: 'https://relay.example/v1', apiKey: 'sk-validkey12345', defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: async () => new Response('x'.repeat(300_000), { status: 200, headers: { 'content-type': 'application/json' } }),
    applyTitle: async () => { throw new Error('oversized response must not apply'); },
  });
  assert.equal(await hugeService.schedule({ profileId: 'p1', threadId: 't-huge', text: '测试超大响应体保护防止内存溢出或无限流攻击' }), null);

  // 2. Unit test for AutoTitleService concurrency dedup & silent error handling
  let callCount = 0;
  let applied = [];
  let resolveDeferred;
  const service = new AutoTitleService({
    callModel: () => {
      callCount += 1;
      return new Promise(resolve => { resolveDeferred = resolve; });
    },
    applyTitle: async payload => { applied.push(payload); },
  });
  const p1 = service.schedule({ profileId: 'p1', threadId: 't1', text: '帮我把电脑上的开机自启脚本核对一遍看看有哪些冗余项' });
  const p2 = service.schedule({ profileId: 'p1', threadId: 't1', text: '重复并发请求应该被防重拦截' });
  assert.ok(p1);
  assert.equal(p2, null, 'concurrent trigger for same thread must be deduplicated');
  assert.equal(callCount, 1);
  resolveDeferred('「核对开机自启冗余脚本」。');
  await p1;
  assert.deepEqual(applied, [{ profileId: 'p1', threadId: 't1', title: '核对开机自启冗余脚本' }]);

  const failService = new AutoTitleService({
    callModel: async () => { throw new Error('network down 500'); },
    applyTitle: async () => { throw new Error('should not apply'); },
  });
  const failResult = await failService.schedule({ profileId: 'p1', threadId: 't2', text: '测试网络异常时静默保留临时标题不抛错' });
  assert.equal(failResult, null);

  // 3. Full AgentHost integration: zero-blocking send + race with manual rename hard lock + silent network error
  const deferredByText = new Map();
  let autoTitleCalls = 0;
  const { host, settings } = await testHost(t, {
    autoTitleModel: async ({ text }) => {
      autoTitleCalls += 1;
      if (text.includes('触发失败')) throw new Error('simulated 502 upstream');
      return new Promise(resolve => {
        deferredByText.set(text, resolve);
      });
    },
  });
  await host.invoke('configure', settings);
  await host.invoke('connect');

  // Case A: First long message sends immediately (zero blocking), gets provisional title, then async refines
  const threadA = (await host.invoke('newThread')).activeThread;
  const longMsgA = '帮我把电脑上的所有开机自启脚本和旧项目目录彻底核对一遍看看还有哪些多余臃肿的地方';
  await host.invoke('send', { threadId: threadA, text: longMsgA, requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().threads.find(item => item.id === threadA).title, longMsgA.slice(0, 42));
  assert.equal(autoTitleCalls, 1);

  // Resolve deferred auto-title
  const resolveA = [...deferredByText.entries()].find(([k]) => k.includes('开机自启'))?.[1];
  assert.ok(resolveA);
  resolveA('「核对开机自启与旧目录」');
  await waitFor(() => host.state().threads.find(item => item.id === threadA)?.title === '核对开机自启与旧目录');

  // Second message in same thread must NOT trigger auto-title again
  await host.invoke('send', { threadId: threadA, text: '第二轮再发一条很长很长很长很长的补充消息也不应该重跑标题总结', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(autoTitleCalls, 1, 'auto-title must only fire on the first round');

  // Case B: Hard lock race — user manually renames BEFORE async auto-title finishes -> late result discarded!
  const threadB = (await host.invoke('newThread')).activeThread;
  const longMsgB = '请帮我设计一套轻量高效的桌面端侧栏交互与项目图标持久化方案';
  await host.invoke('send', { threadId: threadB, text: longMsgB, requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  const resolveB = [...deferredByText.entries()].find(([k]) => k.includes('项目图标持久化'))?.[1];
  assert.ok(resolveB);

  // User manually renames while auto-title is still in flight
  const renamed = await host.invoke('conversationUpdate', {
    profileId: host.state().profileId,
    threadId: threadB,
    title: '用户手动锁定的标题',
  });
  assert.equal(renamed.titleLockedByUser, true);

  // Late async auto-title returns -> MUST be discarded!
  resolveB('侧栏交互与图标方案');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(host.state().threads.find(item => item.id === threadB).title, '用户手动锁定的标题');
  assert.equal(host.state().threads.find(item => item.id === threadB).titleLockedByUser, true);

  // Case C: Failed auto-title keeps provisional title silently and leaves lastError clean
  const threadC = (await host.invoke('newThread')).activeThread;
  const longMsgC = '这是一条用于触发失败测试的长消息用来确认网络报错不会干扰用户界面';
  await host.invoke('send', { threadId: threadC, text: longMsgC, requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(host.state().threads.find(item => item.id === threadC).title, longMsgC.slice(0, 42));
  assert.equal(host.state().lastError, null);

  // Red-Team P1 regression: conversationUpdate with invalid flag rejects WITHOUT mutating title or locking titleLockedByUser
  await assert.rejects(
    () => host.invoke('conversationUpdate', {
      profileId: host.state().profileId,
      threadId: threadC,
      title: '不应该写入的标题',
      archived: 'invalid-bool',
    }),
    /会话标记无效/
  );
  assert.equal(host.state().threads.find(item => item.id === threadC).title, longMsgC.slice(0, 42));
  assert.notEqual(host.state().threads.find(item => item.id === threadC).titleLockedByUser, true);
});

test('Batch 2.6 E2E: Qoder 4-icon titlebar, real back/forward history, ≡ menu, warm palette + L-shape 14px, project hover + Style B modal, thread hover archive/menu, settings single title', { timeout: 60_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  const projectBDir = path.join(root, 'styled-ui-proj');
  await fs.mkdir(projectBDir, { recursive: true });

  await host.invoke('configure', settings);
  await host.invoke('connect');
  const thread1 = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: thread1, title: '第一条测试对话' });
  await host.invoke('send', { threadId: thread1, text: 'hello one', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);

  const thread2 = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: thread2, title: '运行中测试对话' });
  await host.invoke('send', { threadId: thread2, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.state().runningThreads.some(item => item.threadId === thread2));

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
    await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent?.includes('运行中测试对话'));

    // 1. Qoder 4-icon titlebar alignment & warm palette + L-shape 14px geometry + "+ 新对话"
    const metrics = await page.evaluate(() => {
      const toggleNav = document.getElementById('toggle-nav').getBoundingClientRect();
      const homeBtn = document.getElementById('nav-home').getBoundingClientRect();
      const panel = document.querySelector('.main-panel');
      const panelStyle = getComputedStyle(panel);
      const newBtnText = document.getElementById('new-thread')?.textContent?.trim();
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        toggleCenterX: toggleNav.left + toggleNav.width / 2,
        homeCenterX: homeBtn.left + homeBtn.width / 2,
        panelTopLeftRadius: parseFloat(panelStyle.borderTopLeftRadius),
        panelRightBorder: parseFloat(panelStyle.borderRightWidth),
        panelBottomBorder: parseFloat(panelStyle.borderBottomWidth),
        newBtnText,
        sideColor: rootStyle.getPropertyValue('--side').trim().toLowerCase(),
        canvasColor: rootStyle.getPropertyValue('--canvas').trim().toLowerCase(),
        hasBack: Boolean(document.getElementById('go-back')),
        hasForward: Boolean(document.getElementById('go-forward')),
        hasMenuBtn: Boolean(document.getElementById('titlebar-menu-btn')),
        oldTextMenuCount: document.querySelectorAll('.window-menu button').length,
      };
    });
    assert.ok(Math.abs(metrics.toggleCenterX - metrics.homeCenterX) <= 1, `expected [◫] center aligned with 🏠, got ${JSON.stringify(metrics)}`);
    assert.equal(metrics.panelTopLeftRadius, 14);
    assert.equal(metrics.panelRightBorder, 0);
    assert.equal(metrics.panelBottomBorder, 0);
    assert.equal(metrics.newBtnText, '新的会话');
    assert.equal(metrics.sideColor, '#f9f9fa');
    assert.equal(metrics.canvasColor, '#ffffff');
    assert.equal(metrics.hasBack, true);
    assert.equal(metrics.hasForward, true);
    assert.equal(metrics.hasMenuBtn, true);
    assert.equal(metrics.oldTextMenuCount, 0, 'legacy notepad text menu bar must be gone');

    // 2. Real in-app Back/Forward navigation stack: thread2 -> thread1 -> settings -> new conversation -> back x3 -> forward x1
    assert.equal(await page.locator('#go-back').isDisabled(), true);
    assert.equal(await page.locator('#go-forward').isDisabled(), true);

    await page.locator('.thread-row', { hasText: '第一条测试对话' }).locator('.thread-button').click();
    await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent?.includes('第一条测试对话'));
    await page.locator('#go-back:enabled').waitFor();
    assert.equal(await page.locator('#go-back').isDisabled(), false);

    await page.locator('#open-settings').click();
    await page.locator('#settings-page').waitFor({ state: 'visible' });

    // Verify duplicate Settings title is gone (only 1 visible heading "设置")
    const settingsHeadingCount = await page.evaluate(() => {
      const topbarVisible = Boolean(document.getElementById('topbar')?.offsetParent);
      const settingsTitleVisible = Boolean(document.getElementById('settings-title')?.offsetParent);
      return { topbarVisible, settingsTitleVisible };
    });
    assert.equal(settingsHeadingCount.topbarVisible, false, 'Topbar must not render duplicate Settings title');
    assert.equal(settingsHeadingCount.settingsTitleVisible, true);

    await page.keyboard.press('Control+n');
    await page.locator('#welcome').waitFor({ state: 'visible' });

    // Go back -> Settings -> back -> thread1 -> forward -> Settings
    await page.locator('#go-back').click();
    await page.locator('#settings-page').waitFor({ state: 'visible' });
    await page.locator('#go-back').click();
    await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent?.includes('第一条测试对话'));
    assert.equal(await page.locator('#go-forward').isDisabled(), false);
    await page.locator('#go-forward').click();
    await page.locator('#settings-page').waitFor({ state: 'visible' });
    await page.locator('#go-back').click();
    await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent?.includes('第一条测试对话'));

    // 3. Titlebar ≡ menu opens with 4 categories and closes on Escape
    await page.locator('#titlebar-menu-btn').click();
    await page.locator('#titlebar-menu-popover').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#titlebar-menu-popover [data-menu-category]').count(), 4);
    await page.locator('#titlebar-menu-popover [data-menu-category="view"]').click();
    await page.locator('#titlebar-menu-popover').getByRole('menuitem', { name: '重新加载界面' }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('#titlebar-menu-popover').waitFor({ state: 'detached' });

    // 4. Sidebar "项目" hover toolbar + Style B one-step flat "新建项目" modal
    await page.locator('.sidebar-projects-head').hover();
    await page.locator('#add-project').click();
    await page.locator('#project-modal').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#project-modal [data-project-icon]').count(), 10);
    assert.equal(await page.locator('#project-modal [data-project-color]').count(), 8);

    await page.locator('#project-modal-path-input').fill(projectBDir);
    await page.locator('#project-modal-name-input').fill('前端微暖仓');
    await page.locator('#project-modal [data-project-icon="spark"]').click();
    await page.locator('#project-modal [data-project-color="#d97706"]').click();
    await page.locator('#project-modal-submit').click();
    await page.locator('#project-modal').waitFor({ state: 'detached' });
    await page.locator('.sidebar-folder-row', { hasText: '前端微暖仓' }).waitFor({ state: 'visible' });

    const persistedProj = host.state().projects.find(p => p.name === '前端微暖仓');
    assert.equal(persistedProj.icon, 'spark');
    assert.equal(persistedProj.color, '#d97706');
    const renderedIconStroke = await page.locator('.sidebar-folder-row', { hasText: '前端微暖仓' })
      .locator('.project-icon-svg')
      .evaluate(el => getComputedStyle(el).stroke);
    assert.equal(renderedIconStroke, 'rgb(217, 119, 6)', 'project icon SVG stroke must render persisted hex color instead of monochrome currentColor');

    // 5. Thread row Antigravity hover swap: [归档] + [···] menu (rename locks title + archive works)
    const row1 = page.locator('.thread-row', { hasText: '第一条测试对话' });
    await row1.hover();
    const moreBtn = row1.locator('[data-menu-trigger="true"]');
    await moreBtn.click();
    await page.locator('#sidebar-thread-menu').waitFor({ state: 'visible' });
    assert.equal(await row1.evaluate(el => el.classList.contains('menu-pinned')), true);

    await page.locator('#sidebar-thread-menu').getByRole('menuitem', { name: '重命名' }).click();
    const renameInput = page.locator(`.thread-row[data-thread-id="${thread1}"] .sidebar-thread-rename-input`);
    await renameInput.fill('手改硬锁标题');
    await renameInput.press('Enter');
    await waitFor(() => host.state().threads.find(item => item.id === thread1)?.title === '手改硬锁标题');
    assert.equal(host.state().threads.find(item => item.id === thread1)?.titleLockedByUser, true);

    // Hover and click inline Archive button directly
    const renamedRow = page.locator('.thread-row', { hasText: '手改硬锁标题' });
    await renamedRow.hover();
    await renamedRow.locator('button[aria-label^="归档会话"]').click();
    await waitFor(() => host.state().threads.find(item => item.id === thread1)?.archived === true);
    await renamedRow.waitFor({ state: 'detached' });

    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
