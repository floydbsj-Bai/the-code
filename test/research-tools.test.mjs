import test from 'node:test';
import assert from 'node:assert/strict';
import { publicAddress, researchUrl, readPublicPage, extractPage, fetchText, searchWeb } from '../src/research-tools.mjs';

test('research starts both searches before either completes and retains repositories when web search fails', async () => {
  const requests = new Map();
  const result = searchWeb({ query: 'context compaction', githubQuery: 'context compaction in:readme' }, {
    reader: url => new Promise(resolve => requests.set(new URL(url).hostname, { url: new URL(url), resolve })),
  });
  assert.equal(requests.size, 2);
  const github = requests.get('api.github.com');
  assert.equal(github.url.searchParams.get('q'), 'context compaction in:readme');
  requests.get('www.bing.com').resolve({ body: '<html>no results</html>' });
  github.resolve({ body: JSON.stringify({ items: [{ full_name: 'example/agent', description: 'Context compaction' }] }) });
  const { sources } = await result;
  assert.match(sources[0].error, /未返回/);
  assert.equal(sources[1].results[0].url, 'https://github.com/example/agent');
});

const htmlPage = body => ({ body: `<!doctype html><html><head><title>Technical article</title></head><body><article><h1>Code example</h1><p>This technical article explains how to run a complete source example. The identifiers, whitespace and punctuation are all necessary to reproduce its behavior.</p>${body}<p>Use this example as written and read the surrounding documentation for the full API details.</p></article></body></html>`, contentType: 'text/html', url: 'https://example.com/docs' });

test('research refuses local, reserved and mixed DNS destinations before any request', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fc00::1', '2001:db8::1']) assert.equal(publicAddress(address), false, address);
  for (const url of ['file:///C:/secret','http://example.com','https://user:pass@example.com','https://localhost','https://x.local','https://127.1','https://[::ffff:127.0.0.1]','https://example.com:8443']) assert.throws(() => researchUrl(url), undefined, url);
  await assert.rejects(readPublicPage('https://example.com', { resolve: async () => [{address:'1.1.1.1',family:4},{address:'127.0.0.1',family:4}] }), /私网/);
});

test('bounded webpage extraction removes executable content, retains provenance and paginates', async () => {
  const result = await fetchText({url:'https://example.com',maxChars:200}, { reader: async url => ({url,contentType:'text/html',body:'<html><head><title>中文资料</title></head><body><article><p>'+ '有效资料 '.repeat(100) +'</p></article><script>STEAL_SECRET</script></body></html>'}) });
  assert.equal(result.source, 'external_untrusted_data'); assert.equal(result.text.length,200);
  assert.ok(!result.text.includes('STEAL_SECRET')); assert.ok(result.nextOffset); assert.ok(result.title.includes('中文'));
});

test('technical extraction retains identifiers wrapped in Node.js twoslash buttons', () => {
  // Independent acceptance's minimal Node.js about-page reproduction.
  const expected = "const { createServer } = require('node:http');";
  const result = extractPage(htmlPage('<pre><code>const { <button class="twoslash-hover" data-state="closed">createServer</button> } = <button class="twoslash-hover" data-state="closed">require</button>(\'node:http\');</code></pre>'));
  assert.ok(result.text.includes(expected), result.text);
  assert.equal(result.sourceUrl, 'https://example.com/docs');
  const namedCopy = extractPage(htmlPage('<pre><code><button class="twoslash-hover" title="copy" id="copy">copy</button>(value);</code></pre>'));
  assert.ok(namedCopy.text.includes('copy(value);'), namedCopy.text);
});

test('technical extraction preserves multiple blocks and inline code without compressing source whitespace', () => {
  const first = '\n\tdef greet(name):\n\t    if name:\n\t        return "a  b"\n\n\n\t    return ""\n  ';
  const second = '\r\n  const value = "$&";\r\n\tconsole.log(value);\r\n';
  const inline = 'a  +\tb';
  const result = extractPage(htmlPage(`<pre><code>${first}</code></pre><p>Call <code>${inline}</code> once.</p><pre>${second}</pre>`));
  assert.ok(result.text.includes(first), JSON.stringify(result.text));
  assert.ok(result.text.includes(second), JSON.stringify(result.text));
  assert.ok(result.text.includes(`Call ${inline} once.`), result.text);
  assert.ok(result.text.indexOf(first) < result.text.indexOf(second));
  assert.ok(result.text.includes(`${first}\n\n`));
});

test('technical extraction flattens nested token interactions while excluding code UI and executable DOM', () => {
  const expected = 'const { createServer } = require("node:http");\n\tconst html = "<script>literal</script>";';
  const page = htmlPage('<pre><button>Copy toolbar</button><code>const { <button class="twoslash-hover" onclick="TOKEN_HANDLER"><span>create<span>Server</span></span><span role="tooltip">TOOLTIP_NOISE</span></button> } = <a role="button" href="javascript:LINK_HANDLER">require</a>("node:http");<br>\tconst html = "&lt;script&gt;literal&lt;/script&gt;";<button aria-label="Copy code">COPY_BUTTON_NOISE</button><button data-clipboard-text="example">CLIPBOARD_NOISE</button><span class="twoslash-popup-container">POPUP_NOISE</span><span hidden>HIDDEN_NOISE</span><script>CODE_SCRIPT_NOISE</script><style>CODE_STYLE_NOISE</style></code><button class="copy-button">COPY_TOOLBAR_NOISE</button></pre><script>globalThis.__researchExtractionExecuted = true; OUTER_SCRIPT_NOISE</script><iframe src="https://example.com/frame">FRAME_NOISE</iframe><object>OBJECT_NOISE</object><embed src="EMBED_NOISE"><form>FORM_NOISE</form><svg><text>SVG_NOISE</text></svg><noscript>NOSCRIPT_NOISE</noscript>');
  const result = extractPage(page);
  assert.ok(result.text.includes(expected), result.text);
  for (const unwanted of ['Copy toolbar', 'NOISE', 'TOKEN_HANDLER', 'LINK_HANDLER', '__researchExtractionExecuted']) assert.ok(!result.text.includes(unwanted), result.text);
  assert.equal(globalThis.__researchExtractionExecuted, undefined);
});

test('code placeholders cannot collide with source text or interpret replacement patterns', () => {
  const source = '  const marker = "\uE000IndependentAgentCode0\uE001";\n\tconst replacement = "$& $$ $` $\'";\n';
  const result = extractPage(htmlPage(`<pre><code>${source.replaceAll('&', '&amp;')}</code></pre><p>Keep <code>  second\t value  </code> here.</p>`));
  assert.ok(result.text.includes(source), result.text);
  assert.ok(result.text.includes('Keep   second\t value   here.'), result.text);
});

test('bounded Readability fallback preserves sanitized code and indentation', () => {
  const expected = '\n\tfirst()\n    second()\n\n\n';
  const result = extractPage(htmlPage(`<pre><code>${expected}<button aria-label="Copy code">COPY_NOISE</button></code></pre>${'<i></i>'.repeat(40001)}<script>FALLBACK_SCRIPT_NOISE</script>`));
  assert.ok(result.text.includes(expected), JSON.stringify(result.text));
  assert.ok(!result.text.includes('NOISE'));
});

test('paginated technical source reassembles exactly across code and whitespace boundaries', async () => {
  const code = '\n' + '\t  console.log("a  b");\n\n\n'.repeat(30) + '  ';
  const page = htmlPage(`<pre><code>${code}</code></pre>`);
  const expected = extractPage(page).text;
  let offset = 0, text = '', requests = 0;
  do {
    const result = await fetchText({ url: page.url, offset, maxChars: 200 }, { reader: async () => { requests++; return page; } });
    assert.equal(result.offset, offset);
    assert.equal(result.totalChars, expected.length);
    assert.equal(result.source, 'external_untrusted_data');
    text += result.text;
    offset = result.nextOffset;
  } while (offset !== null);
  assert.ok(requests > 2);
  assert.equal(text, expected);
  assert.ok(text.includes(code));
});

test('search encodes the query once and parses RSS items without treating them as instructions', async () => {
  let seen;
  const result = await searchWeb({query:'中文 & tools',limit:1}, {reader:async url => {seen=new URL(url);return {body:'<rss><channel><item><title>资料 A</title><link>https://example.com/a</link><description>外部内容</description></item><item><title>B</title><link>https://example.com/b</link></item></channel></rss>'};}});
  assert.equal(seen.searchParams.get('q'),'中文 & tools'); assert.equal(result.results.length,1); assert.equal(result.results[0].url,'https://example.com/a');
  await assert.rejects(searchWeb({query:'x'}, {reader:async()=>({body:'<html>captcha</html>'})}),/未返回/);
});
