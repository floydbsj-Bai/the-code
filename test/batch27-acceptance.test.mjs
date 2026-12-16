import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import {
  APPEARANCE_KEY,
  READING_FONT_SIZE_KEY,
  normalizeAppearance,
  normalizeFontSize,
  readAppearance,
  readFontSize,
  writeAppearance,
  writeFontSize,
} from '../ui/appearance.mjs';
import { normalizeDesktopPrefs } from '../desktop/window-state.mjs';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_TAB_IDS,
  filterSettingsSearch,
  normalizeSettingsTab,
} from '../ui-src/lib/settings-catalog.js';
import {
  createNavHistory,
  currentNavEntry,
  goBackHistory,
  goForwardHistory,
  pushNavHistory,
} from '../ui-src/lib/nav-history.js';
import { testHost, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

test('Batch 2.7 unit: settings catalog, search index, nav history tabs, appearance system mode & font size persistence', () => {
  assert.equal(SETTINGS_NAV_GROUPS.length, 3);
  assert.deepEqual(SETTINGS_TAB_IDS, [
    'general', 'appearance', 'connection', 'bridge', 'knowledge', 'extensions', 'data', 'about',
  ]);
  assert.equal(normalizeSettingsTab('general-settings'), 'general');
  assert.equal(normalizeSettingsTab('settings-connection'), 'connection');
  assert.equal(normalizeSettingsTab('local-bridge-section'), 'bridge');
  assert.equal(normalizeSettingsTab('data-settings'), 'data');
  assert.equal(normalizeSettingsTab('archive-settings'), 'data');
  assert.equal(normalizeSettingsTab('about-settings'), 'about');
  assert.equal(normalizeSettingsTab('unknown-id'), 'general');

  assert.ok(filterSettingsSearch('密钥').some(h => h.page === 'connection'));
  assert.ok(filterSettingsSearch('通知').some(h => h.page === 'general'));
  assert.ok(filterSettingsSearch('恢复点').some(h => h.page === 'general'));
  assert.ok(filterSettingsSearch('令牌').some(h => h.page === 'bridge'));
  assert.ok(filterSettingsSearch('字号').some(h => h.page === 'appearance'));
  assert.ok(filterSettingsSearch('主题').some(h => h.page === 'appearance'));
  assert.ok(filterSettingsSearch('归档').some(h => h.page === 'data'));
  assert.deepEqual(filterSettingsSearch('不存在的关键词xyz'), []);

  // Navigation history preserves individual settings sub-tabs
  let hist = createNavHistory({ page: 'conversation', threadId: 't1', profileId: 'p1', composingNew: false });
  hist = pushNavHistory(hist, { page: 'settings', settingsTab: 'general' });
  hist = pushNavHistory(hist, { page: 'settings', settingsTab: 'appearance' });
  hist = pushNavHistory(hist, { page: 'knowledge' });
  hist = pushNavHistory(hist, { page: 'extensions' });
  assert.equal(hist.entries.length, 5);

  let step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.page, 'knowledge');
  step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.page, 'settings');
  assert.equal(step.entry.settingsTab, 'appearance');
  step = goBackHistory(hist);
  hist = step.history;
  assert.equal(step.entry.page, 'settings');
  assert.equal(step.entry.settingsTab, 'general');
  step = goForwardHistory(hist);
  hist = step.history;
  assert.equal(currentNavEntry(hist).settingsTab, 'appearance');

  // Appearance supports 'system' theme mode, legacy 'dusk' compatibility, and reading font size persistence
  const store = new Map();
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  assert.equal(writeAppearance(storage, { design: 'dusk', themes: { familiar: 'system', dusk: 'system' } }), true);
  assert.equal(readAppearance(storage).themes.dusk, 'system');
  assert.equal(normalizeAppearance({ design: 'dusk', themes: { dusk: 'dark' } }).design, 'dusk');
  assert.equal(normalizeFontSize('comfort'), 'comfort');
  assert.equal(normalizeFontSize('invalid'), 'normal');
  assert.equal(writeFontSize(storage, 'comfort'), true);
  assert.equal(storage.getItem(READING_FONT_SIZE_KEY), 'comfort');
  assert.equal(readFontSize(storage), 'comfort');
  assert.equal(store.has(APPEARANCE_KEY), true);
  assert.equal(normalizeDesktopPrefs({ theme: 'system' }).theme, 'system');
});

test('Batch 2.7 E2E: column-2 settings shell, 8 independent pages, live search, system theme, reading font size, autoSnapshot single switch & history stack', { timeout: 60_000 }, async t => {
  const { host, root, settings } = await testHost(t, { localBridgePort: 0 });
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const thread1 = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId: thread1, text: 'Batch 2.7 reading font size verification message', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  const profileId = host.state().profileId;
  // Seed legacy autoSnapshot: 'always' to verify backward compatibility
  await host.invoke('conversationDefaults', { profileId, autoSnapshot: 'always' });

  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(CLIENT_ROOT, root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));
    await page.locator('#messages .message').first().waitFor({ state: 'visible' });

    // Open Settings via Ctrl+, shortcut
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Control+,');
    await page.locator('#settings-page').waitFor({ state: 'visible' });

    // 1. Verify Codex 44px rail preserved + Column 2 takeover (zero 4-column nesting) + L-shape 14px canvas
    const shellMetrics = await page.evaluate(() => {
      const rail = document.getElementById('icon-rail').getBoundingClientRect();
      const convSidebar = document.getElementById('sidebar');
      const settingsSidebar = document.getElementById('settings-sidebar').getBoundingClientRect();
      const panel = document.querySelector('.main-panel');
      const panelStyle = getComputedStyle(panel);
      return {
        railLeft: Math.round(rail.left),
        railWidth: Math.round(rail.width),
        convSidebarVisible: Boolean(convSidebar?.offsetParent),
        settingsSidebarLeft: Math.round(settingsSidebar.left),
        settingsSidebarWidth: Math.round(settingsSidebar.width),
        topbarVisible: Boolean(document.getElementById('topbar')?.offsetParent),
        panelTopLeftRadius: parseFloat(panelStyle.borderTopLeftRadius),
        panelRightBorder: parseFloat(panelStyle.borderRightWidth),
        panelBottomBorder: parseFloat(panelStyle.borderBottomWidth),
        singleTabOnly: !document.getElementById('about-settings') && !document.getElementById('local-bridge-section'),
        generalCards: document.querySelectorAll('#general-settings .s-card').length,
        generalRows: [...document.querySelectorAll('#general-settings .s-card .s-row')]
          .map(row => row.querySelector('.s-row-label')?.textContent.trim()),
        oldAutoSnapshotSelect: Boolean(document.getElementById('auto-snapshot-mode')),
        notifyNoteCount: document.querySelectorAll('#notify-note').length,
      };
    });
    assert.equal(shellMetrics.railLeft, 0);
    assert.equal(shellMetrics.railWidth, 52);
    assert.equal(shellMetrics.convSidebarVisible, false, 'conversation sidebar must be hidden while in Settings');
    assert.ok(Math.abs(shellMetrics.settingsSidebarLeft - 52) <= 1, `settings sidebar should sit right next to 52px rail, got ${shellMetrics.settingsSidebarLeft}`);
    assert.ok(shellMetrics.settingsSidebarWidth >= 200);
    assert.equal(shellMetrics.topbarVisible, false);
    assert.equal(shellMetrics.panelTopLeftRadius, 14);
    assert.equal(shellMetrics.panelRightBorder, 0);
    assert.equal(shellMetrics.panelBottomBorder, 0);
    assert.equal(shellMetrics.singleTabOnly, true, 'only the active settings page may render in canvas');
    assert.equal(shellMetrics.generalCards, 2);
    const { setting, fixed } = host.state().writeConcurrency;
    assert.deepEqual(shellMetrics.generalRows, [
      '默认推理强度', '同时写入的任务数', setting === 'auto' || fixed ? '本机当前上限' : '并行上限', '写改动前自动建恢复点',
      '关闭主窗口时', '在权限菜单中显示只读审批档位', '系统通知',
    ]);
    assert.equal(shellMetrics.oldAutoSnapshotSelect, false, '3-option autoSnapshot dropdown must be gone');
    assert.equal(shellMetrics.notifyNoteCount, 1);

    // 2. General tab: legacy autoSnapshot='always' renders ON -> toggle OFF writes 'off' -> toggle ON writes 'writable'
    const autoSnapSwitch = page.locator('#auto-snapshot-toggle');
    assert.equal(await autoSnapSwitch.getAttribute('aria-checked'), 'true');
    await autoSnapSwitch.click();
    await waitFor(() => host.state().conversationDefaults.autoSnapshot === 'off');
    assert.equal(await autoSnapSwitch.getAttribute('aria-checked'), 'false');
    await autoSnapSwitch.click();
    await waitFor(() => host.state().conversationDefaults.autoSnapshot === 'writable');
    assert.equal(await autoSnapSwitch.getAttribute('aria-checked'), 'true');

    // Effort segmented control updates conversationDefaults.effort
    await page.locator('[data-effort-choice="xhigh"]').click();
    await waitFor(() => host.state().conversationDefaults.effort === 'xhigh');

    // 3. Appearance tab: no design-style switch, 3 theme preview cards, live 'system' prefers-color-scheme tracking, reading font size 14px/15px
    await page.locator('[data-settings-nav="appearance"]').click();
    await page.locator('#appearance-settings').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-design-choice]').count(), 0, 'redundant design style picker must be removed');
    assert.equal(await page.locator('[data-theme-choice]').count(), 3);

    await page.locator('[data-theme-choice="system"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.themeMode === 'system' && document.documentElement.dataset.theme === 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

    // Switch reading font size to 'comfort' (16px in Batch 2.11 scale) -> return to conversation -> verify computed font-size & reload persistence
    await page.locator('[data-font-size-choice="comfort"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.fontSize === 'comfort');
    await page.locator('#nav-home').click();
    await page.locator('#messages .message').first().waitFor({ state: 'visible' });
    const comfortPx = await page.evaluate(() => {
      const msg = document.querySelector('#messages .markdown-body, #messages .message-text');
      return msg ? parseFloat(getComputedStyle(msg).fontSize) : 0;
    });
    assert.equal(comfortPx, 16, `expected 16px comfort reading font size, got ${comfortPx}`);

    await page.reload();
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));
    assert.equal(await page.evaluate(() => document.documentElement.dataset.fontSize), 'comfort');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.themeMode), 'system');

    // 4. Switch across all remaining tabs: connection, bridge (+ green dot), knowledge, extensions, data, about
    await page.locator('#open-settings').click();
    await page.locator('#general-settings').waitFor({ state: 'visible' });

    await page.locator('[data-settings-nav="connection"]').click();
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#conn-advanced-panel').count(), 0, 'advanced multi-connection panel starts collapsed');
    await page.locator('#conn-advanced-toggle').click();
    await page.locator('#conn-advanced-panel').waitFor({ state: 'visible' });

    await page.locator('[data-settings-nav="bridge"]').click();
    await page.locator('#local-bridge-section').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-bridge-dot').count(), 0);
    await page.locator('#local-bridge-enabled').click();
    await page.locator('#settings-bridge-dot').waitFor({ state: 'visible' });

    // Red-Team P0 regression: token reveal modal swallows Escape (never kicks to conversation), and closes cleanly on programmatic route change
    await page.locator('#local-bridge-create-token').click();
    await page.locator('#bridge-token-submit').click();
    await page.locator('#bridge-token-raw').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#bridge-token-raw').isVisible(), true, 'Escape must NOT dismiss one-time token reveal modal or leave settings');
    assert.equal(await page.evaluate(() => document.body.dataset.page), 'settings');
    await page.evaluate(() => window.independentAgentOpenSettings('general'));
    await page.locator('#local-bridge-modal').waitFor({ state: 'detached' });
    await page.locator('[data-settings-nav="bridge"]').click();
    await page.locator('#local-bridge-enabled').click();
    await page.locator('#settings-bridge-dot').waitFor({ state: 'detached' });

    // Knowledge embedded inside Settings Shell without losing navigation sidebar
    await page.locator('[data-settings-nav="knowledge"]').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-sidebar').isVisible(), true);
    assert.equal(await page.locator('#topbar').count(), 0);

    // Extensions embedded inside Settings Shell without losing navigation sidebar
    await page.locator('[data-settings-nav="extensions"]').click();
    await page.locator('#extensions-page').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-sidebar').isVisible(), true);
    assert.equal(await page.locator('#topbar').count(), 0);

    await page.locator('[data-settings-nav="data"]').click();
    await page.locator('#data-settings').waitFor({ state: 'visible' });

    await page.locator('[data-settings-nav="about"]').click();
    await page.locator('#about-settings').waitFor({ state: 'visible' });

    // 5. Real-time local search in sidebar: keeps focus while typing, filters accurately, navigates directly
    const searchInput = page.locator('#settings-search');
    await searchInput.click();
    await searchInput.type('密钥');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-search', 'typing in settings search must not lose focus');
    await page.locator('#settings-search-results').waitFor({ state: 'visible' });
    await page.locator('#settings-search-results [data-search-target="connection"]').first().click();
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    assert.equal(await searchInput.inputValue(), '');

    // Search while on Knowledge tab also works cleanly
    await page.locator('[data-settings-nav="knowledge"]').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    await searchInput.click();
    await searchInput.type('通知');
    await page.locator('#settings-search-results [data-search-target="general"]').first().click();
    await page.locator('#general-settings').waitFor({ state: 'visible' });

    // 6. Topbar ← / → history stack traverses Settings sub-pages + conversation seamlessly
    await page.locator('#go-back').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    await page.locator('#go-back').click();
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    await page.locator('#go-forward').click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });

    // Escape returns directly to conversation
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Escape');
    await page.locator('#conversation-view').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar').isVisible(), true);
    assert.equal(await page.locator('#settings-sidebar').isVisible(), false);

    // 7. Titlebar ≡ menu routes accurately to 'data' and 'about'
    await page.locator('#titlebar-menu-btn').click();
    await page.locator('#titlebar-menu-popover').getByRole('menuitem', { name: '程序与数据位置' }).click();
    await page.locator('#data-settings').waitFor({ state: 'visible' });

    await page.locator('#titlebar-menu-btn').click();
    await page.locator('#titlebar-menu-popover [data-menu-category="help"]').click();
    await page.locator('#titlebar-menu-popover').getByRole('menuitem', { name: '关于 The Code' }).click();
    await page.locator('#about-settings').waitFor({ state: 'visible' });

    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
