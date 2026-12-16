import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';
import { createRelayModels, relayModelRequest, relayModelBands } from '../ui/relay-models.mjs';

const result = (baseUrl, id, effort = 'high') => ({ status: 'ready', baseUrl, checkedAt: '2026-11-18T00:00:00Z', models: [{ id, model: id, displayName: id, reasoningBands: [{ level: 'high', label: '高', effort }] }] });

test('renderer discovery only reuses the saved key for the exact current URL, and exposes only declared bands', () => {
  const state = { profileId: 'current', hasKey: true, settings: { baseUrl: 'https://relay.example/v1' } };
  assert.deepEqual(relayModelRequest(state.settings.baseUrl, '', state), { baseUrl: state.settings.baseUrl, profileId: 'current' });
  assert.equal(relayModelRequest('https://relay.example/v1/', '', state), null);
  assert.equal(relayModelRequest('https://other.example/v1', '', state), null);
  assert.deepEqual(relayModelRequest('https://other.example/v1', 'new-key', state), { baseUrl: 'https://other.example/v1', apiKey: 'new-key' });
  assert.deepEqual(relayModelBands({ supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }), []);
  assert.deepEqual(relayModelBands({ reasoningBands: [{ level: 'high' }, { level: 'high', effort: 'xhigh' }, { level: 'low', effort: 'low' }, { level: 'high', effort: 'ultra' }] }).map(band => [band.label, band.effort]), [['低', 'low'], ['高', 'xhigh']]);
});

test('renderer drops old key/profile responses, permits retry, and never puts the key in its snapshot', async () => {
  let key = 'key-A', owner = 'profile-A', calls = [], resolvers = [];
  const controller = createRelayModels({ getRequest: () => ({ baseUrl: 'https://relay.example/v1', apiKey: key }), getOwner: () => owner,
    invoke: (method, params) => { calls.push({ method, params }); return new Promise(resolve => resolvers.push(resolve)); } });
  const a = controller.request(), duplicate = controller.request(); await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(controller.snapshot().status, 'loading');
  key = 'key-B'; controller.update();
  assert.equal(controller.snapshot().status, 'idle');
  const b = controller.request(); await Promise.resolve();
  resolvers[0](result('https://relay.example/v1', 'old-A')); await Promise.all([a, duplicate]);
  assert.equal(controller.snapshot().status, 'loading');
  resolvers[1](result('https://relay.example/v1', 'new-B')); await b;
  assert.equal(controller.snapshot().models[0].id, 'new-B');
  assert.ok(!JSON.stringify(controller.snapshot()).includes('key-B'));
  const c = controller.request({ force: true }); await Promise.resolve(); owner = 'profile-B';
  resolvers[2](result('https://relay.example/v1', 'old-profile')); await c;
  assert.equal(controller.snapshot().status, 'idle');
  assert.equal(calls.length, 3);
  controller.dispose();
});

test('renderer invalidates old saved-key evidence on backend loading/idle and redacts errors', async () => {
  const url = 'https://relay.example/v1';
  const controller = createRelayModels({ getRequest: () => ({ baseUrl: url, profileId: 'p' }), invoke: async () => result(url, 'M') });
  controller.update(result(url, 'M'));
  assert.equal(controller.snapshot().models.length, 1);
  controller.update({ status: 'loading', baseUrl: url, models: [] });
  assert.equal(controller.snapshot().models.length, 0);
  controller.update({ status: 'idle', baseUrl: url, models: [] });
  // A different connection is idle; never revive the old model list.
  assert.equal(controller.snapshot().models.length, 0);
  assert.equal(controller.snapshot().status, 'idle');
  const failure = createRelayModels({ getRequest: () => ({ baseUrl: url, apiKey: 'fake-secret' }), invoke: () => { throw Error('bad fake-secret'); } });
  await failure.request();
  assert.equal(failure.snapshot().status, 'error'); assert.ok(!failure.snapshot().error.includes('fake-secret'));
  await failure.request({ force: true }); assert.equal(failure.snapshot().status, 'error');
});

test('connection fields and conversation picker use actual relay metadata, preserve manual entry and bind reasoning to the selected model', { timeout: 60_000 }, async t => {
  const originalFetch = globalThis.fetch, calls = [];
  const catalogs = {
    'https://relay.example/v1/models': [
      { id: 'relay-A', display_name: 'Relay A', supported_reasoning_efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'relay-B', display_name: 'Relay B', supported_reasoning_efforts: ['medium', 'xhigh', 'max', 'ultra'] },
    ],
    'https://second.example/v1/models': [{ id: 'relay-C', display_name: 'Relay C' }],
  };
  globalThis.fetch = async (url, options) => {
    assert.ok(Object.hasOwn(catalogs, String(url)), 'Only the controlled metadata service is allowed');
    calls.push({ url: String(url), authorization: new Headers(options.headers).get('authorization') });
    return new Response(JSON.stringify({ data: catalogs[String(url)] }), { headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const { host, root } = await testHost(t);
  const originalInvoke = host.invoke.bind(host), preferences = [];
  host.invoke = (method, params) => { if (method === 'conversationDefaults') preferences.push(structuredClone(params)); return originalInvoke(method, params); };
  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('independent-agent.show-readonly-permission', '1'));
    await page.goto(server.url);
    const card = page.locator('.quick-connect');
    await card.waitFor().catch(error => { throw new Error(`${error.message}\n${errors.join('\n')}`); });
    await card.locator('[name=baseUrl]').fill('https://relay.example/v1');
    await card.locator('[name=apiKey]').fill('fake-ui-relay-key');
    await card.locator('[name=apiKey]').press('Tab');
    await page.waitForFunction(() => document.querySelector('.quick-connect .relay-model-status').textContent.includes('2 个'));
    assert.deepEqual(await card.locator('datalist option').evaluateAll(nodes => nodes.map(node => node.value)), ['relay-A', 'relay-B']);
    await card.locator('[name=model]').fill('relay-A');
    await card.locator('[type=submit]').click();
    await waitFor(() => host.state().phase === 'ready', 8000);
    const turns = [], rpcRequest = host.rpc.request.bind(host.rpc);
    host.rpc.request = (method, params) => {
      if (method === 'turn/start') turns.push(params);
      return rpcRequest(method, params);
    };
    await page.locator('#new-thread').click();
    const open = async () => { await page.locator('#composer-model-button').click(); await page.locator('#model-menu').waitFor({ state: 'visible' }); };
    const openReasoning = async () => { await page.locator('#composer-reasoning').click(); await page.locator('#reasoning-menu').waitFor({ state: 'visible' }); };
    await open();
    assert.equal(await page.locator('#model-menu').getByRole('menuitem', { name: /fixture-model/ }).count(), 0, 'Engine catalog is not a relay directory');
    await page.locator('#model-menu').getByRole('menuitem').filter({ has: page.locator('.menu-label', { hasText: /^Relay B$/ }) }).click();
    assert.equal(await page.locator('#model-button-label').textContent(), 'Relay B');
    await page.locator('#composer-permission').click();
    await page.getByText('只读审批', { exact: true }).click();
    await openReasoning();
    const labels = await page.locator('#reasoning-menu [data-effort]').evaluateAll(nodes => nodes.map(node => node.dataset.effort));
    assert.deepEqual(labels, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    await page.locator('#reasoning-menu [data-effort=max]').click();
    assert.equal(await page.locator('#reasoning-button-label').textContent(), '最大');
    assert.equal(host.state().settings.reasoningEffort, undefined);
    await page.locator('#message-input').fill('UI relay model selected task'); await page.locator('#send').click();
    await waitFor(() => host.state().activeThread && !host.state().activeTurn && host.state().items.some(item => item.role === 'user' && item.text === 'UI relay model selected task'), 8000);
    assert.equal(host.state().threads.find(thread => thread.id === host.state().activeThread).model, 'relay-B');
    assert.equal(turns.at(-1).effort, 'max');
    await open();
    await page.locator('#model-menu').getByRole('menuitem').filter({ has: page.locator('.menu-label', { hasText: /^Relay A$/ }) }).click();
    await waitFor(() => host.state().conversationDefaults.model === 'relay-A', 8000);
    await openReasoning();
    assert.ok(await page.locator('#reasoning-menu [data-effort=max]').isDisabled());
    await page.locator('#reasoning-menu [data-effort=low]').click();
    await waitFor(() => host.state().conversationDefaults.effort === 'low', 8000);
    assert.deepEqual(preferences.at(-1), { profileId: host.state().profileId, effort: 'low' });
    const firstThread = host.state().activeThread;
    await page.locator('#message-input').fill('wait-for-stop');
    await page.locator('#send').click();
    await waitFor(() => host.state().runningThreads.some(thread => thread.threadId === firstThread), 8000);
    await page.locator('#new-thread').click();
    await open();
    await page.locator('#model-menu').getByRole('menuitem').filter({ has: page.locator('.menu-label', { hasText: /^Relay B$/ }) }).click();
    assert.equal(await page.locator('#model-button-label').textContent(), 'Relay B');
    await openReasoning();
    await page.locator('#reasoning-menu [data-effort=xhigh]').click();
    await page.locator('#message-input').fill('UI second model while first chat runs');
    await page.locator('#send').click();
    await waitFor(() => host.state().activeThread !== firstThread && !host.state().activeTurn
      && host.state().items.some(item => item.role === 'user' && item.text === 'UI second model while first chat runs'), 8000);
    assert.equal(host.state().threads.find(thread => thread.id === host.state().activeThread).model, 'relay-B');
    assert.equal(host.state().settings.model, 'relay-A');
    assert.equal(host.state().conversationDefaults.effort, 'xhigh');
    assert.deepEqual(turns.slice(-2).map(turn => [turn.model, turn.effort]), [['relay-A', 'low'], ['relay-B', 'xhigh']]);
    assert.ok(host.state().runningThreads.some(thread => thread.threadId === firstThread));
    await host.invoke('resumeThread', { threadId: firstThread });
    await host.invoke('interrupt');
    await waitFor(() => host.state().runningThreads.length === 0, 8000);
    const returnToActiveThread = async () => {
      const key = `${host.state().profileId}/${host.state().activeThread}`;
      await page.locator(`#threads .thread-row[data-conversation-key="${key}"] .thread-button`).click();
    };
    await page.locator('#new-thread').click();
    await page.waitForFunction(() => document.querySelector('#model-button-label').textContent === 'Relay B');
    await open();
    await page.locator('#model-menu').getByRole('menuitem').filter({ has: page.locator('.menu-label', { hasText: /^Relay A$/ }) }).click();
    assert.equal(await page.locator('#model-button-label').textContent(), 'Relay A');
    await returnToActiveThread();
    await page.locator('#new-thread').click();
    await page.waitForFunction(() => document.querySelector('#model-button-label').textContent === 'Relay A');
    assert.equal(await page.locator('#new-draft-picker').count(), 0);
    assert.equal(await page.locator('#model-comparison').count(), 0);
    await returnToActiveThread();
    for (let repeat = 0; repeat < 3; repeat++) { await open(); await page.keyboard.press('Escape'); await page.waitForFunction(() => document.activeElement.id === 'composer-model-button'); }
    await open(); await page.locator('#composer-manual-model').fill('manual-alias');
    await page.locator('#composer-manual-model').press('Home');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'composer-manual-model');
    assert.equal(await page.locator('#composer-manual-model').evaluate(node => node.selectionStart), 0);
    await page.locator('#composer-manual-model').press('End');
    assert.equal(await page.locator('#composer-manual-model').evaluate(node => node.selectionStart), 'manual-alias'.length);
    await page.locator('#composer-manual-model').press('Enter');
    await waitFor(() => host.state().conversationDefaults.model === 'manual-alias', 8000);
    assert.equal(await page.locator('#composer-reasoning').isVisible(), true);
    await open(); assert.match(await page.locator('#model-menu').innerText(), /未验证/);
    assert.equal(await page.locator('#model-menu .menu-label').filter({ hasText: /^(低|中|高)$/ }).count(), 0);
    await page.keyboard.press('Escape');
    const limitedThread = host.state().activeThread;
    await page.locator('#message-input').fill('background-rate-limit');
    await page.locator('#send').click();
    await page.waitForFunction(() => document.getElementById('message-input').value === '');
    await page.locator('#new-thread').click();
    await page.locator('#message-input').fill('另一会话的草稿');
    assert.ok(host.runningConversationCount > 0);
    await waitFor(() => host.state().terminalThreadOutcomes.some(entry => entry.threadId === limitedThread && entry.outcome === 'failed'), 8000);
    assert.equal(await page.locator('#message-input').inputValue(), '另一会话的草稿');
    await returnToActiveThread();
    await page.waitForFunction(() => document.getElementById('message-input').value === 'background-rate-limit');
    assert.equal(await page.locator('#model-button-label').textContent(), 'manual-alias');
    await page.locator('#open-settings').click();
    await page.locator('[data-settings-nav="connection"]').click();
    await page.locator('#base-url').fill('https://second.example/v1');
    await page.waitForFunction(() => document.getElementById('models-refresh').disabled);
    assert.equal(await page.locator('#engine-model-options option').count(), 0);
    await page.locator('#model').fill('manual-kept');
    await page.locator('#api-key').fill('fake-new-ui-key'); await page.locator('#api-key').press('Tab');
    await page.waitForFunction(() => document.querySelector('#engine-model-options option')?.value === 'relay-C');
    assert.equal(await page.locator('#model').inputValue(), 'manual-kept');
    assert.equal(host.state().settings.baseUrl, 'https://relay.example/v1');
    assert.ok(calls.some(call => call.url.includes('second.example') && call.authorization === 'Bearer fake-new-ui-key'));
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('fake-new-ui-key')), false);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await server.close(); }
});
