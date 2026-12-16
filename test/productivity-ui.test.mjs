import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

test('command palette reaches pages, settings and appearance; shortcut help uses saved bindings', { timeout: 45_000 }, async t => {
  const { host, root } = await testHost(t);
  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
    const problems = [];
    page.on('pageerror', error => problems.push(error.message));
    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));
    const choose = async query => {
      await page.keyboard.press('Control+k');
      await page.locator('#command-search').fill(query);
      await page.locator('#command-search').press('Enter');
    };
    await choose('规则与记忆');
    await page.waitForFunction(() => document.body.dataset.page === 'knowledge');
    await choose('数据与归档');
    await page.waitForFunction(() => document.querySelector('[data-settings-nav="data"]')?.getAttribute('aria-current') === 'true');
    await choose('深色模式');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.keyboard.press('Control+/');
    await page.locator('#shortcuts-dialog[open]').waitFor();
    assert.match(await page.locator('#shortcuts-list').innerText(), /Ctrl\+K/);
    const pageBehindHelp = await page.evaluate(() => document.body.dataset.page);
    await page.keyboard.press('Control+n');
    assert.equal(await page.evaluate(() => document.body.dataset.page), pageBehindHelp, 'a modal must prevent global new-chat shortcuts behind it');
    await page.keyboard.press('Escape');
    await page.evaluate(() => localStorage.setItem('independent-agent.keymap.v1', JSON.stringify({ help: 'Ctrl+Shift+H', command: 'Ctrl+Shift+P' })));
    await page.reload();
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));
    await page.keyboard.press('Control+Shift+h');
    await page.locator('#shortcuts-dialog[open]').waitFor();
    const shortcuts = await page.locator('#shortcuts-list').innerText();
    assert.match(shortcuts, /Ctrl\+Shift\+H/);
    assert.match(shortcuts, /Ctrl\+Shift\+P/);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+p');
    await page.locator('#command-dialog[open]').waitFor();
    await page.locator('#command-search').press('ArrowDown');
    await page.keyboard.press('End');
    assert.equal(await page.evaluate(() => document.activeElement === [...document.querySelectorAll('#command-items button:not(:disabled)')].at(-1)), true);
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('#command-items button:not(:disabled)')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    assert.deepEqual(problems, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('integrated conversation find restores its actual opener and closes when creating a new draft', { timeout: 45_000 }, async t => {
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  await host.invoke('send', { threadId: host.state().activeThread, text: 'Find integration sample', requestId: 'find-integration-request' });
  await waitFor(() => !host.state().activeTurn);
  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(server.url); await page.locator('#messages .message').first().waitFor();
    await page.locator('#composer-model-button').focus();
    await page.keyboard.press('Control+f'); await page.locator('.conversation-find-input').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'composer-model-button');
    await page.keyboard.press('Control+f'); await page.locator('.conversation-find-input').waitFor();
    await page.locator('#new-thread').click(); await page.locator('#welcome').waitFor();
    assert.equal(await page.locator('#new-chat-panel').isVisible(), false);
    assert.equal(await page.locator('#return-to-task').count(), 0);
    assert.equal(await page.locator('#cancel-new-chat').count(), 0);
    assert.equal(await page.locator('#conversation-find').isVisible(), false);
    await page.locator('#open-settings').click();
    await page.locator('#settings-page').waitFor();
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Escape');
    await page.locator('#conversation-view').waitFor();
  } finally { await browser?.close(); await server.close(); }
});

test('first-use card saves through the host and starts the engine without leaving the conversation', { timeout: 45_000 }, async t => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://relay.example/v1/models');
    return new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const { host, root } = await testHost(t);
  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
    await page.goto(server.url);
    const card = page.locator('.quick-connect');
    await card.waitFor();
    await card.locator('[name=baseUrl]').fill('http://relay.example/v1');
    await card.locator('[name=model]').fill('fixture-model');
    await card.locator('[name=apiKey]').fill('fake-ui-first-use-key');
    await card.locator('[type=submit]').click();
    assert.match(await card.locator('[role=alert]').innerText(), /HTTPS/);
    assert.equal(host.state().profiles.length, 0);
    await card.locator('[name=baseUrl]').fill('https://relay.example/v1');
    await card.locator('[type=submit]').click();
    await waitFor(() => host.state().phase === 'ready').catch(async error => {
      t.diagnostic(JSON.stringify({ phase: host.state().phase, error: host.state().lastError, feedback: await card.locator('.quick-connect-feedback').textContent(), fields: await card.locator('input').evaluateAll(nodes => nodes.map(node => ({ name: node.name, filled: !!node.value, disabled: node.disabled }))), submit: await card.locator('[type=submit]').evaluate(node => ({ disabled: node.disabled, text: node.textContent })) })); throw error;
    });
    assert.equal(await page.locator('#connection-button').count(), 0);
    await page.locator('#welcome[data-state="ready"]').waitFor();
    assert.equal(await page.evaluate(() => document.body.dataset.page), 'conversation');
    assert.equal(await card.locator('[name=apiKey]').inputValue(), '');
    assert.equal(host.state().settings.workspacePath, host.state().defaultWorkspace);
    assert.equal(host.state().settings.executionMode, 'project');
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('fake-ui-first-use-key')), false);
  } finally {
    await browser?.close();
    await server.close();
  }
});
