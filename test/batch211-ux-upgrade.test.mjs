import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { FROZEN_ICONS, getFrozenIconSpec, renderFrozenIconSvgString } from '../ui-src/lib/icons.js';
import {
  computeQuotaRingGeometry,
  deriveQuotaSnapshot,
  formatCompactTokens,
  getQuotaTone,
  readQuotaBudgetTokens,
  saveQuotaBudgetTokens,
} from '../ui-src/lib/quota-summary.js';
import { testHost, waitFor } from './helpers.mjs';

test('Batch 2.11 unit: typography/scale tokens, zero 11px body clutter, rounded-hex settings & frozen home E', async () => {
  const tokensCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'tokens.css'), 'utf8');
  const layoutCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'layout.css'), 'utf8');
  const componentsCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'components.css'), 'utf8');
  const indexHtml = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'index.html'), 'utf8');

  // Comfortable scale & concentric 16/12 tokens
  assert.match(tokensCss, /--rail-w:\s*52px/);
  assert.match(tokensCss, /--rail-btn:\s*34px/);
  assert.match(tokensCss, /--rail-icon:\s*18\.5px/);
  assert.match(tokensCss, /--rail-outer-r:\s*16px/);
  assert.match(tokensCss, /--rail-pill-r:\s*12px/);
  assert.match(tokensCss, /--tb-h:\s*40px/);
  assert.match(tokensCss, /--fs-chat:\s*15px/);
  assert.match(tokensCss, /:root\[data-font-size=normal\]\s*\{[\s\S]*?--fs-chat:\s*15px/);
  assert.match(tokensCss, /:root\[data-font-size=comfort\]\s*\{[\s\S]*?--fs-chat:\s*16px/);
  assert.match(tokensCss, /--fs-meta:\s*12px/);
  assert.doesNotMatch(componentsCss, /font-size:\s*11px;/, 'components.css must eliminate 11px ant-sized text');
  assert.doesNotMatch(layoutCss, /\.icon-rail-capsule\s*\{[^}]*9999px/, 'rail capsule must no longer use 9999px arch');

  // Home icon strictly frozen E (untouched geometry)
  const homeSpec = getFrozenIconSpec('home');
  assert.equal(homeSpec.recipe, 'E');
  assert.equal(
    homeSpec.elements[0].d,
    'M4 10.2L11.1 4.1a1.4 1.4 0 0 1 1.8 0L20 10.2c.32.28.5.68.5 1.1V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18v-6.7c0-.42.18-.82.5-1.1Z',
  );
  assert.equal(homeSpec.elements[1].d, 'M9.5 15.5h5');

  // Settings icon upgraded to continuous Bezier rounded hexagon and synced in ui/index.html
  const settingsSvg = renderFrozenIconSvgString('settings');
  assert.equal(FROZEN_ICONS.settings.recipe, 'C-柔角');
  assert.match(settingsSvg, /M10\.4 4\.25a3\.2 3\.2 0 0 1 3\.2 0l4\.35 2\.52/);
  assert.match(settingsSvg, /r="2\.9"/);
  assert.match(indexHtml, /<symbol id="i-settings" viewBox="0 0 24 24"><path d="M10\.4 4\.25a3\.2 3\.2 0 0 1 3\.2 0l4\.35 2\.52/);
});

test('Batch 2.11 unit: dual-color quota ring honest data aggregation, thresholds & geometry', () => {
  // Threshold colors
  assert.equal(getQuotaTone(0).tone, 'normal');
  assert.equal(getQuotaTone(74).tone, 'normal');
  assert.equal(getQuotaTone(75).tone, 'warning');
  assert.equal(getQuotaTone(89).tone, 'warning');
  assert.equal(getQuotaTone(90).tone, 'danger');
  assert.equal(getQuotaTone(100).tone, 'danger');

  // Ring geometry handles 0%, mid-range gap, and 100% cleanly
  const g0 = computeQuotaRingGeometry(0);
  assert.equal(g0.usedVisible, false);
  assert.equal(g0.remVisible, true);
  const g28 = computeQuotaRingGeometry(28);
  assert.equal(g28.usedVisible, true);
  assert.equal(g28.remVisible, true);
  assert.equal(g28.percent, 28);
  const g100 = computeQuotaRingGeometry(100);
  assert.equal(g100.usedVisible, true);
  assert.equal(g100.remVisible, false);

  // Honest priority: custom budget > bridge daily limit > active context > idle 0% (never fake USD)
  const idle = deriveQuotaSnapshot({ settings: { model: 'gpt-6.2-sol' } });
  assert.equal(idle.mode, 'idle');
  assert.equal(idle.percent, 0);
  assert.doesNotMatch(idle.sessionTokensText, /\$/);

  const fromContext = deriveQuotaSnapshot({
    usage: { last: { inputTokens: 126_000 }, total: { totalTokens: 150_000 }, modelContextWindow: 200_000 },
    settings: { model: 'gpt-6.2-sol' },
  });
  assert.equal(fromContext.mode, 'context');
  assert.equal(fromContext.percent, 63);
  assert.equal(fromContext.remainingPercent, 37);

  const fromBridge = deriveQuotaSnapshot({
    quotaSummary: { sessionTokensToday: 300_000, bridgeEnabled: true, bridgeUsedToday: 38, bridgeDailyLimit: 50 },
    usage: { last: { inputTokens: 20_000 }, modelContextWindow: 200_000 },
  });
  assert.equal(fromBridge.mode, 'bridge');
  assert.equal(fromBridge.percent, 76);
  assert.equal(fromBridge.tone, 'warning');

  const fromBudget = deriveQuotaSnapshot(
    { quotaSummary: { sessionTokensToday: 920_000, bridgeEnabled: true, bridgeUsedToday: 5, bridgeDailyLimit: 50 } },
    { budgetTokens: 1_000_000, modelDisplayName: 'GPT-6.2 Sol' },
  );
  assert.equal(fromBudget.mode, 'budget');
  assert.equal(fromBudget.percent, 92);
  assert.equal(fromBudget.tone, 'danger');
  assert.equal(fromBudget.sessionTokensText, '920k / 1M');
  assert.equal(formatCompactTokens(1_500_000), '1.5M');

  // LocalStorage persistence helper + strict integer parsing & malformed input defenses
  const mem = new Map();
  const fakeStorage = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: k => mem.delete(k),
  };
  assert.equal(readQuotaBudgetTokens(fakeStorage), null);
  assert.equal(saveQuotaBudgetTokens(500_000, fakeStorage), 500_000);
  assert.equal(readQuotaBudgetTokens(fakeStorage), 500_000);
  assert.equal(saveQuotaBudgetTokens('500000junk', fakeStorage), null);
  assert.equal(saveQuotaBudgetTokens('500000.9', fakeStorage), null);
  assert.equal(saveQuotaBudgetTokens(null, fakeStorage), null);
  assert.equal(readQuotaBudgetTokens(fakeStorage), null);

  // Gate 1 red-team regressions: malformed localBridge.tokens, negative usage, 74.5% threshold & 1%/99% non-overlapping ring
  const malformed = deriveQuotaSnapshot({
    localBridge: { enabled: true, tokens: [null, { revokedAt: null, usedToday: -5, dailyLimit: 0 }] },
    quotaSummary: { sessionTokensToday: -5000, bridgeEnabled: true, bridgeUsedToday: -3, bridgeDailyLimit: 0, bridgeActiveTokens: 1 },
  }, { budgetTokens: '500000junk' });
  assert.equal(malformed.percent, 0);
  assert.equal(malformed.remainingPercent, 100);
  assert.equal(malformed.bridgeText, '已开启 · 无限额');
  const malformedTokensObj = deriveQuotaSnapshot({ localBridge: { enabled: true, tokens: {} } });
  assert.equal(malformedTokensObj.mode, 'idle');

  const threshold745 = deriveQuotaSnapshot(
    { quotaSummary: { sessionTokensToday: 745_000 } },
    { budgetTokens: 1_000_000 },
  );
  assert.equal(threshold745.tone, 'normal', '74.5% real ratio must stay normal (< 75%)');

  const g1 = computeQuotaRingGeometry(1);
  const g99 = computeQuotaRingGeometry(99);
  assert.ok(Number.isFinite(parseFloat(g1.usedDashArray)) && Number.isFinite(parseFloat(g99.remDashOffset)));
  assert.ok(Math.abs(parseFloat(g99.remDashOffset)) < g99.circumference, '99% rem offset must not exceed circumference');
});

test('Batch 2.11 backend: quotaSummary aggregates real daily session tokens, survives midnight rollover, rejects out-of-order/negative drops & validates followupHold', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const { activeThread: t1 } = await host.invoke('newThread');
  const profileId = host.state().profileId;

  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
    last: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
    modelContextWindow: 200_000,
    turnId: 'turn-1',
  });
  // Out-of-order drop (90) and negative (-5) must not pollute high-water mark or double count
  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: 90, inputTokens: 70, outputTokens: 20 },
    last: { totalTokens: 90, inputTokens: 70, outputTokens: 20 },
    modelContextWindow: 200_000,
    turnId: 'turn-1',
  });
  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: -5, inputTokens: -5, outputTokens: 0 },
    last: { totalTokens: -5, inputTokens: -5, outputTokens: 0 },
    modelContextWindow: 200_000,
    turnId: 'turn-1',
  });
  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: 110, inputTokens: 85, outputTokens: 25 },
    last: { totalTokens: 10, inputTokens: 5, outputTokens: 5 },
    modelContextWindow: 200_000,
    turnId: 'turn-2',
  });
  assert.equal(host.state().quotaSummary.sessionTokensToday, 110);

  // Midnight rollover: keep per-thread high-water baseline so 1000 -> 1020 counts only +20 on new day
  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: 1000, inputTokens: 800, outputTokens: 200 },
    last: { totalTokens: 890, inputTokens: 715, outputTokens: 175 },
    modelContextWindow: 200_000,
    turnId: 'turn-3',
  });
  host.dailyTokenStats.date = '2020-01-01';
  host.recordTokenUsage(profileId, t1, {
    total: { totalTokens: 1020, inputTokens: 815, outputTokens: 205 },
    last: { totalTokens: 20, inputTokens: 15, outputTokens: 5 },
    modelContextWindow: 200_000,
    turnId: 'turn-4',
  });
  const q = host.state().quotaSummary;
  assert.equal(q.sessionTokensToday, 20, 'midnight rollover must count only new delta (20), not cumulative 1020');
  assert.equal(q.sessionInputTokensToday, 15);
  assert.equal(q.sessionOutputTokensToday, 5);
  assert.equal(q.activeThreadsWithUsage, 1);

  // followupHold rejects invalid/empty parameters strictly
  await assert.rejects(() => host.invoke('followupHold', { profileId: '', threadId: t1 }), /会话参数无效/);
  await assert.rejects(() => host.invoke('followupHold', { profileId, threadId: t1, expectedTurnId: '' }), /轮次参数无效/);
  await assert.rejects(() => host.invoke('followupHold', { profileId, threadId: t1, expectedTurnId: 0 }), /轮次参数无效/);
});

test('Batch 2.11 E2E: scale upgrade, 16/12 dual rail capsules, dual-color quota ring, Qoder context bar + compact, single-button morph, pure-icon queue, delete keeps draft & stop holds queue', { timeout: 60_000 }, async t => {
  const compacts = [];
  const steers = [];
  const sends = [];
  const { host, settings, root } = await testHost(t);

  await host.invoke('configure', settings);
  await host.invoke('connect');
  const origRequest = host.rpc.request.bind(host.rpc);
  host.rpc.request = async (method, params) => {
    if (method === 'turn/start') sends.push({ threadId: params.threadId, text: params.input?.[0]?.text ?? '' });
    if (method === 'turn/steer') steers.push({ threadId: params.threadId, expectedTurnId: params.expectedTurnId, text: params.input?.[0]?.text ?? '' });
    if (method === 'thread/compact/start') compacts.push(params.threadId);
    return origRequest(method, params);
  };
  const { activeThread } = await host.invoke('newThread');
  const profileId = host.state().profileId;
  host.recordTokenUsage(profileId, activeThread, {
    total: { totalTokens: 140_000, inputTokens: 126_000, outputTokens: 14_000 },
    last: { totalTokens: 140_000, inputTokens: 126_000, outputTokens: 14_000 },
    modelContextWindow: 200_000,
    turnId: 'turn-init',
  });
  host.publish();

  const server = await createPreviewServer(host);
  let browser;
  const pageErrors = [];
  try {
    const { executable } = await assertBrowserInstallation(CLIENT_ROOT, root);
    browser = await chromium.launch({ executablePath: executable, headless: true });
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));

    // 1. Scale, 16/12 concentric dual rail capsules, exact order, alignment, icons & Qoder context bar vs version badge
    const metrics = await page.evaluate(() => {
      const rail = document.getElementById('icon-rail').getBoundingClientRect();
      const capsules = [...document.querySelectorAll('.icon-rail-capsule')];
      const topIds = [...capsules[0].querySelectorAll('button')].map(b => b.id);
      const bottomIds = [...capsules[1].querySelectorAll('button')].map(b => b.id);
      const pill = document.getElementById('nav-home');
      const pillSvg = pill.querySelector('svg');
      const settingsSvg = document.querySelector('#open-settings svg[data-frozen-icon="settings"]');
      const homeSvg = document.querySelector('#nav-home svg[data-frozen-icon="home"]');
      const toggle = document.getElementById('toggle-nav').getBoundingClientRect();
      const homeRect = pill.getBoundingClientRect();
      const titlebar = document.querySelector('.window-titlebar').getBoundingClientRect();
      const sendBtn = document.getElementById('send');
      const ctxBtn = document.getElementById('composer-ctx-trigger');
      const versionBadge = document.getElementById('window-build');
      const ctxRect = ctxBtn.getBoundingClientRect();
      const verRect = versionBadge.getBoundingClientRect();
      const overlap = !(ctxRect.right <= verRect.left || ctxRect.left >= verRect.right || ctxRect.bottom <= verRect.top || ctxRect.top >= verRect.bottom);
      return {
        railWidth: Math.round(rail.width),
        capsuleCount: capsules.length,
        outerRadius: parseFloat(getComputedStyle(capsules[0]).borderTopLeftRadius),
        innerRadius: parseFloat(getComputedStyle(pill).borderTopLeftRadius),
        topIds,
        bottomIds,
        railIconSize: parseFloat(getComputedStyle(pillSvg).width),
        titlebarHeight: Math.round(titlebar.height),
        toggleCenterDelta: Math.abs((toggle.left + toggle.width / 2) - (homeRect.left + homeRect.width / 2)),
        fsChat: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fs-chat')),
        homeFrozenE: Boolean(homeSvg?.innerHTML.includes('M9.5 15.5h5')),
        settingsRoundedHex: Boolean(settingsSvg?.innerHTML.includes('M10.4 4.25a3.2 3.2 0 0 1 3.2 0l4.35 2.52')),
        oldUsagePillCount: document.querySelectorAll('#composer-usage-pill').length,
        oldSteerBtnCount: document.querySelectorAll('#composer-steer').length,
        sendDisabledCursor: getComputedStyle(sendBtn).cursor,
        ctxText: ctxBtn.textContent.trim(),
        qoderCtxOverlapWithVersion: overlap,
      };
    });

    assert.equal(metrics.railWidth, 52);
    assert.equal(metrics.capsuleCount, 2);
    assert.equal(metrics.outerRadius, 16);
    assert.equal(metrics.innerRadius, 12);
    assert.deepEqual(metrics.topIds, ['nav-home', 'nav-bot', 'nav-knowledge']);
    assert.deepEqual(metrics.bottomIds, ['nav-extensions', 'nav-quota', 'open-settings']);
    assert.equal(metrics.railIconSize, 18.5);
    assert.equal(metrics.titlebarHeight, 40);
    assert.ok(metrics.toggleCenterDelta <= 0.5, `toggle must align with 52px rail center, delta=${metrics.toggleCenterDelta}`);
    assert.equal(metrics.fsChat, 15);
    assert.equal(metrics.homeFrozenE, true);
    assert.equal(metrics.settingsRoundedHex, true);
    assert.equal(metrics.oldUsagePillCount, 0);
    assert.equal(metrics.oldSteerBtnCount, 0);
    assert.equal(metrics.sendDisabledCursor, 'default');
    assert.equal(metrics.ctxText, '63%');
    assert.equal(metrics.qoderCtxOverlapWithVersion, false);

    // 2. Dual-color quota ring popover opens, refuses to disguise context % as account balance, switches daily token budget live & is mutually exclusive with Qoder context popover
    await page.locator('#nav-quota').click();
    await page.locator('#quota-popover').waitFor({ state: 'visible' });
    assert.match(await page.locator('#qp-used-txt').textContent(), /0%/);
    assert.match(await page.locator('#qp-basis').textContent(), /中转站未提供余额/);
    await page.locator('[data-quota-budget="500000"]').click();
    assert.equal((await page.locator('#qp-used-txt').textContent()).trim(), '28%');
    // Opening Qoder context popover closes quota popover cleanly (no competing Esc handlers)
    await page.locator('#composer-ctx-trigger').click();
    await page.locator('#ctx-popover').waitFor({ state: 'visible' });
    await page.locator('#quota-popover').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await page.locator('#ctx-popover').waitFor({ state: 'detached' });

    // 3. Qoder context popover triggers real compactThread RPC
    await page.locator('#composer-ctx-trigger').click();
    await page.locator('#ctx-popover').waitFor({ state: 'visible' });
    await page.locator('#btn-compact-context').click();
    await waitFor(() => compacts.length === 1 && !host.state().activeTurn);
    assert.equal(compacts[0], activeThread);

    // 4. Running state single-button morph (■ ⇄ ↑) + pure-icon 3-action queue + delete keeps draft + manual stop holds queue
    const input = page.locator('#message-input');
    await input.fill('wait-for-stop');
    await input.press('Enter');
    await page.locator('#send[data-mode="stop"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#composer-steer').count(), 0);
    assert.equal(await page.locator('#send .ico-stop').count(), 1);
    assert.equal(await page.locator('#send .ico-up').count(), 0);

    // Typing morphs ■ in-place into ↑ (still exactly 1 circular primary button!)
    await input.fill('first queued task');
    await page.locator('#send[data-mode="queue"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.composer .send-button').count(), 1);
    assert.equal(await page.locator('#send .ico-up').count(), 1);
    assert.equal(await page.locator('#send .ico-stop').count(), 0);

    // Submit queues it; clearing input morphs back to ■
    await page.locator('#send').click();
    await page.locator('#send[data-mode="stop"]').waitFor({ state: 'visible' });
    const firstChip = page.locator('#composer-followups .queued-chip').filter({ hasText: 'first queued task' });
    await firstChip.waitFor({ state: 'visible' });
    assert.equal(await firstChip.locator('.queued-icon-btn').count(), 3);
    assert.equal(await firstChip.locator('.composer-followup-status').count(), 0, 'queued chip must have zero text status pills');

    // Add second queued item, then write a draft in input and DELETE first queued item -> draft MUST remain intact
    await input.fill('second queued task');
    await input.press('Enter');
    const secondChip = page.locator('#composer-followups .queued-chip').filter({ hasText: 'second queued task' });
    await secondChip.waitFor({ state: 'visible' });

    await input.fill('draft that must survive deletion');
    await firstChip.locator('[data-queued-action="delete"]').click();
    await firstChip.waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), 'draft that must survive deletion', 'deleting queued item must NOT overwrite current draft');

    // Steer-now button sends real steer RPC; clear draft first and add a third item to test manual stop holding queue
    await input.fill('third queued to stay held');
    await input.press('Enter');
    const thirdChip = page.locator('#composer-followups .queued-chip').filter({ hasText: 'third queued to stay held' });
    await thirdChip.waitFor({ state: 'visible' });
    await secondChip.locator('[data-queued-action="steer"]').click();
    await waitFor(() => steers.length === 1);
    assert.equal(steers[0].text, 'second queued task');

    // Manual stop (■) MUST hold remaining queued item instead of auto-firing next turn!
    const sendCountBeforeStop = sends.length;
    await page.locator('#send[data-mode="stop"]').click();
    await waitFor(() => !host.state().activeTurn);
    await thirdChip.locator('.queued-dot-icon.is-held').waitFor({ state: 'visible' });
    assert.equal(await thirdChip.getAttribute('data-status'), 'held');
    await new Promise(r => setTimeout(r, 250));
    assert.equal(sends.length, sendCountBeforeStop, 'manual stop must hold queued messages and NEVER chain-fire next send');

    // 5. Settings -> Appearance verifies updated 15px / 16px labels & rail highlight sync
    await page.locator('#open-settings').click();
    await page.locator('#settings-page').waitFor({ state: 'visible' });
    await page.locator('[data-settings-nav="appearance"]').click();
    await page.locator('#appearance-settings').waitFor({ state: 'visible' });
    assert.equal((await page.locator('[data-font-size-choice="normal"]').textContent()).trim(), '标准 15px');
    assert.equal((await page.locator('[data-font-size-choice="comfort"]').textContent()).trim(), '舒展 16px');
    assert.equal(await page.locator('#open-settings.is-active').count(), 1);
    await page.locator('#nav-extensions').click();
    await page.locator('#extensions-page').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#nav-extensions.is-active').count(), 1);
    assert.equal(await page.locator('#open-settings.is-active').count(), 0);

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
  } finally {
    await browser?.close();
    await server.close();
  }
});
