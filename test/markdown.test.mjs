import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { renderMarkdown, externalUrl, diffLines } from '../ui/markdown.mjs';
import { statusInfo } from '../ui/messages.mjs';

const activeTag = (tag, html) => new RegExp(`<${tag}(?:\\s|>)`, 'i').test(html);

test('Markdown renders readable headings, lists, tables, code and safe external links', () => {
  const html = renderMarkdown([
    '# 中文标题', '', '**重点** 和 `inline()`', '', '- 第一项', '- 第二项', '',
    '| 路径 | 结果 |', '| --- | --- |', '| 中文 空格 | 完成 |', '',
    '```js', 'const text = "<safe>";', '```', '',
    '[文档](https://example.com/docs?q=中文&view=all)',
  ].join('\n'));
  assert.match(html, /<h1>中文标题<\/h1>/);
  assert.match(html, /<strong>重点<\/strong>/);
  assert.match(html, /<code>inline\(\)<\/code>/);
  assert.match(html, /<ul>\s*<li>第一项<\/li>\s*<li>第二项<\/li>/);
  assert.match(html, /class="table-scroll"[^>]*aria-label="表格"/);
  assert.match(html, /<table>/);
  assert.match(html, /data-copy-code/);
  assert.match(html, /const text = &quot;&lt;safe&gt;&quot;;/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /href="https:\/\/example\.com\/docs\?q=%E4%B8%AD%E6%96%87&amp;view=all"/);
});

test('HTML, script and attribute payloads are displayed as inert text', () => {
  const html = renderMarkdown([
    '<script>globalThis.pwned = true</script>',
    '<img src="https://invalid.example/track" onerror="alert(1)">',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<a href="javascript:alert(1)" onclick="alert(1)">fake</a>',
    '', '```"><img/src=x/onerror=alert(1)>', '<script>alert(1)</script>', '```',
  ].join('\n'));
  for (const tag of ['script', 'img', 'iframe', 'object', 'embed', 'svg', 'a']) assert.equal(activeTag(tag, html), false, tag);
  assert.doesNotMatch(html, /<[^>]+\s(?:on\w+|srcdoc)\s*=/i);
  assert.match(html, /&lt;script&gt;globalThis\.pwned/);
  assert.match(html, /aria-label="&quot;&gt;&lt;img\/src=x\/onerror=alert\(1\)&gt; 代码"/);
});

test('Markdown links reject executable, local, credentialed and ambiguous destinations', () => {
  for (const destination of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD4=', 'file:///C:/private.txt',
    'codex://threads/test', '//evil.example/path', '/relative/path',
    'https://user:password@example.com/private',
  ]) {
    const html = renderMarkdown(`[链接](${destination})`);
    assert.equal(activeTag('a', html), false, destination);
  }
  const escaped = renderMarkdown('[escaped](javascript&#x3a;alert%281%29)');
  assert.equal(activeTag('a', escaped), false);
});

test('image references never emit a resource request, including nested image links', () => {
  const html = renderMarkdown([
    '![中文 " onerror="x](https://example.invalid/image.png)',
    '[![nested](https://example.invalid/pixel)](https://example.com/)',
    '![unsafe](data:image/svg+xml;base64,PHN2Zz4=)',
    '<picture><source srcset="https://example.invalid/track"></picture>',
  ].join('\n'));
  assert.match(html, /class="image-reference"/);
  assert.match(html, /（未加载）/);
  for (const tag of ['img', 'source', 'picture', 'video', 'audio']) assert.equal(activeTag(tag, html), false, tag);
  assert.doesNotMatch(html, /<[^>]+\s(?:src|srcset)\s*=/i);
  assert.doesNotMatch(html, /href="https:\/\/example\.invalid/);
});

test('unfinished code fences remain escaped and very long content uses literal fallback', () => {
  const unfinished = renderMarkdown('```html\n<img src=x onerror=alert(1)>\n');
  assert.match(unfinished, /class="code-block"/);
  assert.match(unfinished, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(activeTag('img', unfinished), false);
  const long = renderMarkdown('# heading\n' + '<script>'.repeat(12501));
  assert.match(long, /^<pre class="literal-output">/);
  assert.match(long, /# heading\n&lt;script&gt;/);
  assert.equal(activeTag('script', long), false);
  assert.equal(activeTag('h1', long), false);
  assert.equal(renderMarkdown(null), '');
});

test('external URL validation limits protocols, credentials, controls and size', () => {
  assert.equal(externalUrl('https://example.com/中文?q=1&x=2'), 'https://example.com/%E4%B8%AD%E6%96%87?q=1&x=2');
  assert.equal(externalUrl('http://localhost:1234/test'), 'http://localhost:1234/test');
  for (const value of [null, {}, 'javascript:alert(1)', 'file:///tmp/a', 'https://u:p@example.com', 'https://example.com/\ntrack', 'https://example.com/\u0000', 'x'.repeat(8193)]) assert.equal(externalUrl(value), null);
});

test('unified diff parses metadata, hunks and independent old/new line counters', () => {
  const { rows, total, remaining } = diffLines([
    'diff --git a/中文 空格.txt b/中文 空格.txt', '--- a/中文 空格.txt', '+++ b/中文 空格.txt',
    '@@ -7,3 +9,4 @@ function', ' keep', '-old', '+new', '+extra', ' tail',
    '\\ No newline at end of file', '@@ -20 +30 @@', '-before', '+after', '',
  ].join('\n'));
  assert.deepEqual(rows.map(({ type, old, next }) => [type, old, next]), [
    ['meta', '', ''], ['meta', '', ''], ['meta', '', ''], ['hunk', '', ''],
    ['context', 7, 9], ['delete', 8, ''], ['add', '', 10], ['add', '', 11], ['context', 9, 12],
    ['meta', '', ''], ['hunk', '', ''], ['delete', 20, ''], ['add', '', 30],
  ]);
  assert.equal(total, 13); assert.equal(remaining, 0);
  const partial = diffLines('@@ -0,0 +1,3 @@\n+一\n+二\n+三\n', 2);
  assert.equal(partial.total, 4); assert.equal(partial.rows.length, 2); assert.equal(partial.remaining, 2);
  assert.deepEqual(partial.rows[1], { text: '+一', type: 'add', old: '', next: 1 });
  assert.deepEqual(diffLines('').rows, []);
});

test('execution status never reports an unknown or stopped state as success', () => {
  assert.deepEqual(statusInfo('completed', 0), { label: '已完成', tone: 'success' });
  assert.deepEqual(statusInfo('completed', 1), { label: '执行失败', tone: 'error' });
  assert.equal(statusInfo('inProgress').tone, 'running');
  for (const status of ['failed', 'declined', 'interrupted', 'stopped', 'disconnected', 'cancelled', 'pending', 'future-new-status', 'constructor', '__proto__', 'toString', undefined]) {
    const info = statusInfo(status);
    assert.equal(typeof info.label, 'string', String(status));
    assert.notEqual(info.tone, 'success', String(status));
  }
});

test('vendored Markdown works from CommonJS dynamic import without host global pollution', () => {
  const url = new URL('../ui/markdown.mjs', import.meta.url).href;
  const script = `globalThis.markdownit = 'host-owned'; import(${JSON.stringify(url)}).then(m => { if (!m.renderMarkdown('**ok**').includes('<strong>ok</strong>')) process.exit(2); if (globalThis.markdownit !== 'host-owned') process.exit(3); }).catch(e => { console.error(e); process.exit(1); });`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
