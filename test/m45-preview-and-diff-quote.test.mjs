import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachIframeElementPicker,
  buildElementSelector,
  buildFallbackPageQuote,
  extractElementQuote,
  injectSandboxedPickerBridge,
  sanitizeElementSnippet,
  sanitizePickedElementPayload,
} from '../ui-src/lib/preview-picker.js';
import {
  AUTO_PREVIEW_RETRY_DELAYS_MS,
  buildCodeRangeQuote,
  buildDiffRangeQuote,
  createTokenizedCheckTracker,
  fileBadgeOf,
  formatFriendlyFileError,
  highlightCodeLines,
  normalizePreviewFileKey,
  parseUnifiedDiffForQuote,
  reconstructBeforeTextFromDiff,
  runBoundedAutoPreviewProbe,
  validateLocalWebPreviewUrl,
} from '../ui-src/lib/right-pane-utils.js';
import {
  addComposerQuote,
  clearComposerQuotes,
  composePromptWithQuotes,
  composerQuotesSignal,
  restoreComposerQuotes,
} from '../ui-src/store/composer-quotes.js';
import { scanTextForLeaks, validateJsdocBlocks } from '../scripts/check-gate.mjs';
import { lintCssContent } from '../scripts/check-spacing-ladder.mjs';

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Create a lightweight fake DOM environment to test same-origin iframe picking
 * deterministically under Node without launching a browser.
 */
function createFakeSameOriginIframe({ url = 'http://127.0.0.1:5173/demo' } = {}) {
  const makeEmitter = () => {
    const map = new Map();
    return {
      listeners: map,
      addEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`;
        if (!map.has(key)) map.set(key, new Set());
        map.get(key).add(fn);
      },
      removeEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`;
        map.get(key)?.delete(fn);
      },
      dispatch(type, event, capture = true) {
        const key = `${type}:${Boolean(capture)}`;
        for (const fn of [...(map.get(key) ?? [])]) {
          fn(event);
        }
      },
      listenerCount() {
        let total = 0;
        for (const set of map.values()) total += set.size;
        return total;
      },
    };
  };

  const docEmitter = makeEmitter();
  const winEmitter = makeEmitter();
  const hostEmitter = makeEmitter();
  const iframeEmitter = makeEmitter();

  const createdNodes = [];
  const allNodes = [];

  const makeEl = ({
    tagName = 'DIV',
    id = '',
    classes = [],
    attrs = {},
    text = '',
    outerHTML = '',
    styles = {},
    rect = { left: 20, top: 60, width: 140, height: 36, bottom: 96, right: 160 },
  } = {}) => {
    const attrMap = { ...attrs };
    if (id) attrMap.id = id;
    if (classes.length) attrMap.class = classes.join(' ');
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id,
      classList: [...classes],
      className: classes.join(' '),
      textContent: text,
      innerText: text,
      outerHTML: outerHTML || `<${tagName.toLowerCase()}${id ? ` id="${id}"` : ''}${classes.length ? ` class="${classes.join(' ')}"` : ''}>${text}</${tagName.toLowerCase()}>`,
      style: { ...styles },
      children: [],
      get childElementCount() { return this.children.length; },
      get firstElementChild() { return this.children[0] ?? null; },
      parentElement: null,
      ownerDocument: null,
      removed: false,
      getAttribute(name) { return Object.hasOwn(attrMap, name) ? attrMap[name] : null; },
      setAttribute(name, val) { attrMap[name] = String(val); },
      closest(sel) {
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel);
        let cur = this;
        while (cur) {
          if (attrMatch && cur.getAttribute(attrMatch[1]) !== null) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() { return rect; },
      append(...nodes) {
        for (const child of nodes) {
          child.parentElement = this;
          child.ownerDocument = this.ownerDocument;
          this.children.push(child);
        }
      },
      remove() {
        this.removed = true;
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter(c => c !== this);
          this.parentElement = null;
        }
      },
    };
    allNodes.push(el);
    return el;
  };

  const win = {
    innerWidth: 800,
    innerHeight: 600,
    ...winEmitter,
    getComputedStyle(el) {
      return {
        getPropertyValue(prop) {
          const camel = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          return el.style?.[prop] ?? el.style?.[camel] ?? '';
        },
        ...el.style,
      };
    },
  };

  const doc = {
    location: { href: url },
    defaultView: win,
    ...docEmitter,
    hitTarget: null,
    elementFromPoint() { return this.hitTarget; },
    createElement(tag) {
      const node = makeEl({ tagName: tag });
      node.ownerDocument = doc;
      createdNodes.push(node);
      return node;
    },
    querySelectorAll(selector) {
      const matchesSimple = (node, part) => {
        if (!node || node.removed) return false;
        const p = part.trim();
        if (!p) return false;
        if (p.startsWith('#')) return node.id === p.slice(1);
        const testIdMatch = /^([a-z0-9]+)\[data-testid="([^"]+)"\]$/.exec(p);
        if (testIdMatch) {
          return node.tagName.toLowerCase() === testIdMatch[1] && node.getAttribute('data-testid') === testIdMatch[2];
        }
        const m = /^([a-z0-9]+)((?:\.[A-Za-z0-9_-]+)*)(?::nth-of-type\((\d+)\))?$/.exec(p);
        if (!m) return false;
        const [, tag, clsBlob, nthStr] = m;
        if (node.tagName.toLowerCase() !== tag) return false;
        if (clsBlob) {
          const needed = clsBlob.slice(1).split('.');
          if (!needed.every(c => node.classList.includes(c))) return false;
        }
        if (nthStr) {
          const expectedNth = Number.parseInt(nthStr, 10);
          const siblings = node.parentElement?.children ?? [];
          let rank = 0;
          for (const sib of siblings) {
            if (sib.tagName === node.tagName) {
              rank += 1;
              if (sib === node) break;
            }
          }
          if (rank !== expectedNth) return false;
        }
        return true;
      };

      const chain = selector.split(/\s*>\s*/);
      return allNodes.filter(node => {
        if (node.removed) return false;
        let cur = node;
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          if (!cur || !matchesSimple(cur, chain[i])) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    },
  };

  const htmlEl = makeEl({ tagName: 'html' });
  const bodyEl = makeEl({ tagName: 'body' });
  const sectionEl = makeEl({
    tagName: 'section',
    classes: ['hero-card'],
    rect: { left: 10, top: 20, width: 320, height: 180, bottom: 200, right: 330 },
  });
  const btnEl = makeEl({
    tagName: 'button',
    classes: ['cta-primary', 'css-a9f8b7c6'],
    text: '立即开始',
    styles: {
      color: 'rgb(255, 255, 255)',
      backgroundColor: 'rgb(13, 148, 136)',
      fontSize: '14px',
      fontWeight: '600',
      borderRadius: '8px',
      padding: '8px 16px',
    },
    rect: { left: 32, top: 80, width: 120, height: 36, bottom: 116, right: 152 },
  });
  const titleEl = makeEl({
    tagName: 'h1',
    id: 'hero-title',
    text: '欢迎使用 The Code',
    styles: { color: 'rgb(29, 28, 26)', fontSize: '24px' },
    rect: { left: 32, top: 32, width: 240, height: 32, bottom: 64, right: 272 },
  });

  for (const n of [htmlEl, bodyEl, sectionEl, btnEl, titleEl]) n.ownerDocument = doc;
  htmlEl.append(bodyEl);
  bodyEl.append(sectionEl);
  sectionEl.append(titleEl, btnEl);
  doc.documentElement = htmlEl;
  doc.body = bodyEl;

  const iframe = {
    src: url,
    contentDocument: doc,
    contentWindow: win,
    ...iframeEmitter,
  };

  const makeEvent = (overrides = {}) => ({
    clientX: 50,
    clientY: 90,
    ctrlKey: false,
    metaKey: false,
    key: '',
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.stopped = true; },
    ...overrides,
  });

  return {
    iframe,
    doc,
    win,
    hostWindow: hostEmitter,
    nodes: { htmlEl, bodyEl, sectionEl, btnEl, titleEl },
    createdNodes,
    makeEvent,
    makeEl,
  };
}

test('M4.5 preview-picker: selector stability, computed style extraction & XSS/length sanitization', () => {
  const env = createFakeSameOriginIframe();
  const { titleEl, btnEl, sectionEl } = env.nodes;

  assert.equal(buildElementSelector(titleEl), '#hero-title');
  // Auto-generated hash class `css-a9f8b7c6` should be filtered out cleanly
  assert.equal(buildElementSelector(btnEl), 'button.cta-primary');
  assert.equal(buildElementSelector(sectionEl), 'section.hero-card');
  assert.equal(buildElementSelector(null), '');

  const quote = extractElementQuote(btnEl, 'http://127.0.0.1:5173/demo');
  assert.equal(quote.kind, 'element');
  assert.equal(quote.selector, 'button.cta-primary');
  assert.match(quote.summary, /button\.cta-primary「立即开始」/);
  assert.match(quote.styles, /color: rgb\(255, 255, 255\)/);
  assert.match(quote.styles, /background: rgb\(13, 148, 136\)/);
  assert.match(quote.styles, /font-size: 14px/);
  assert.match(quote.styles, /border-radius: 8px/);
  assert.match(quote.styles, /padding: 8px 16px/);
  assert.match(quote.styles, /size: 120×36px/);
  assert.equal(quote.url, 'http://127.0.0.1:5173/demo');

  // Sanitization strips <script>, <style>, inline on* handlers, huge base64 data URIs & enforces length cap
  const dirtyHtml = `<div onclick="alert(1)" onmouseover='evil()'><script>alert(2)</script><style>body{}</style><img src="data:image/png;base64,${'A'.repeat(120)}">${'x'.repeat(500)}</div>`;
  const cleanSnippet = sanitizeElementSnippet(dirtyHtml, 120);
  assert.equal(cleanSnippet.includes('<script>'), false);
  assert.equal(cleanSnippet.includes('<style>'), false);
  assert.equal(cleanSnippet.includes('onclick'), false);
  assert.equal(cleanSnippet.includes('onmouseover'), false);
  assert.equal(cleanSnippet.includes('AAAA'), false);
  assert.ok(cleanSnippet.length <= 120);

  // Untrusted postMessage payload sanitization
  const sanitized = sanitizePickedElementPayload({
    selector: 'div.card\x00\n',
    summary: 'A'.repeat(200),
    snippet: '<button onclick="hack()">Go</button><script>x()</script>',
    styles: 'color: red;\x07 font-size: 14px',
    url: '',
  }, 'preview/index.html');
  assert.equal(sanitized.kind, 'element');
  assert.equal(sanitized.selector, 'div.card');
  assert.ok(sanitized.summary.length <= 110);
  assert.equal(sanitized.snippet.includes('<script>'), false);
  assert.equal(sanitized.snippet.includes('onclick'), false);
  assert.equal(sanitized.url, 'preview/index.html');

  // Fallback page quote for cross-origin pages
  const mobileFallback = buildFallbackPageQuote({
    url: 'http://127.0.0.1:5173/',
    viewport: 'mobile',
    title: '127.0.0.1:5173',
  });
  assert.equal(mobileFallback.kind, 'element');
  assert.equal(mobileFallback.selector, 'document');
  assert.match(mobileFallback.summary, /手机视口 390px/);
  assert.match(mobileFallback.styles, /390px/);

  // Sandboxed bridge injector places script cleanly before </body>, parses as valid JS, and never embeds literal </script>
  const bridged = injectSandboxedPickerBridge('<html><body><main>Hello</main></body></html>', 'tok-123');
  assert.match(bridged, /<script data-thecode-picker-bridge="1">[\s\S]*<\/script><\/body>/);
  assert.equal((bridged.match(/<\/script>/g) || []).length, 1);
  const bridgeBody = /<script data-thecode-picker-bridge="1">([\s\S]*?)<\/script>/.exec(bridged)?.[1] ?? '';
  assert.doesNotThrow(() => new Function(bridgeBody), 'injected picker bridge script must be syntactically valid JS');
});

test('M4.5 preview-picker: same-origin hover, click-block, ArrowUp/ArrowDown refinement, Ctrl multi-pick & Esc cancel', () => {
  const env = createFakeSameOriginIframe();
  const { iframe, doc, win, hostWindow, nodes, makeEvent } = env;
  const picks = [];
  let cancelled = 0;
  let crossOrigins = 0;

  const detach = attachIframeElementPicker(iframe, {
    pageUrl: 'http://127.0.0.1:5173/demo',
    hostWindow,
    onPick: (quote, meta) => picks.push({ quote, meta }),
    onCancel: () => { cancelled += 1; },
    onCrossOrigin: () => { crossOrigins += 1; },
  });

  assert.equal(crossOrigins, 0);
  assert.equal(nodes.htmlEl.style.cursor, 'crosshair');
  assert.equal(env.createdNodes.length, 2, 'should mount dashed highlight box + floating label');

  // Hover button
  doc.hitTarget = nodes.btnEl;
  doc.dispatch('mousemove', makeEvent({ clientX: 50, clientY: 90 }), true);
  const [box, tip] = env.createdNodes;
  assert.equal(box.style.display, 'block');
  assert.match(tip.textContent, /button\.cta-primary/);

  // ArrowUp climbs to parent section.hero-card, ArrowDown returns to remembered child button.cta-primary
  const upEv = makeEvent({ key: 'ArrowUp' });
  win.dispatch('keydown', upEv, true);
  assert.equal(upEv.defaultPrevented, true);
  assert.match(tip.textContent, /section\.hero-card/);

  const downEv = makeEvent({ key: 'ArrowDown' });
  win.dispatch('keydown', downEv, true);
  assert.equal(downEv.defaultPrevented, true);
  assert.match(tip.textContent, /button\.cta-primary/);

  // Native mousedown / submit are blocked in capture phase
  const submitEv = makeEvent();
  doc.dispatch('submit', submitEv, true);
  assert.equal(submitEv.defaultPrevented, true);
  assert.equal(submitEv.stopped, true);

  // Ctrl+Click picks without detaching (continuous multi-select)
  const ctrlClickEv = makeEvent({ ctrlKey: true });
  doc.dispatch('click', ctrlClickEv, true);
  assert.equal(ctrlClickEv.defaultPrevented, true);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].meta.multi, true);
  assert.equal(picks[0].quote.selector, 'button.cta-primary');
  assert.equal(box.removed, false, 'Ctrl+Click must keep picker mounted');

  // Normal Enter on title picks & auto-detaches
  doc.hitTarget = nodes.titleEl;
  doc.dispatch('mousemove', makeEvent({ clientX: 40, clientY: 40 }), true);
  const enterEv = makeEvent({ key: 'Enter' });
  win.dispatch('keydown', enterEv, true);
  assert.equal(picks.length, 2);
  assert.equal(picks[1].meta.multi, false);
  assert.equal(picks[1].quote.selector, '#hero-title');
  assert.equal(box.removed, true, 'normal pick must detach overlay');
  assert.equal(nodes.htmlEl.style.cursor, '', 'cursor must restore cleanly');
  assert.equal(doc.listenerCount(), 0, 'all document listeners must be cleaned up');
  assert.equal(win.listenerCount(), 0, 'all window listeners must be cleaned up');
  assert.equal(hostWindow.listenerCount(), 0, 'all host window listeners must be cleaned up');
  assert.equal(cancelled, 0);

  // Esc cancel path
  const detach2 = attachIframeElementPicker(iframe, {
    pageUrl: 'http://127.0.0.1:5173/demo',
    hostWindow,
    onCancel: () => { cancelled += 1; },
  });
  const escEv = makeEvent({ key: 'Escape' });
  hostWindow.dispatch('keydown', escEv, true);
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(cancelled, 1);
  assert.equal(doc.listenerCount(), 0);
  detach();
  detach2(); // idempotent
});

test('M4.5 preview-picker: cross-origin iframe & unresponsive sandbox bridge degrade honestly without throwing', async () => {
  const crossEvents = [];
  const crossIframe = {
    src: 'http://127.0.0.1:5173/',
    get contentDocument() {
      throw new Error('Blocked a frame with origin from accessing a cross-origin frame.');
    },
    contentWindow: {},
  };

  const detachCross = attachIframeElementPicker(crossIframe, {
    pageUrl: 'http://127.0.0.1:5173/',
    onCrossOrigin: info => crossEvents.push(info),
  });
  assert.equal(crossEvents.length, 1);
  assert.equal(crossEvents[0].reason, 'cross-origin');
  assert.equal(crossEvents[0].url, 'http://127.0.0.1:5173/');
  detachCross();

  // Sandboxed postMessage bridge path: verify pick works when bridge responds, and degrades on timeout
  const sent = [];
  const hostListeners = new Map();
  const fakeHostWindow = {
    addEventListener(type, fn) {
      if (!hostListeners.has(type)) hostListeners.set(type, new Set());
      hostListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { hostListeners.get(type)?.delete(fn); },
    emit(type, ev) { for (const fn of [...(hostListeners.get(type) ?? [])]) fn(ev); },
  };
  const fakeContentWindow = {
    postMessage(data) { sent.push(data); },
  };
  const sandboxIframe = {
    src: 'thecode-preview://sandbox/00000000-0000-4000-8000-000000000001',
    contentDocument: null,
    contentWindow: fakeContentWindow,
  };

  const bridgePicks = [];
  const detachBridge = attachIframeElementPicker(sandboxIframe, {
    pageUrl: 'demo/index.html',
    bridgeToken: 'tok-abc',
    hostWindow: fakeHostWindow,
    bridgeTimeoutMs: 50,
    onPick: (q, m) => bridgePicks.push({ q, m }),
    onCrossOrigin: info => crossEvents.push(info),
  });
  assert.equal(sent[0].type, 'thecode-picker:set');
  assert.equal(sent[0].active, true);
  assert.equal(sent[0].token, 'tok-abc');

  // Spoofed token must be ignored
  fakeHostWindow.emit('message', {
    source: fakeContentWindow,
    data: { type: 'thecode-picker:pick', token: 'wrong-token', quote: { selector: 'div.spoof' } },
  });
  assert.equal(bridgePicks.length, 0);

  // Genuine ack + pick succeeds
  fakeHostWindow.emit('message', {
    source: fakeContentWindow,
    data: { type: 'thecode-picker:ack', token: 'tok-abc' },
  });
  fakeHostWindow.emit('message', {
    source: fakeContentWindow,
    data: {
      type: 'thecode-picker:pick',
      token: 'tok-abc',
      multi: false,
      quote: { selector: 'header > h1', summary: 'header > h1「标题」', snippet: '<h1>标题</h1>', styles: 'font-size: 24px' },
    },
  });
  assert.equal(bridgePicks.length, 1);
  assert.equal(bridgePicks[0].q.selector, 'header > h1');
  assert.equal(bridgePicks[0].q.url, 'demo/index.html');
  detachBridge();

  // Timeout without ack triggers honest cross-origin fallback
  const timeoutEvents = [];
  attachIframeElementPicker(sandboxIframe, {
    pageUrl: 'demo/blocked.html',
    bridgeToken: 'tok-timeout',
    hostWindow: fakeHostWindow,
    bridgeTimeoutMs: 25,
    onCrossOrigin: info => timeoutEvents.push(info),
  });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(timeoutEvents.length, 1);
  assert.equal(timeoutEvents[0].reason, 'cross-origin');
});

test('M4.5 right-pane-utils: parseUnifiedDiffForQuote exact line mapping, multi-file, markdown ---, range quoting & reverse patch', () => {
  const multiDiff = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111111..2222222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -10,4 +10,5 @@ function init() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    '+const c = 30;',
    ' return a + b;',
    '\\ No newline at end of file',
    'diff --git "a/docs/\\346\\226\\207\\346\\241\\243.md" "b/docs/\\346\\226\\207\\346\\241\\243.md"',
    '--- "a/docs/\\346\\226\\207\\346\\241\\243.md"',
    '+++ "b/docs/\\346\\226\\207\\346\\241\\243.md"',
    '@@ -1,3 +1,2 @@',
    ' # Title',
    '----',
    ' End',
    'diff --git a/old-deleted.txt b/old-deleted.txt',
    'deleted file mode 100644',
    '--- a/old-deleted.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-line one',
    '-line two',
  ].join('\n');

  const rows = parseUnifiedDiffForQuote(multiDiff);
  assert.equal(rows.length, 25);

  // Check exact oldLine/newLine mapping in src/app.js hunk
  const ctx1 = rows.find(r => r.text === ' const a = 1;');
  assert.deepEqual({ file: ctx1.file, oldLine: ctx1.oldLine, newLine: ctx1.newLine, type: ctx1.type }, {
    file: 'src/app.js', oldLine: 10, newLine: 10, type: 'context',
  });
  const del1 = rows.find(r => r.text === '-const b = 2;');
  assert.deepEqual({ file: del1.file, oldLine: del1.oldLine, newLine: del1.newLine, type: del1.type }, {
    file: 'src/app.js', oldLine: 11, newLine: null, type: 'delete',
  });
  const add1 = rows.find(r => r.text === '+const b = 20;');
  assert.deepEqual({ file: add1.file, oldLine: add1.oldLine, newLine: add1.newLine, type: add1.type }, {
    file: 'src/app.js', oldLine: null, newLine: 11, type: 'add',
  });
  const add2 = rows.find(r => r.text === '+const c = 30;');
  assert.deepEqual({ file: add2.file, oldLine: add2.oldLine, newLine: add2.newLine, type: add2.type }, {
    file: 'src/app.js', oldLine: null, newLine: 12, type: 'add',
  });
  const ctx2 = rows.find(r => r.text === ' return a + b;');
  assert.deepEqual({ file: ctx2.file, oldLine: ctx2.oldLine, newLine: ctx2.newLine, type: ctx2.type }, {
    file: 'src/app.js', oldLine: 12, newLine: 13, type: 'context',
  });
  const noNl = rows.find(r => r.text.startsWith('\\ No newline'));
  assert.equal(noNl.type, 'meta');
  assert.equal(noNl.quotable, false);

  // Markdown horizontal rule deletion (`----` inside hunk) must be `delete`, NEVER `meta`, with UTF-8 decoded filename
  const mdRule = rows.find(r => r.text === '----');
  assert.equal(mdRule.file, 'docs/文档.md');
  assert.equal(mdRule.type, 'delete');
  assert.equal(mdRule.oldLine, 2);
  assert.equal(mdRule.newLine, null);

  // Deleted file keeps original path from `--- a/old-deleted.txt`
  const deletedLine2 = rows.find(r => r.text === '-line two');
  assert.equal(deletedLine2.file, 'old-deleted.txt');
  assert.equal(deletedLine2.oldLine, 2);
  assert.equal(deletedLine2.newLine, null);

  // Range quote across added lines 11-12
  const addRangeQuote = buildDiffRangeQuote(rows, add1.index, ctx2.index);
  assert.equal(addRangeQuote.kind, 'diff');
  assert.equal(addRangeQuote.file, 'src/app.js');
  assert.equal(addRangeQuote.startLine, 11);
  assert.equal(addRangeQuote.endLine, 13);
  assert.equal(addRangeQuote.summary, 'src/app.js:11-13');
  assert.match(addRangeQuote.snippet, /\+const b = 20;/);
  assert.match(addRangeQuote.snippet, /return a \+ b;/);

  // Deleted-only range falls back to oldLine numbers honestly
  const delLine1 = rows.find(r => r.text === '-line one');
  const delQuote = buildDiffRangeQuote(rows, delLine1.index, deletedLine2.index);
  assert.equal(delQuote.file, 'old-deleted.txt');
  assert.equal(delQuote.startLine, 1);
  assert.equal(delQuote.endLine, 2);
  assert.match(delQuote.summary, /old-deleted\.txt:1-2（原行）/);

  // Hunk-only diff uses defaultFile cleanly
  const hunkOnly = parseUnifiedDiffForQuote('@@ -1,2 +1,3 @@\n line1\n+added\n line2\n', 'ui-src/App.jsx');
  assert.equal(hunkOnly[2].file, 'ui-src/App.jsx');
  assert.equal(hunkOnly[2].newLine, 2);

  // Code range quoting
  const codeQuote = buildCodeRangeQuote('a\nb\nc\nd', 'src/index.js', 4, 2);
  assert.equal(codeQuote.kind, 'code');
  assert.equal(codeQuote.file, 'src/index.js');
  assert.equal(codeQuote.startLine, 2);
  assert.equal(codeQuote.endLine, 4);
  assert.equal(codeQuote.summary, 'src/index.js:2-4');
  assert.equal(codeQuote.snippet, 'b\nc\nd');

  // Exact pre-edit reconstruction for before/after preview comparison
  const beforeHtml = '<!doctype html>\n<html>\n<body>\n  <h1>旧标题</h1>\n  <p>正文</p>\n</body>\n</html>\n';
  const afterHtml = '<!doctype html>\n<html>\n<body>\n  <h1>新标题</h1>\n  <button>按钮</button>\n  <p>正文</p>\n</body>\n</html>\n';
  const htmlDiff = [
    'diff --git a/index.html b/index.html',
    '--- a/index.html',
    '+++ b/index.html',
    '@@ -3,4 +3,5 @@',
    ' <body>',
    '-  <h1>旧标题</h1>',
    '+  <h1>新标题</h1>',
    '+  <button>按钮</button>',
    '   <p>正文</p>',
    ' </body>',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff(afterHtml, htmlDiff), beforeHtml);
  // Mismatched content or new file must honestly return null
  assert.equal(reconstructBeforeTextFromDiff('<h1>completely different</h1>', htmlDiff), null);
  assert.equal(reconstructBeforeTextFromDiff(afterHtml, '--- /dev/null\n+++ b/index.html\n@@ -0,0 +1 @@\n+<h1>new</h1>'), null);

  // Preserve Batch 2.9 utility contracts
  assert.equal(fileBadgeOf('demo.html').tone, 'web');
  assert.equal(validateLocalWebPreviewUrl('http://127.0.0.1:5173').ok, true);
  assert.equal(formatFriendlyFileError('ENOENT', 'a.html').missing, true);
  assert.match(highlightCodeLines('const x = 1;', '.js')[0].html, /tok-kw/);
});

test('M4.5 integration: quotes accumulate cleanly in composer-quotes store and format into structured prompt', () => {
  clearComposerQuotes();
  const env = createFakeSameOriginIframe();
  const elQuote = extractElementQuote(env.nodes.btnEl, 'http://127.0.0.1:5173/demo');
  const codeQuote = buildCodeRangeQuote('line1\nconst a = 1;\nreturn a;', 'src/a.js', 2, 3);
  const diffRows = parseUnifiedDiffForQuote('@@ -1,2 +1,2 @@\n-old()\n+new()\n ok()', 'src/b.js');
  const diffQuote = buildDiffRangeQuote(diffRows, 2, 2);

  addComposerQuote(elQuote, { focus: true });
  addComposerQuote(codeQuote, { focus: true });
  addComposerQuote(diffQuote, { focus: true });
  addComposerQuote({ kind: 'file', file: 'src/b.js', summary: 'src/b.js' }, { focus: true });
  // Re-adding the same code line deduplicates rather than duplicating
  addComposerQuote(codeQuote, { focus: true });

  assert.equal(composerQuotesSignal.value.length, 4);
  const prompt = composePromptWithQuotes(composerQuotesSignal.value, '把这几处顺手调优');
  assert.match(prompt, /\[界面与代码引用\]/);
  assert.match(prompt, /页面元素：button\.cta-primary/);
  assert.match(prompt, /代码行：src\/a\.js:2-3/);
  assert.match(prompt, /改动行：src\/b\.js:1/);
  assert.match(prompt, /改动文件：src\/b\.js/);
  assert.match(prompt, /把这几处顺手调优$/);
  clearComposerQuotes();
});

test('M4.5 Round 1 regression: reconstructBeforeTextFromDiff pure deletion hunk, count/truncation validation & EOF newline', () => {
  // 1. Pure deletion hunk `@@ -3,1 +2,0 @@` must insert at offset `newStart` (2), NOT `newStart - 1` (1)
  const afterMidDelete = 'line1\nline2\nline4\n';
  const pureDeleteDiff = [
    'diff --git a/demo.html b/demo.html',
    '--- a/demo.html',
    '+++ b/demo.html',
    '@@ -3,1 +2,0 @@',
    '-line3',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff(afterMidDelete, pureDeleteDiff), 'line1\nline2\nline3\nline4\n');

  // 2. Pure deletion at very start of file `@@ -1,1 +0,0 @@`
  const afterHeadDelete = 'second\nthird\n';
  const headDeleteDiff = '@@ -1,1 +0,0 @@\n-first\n';
  assert.equal(reconstructBeforeTextFromDiff(afterHeadDelete, headDeleteDiff), 'first\nsecond\nthird\n');

  // 3. Deleting ALL lines of a file to empty string ""
  const fullDeleteDiff = '@@ -1,2 +0,0 @@\n-alpha\n-beta\n';
  assert.equal(reconstructBeforeTextFromDiff('', fullDeleteDiff), 'alpha\nbeta\n');
  const fullDeleteNoEofDiff = '@@ -1,2 +0,0 @@\n-alpha\n-beta\n\\ No newline at end of file\n';
  assert.equal(reconstructBeforeTextFromDiff('', fullDeleteNoEofDiff), 'alpha\nbeta');

  // 4. EOF newline transitions: old lacked `\n`, new has `\n`
  const oldNoEofDiff = [
    '@@ -1,2 +1,2 @@',
    ' first',
    '-last',
    '\\ No newline at end of file',
    '+last',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('first\nlast\n', oldNoEofDiff), 'first\nlast');

  // 5. EOF newline transitions: old had `\n`, new lacks `\n`
  const newNoEofDiff = [
    '@@ -1,2 +1,2 @@',
    ' first',
    '-last',
    '+last',
    '\\ No newline at end of file',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('first\nlast', newNoEofDiff), 'first\nlast\n');
  // Inconsistent EOF marker (diff claims new has no newline, yet currentText ends with \n) must reject
  assert.equal(reconstructBeforeTextFromDiff('first\nlast\n', newNoEofDiff), null);

  // 6. Both old and new lacked `\n` on edited/context EOF
  const bothNoEofDiff = [
    '@@ -1,2 +1,2 @@',
    '-a',
    '+A',
    ' b',
    '\\ No newline at end of file',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('A\nb', bothNoEofDiff), 'a\nb');

  // 7. Truncated diff / hunk count mismatch must return null
  const truncatedDiff = [
    '@@ -1,4 +1,4 @@',
    ' line1',
    '-old2',
    '+new2',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('line1\nnew2\nline3\nline4\n', truncatedDiff), null);
});

test('M4.5 Round 1 regression: old/new same line number coexistence via side + cross-platform baseline key', () => {
  clearComposerQuotes();
  const diff = [
    'diff --git a/src/page.jsx b/src/page.jsx',
    '--- a/src/page.jsx',
    '+++ b/src/page.jsx',
    '@@ -9,3 +9,3 @@',
    ' const before = 1;',
    '-const oldVal = 10;',
    '+const newVal = 10;',
    ' const after = 2;',
  ].join('\n');
  const rows = parseUnifiedDiffForQuote(diff);
  const oldRow = rows.find(r => r.text === '-const oldVal = 10;');
  const newRow = rows.find(r => r.text === '+const newVal = 10;');
  assert.equal(oldRow.oldLine, 10);
  assert.equal(newRow.newLine, 10);

  const oldQuote = buildDiffRangeQuote(rows, oldRow.index, oldRow.index);
  const newQuote = buildDiffRangeQuote(rows, newRow.index, newRow.index);
  const mixedQuote = buildDiffRangeQuote(rows, oldRow.index, newRow.index);
  assert.equal(oldQuote.side, 'old');
  assert.equal(newQuote.side, 'new');
  assert.equal(mixedQuote.side, 'mixed');

  addComposerQuote(oldQuote, { focus: true });
  addComposerQuote(newQuote, { focus: true });
  assert.equal(composerQuotesSignal.value.length, 2, 'old line 10 and new line 10 must coexist as distinct chips');
  const prompt = composePromptWithQuotes(composerQuotesSignal.value, '对比这两行');
  assert.match(prompt, /src\/page\.jsx:10（原行）/);
  assert.match(prompt, /改动行：src\/page\.jsx:10\n/);
  clearComposerQuotes();

  // Cross-platform baseline keys: Windows case-insensitive, Linux/POSIX case-sensitive
  assert.equal(
    normalizePreviewFileKey('D:\\Projects\\Demo', 'Index.html'),
    normalizePreviewFileKey('d:/projects/demo/', 'index.html'),
  );
  assert.notEqual(
    normalizePreviewFileKey('/home/dev/demo', 'A.html'),
    normalizePreviewFileKey('/home/dev/demo', 'a.html'),
  );
  assert.equal(normalizePreviewFileKey('/home/dev/demo', 'A.html'), '/home/dev/demo::A.html');
});

test('M4.5 Round 1 regression: same-class sibling :nth-of-type uniqueness & Path 1 iframe reload/navigation rebind', () => {
  // 1. Same-class siblings must get `:nth-of-type(n)` and resolve uniquely via querySelectorAll
  const env1 = createFakeSameOriginIframe({ url: 'http://127.0.0.1:5173/v1' });
  const ul = env1.makeEl({ tagName: 'ul', classes: ['item-list'] });
  const li1 = env1.makeEl({ tagName: 'li', classes: ['item'], text: '第一项' });
  const li2 = env1.makeEl({ tagName: 'li', classes: ['item'], text: '第二项' });
  ul.ownerDocument = env1.doc;
  li1.ownerDocument = env1.doc;
  li2.ownerDocument = env1.doc;
  env1.nodes.sectionEl.append(ul);
  ul.append(li1, li2);

  const sel2 = buildElementSelector(li2);
  assert.match(sel2, /li\.item:nth-of-type\(2\)/);
  assert.deepEqual(env1.doc.querySelectorAll(sel2), [li2], 'generated selector must match strictly 1 target element');

  // 2. Path 1 iframe reload releases old document listeners/overlay and rebinds cleanly to new document
  const env2 = createFakeSameOriginIframe({ url: 'http://127.0.0.1:5173/v2' });
  const reloadedBtn = env2.makeEl({
    tagName: 'button',
    classes: ['reloaded-cta'],
    text: '重载后按钮',
    rect: { left: 10, top: 40, width: 100, height: 32, bottom: 72, right: 110 },
  });
  reloadedBtn.ownerDocument = env2.doc;
  env2.nodes.sectionEl.append(reloadedBtn);

  const picks = [];
  const crossEvents = [];
  const detach = attachIframeElementPicker(env1.iframe, {
    pageUrl: 'http://127.0.0.1:5173/v1',
    hostWindow: env1.hostWindow,
    onPick: (quote, meta) => picks.push({ quote, meta }),
    onCrossOrigin: info => crossEvents.push(info),
  });

  assert.equal(env1.iframe.listenerCount(), 1, 'load listener must be attached on iframe');
  assert.ok(env1.doc.listenerCount() > 0);
  const oldOverlayNodes = [...env1.createdNodes];
  assert.equal(oldOverlayNodes.length, 2);

  // Simulate iframe reload to new same-origin document (env2)
  env1.iframe.contentDocument = env2.doc;
  env1.iframe.contentWindow = env2.win;
  env1.iframe.dispatch('load', {}, false);

  assert.equal(env1.doc.listenerCount(), 0, 'old doc listeners must be cleaned up on reload');
  assert.equal(env1.win.listenerCount(), 0, 'old win listeners must be cleaned up on reload');
  assert.equal(oldOverlayNodes.every(n => n.removed), true, 'old overlay nodes must be removed on reload');
  assert.ok(env2.doc.listenerCount() > 0, 'new doc must be bound after reload');

  // Pick element in the reloaded document
  env2.doc.hitTarget = reloadedBtn;
  env2.doc.dispatch('mousemove', env2.makeEvent({ clientX: 20, clientY: 50 }), true);
  env2.doc.dispatch('click', env2.makeEvent({ clientX: 20, clientY: 50 }), true);

  assert.equal(picks.length, 1);
  assert.equal(picks[0].quote.selector, 'button.reloaded-cta');
  assert.equal(env2.doc.listenerCount(), 0, 'new doc listeners must clean up after normal pick');
  assert.equal(env1.iframe.listenerCount(), 0, 'iframe load listener must clean up on dispose');
  assert.equal(env1.hostWindow.listenerCount(), 0, 'hostWindow listeners must clean up on dispose');
  assert.equal(crossEvents.length, 0);
  detach();

  // 3. Reloading into a cross-origin document degrades honestly & removes load listener
  const env3 = createFakeSameOriginIframe({ url: 'http://127.0.0.1:5173/start' });
  const navCross = [];
  attachIframeElementPicker(env3.iframe, {
    pageUrl: 'http://127.0.0.1:5173/start',
    hostWindow: env3.hostWindow,
    onCrossOrigin: info => navCross.push(info),
  });
  Object.defineProperty(env3.iframe, 'contentDocument', {
    get() { throw new Error('cross-origin after navigation'); },
    configurable: true,
  });
  env3.iframe.dispatch('load', {}, false);
  assert.equal(navCross.length, 1);
  assert.equal(navCross[0].reason, 'cross-origin');
  assert.equal(env3.doc.listenerCount(), 0);
  assert.equal(env3.iframe.listenerCount(), 0);
});

test('M4.5 static gate: RightPane preserves Batch 2.9/2.12 invariants, JSDoc balance, hygiene & CSS spacing ladder', async () => {
  const rightPaneJsx = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'components', 'RightPane.jsx'), 'utf8');
  const rightPaneCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'modules', 'right-pane.css'), 'utf8');
  const pickerJs = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'lib', 'preview-picker.js'), 'utf8');
  const utilsJs = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'lib', 'right-pane-utils.js'), 'utf8');

  // 1. Batch 2.12 strict 4-item "+" menu preserved verbatim
  const menuBlock = rightPaneJsx.match(/id="right-plus-menu"[\s\S]*?<\/div>\s*\) : null\}/)?.[0] ?? '';
  assert.ok(menuBlock.length > 0, '#right-plus-menu must exist');
  const menuPairs = [...menuBlock.matchAll(/\{\s*id:\s*'([^']+)',\s*label:\s*'([^']+)'\s*\}/g)].map(m => ({ id: m[1], label: m[2] }));
  assert.deepEqual(menuPairs, [
    { id: 'explorer', label: '文件资源管理器' },
    { id: 'diff', label: '改动审阅' },
    { id: 'snapshots', label: '恢复点' },
    { id: 'web', label: '本地网页预览' },
  ]);

  // 2. Batch 2.12 & Batch 2.9 DOM hooks remain intact
  for (const requiredHook of [
    'right-tree-chev',
    'right-tree-ico',
    'right-explorer-refresh',
    'right-explorer-open-dir',
    'right-preview-markdown',
    'right-code-viewer',
    'code-line',
    'right-missing-card',
    'right-preview-image',
    'right-web-url-input',
    'right-web-go',
    'right-web-error',
    'right-web-iframe',
    'right-expand-toggle',
  ]) {
    assert.ok(rightPaneJsx.includes(requiredHook), `RightPane.jsx must preserve ${requiredHook}`);
  }
  assert.equal(rightPaneJsx.includes('right-tree-caret'), false, 'must never reintroduce .right-tree-caret');
  assert.match(rightPaneCss, /\.right-tree-scroll\s*\{[\s\S]*?padding:\s*6px 8px 14px;/);
  assert.match(rightPaneCss, /\.main-panel\[data-terminal-open=true\] \.right-pane::after\s*\{[\s\S]*?height:\s*18px;/);
  assert.match(rightPaneCss, /\.main-panel\[data-terminal-open=true\] \.right-tree-scroll[\s\S]*?padding-bottom:\s*24px;/);

  // 3. M4.5 new interactive hooks & Round 1/2 lifecycle/key hardening hooks present
  for (const m45Hook of [
    'data-preview-viewport',
    'data-preview-pick',
    'data-compare-option',
    'data-quote-line',
    'data-diff-quote-line',
    'data-quote-diff-file',
    'addComposerQuote',
    'attachIframeElementPicker',
    'parseUnifiedDiffForQuote',
    'reconstructBeforeTextFromDiff',
    'normalizePreviewFileKey',
    'HTML_PREVIEW_EXTS',
    'MAX_PREVIEW_BASELINE_CACHE',
    'inFlightVisualArtifactsRef',
    'evictFileBaselineByKey',
    'runSilentDiskCheck',
    'createTokenizedCheckTracker',
    'runBoundedAutoPreviewProbe',
  ]) {
    assert.ok(rightPaneJsx.includes(m45Hook), `RightPane.jsx must include M4.5 hook ${m45Hook}`);
  }

  // 4. JSDoc type brace balance & zero personal/secret leaks on all modified/created files
  const quotesJs = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'store', 'composer-quotes.js'), 'utf8');
  for (const [rel, content] of [
    ['ui-src/lib/preview-picker.js', pickerJs],
    ['ui-src/lib/right-pane-utils.js', utilsJs],
    ['ui-src/components/RightPane.jsx', rightPaneJsx],
    ['ui-src/styles/modules/right-pane.css', rightPaneCss],
    ['ui-src/store/composer-quotes.js', quotesJs],
  ]) {
    assert.deepEqual(validateJsdocBlocks(rel, content), [], `${rel} JSDoc braces must balance`);
    assert.deepEqual(scanTextForLeaks(rel, content), [], `${rel} must contain zero personal/secret leaks`);
  }

  // 5. M4.5 appended CSS block strictly passes spacing ladder, token colors, font-size tokens & < 2px borders
  const m45Marker = rightPaneCss.indexOf('/* ===== M4.5：');
  assert.ok(m45Marker >= 0, 'M4.5 CSS section marker must exist');
  const m45CssSection = rightPaneCss.slice(m45Marker);
  const { violations } = lintCssContent('ui-src/styles/modules/right-pane.css', m45CssSection);
  assert.deepEqual(violations, [], `M4.5 CSS additions must have 0 violations, got: ${JSON.stringify(violations)}`);
});

test('M4.5 Round 2 regression: reconstructBeforeTextFromDiff bidirectional EOF & mid-stream no-newline rejection', () => {
  // 1. Reject further `-` or ` ` lines on old side after old `\ No newline at end of file`
  const oldContentAfterNoNl = [
    '@@ -1,3 +1,2 @@',
    '-line1',
    '\\ No newline at end of file',
    '-line2',
    ' line3',
    '+line3',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('line3\nline3\n', oldContentAfterNoNl), null);

  // 2. Reject further `+` or ` ` lines on new side after new `\ No newline at end of file`
  const newContentAfterNoNl = [
    '@@ -1,1 +1,2 @@',
    '-old',
    '+new1',
    '\\ No newline at end of file',
    '+new2',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('new1\nnew2', newContentAfterNoNl), null);

  // 3. Reject context line following `\ No newline at end of file`
  const ctxAfterNoNl = [
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    '\\ No newline at end of file',
    ' tail',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('new\ntail', ctxAfterNoNl), null);

  // 4. Reject `\ No newline at end of file` when unchanged trailing lines remain after the hunk
  const trailingAfterNoNl = [
    '@@ -1,1 +1,1 @@',
    '-a',
    '+A',
    '\\ No newline at end of file',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('A\nb', trailingAfterNoNl), null);

  // 5. Bidirectional EOF check: hunk covers currentText's EOF line, currentText lacks `\n`, yet diff omits `\ No newline`
  const missingNewNoNlDiff = [
    '@@ -1,2 +1,2 @@',
    ' first',
    '-oldLast',
    '+newLast',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff('first\nnewLast', missingNewNoNlDiff), null);
  // Same diff against a currentText WITH trailing `\n` succeeds cleanly
  assert.equal(reconstructBeforeTextFromDiff('first\nnewLast\n', missingNewNoNlDiff), 'first\noldLast\n');

  // 6. Valid multi-hunk diff where hunk 2 covers EOF (without trailing `\n`) succeeds cleanly
  const multiHunkNoEofCur = 'A\nb\nc\nd\nE';
  const multiHunkNoEofDiff = [
    '@@ -1,2 +1,2 @@',
    '-a',
    '+A',
    ' b',
    '@@ -4,2 +4,2 @@',
    ' d',
    '-e',
    '\\ No newline at end of file',
    '+E',
    '\\ No newline at end of file',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff(multiHunkNoEofCur, multiHunkNoEofDiff), 'a\nb\nc\nd\ne');

  // 7. Valid multi-hunk diff NOT touching EOF of a file without trailing `\n` preserves old no-newline state
  const multiHunkUntouchedEofCur = 'A\nb\nC\nd\ne';
  const multiHunkUntouchedEofDiff = [
    '@@ -1,1 +1,1 @@',
    '-a',
    '+A',
    '@@ -3,1 +3,1 @@',
    '-c',
    '+C',
  ].join('\n');
  assert.equal(reconstructBeforeTextFromDiff(multiHunkUntouchedEofCur, multiHunkUntouchedEofDiff), 'a\nb\nc\nd\ne');
});

test('M4.5 Round 2 regression: createTokenizedCheckTracker prevents stale request callbacks from corrupting newer pending checks', () => {
  const tracker = createTokenizedCheckTracker(3);
  const key = 'proj::index.html::rev1';

  const t1 = tracker.begin(key);
  assert.equal(typeof t1, 'number');
  // Duplicate begin while pending returns null
  assert.equal(tracker.begin(key), null);

  // Cancel t1 (e.g. effect cleanup), then immediately start t2 on the exact same key
  assert.equal(tracker.cancel(key, t1), true);
  const t2 = tracker.begin(key);
  assert.ok(t2 !== null && t2 !== t1);

  // Late rejection/resolution from cancelled t1 MUST NOT clear or complete t2
  assert.equal(tracker.cancel(key, t1), false);
  assert.equal(tracker.complete(key, t1), false);
  assert.deepEqual(tracker.get(key), { status: 'pending', token: t2 });

  // Genuine completion from t2 marks completed and prevents re-begin
  assert.equal(tracker.complete(key, t2), true);
  assert.deepEqual(tracker.get(key), { status: 'completed', token: t2 });
  assert.equal(tracker.begin(key), null);

  // LRU eviction & prefix cleanup
  tracker.begin('proj::a.html::r1');
  tracker.begin('proj::b.html::r1');
  tracker.begin('proj::c.html::r1');
  assert.equal(tracker.size(), 3);
  assert.equal(tracker.get(key), undefined, 'oldest entry evicted when exceeding LRU cap');
  assert.equal(tracker.evictPrefix('proj::b.html::'), 1);
  assert.equal(tracker.size(), 2);
});

test('M4.5 Round 2 regression: runBoundedAutoPreviewProbe retries with 1200ms/2500ms backoff, stops after 2 retries & cancels cleanly', async () => {
  assert.deepEqual([...AUTO_PREVIEW_RETRY_DELAYS_MS], [1200, 2500]);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  const makeFakeTimers = () => {
    let seq = 1;
    const active = new Map();
    const recordedDelays = [];
    return {
      recordedDelays,
      activeCount: () => active.size,
      setTimer(fn, delay) {
        const id = seq++;
        recordedDelays.push(delay);
        active.set(id, { fn, delay });
        return id;
      },
      clearTimer(id) {
        active.delete(id);
      },
      fireNext() {
        const first = active.entries().next();
        if (first.done) return false;
        const [id, entry] = first.value;
        active.delete(id);
        entry.fn();
        return true;
      },
    };
  };

  // Scenario A: initial missing, retry 1 rejects, retry 2 succeeds -> opens preview and leaves 0 timers
  {
    const timers = makeFakeTimers();
    let calls = 0;
    const ready = [];
    let released = 0;
    runBoundedAutoPreviewProbe({
      probe: async () => {
        calls += 1;
        if (calls === 1) return { missing: true };
        if (calls === 2) throw new Error('EBUSY');
        return { missing: false, text: '<h1>ready</h1>' };
      },
      onReady: res => ready.push(res),
      onRelease: () => { released += 1; },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    await flushMicrotasks();
    assert.equal(calls, 1);
    assert.equal(ready.length, 0);
    assert.equal(released, 0, 'in-flight remains held across scheduled retry');
    assert.deepEqual(timers.recordedDelays, [1200]);

    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(calls, 2);
    assert.equal(ready.length, 0);
    assert.deepEqual(timers.recordedDelays, [1200, 2500]);

    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(calls, 3);
    assert.equal(ready.length, 1);
    assert.equal(released, 1);
    assert.equal(timers.activeCount(), 0);
  }

  // Scenario B: file never appears -> stops strictly after 2 retries (3 probes total), releases cleanly
  {
    const timers = makeFakeTimers();
    let calls = 0;
    let released = 0;
    const ready = [];
    runBoundedAutoPreviewProbe({
      probe: async () => { calls += 1; return { missing: true }; },
      onReady: res => ready.push(res),
      onRelease: () => { released += 1; },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await flushMicrotasks();
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(calls, 3, '1 initial attempt + 2 bounded retries = 3 total probes');
    assert.equal(ready.length, 0);
    assert.equal(released, 1);
    assert.equal(timers.activeCount(), 0, 'must never keep polling indefinitely');
  }

  // Scenario C: cancelled while probe is in-flight ignores late resolution
  {
    const timers = makeFakeTimers();
    let resolvePending;
    const ready = [];
    let released = 0;
    const cancel = runBoundedAutoPreviewProbe({
      probe: () => new Promise(resolve => { resolvePending = resolve; }),
      onReady: res => ready.push(res),
      onRelease: () => { released += 1; },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    cancel();
    assert.equal(released, 1);
    assert.equal(timers.activeCount(), 0);
    resolvePending({ missing: false, text: '<h1>late</h1>' });
    await flushMicrotasks();
    assert.equal(ready.length, 0, 'cancelled probe must ignore late resolution');
  }

  // Scenario D: cancelled while a retry timer is pending immediately clears timer & releases in-flight
  {
    const timers = makeFakeTimers();
    let calls = 0;
    let released = 0;
    const ready = [];
    const cancel = runBoundedAutoPreviewProbe({
      probe: async () => { calls += 1; return { missing: true }; },
      onReady: res => ready.push(res),
      onRelease: () => { released += 1; },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await flushMicrotasks();
    assert.equal(calls, 1);
    assert.equal(timers.activeCount(), 1, '1200ms retry timer should be pending');
    cancel();
    assert.equal(timers.activeCount(), 0, 'cancel must clear pending retry timer immediately');
    assert.equal(released, 1);
    assert.equal(ready.length, 0);
  }
});

test('M4.5 Round 2 regression: restoreComposerQuotes preserves all newly added quotes and only fills remaining slots', () => {
  clearComposerQuotes();

  // Simulate 5 new quotes added by the user while a previous send was in flight
  const newQuotes = [];
  for (let i = 1; i <= 5; i += 1) {
    newQuotes.push(addComposerQuote({
      kind: 'code',
      file: `src/new-${i}.js`,
      startLine: i,
      endLine: i,
      summary: `src/new-${i}.js:${i}`,
    }, { focus: false }));
  }
  assert.equal(composerQuotesSignal.value.length, 5);

  // Build 10 previously sent quotes (1 duplicate of new-1 + 9 distinct old quotes)
  const sentSnapshot = [
    { ...newQuotes[0], id: 'dup-of-new-1' },
    ...Array.from({ length: 9 }, (_, idx) => ({
      id: `old-${idx + 1}`,
      kind: 'code',
      label: '代码行',
      file: `src/old-${idx + 1}.js`,
      startLine: idx + 1,
      endLine: idx + 1,
      summary: `src/old-${idx + 1}.js:${idx + 1}`,
      createdAt: Date.now() - 1000,
    })),
  ];

  // Remaining slots = 12 - 5 = 7; must keep ALL 5 new quotes + restore 7 old quotes + return 2 overflow
  const overflow = restoreComposerQuotes(sentSnapshot);
  assert.equal(composerQuotesSignal.value.length, 12);
  assert.equal(overflow.length, 2);
  assert.deepEqual(overflow.map(q => q.file), ['src/old-8.js', 'src/old-9.js']);

  const finalFiles = composerQuotesSignal.value.map(q => q.file);
  for (let i = 1; i <= 5; i += 1) {
    assert.ok(finalFiles.includes(`src/new-${i}.js`), `newly added src/new-${i}.js must NEVER be evicted`);
  }
  for (let i = 1; i <= 7; i += 1) {
    assert.ok(finalFiles.includes(`src/old-${i}.js`), `old quote ${i} should fill remaining capacity`);
  }

  // When already at MAX_QUOTES (12), restoring more quotes must evict 0 existing quotes and return all non-duplicates as overflow
  const extraOverflow = restoreComposerQuotes([
    {
      id: 'extra-1',
      kind: 'file',
      label: '改动文件',
      file: 'src/extra-1.js',
      summary: 'src/extra-1.js',
      createdAt: Date.now(),
    },
  ]);
  assert.equal(composerQuotesSignal.value.length, 12);
  assert.equal(extraOverflow.length, 1);
  assert.equal(extraOverflow[0].file, 'src/extra-1.js');
  assert.deepEqual(composerQuotesSignal.value.map(q => q.file), finalFiles);

  clearComposerQuotes();
});
