import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { transformWithOxc } from 'vite';
import { render, h } from 'preact';
import { parseHTML } from 'linkedom';
import { lintCssContent } from '../scripts/check-spacing-ladder.mjs';
import { FROZEN_ICON_IDS, FROZEN_ICONS, getFrozenIconSpec } from '../ui-src/lib/icons.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Pre-compile JSX test targets via Vite's Oxc transformer and serve synchronously to Node 24 ESM.
const compiledJsx = new Map();
for (const rel of [
  'ui-src/components/MessageList.jsx',
  'ui-src/components/FriendlyErrorBar.jsx',
  'ui-src/components/ProjectResumeHeader.jsx',
]) {
  const abs = path.join(ROOT, rel);
  const source = await fs.readFile(abs, 'utf8');
  const res = await transformWithOxc(source, abs, {
    lang: 'jsx',
    jsx: { runtime: 'automatic', importSource: 'preact' },
  });
  compiledJsx.set(pathToFileURL(abs).href, res.code);
}

registerHooks({
  load(url, context, nextLoad) {
    if (compiledJsx.has(url)) {
      return { format: 'module', shortCircuit: true, source: compiledJsx.get(url) };
    }
    return nextLoad(url, context);
  },
});

/**
 * Install an isolated LinkeDOM window/document on globalThis for Preact DOM component tests.
 * @param {import('node:test').TestContext} t
 * @returns {{ window: any, document: any, root: any }}
 */
function setupTestDom(t) {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  globalThis.Element = window.Element;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  globalThis.requestAnimationFrame = cb => { cb(Date.now()); return 1; };
  globalThis.cancelAnimationFrame = () => {};

  const root = window.document.getElementById('root');
  t.after(() => {
    render(null, root);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  return { window, document: window.document, root };
}

test('M2-B unit: computeVirtualWindow bounds rendered items (< 35) for 500 and 5,000 items with exact spacer math', async () => {
  const {
    VIRTUALIZE_THRESHOLD,
    computeVirtualWindow,
    isNearBottom,
  } = await import('../ui-src/components/MessageList.jsx');

  assert.equal(VIRTUALIZE_THRESHOLD, 60);

  // Empty & below/at threshold: non-virtualized, zero spacers
  const empty = computeVirtualWindow({ totalCount: 0, scrollTop: 0, viewportHeight: 800 });
  assert.deepEqual(empty, {
    virtualized: false,
    totalCount: 0,
    startIndex: 0,
    endIndex: 0,
    visibleCount: 0,
    topSpacerHeight: 0,
    bottomSpacerHeight: 0,
    totalHeight: 0,
  });

  const atThreshold = computeVirtualWindow({
    totalCount: 60,
    scrollTop: 500,
    viewportHeight: 800,
    estimatedRowHeight: 120,
    overscan: 6,
  });
  assert.equal(atThreshold.virtualized, false);
  assert.equal(atThreshold.startIndex, 0);
  assert.equal(atThreshold.endIndex, 60);
  assert.equal(atThreshold.visibleCount, 60);
  assert.equal(atThreshold.topSpacerHeight, 0);
  assert.equal(atThreshold.bottomSpacerHeight, 0);

  // Strictly above threshold (61 items) activates virtualization
  const above = computeVirtualWindow({
    totalCount: 61,
    scrollTop: 0,
    viewportHeight: 800,
    estimatedRowHeight: 120,
    overscan: 6,
  });
  assert.equal(above.virtualized, true);
  assert.ok(above.visibleCount < 35, `expected bounded window < 35, got ${above.visibleCount}`);

  // 500 items across top, middle, and bottom
  for (const totalCount of [500, 5_000]) {
    const rowH = 120;
    const vpH = 800;
    const totalH = totalCount * rowH;
    const positions = [0, Math.floor(totalH * 0.45), totalH - vpH, totalH + 10_000];
    for (const scrollTop of positions) {
      const t0 = performance.now();
      const win = computeVirtualWindow({
        totalCount,
        scrollTop,
        viewportHeight: vpH,
        estimatedRowHeight: rowH,
        overscan: 6,
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(win.virtualized, true);
      assert.ok(win.visibleCount > 0 && win.visibleCount < 35, `count=${totalCount} scrollTop=${scrollTop} visibleCount=${win.visibleCount}`);
      assert.equal(win.visibleCount, win.endIndex - win.startIndex);
      assert.equal(win.totalHeight, totalH);
      assert.equal(
        win.topSpacerHeight + win.visibleCount * rowH + win.bottomSpacerHeight,
        totalH,
        'spacers + visible slice must equal totalHeight exactly',
      );
      assert.ok(elapsedMs < 20, `expected fast window calc, took ${elapsedMs.toFixed(2)}ms`);
    }

    // Bottom scroll must include final item with 0 bottom spacer
    const atBottom = computeVirtualWindow({
      totalCount,
      scrollTop: totalH - vpH,
      viewportHeight: vpH,
      estimatedRowHeight: rowH,
      overscan: 6,
    });
    assert.equal(atBottom.endIndex, totalCount);
    assert.equal(atBottom.bottomSpacerHeight, 0);
    assert.equal(atBottom.topSpacerHeight, atBottom.startIndex * rowH);
  }

  // Variable measured heights (Map) across 500 items with huge command outputs
  const measured = new Map();
  let expectedTotal = 0;
  for (let i = 0; i < 500; i += 1) {
    const hVal = i % 10 === 0 ? 520 : (i % 3 === 0 ? 200 : 90);
    measured.set(i, hVal);
    expectedTotal += hVal;
  }
  const midMeasured = computeVirtualWindow({
    totalCount: 500,
    scrollTop: Math.floor(expectedTotal / 2),
    viewportHeight: 800,
    estimatedRowHeight: 120,
    overscan: 5,
    measuredHeights: measured,
  });
  assert.equal(midMeasured.virtualized, true);
  assert.equal(midMeasured.totalHeight, expectedTotal);
  assert.ok(midMeasured.visibleCount < 35, `variable-height visibleCount=${midMeasured.visibleCount}`);

  let sumTop = 0;
  for (let i = 0; i < midMeasured.startIndex; i += 1) sumTop += measured.get(i);
  let sumVis = 0;
  for (let i = midMeasured.startIndex; i < midMeasured.endIndex; i += 1) sumVis += measured.get(i);
  let sumBot = 0;
  for (let i = midMeasured.endIndex; i < 500; i += 1) sumBot += measured.get(i);
  assert.equal(midMeasured.topSpacerHeight, sumTop);
  assert.equal(midMeasured.bottomSpacerHeight, sumBot);
  assert.equal(sumTop + sumVis + sumBot, expectedTotal);

  // Sticky bottom helper semantics
  assert.equal(isNearBottom({ scrollTop: 900, scrollHeight: 1700, clientHeight: 800 }), true);
  assert.equal(isNearBottom({ scrollTop: 800, scrollHeight: 1700, clientHeight: 800 }), true);
  assert.equal(isNearBottom({ scrollTop: 500, scrollHeight: 1700, clientHeight: 800 }), false);
  assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 400, clientHeight: 800 }), true);
});

test('M2-B DOM: MessageList virtualizes 500 messages (< 35 DOM articles), tags streaming item & never fights upward scroll', async t => {
  const { document, root } = setupTestDom(t);
  const { MessageList } = await import('../ui-src/components/MessageList.jsx');

  const items = Array.from({ length: 500 }, (_, i) => ({
    id: `m-${i}`,
    turnId: `turn-${Math.floor(i / 2)}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `第 ${i + 1} 条消息内容`,
  }));

  const scrollEl = document.createElement('div');
  let mockScrollTop = 0;
  Object.defineProperty(scrollEl, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scrollEl, 'scrollHeight', { value: 60_000, configurable: true });
  Object.defineProperty(scrollEl, 'scrollTop', {
    get: () => mockScrollTop,
    set: v => { mockScrollTop = v; },
    configurable: true,
  });
  root.append(scrollEl);

  const mountHost = document.createElement('div');
  scrollEl.append(mountHost);

  const scrollRef = { current: scrollEl };
  const sectionRef = { current: null };
  const controllerRef = { current: null };
  const stickyEvents = [];

  render(
    h(MessageList, {
      items,
      renderKey: 'prof/thread-500/false',
      scrollContainerRef: scrollRef,
      sectionRef,
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );

  const section = document.getElementById('messages');
  assert.ok(section, '#messages anchor must exist');
  assert.equal(section.dataset.virtualized, 'true');
  assert.equal(section.dataset.totalCount, '500');

  const initialArticles = section.querySelectorAll('article.message');
  assert.ok(initialArticles.length > 0 && initialArticles.length < 35, `expected < 35 rendered articles, got ${initialArticles.length}`);

  const bottomSpacer = section.querySelector('.message-virtual-spacer-bottom');
  assert.ok(bottomSpacer && parseInt(bottomSpacer.style.height, 10) > 50_000, 'bottom spacer should hold unrendered tail height');

  // Scroll to bottom via imperative controller -> renders tail including item #500
  controllerRef.current.scrollToBottom();
  assert.equal(section.dataset.windowEnd, '500');
  const tailArticles = [...section.querySelectorAll('article.message')];
  assert.ok(tailArticles.length > 0 && tailArticles.length < 35);
  assert.equal(tailArticles.at(-1).dataset.id, 'm-499');
  assert.equal(mockScrollTop, 60_000);

  // User scrolls up to read history -> pushing a new streaming item must NOT force scrollTop back to bottom!
  mockScrollTop = 24_000;
  scrollEl.dispatchEvent(new globalThis.Event('scroll'));
  assert.equal(stickyEvents.at(-1), true, 'scrolling up must signal showJumpLatest=true');

  const nextItems = [
    ...items,
    { id: 'm-500', turnId: 'turn-250', role: 'assistant', text: '新流式回复', status: 'inProgress' },
  ];
  render(
    h(MessageList, {
      items: nextItems,
      activeTurnId: 'turn-250',
      streamingItemId: JSON.stringify(['turn-250', 'm-500']),
      renderKey: 'prof/thread-500/false',
      scrollContainerRef: scrollRef,
      sectionRef,
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  assert.equal(mockScrollTop, 24_000, 'incoming message while user scrolled up must NEVER fight user scroll position');

  // Small list (below 60) renders without virtualization and tags streaming item
  const smallItems = [
    { id: 's1', turnId: 't1', role: 'user', text: 'hello' },
    { id: 's2', turnId: 't1', role: 'assistant', text: 'streaming answer', status: 'inProgress' },
  ];
  render(
    h(MessageList, {
      items: smallItems,
      activeTurnId: 't1',
      streamingItemId: JSON.stringify(['t1', 's2']),
      renderKey: 'prof/thread-small/false',
      scrollContainerRef: scrollRef,
      sectionRef,
      controllerRef,
    }),
    mountHost,
  );
  assert.equal(section.dataset.virtualized, 'false');
  assert.equal(section.querySelectorAll('article.message').length, 2);
  assert.equal(section.querySelector('article[data-id="s2"]').dataset.streaming, 'true');
});

test('M2-B DOM: FriendlyErrorBar and ProjectResumeHeader render minimal calm UI with zero noise when empty', async t => {
  const { document, root } = setupTestDom(t);
  const { FriendlyErrorBar } = await import('../ui-src/components/FriendlyErrorBar.jsx');
  const { ProjectResumeHeader, normalizeProjectResumeSummary } = await import('../ui-src/components/ProjectResumeHeader.jsx');

  // 1. FriendlyErrorBar: empty renders nothing
  render(h(FriendlyErrorBar, { message: '' }), root);
  assert.equal(root.innerHTML, '');

  // Without snapshot: shows retry + dismiss, hides rollback
  let retried = 0;
  let rolledBack = 0;
  let dismissed = 0;
  render(
    h(FriendlyErrorBar, {
      message: '中转站连接超时，未改动任何文件',
      hasSnapshot: false,
      onRetry: () => { retried += 1; },
      onRollback: () => { rolledBack += 1; },
      onDismiss: () => { dismissed += 1; },
    }),
    root,
  );
  assert.match(document.getElementById('friendly-error-bar').textContent, /中转站连接超时，未改动任何文件/);
  assert.ok(root.querySelector('[data-error-action="retry"]'));
  assert.equal(root.querySelector('[data-error-action="rollback"]'), null, 'rollback must be hidden when no snapshot exists');
  assert.ok(root.querySelector('[data-error-action="dismiss"]'));

  // With snapshot: shows rollback and invokes all callbacks
  render(
    h(FriendlyErrorBar, {
      message: '执行中断，已保留恢复点',
      hasSnapshot: true,
      onRetry: () => { retried += 1; },
      onRollback: () => { rolledBack += 1; },
      onDismiss: () => { dismissed += 1; },
    }),
    root,
  );
  root.querySelector('[data-error-action="retry"]').click();
  root.querySelector('[data-error-action="rollback"]').click();
  root.querySelector('[data-error-action="dismiss"]').click();
  assert.deepEqual([retried, rolledBack, dismissed], [1, 1, 1]);

  // 2. ProjectResumeHeader: empty renders nothing; supports both direct & wrapped store shapes
  assert.equal(normalizeProjectResumeSummary(null), null);
  assert.equal(normalizeProjectResumeSummary({ branch: '  ', latestCommit: '' }), null);
  const wrappedNorm = normalizeProjectResumeSummary({
    projectId: 'p1',
    loading: false,
    summary: {
      branch: 'v3-foundation',
      latestCommit: { hash: 'a1b2c3d', subject: 'feat(m2): store split', relativeTime: '2 分钟前' },
      nextStep: '接入虚拟消息列表',
    },
    error: '',
  });
  assert.equal(wrappedNorm?.branch, 'v3-foundation');
  assert.match(wrappedNorm?.commit ?? '', /a1b2c3d feat\(m2\): store split/);
  assert.equal(wrappedNorm?.nextStep, '接入虚拟消息列表');
  render(h(ProjectResumeHeader, { summary: {} }), root);
  assert.equal(root.innerHTML, '');

  let resumeDismissed = 0;
  render(
    h(ProjectResumeHeader, {
      summary: {
        branch: 'v3-foundation',
        latestCommit: 'feat(m1): sqlite store + snapshot',
        nextStep: '接入虚拟消息列表与模块化样式',
        nextSteps: ['接入虚拟消息列表与模块化样式', '完成多轨道验收'],
      },
      onDismiss: () => { resumeDismissed += 1; },
    }),
    root,
  );
  const header = document.getElementById('project-resume-header');
  assert.ok(header);
  assert.equal(header.dataset.expanded, 'false');
  assert.match(header.textContent, /v3-foundation/);
  assert.match(header.textContent, /feat\(m1\): sqlite store \+ snapshot/);
  assert.match(header.textContent, /接入虚拟消息列表与模块化样式/);

  // Expand collapsible strip -> reveals detail rows
  header.querySelector('.project-resume-toggle').click();
  await Promise.resolve();
  assert.equal(document.getElementById('project-resume-header').dataset.expanded, 'true');
  assert.match(document.getElementById('project-resume-header').textContent, /完成多轨道验收/);

  // Dismiss strip -> renders nothing & calls onDismiss
  document.getElementById('project-resume-header').querySelector('[data-resume-action="dismiss"]').click();
  await Promise.resolve();
  assert.equal(resumeDismissed, 1);
  assert.equal(document.getElementById('project-resume-header'), null);
});

test('M2-B CSS: components.css is slimmed, all 8 modular CSS files exist in cascade order, and v3-additions.css has 0 lint violations', async () => {
  const indexCss = await fs.readFile(path.join(ROOT, 'ui-src/styles/index.css'), 'utf8');
  const componentsCss = await fs.readFile(path.join(ROOT, 'ui-src/styles/components.css'), 'utf8');

  // components.css must no longer be a 5,000+ line monolith
  const componentsLineCount = componentsCss.trim().split(/\r?\n/).length;
  assert.ok(componentsLineCount < 40, `components.css should be a slim manifest (< 40 lines), got ${componentsLineCount}`);

  const expectedModules = [
    'dialogs.css',
    'sidebar.css',
    'chat.css',
    'composer.css',
    'right-pane.css',
    'settings.css',
    'extensions.css',
    'v3-additions.css',
  ];

  // All 8 modules exist, are non-empty, and are imported in order after tokens.css & layout.css in index.css
  const tokensPos = indexCss.indexOf("@import './tokens.css';");
  const layoutPos = indexCss.indexOf("@import './layout.css';");
  assert.ok(tokensPos >= 0 && layoutPos > tokensPos);
  assert.equal(indexCss.includes("@import './components.css';"), false, 'index.css must not double-import components.css');

  let prevPos = layoutPos;
  let totalModuleLines = 0;
  for (const modName of expectedModules) {
    const abs = path.join(ROOT, 'ui-src/styles/modules', modName);
    const css = await fs.readFile(abs, 'utf8');
    assert.ok(css.trim().length > 100, `modules/${modName} must contain real CSS rules`);
    totalModuleLines += css.split(/\r?\n/).length;

    const importPos = indexCss.indexOf(`@import './modules/${modName}';`);
    assert.ok(importPos > prevPos, `index.css must import ./modules/${modName} in cascade order`);
    prevPos = importPos;
  }
  assert.ok(totalModuleLines >= 5500, `split modules should preserve all original rules, got ${totalModuleLines} lines`);

  // New V3 styles must pass strict spacing/color/font/border lint with ZERO violations
  const v3Css = await fs.readFile(path.join(ROOT, 'ui-src/styles/modules/v3-additions.css'), 'utf8');
  const { violations } = lintCssContent('ui-src/styles/modules/v3-additions.css', v3Css);
  assert.deepEqual(violations, [], `v3-additions.css must have 0 style lint violations: ${JSON.stringify(violations)}`);
});

test('M2-B Guard: frozen visual assets (icons.js, layout.css) are untouched and tokens.css palette/tokens stay immutable without proprietary-commercial-font font', async () => {
  // Verify frozen icons contract
  assert.deepEqual([...FROZEN_ICON_IDS], [
    'home', 'bot', 'memory', 'plugins', 'settings', 'sidebar',
    'search', 'menu', 'terminal', 'rightpane', 'git', 'dots',
  ]);
  assert.equal(Object.keys(FROZEN_ICONS).length, 12);
  assert.equal(getFrozenIconSpec('home')?.recipe, 'E');
  assert.equal(getFrozenIconSpec('settings')?.recipe, 'C-柔角');

  // Verify git working tree has zero diff on strictly frozen icons.js & layout.css (when inside a git checkout)
  const { existsSync } = await import('node:fs');
  const strictlyFrozenFiles = [
    'ui-src/lib/icons.js',
    'ui-src/styles/layout.css',
  ];
  if (existsSync(path.join(ROOT, '.git'))) {
    const diff = execFileSync('git', ['diff', '--name-only', '--', ...strictlyFrozenFiles], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    assert.equal(diff, '', `frozen visual files must remain 100% untouched, modified: ${diff}`);
  }

  // Verify tokens.css forbids commercial proprietary-commercial-font font and locks the exact palette/typography/spacing/Mica token body byte-for-byte.
  const { createHash } = await import('node:crypto');
  const tokensRaw = (await fs.readFile(path.join(ROOT, 'ui-src/styles/tokens.css'), 'utf8')).replace(/\r\n/g, '\n');
  assert.doesNotMatch(tokensRaw, new RegExp(['Harmony', 'OS'].join(''), 'i'), 'tokens.css must not reference commercial proprietary-commercial-font font');
  assert.doesNotMatch(tokensRaw, /@font-face/i, 'tokens.css must not bundle proprietary @font-face declarations');
  assert.match(tokensRaw, /font-family:\s*"Segoe UI Variable Text",\s*"Segoe UI",\s*"Microsoft YaHei UI",\s*sans-serif;/);
  assert.match(tokensRaw, /--code-font:\s*Consolas,\s*"Cascadia Code",\s*monospace;/);
  const tokensSha256 = createHash('sha256').update(tokensRaw).digest('hex');
  assert.equal(
    tokensSha256,
    'e7f03955b074f72f4170d716bd5e02a5f418d264ae372fe244a79d785e85b2a6',
    'tokens.css palette, typography ladder, spacing, and Mica tokens must remain byte-for-byte immutable',
  );
});

test('M2-B Clean Bundle: all 11 legacy ui/*.mjs modules are migrated under ui-src/lib/legacy-modules/*.js with exact export parity', async () => {
  const legacyNames = [
    'appearance',
    'conversation-find',
    'draft-persistence',
    'extensions',
    'keymap',
    'markdown',
    'messages',
    'preference-command',
    'quick-connect',
    'relay-models',
    'workflow',
  ];

  for (const name of legacyNames) {
    const legacyPath = path.join(ROOT, 'ui', `${name}.mjs`);
    const migratedPath = path.join(ROOT, 'ui-src/lib/legacy-modules', `${name}.js`);
    const migratedSrc = await fs.readFile(migratedPath, 'utf8');

    // No external @ui/ alias or sibling .mjs import shims inside migrated modules
    assert.doesNotMatch(migratedSrc, /from\s+['"]@ui\//, `${name}.js must not depend on @ui/ alias`);
    assert.doesNotMatch(migratedSrc, /from\s+['"]\.\/[a-z-]+\.mjs['"]/, `${name}.js must use clean .js relative imports`);

    // Valid Node ESM syntax
    const syntax = spawnSync(process.execPath, ['--check', migratedPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name}.js syntax error: ${syntax.stderr}`);

    // Exact export symbol parity with legacy ui/*.mjs
    const legacyMod = await import(pathToFileURL(legacyPath).href);
    const migratedMod = await import(pathToFileURL(migratedPath).href);
    assert.deepEqual(
      Object.keys(migratedMod).sort(),
      Object.keys(legacyMod).sort(),
      `${name}.js exports must match ui/${name}.mjs`,
    );
  }

  // ConversationPage integrates all 3 V3 components and preserves key DOM anchors & terminology
  const convSrc = await fs.readFile(path.join(ROOT, 'ui-src/pages/ConversationPage.jsx'), 'utf8');
  assert.match(convSrc, /import\s+\{\s*MessageList\s*\}\s+from\s+'\.\.\/components\/MessageList\.jsx'/);
  assert.match(convSrc, /import\s+\{\s*FriendlyErrorBar\s*\}\s+from\s+'\.\.\/components\/FriendlyErrorBar\.jsx'/);
  assert.match(convSrc, /import\s+\{\s*ProjectResumeHeader\s*\}\s+from\s+'\.\.\/components\/ProjectResumeHeader\.jsx'/);
  assert.doesNotMatch(convSrc, /from\s+['"]@ui\//, 'ConversationPage should import bundled legacy-modules directly');
  const visibleConv = convSrc.split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\{\/\*)/.test(line)).join('\n');
  assert.doesNotMatch(visibleConv, /新对话|置顶对话|创建对话分叉|归档对话|聊天记录/);
});

test('M2 P1-6 regression: messageKey-indexed height cache survives head trimming and scrollToItemKey jumps to unmounted items', async t => {
  const { document, root } = setupTestDom(t);
  const {
    MessageList,
    computeVirtualWindow,
    createKeyedHeightLookup,
  } = await import('../ui-src/components/MessageList.jsx');
  const { messageKey } = await import('../ui-src/lib/legacy-modules/messages.js');

  const fullItems = Array.from({ length: 500 }, (_, i) => ({
    id: `msg-${i}`,
    turnId: `turn-${Math.floor(i / 2)}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `消息 #${i}`,
  }));

  // Cache distinct heights by stable messageKey (not numeric index)
  const measuredByKey = new Map();
  for (let i = 0; i < fullItems.length; i += 1) {
    measuredByKey.set(messageKey(fullItems[i]), i % 5 === 0 ? 420 : 100);
  }

  // Drop first 50 items (ring-buffer head trim): former index 50 is now index 0!
  const trimmedItems = fullItems.slice(50);
  const lookup = createKeyedHeightLookup(trimmedItems, measuredByKey);
  assert.equal(typeof lookup, 'function');
  assert.equal(lookup(0), measuredByKey.get(messageKey(fullItems[50])));
  assert.equal(lookup(1), measuredByKey.get(messageKey(fullItems[51])));
  assert.equal(lookup(5), measuredByKey.get(messageKey(fullItems[55])));

  const win = computeVirtualWindow({
    totalCount: trimmedItems.length,
    scrollTop: 5_000,
    viewportHeight: 800,
    estimatedRowHeight: 120,
    overscan: 4,
    measuredHeights: lookup,
  });
  let expectedTop = 0;
  for (let i = 0; i < win.startIndex; i += 1) expectedTop += lookup(i);
  assert.equal(win.topSpacerHeight, expectedTop, 'keyed height lookup must compute exact top spacer after head trim');

  // Verify scrollToItemKey mounts and scrolls to an item far outside the initial virtual window
  const scrollEl = document.createElement('div');
  let mockScrollTop = 0;
  Object.defineProperty(scrollEl, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scrollEl, 'scrollHeight', { value: 60_000, configurable: true });
  Object.defineProperty(scrollEl, 'scrollTop', {
    get: () => mockScrollTop,
    set: v => { mockScrollTop = Math.max(0, Math.min(59_200, v)); },
    configurable: true,
  });
  root.append(scrollEl);
  const mountHost = document.createElement('div');
  scrollEl.append(mountHost);

  const controllerRef = { current: null };
  render(
    h(MessageList, {
      items: fullItems,
      renderKey: 'p/thread-jump/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
    }),
    mountHost,
  );

  const targetKey = messageKey(fullItems[320]);
  assert.equal(document.querySelector(`article[data-id="msg-320"]`), null, 'item 320 starts outside top virtual window');
  const jumped = controllerRef.current.scrollToItemKey(targetKey);
  assert.equal(jumped, true);
  assert.ok(document.querySelector(`article[data-id="msg-320"]`), 'scrollToItemKey must slice & mount target outside window');
  assert.ok(mockScrollTop > 30_000, `scrollTop should jump near item 320, got ${mockScrollTop}`);
});

test('M2 P1-6 & P2-4 regression: async programmatic scroll never breaks sticky-bottom, and thread switch / unmount cancels sticky rAF', async t => {
  const { document, root } = setupTestDom(t);

  // Install controllable deferred rAF queue to faithfully test async browser scroll & rAF cancellation
  let nextRafId = 1;
  const rafQueue = new Map();
  const cancelledIds = [];
  globalThis.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    cancelledIds.push(id);
    rafQueue.delete(id);
  };
  const flushRafs = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(Date.now());
  };

  const { MessageList } = await import('../ui-src/components/MessageList.jsx');

  const itemsA = Array.from({ length: 120 }, (_, i) => ({
    id: `a-${i}`,
    turnId: `ta-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Thread A msg ${i}`,
  }));

  const scrollEl = document.createElement('div');
  let mockScrollTop = 0;
  let mockScrollHeight = 14_400;
  Object.defineProperty(scrollEl, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scrollEl, 'scrollHeight', {
    get: () => mockScrollHeight,
    configurable: true,
  });
  Object.defineProperty(scrollEl, 'scrollTop', {
    get: () => mockScrollTop,
    // Simulate real browser clamping scrollTop to scrollHeight - clientHeight
    set: v => { mockScrollTop = Math.max(0, Math.min(mockScrollHeight - 800, v)); },
    configurable: true,
  });
  root.append(scrollEl);
  const mountHost = document.createElement('div');
  scrollEl.append(mountHost);

  const controllerRef = { current: null };
  const stickyEvents = [];

  render(
    h(MessageList, {
      items: itemsA,
      renderKey: 'p/thread-A/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  flushRafs();

  // 1. Scroll to bottom (clamped to 13_600) and fire an ASYNC scroll event BEFORE reset rAF flushes
  stickyEvents.length = 0;
  controllerRef.current.scrollToBottom();
  assert.equal(mockScrollTop, 13_600);
  // Browser delivers async scroll event matching clamped programmatic scrollTop
  scrollEl.dispatchEvent(new globalThis.Event('scroll'));
  assert.equal(stickyEvents.includes(true), false, 'async programmatic scroll must NOT emit showJumpLatest=true');
  flushRafs();

  // 2. Push new message in Thread A -> sticky rAF gets queued; immediately verify it would follow bottom
  mockScrollHeight = 14_600;
  const itemsA2 = [...itemsA, { id: 'a-120', turnId: 'ta-120', role: 'assistant', text: 'new reply' }];
  render(
    h(MessageList, {
      items: itemsA2,
      renderKey: 'p/thread-A/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  assert.ok(rafQueue.size > 0, 'sticky-bottom scroll should be scheduled via rAF');
  flushRafs();
  assert.equal(mockScrollTop, 13_800, 'sticky-bottom must stay active after async programmatic scroll event');

  // 3. Queue another sticky rAF in Thread A, then switch immediately to Thread B before rAF fires!
  mockScrollHeight = 14_800;
  const itemsA3 = [...itemsA2, { id: 'a-121', turnId: 'ta-121', role: 'assistant', text: 'burst reply' }];
  render(
    h(MessageList, {
      items: itemsA3,
      renderKey: 'p/thread-A/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  const pendingBeforeSwitch = [...rafQueue.keys()];
  assert.ok(pendingBeforeSwitch.length > 0, 'expected pending sticky rAF before switching threads');

  // Switch to Thread B with restored mid-thread scroll position (restoring: true)
  const itemsB = Array.from({ length: 80 }, (_, i) => ({
    id: `b-${i}`,
    turnId: `tb-${i}`,
    role: 'assistant',
    text: `Thread B msg ${i}`,
  }));
  mockScrollHeight = 9_600;
  mockScrollTop = 240;
  controllerRef.current.renderNow({
    items: itemsB,
    renderKey: 'p/thread-B/false',
    restoring: true,
  });

  // Old Thread A sticky rAF must be cancelled immediately upon renderKey change!
  assert.ok(
    pendingBeforeSwitch.some(id => cancelledIds.includes(id)),
    'switching renderKey must cancel pending sticky-bottom rAF',
  );
  flushRafs();
  assert.equal(mockScrollTop, 240, 'cancelled Thread A sticky rAF must NEVER yank Thread B to bottom');

  // 4. Unmounting MessageList cancels any pending rAFs cleanly
  mockScrollHeight = 9_800;
  mockScrollTop = 9_000;
  controllerRef.current.scrollToBottom();
  const pendingBeforeUnmount = [...rafQueue.keys()];
  render(null, mountHost);
  for (const id of pendingBeforeUnmount) {
    assert.ok(cancelledIds.includes(id), `unmount must cancel pending rAF ${id}`);
  }
});

test('M2 P1-4 & P2-4 static contract: explicit app-store imports, no ?? resurrection, single spacer owner & zero scroll re-renders', async () => {
  const convSrc = await fs.readFile(path.join(ROOT, 'ui-src/pages/ConversationPage.jsx'), 'utf8');
  const listSrc = await fs.readFile(path.join(ROOT, 'ui-src/components/MessageList.jsx'), 'utf8');

  // Explicit contract imports from app-store.js (zero dynamic string-based lookups)
  for (const symbol of [
    'retryRecoveryTurn',
    'dismissRecoveryNotice',
    'loadProjectResumeSummary',
    'dismissProjectResumeSummary',
    'recoveryNoticeSignal',
    'projectResumeSummarySignal',
    'activeTurnSignal',
    'activeItemsSignal',
  ]) {
    assert.match(
      convSrc,
      new RegExp(`import\\s*\\{[\\s\\S]*?\\b${symbol}\\b[\\s\\S]*?\\}\\s*from\\s*['"]\\.\\.\\/store\\/app-store\\.js['"]`),
      `ConversationPage.jsx must explicitly import ${symbol} from ../store/app-store.js`,
    );
  }
  assert.doesNotMatch(convSrc, /callOptionalStoreFn|readOptionalSignal|import\s+\*\s+as\s+appStore/);

  // No `??` fallback resurrecting dismissed null recoveryNoticeSignal
  assert.doesNotMatch(convSrc, /recoveryNoticeSignal(?:\.value)?\s*\?\?\s*state\?\.recoveryNotice/);
  assert.match(convSrc, /signalNotice !== undefined\s*\?\s*signalNotice\s*:\s*\(hostNotice \?\? null\)/);

  // R2 P1-1: draft fallback guards + retryRecoveryTurn({ threadId }) without truncated preview text + strict success check
  assert.match(convSrc, /notice\.canDirectRetry === false/);
  assert.match(convSrc, /notice\.draftFallback/);
  assert.match(convSrc, /notice\.hasAttachments/);
  assert.match(convSrc, /notice\.promptTruncated/);
  assert.match(convSrc, /await retryRecoveryTurn\(\{\s*threadId:\s*targetThread\s*\}\)/);
  assert.match(convSrc, /outcome\.fallbackToDraft !== true/);
  assert.match(convSrc, /outcome\.threadId \|\| outcome\.turnId \|\| outcome\.activeThread/);
  const retryBlock = convSrc.slice(
    convSrc.indexOf('const handleRecoveryRetry ='),
    convSrc.indexOf('const handleRecoveryRollback ='),
  );
  assert.doesNotMatch(retryBlock, /dismissRecoveryNotice\(/, 'handleRecoveryRetry must not redundantly call dismissRecoveryNotice');
  assert.match(convSrc, /if \(succeeded && sameThread && !ui\.composingNew\)/);
  assert.match(convSrc, /await openProjectSnapshots\(\)/);
  assert.match(convSrc, /hooks\.scrollToMessageKey\s*=/);

  // R2 P1-2: skip loadProjectResumeSummary when current project summary is dismissed
  assert.match(convSrc, /curResume\.dismissed === true/);
  assert.match(convSrc, /dismissedResumeProjectIdRef\.current === currentProjectId/);

  // MessageList P1-6 & P2-4 structural invariants
  assert.match(listSrc, /useImperativeHandle\(/);
  assert.doesNotMatch(listSrc, /useState\(/, 'MessageList must not trigger React/Preact state re-renders on scroll');
  assert.doesNotMatch(
    listSrc,
    /class="message-virtual-spacer[^"]*"[^>]*style=/,
    'spacer height must have single imperative owner applySpacerDom without JSX inline style overwrites',
  );
  assert.match(listSrc, /expectedProgrammaticScrollTopRef/);
  assert.match(listSrc, /stickyScrollRafRef/);
});

test('R2 P1-5 regression: scrollToItemKey applies offset programmatically & keyChanged defaults stickyBottom without stale scroll', async t => {
  const { document, root } = setupTestDom(t);
  let nextRafId = 1;
  const rafQueue = new Map();
  globalThis.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = id => { rafQueue.delete(id); };
  const flushRafs = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(Date.now());
  };

  const { MessageList } = await import('../ui-src/components/MessageList.jsx');
  const { messageKey } = await import('../ui-src/lib/legacy-modules/messages.js');

  const scrollEl = document.createElement('div');
  let mockScrollTop = 200;
  let mockScrollHeight = 14_400;
  Object.defineProperty(scrollEl, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scrollEl, 'scrollHeight', { get: () => mockScrollHeight, configurable: true });
  Object.defineProperty(scrollEl, 'scrollTop', {
    get: () => mockScrollTop,
    set: v => { mockScrollTop = Math.max(0, Math.min(mockScrollHeight - 800, v)); },
    configurable: true,
  });
  scrollEl.getBoundingClientRect = () => ({ top: 60, bottom: 860, height: 800, left: 0, right: 800, width: 800 });
  root.append(scrollEl);
  const mountHost = document.createElement('div');
  scrollEl.append(mountHost);

  const itemsA = Array.from({ length: 120 }, (_, i) => ({
    id: `old-${i}`,
    turnId: `told-${i}`,
    role: 'assistant',
    text: `Old thread ${i}`,
  }));
  const controllerRef = { current: null };
  const stickyEvents = [];

  // Mount Thread A already scrolled far up (scrollTop=200 of 14_400)
  render(
    h(MessageList, {
      items: itemsA,
      renderKey: 'p/thread-old/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  flushRafs();
  assert.equal(mockScrollTop, 200);

  // Switch to Thread B (not restoring): keyChanged must reset stickyBottom=true instead of reading
  // Thread A's stale scrollTop=200, so Thread B sticks smoothly to bottom!
  const itemsB = Array.from({ length: 10 }, (_, i) => ({
    id: `new-${i}`,
    turnId: `tnew-${i}`,
    role: 'assistant',
    text: `New thread ${i}`,
  }));
  mockScrollHeight = 2_400;
  render(
    h(MessageList, {
      items: itemsB,
      renderKey: 'p/thread-new/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  flushRafs();
  assert.equal(mockScrollTop, 1_600, 'switching renderKey must default stickyBottom=true and follow new thread bottom');

  // Now call scrollToItemKey with explicit offset=48 on a mounted article whose rect top is 260
  const targetArticle = document.querySelector('article[data-id="new-3"]');
  assert.ok(targetArticle);
  targetArticle.getBoundingClientRect = () => ({ top: 260, bottom: 360, height: 100, left: 0, right: 800, width: 800 });
  mockScrollTop = 500;
  stickyEvents.length = 0;

  const ok = controllerRef.current.scrollToItemKey(messageKey(itemsB[3]), { offset: 48 });
  assert.equal(ok, true);
  // Expected adjustment: 500 + (260 - 60 - 48) = 652
  assert.equal(mockScrollTop, 652, 'scrollToItemKey must apply targetTop - scrollTop - offset correction');

  // Async scroll event matching programmatic target 652 must NOT be misclassified as manual scroll
  scrollEl.dispatchEvent(new globalThis.Event('scroll'));
  assert.equal(stickyEvents.length, 0, 'offset correction via applyProgrammaticScroll must not trigger manual scroll callback');
  flushRafs();

  // After scrollToItemKey, stickyBottom is false so a newly arriving message does NOT yank scroll back to bottom
  mockScrollHeight = 2_600;
  render(
    h(MessageList, {
      items: [...itemsB, { id: 'new-10', turnId: 'tnew-10', role: 'assistant', text: 'incoming' }],
      renderKey: 'p/thread-new/false',
      scrollContainerRef: { current: scrollEl },
      controllerRef,
      onStickyChange: v => stickyEvents.push(v),
    }),
    mountHost,
  );
  flushRafs();
  assert.equal(mockScrollTop, 652, 'scrollToItemKey must keep stickyBottom=false so restored reading position holds');
});
