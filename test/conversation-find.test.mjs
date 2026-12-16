import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';

const client = path.resolve(import.meta.dirname, '..');
const output = Array.from({ length: 28 }, (_, i) => i === 25 ? 'hidden-output-needle' : `output line ${i + 1}`).join('\n');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/appearance-preview.css"><link rel="stylesheet" href="/conversation-find.css"><link rel="stylesheet" href="/fixture.css"></head><body><svg class="icon-definitions" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><symbol id="i-arrow-down" viewBox="0 0 24 24"><path d="M12 5v14m-6-6 6 6 6-6"/></symbol><symbol id="i-close" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></symbol></defs></svg><button id="opener">查找</button><div id="find"></div><div id="scroll" tabindex="-1"><div id="messages"><article class="message user"><div class="message-text">Hello <strong>World</strong>, repeated WORLD. literal [.*] and İ unicode.</div><div class="message-meta">metadata-only</div></article><article class="message assistant"><div class="message-text markdown-body"><p>A world answer.</p><div class="code-toolbar">toolbar-only<button id="copy">button-only</button></div><p>para-end</p><p>para-start</p></div><details class="message-action-menu"><summary>menu-only</summary><button>menu-action-only</button></details></article><div class="spacer"></div><article class="message tool"><details id="tool" class="execution-card"><summary>command summary</summary><div class="execution-meta">exit-only</div><pre class="command-full">Get-ChildItem</pre><div class="execution-output"><pre class="folded">${output}</pre><button class="show-more" aria-expanded="false">展开输出</button></div></details><details id="diff"><summary>差异</summary><div class="diff-slot"></div><button id="load-diff" class="show-more">继续展开差异</button></details></article></div></div><script type="module" src="/fixture.mjs"></script></body></html>`;
const fixture = `import {mountConversationFind} from '/conversation-find.mjs';
window.findUI=mountConversationFind({element:document.getElementById('find'),getContainer:()=>document.getElementById('messages'),getScrollContainer:()=>document.getElementById('scroll')});
document.getElementById('opener').addEventListener('click',()=>window.findUI.open());
window.originalStrong=document.querySelector('strong');window.originalCopy=document.getElementById('copy');window.copies=0;window.originalCopy.addEventListener('click',()=>window.copies++);
document.querySelector('.execution-output .show-more').addEventListener('click',e=>{document.querySelector('.execution-output pre').classList.remove('folded');e.currentTarget.setAttribute('aria-expanded','true');});
document.getElementById('load-diff').addEventListener('click',()=>{const code=document.createElement('span');code.className='diff-code';code.textContent='newly-loaded-only';document.querySelector('.diff-slot').append(code);});
window.fixtureReady=true;`;
const fixtureCss = 'body{padding:16px}#find{max-width:100%}#scroll{height:260px;overflow:auto;border:1px solid var(--line)}.spacer{height:900px}.execution-output pre{white-space:pre;max-height:180px;overflow:auto}.execution-output pre.folded{max-height:36px;overflow:hidden}.message{margin:16px}.message-text{white-space:normal}';

test('conversation find searches real rendered text without replacing nodes or losing actions', { timeout: 45_000 }, async t => {
  const files = new Map([
    ['/conversation-find.mjs', ['text/javascript', await fs.readFile(path.join(client, 'ui/conversation-find.mjs'))]],
    ['/conversation-find.css', ['text/css', await fs.readFile(path.join(client, 'ui/conversation-find.css'))]],
    ['/style.css', ['text/css', (await fs.readFile(path.join(client, 'ui/style.css'), 'utf8')).replace(/@font-face\s*\{[^}]*\}/g, '')]],
    ['/appearance-preview.css', ['text/css', await fs.readFile(path.join(client, 'ui/appearance-preview.css'))]],
    ['/fixture.mjs', ['text/javascript', fixture]], ['/fixture.css', ['text/css', fixtureCss]], ['/', ['text/html', html.replace("style-src 'self';", "style-src 'self'; font-src 'self';")]],
  ]);
  const server = http.createServer((request, response) => { const file = files.get(request.url); response.writeHead(file ? 200 : 404, { 'content-type': file?.[0] ?? 'text/plain' }); response.end(file?.[1] ?? 'not found'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let browser;
  try {
    const { executable } = await assertBrowserInstallation(client);
    browser = await chromium.launch({ executablePath: executable, headless: true });
    const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
    page.setDefaultTimeout(5000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const reset = async () => { await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => window.fixtureReady); await page.locator('#opener').click(); };
    const search = async query => { await page.locator('.conversation-find-input').fill(query); await page.waitForTimeout(130); };
    const all = () => page.evaluate(() => [...CSS.highlights.get('conversation-find-all') ?? []].map(range => range.toString()));
    const current = () => page.evaluate(() => [...CSS.highlights.get('conversation-find-current') ?? []].map(range => range.toString()));

    await t.test('case-insensitive inline text is highlighted; metadata and action labels are excluded', async () => {
      await reset(); await search('world'); assert.deepEqual(await all(), ['World', 'WORLD', 'world']);
      assert.equal(await page.locator('.conversation-find-count').textContent(), '1 / 3');
      await search('Hello World'); assert.deepEqual(await all(), ['Hello World']);
      assert.equal(await page.evaluate(() => window.originalStrong === document.querySelector('strong') && window.originalCopy === document.getElementById('copy')), true);
      await page.locator('#copy').click(); assert.equal(await page.evaluate(() => window.copies), 1);
      for (const query of ['metadata-only', 'button-only', 'menu-action-only', 'toolbar-only', 'exit-only', 'para-endpara-start']) { await search(query); assert.equal((await all()).length, 0, query); }
      await search('[.*]'); assert.deepEqual(await all(), ['[.*]']);
      await search('unicode'); assert.deepEqual(await all(), ['unicode']);
    });

    await t.test('Enter and Shift+Enter cycle matches; Escape restores the opening focus', async () => {
      await reset(); await search('world');
      await page.locator('.conversation-find-input').press('Enter'); assert.deepEqual(await current(), ['WORLD']);
      await page.locator('.conversation-find-input').press('Shift+Enter'); assert.deepEqual(await current(), ['World']);
      await page.getByRole('button', { name: '上一个匹配', exact: true }).click(); assert.deepEqual(await current(), ['world']);
      await page.locator('.conversation-find-input').press('Escape');
      assert.equal(await page.locator('#find').isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'opener');
      assert.equal(await page.evaluate(() => CSS.highlights.has('conversation-find-all')), false);
    });

    await t.test('a match in folded command output opens its details, unfolds output and scrolls to text', async () => {
      await reset(); assert.equal(await page.locator('#tool').getAttribute('open'), null);
      await search('hidden-output-needle');
      await page.waitForFunction(() => document.getElementById('tool').open && !document.querySelector('.execution-output pre').classList.contains('folded'));
      assert.deepEqual(await all(), ['hidden-output-needle']);
      await page.waitForFunction(() => { const range = [...CSS.highlights.get('conversation-find-current')][0], rect = range.getBoundingClientRect(), scroll = document.getElementById('scroll').getBoundingClientRect(); return rect.top >= scroll.top && rect.bottom <= scroll.bottom; });
      assert.equal(await page.locator('.execution-output .show-more').getAttribute('aria-expanded'), 'true');
      assert.equal(await page.evaluate(() => document.querySelector('strong') === window.originalStrong), true);
    });

    await t.test('refresh follows replaced message nodes; unloaded diff text becomes searchable only after loading', async () => {
      await reset(); await search('world');
      await page.evaluate(() => { const next = document.createElement('div'); next.id = 'messages'; next.innerHTML = '<article class="message"><div class="message-text">replacement world</div></article>'; document.getElementById('messages').replaceWith(next); window.findUI.refresh(); });
      assert.deepEqual(await all(), ['world']);
      assert.equal(await page.evaluate(() => [...CSS.highlights.get('conversation-find-current')][0].startContainer.isConnected), true);
      await reset(); await search('newly-loaded-only'); assert.equal((await all()).length, 0);
      await page.locator('#diff').evaluate(details => { details.open = true; });
      await page.locator('#load-diff').click();
      await page.waitForFunction(() => CSS.highlights.get('conversation-find-all')?.size === 1);
      assert.deepEqual(await all(), ['newly-loaded-only']);
    });

    await t.test('large match counts are bounded and the limit is visible', async () => {
      await reset();
      await page.evaluate(() => { document.querySelector('.message-text').textContent = Array(1005).fill('needle').join(' '); });
      await search('needle');
      assert.equal((await all()).length, 1000);
      assert.match(await page.locator('.conversation-find-count').textContent(), /1,000\+/);
      assert.match(await page.locator('.conversation-find-note').textContent(), /前1,000处/);
    });

    await t.test('find controls respect CSP and fit narrow windows', async () => {
      await reset(); await search('world');
      for (const width of [960, 320]) {
        await page.setViewportSize({ width, height: 700 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
      }
      assert.equal(await page.locator('#find [style]').count(), 0);
      assert.equal(await page.locator('#find button svg use').count(), 3);
      assert.deepEqual(await page.locator('#find button').allTextContents(), ['', '', '']);
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser?.close(); await new Promise(resolve => server.close(resolve));
  }
});
