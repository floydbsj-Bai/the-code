import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { transformWithOxc } from 'vite';
import { render, h } from 'preact';
import { parseHTML } from 'linkedom';
import { lintCssContent } from '../scripts/check-spacing-ladder.mjs';
import {
  SETTINGS_TAB_IDS,
  filterSettingsSearch,
} from '../ui-src/lib/settings-catalog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_MODULES_DIR = path.join(ROOT, 'ui-src', 'lib', 'legacy-modules');

const JSX_FILES = [
  'ui-src/components/Icons.jsx',
  'ui-src/components/ProjectIcon.jsx',
  'ui-src/components/CustomSelect.jsx',
  'ui-src/components/Switch.jsx',
  'ui-src/components/SettingsIcons.jsx',
  'ui-src/components/MessageList.jsx',
  'ui-src/components/FriendlyErrorBar.jsx',
  'ui-src/components/ProjectResumeHeader.jsx',
  'ui-src/components/Composer.jsx',
  'ui-src/components/CommandDialog.jsx',
  'ui-src/components/Titlebar.jsx',
  'ui-src/components/OnboardingGuide.jsx',
  'ui-src/pages/ConversationPage.jsx',
  'ui-src/pages/SettingsPage.jsx',
];

const compiledJsx = new Map();
for (const rel of JSX_FILES) {
  const abs = path.join(ROOT, rel);
  const source = await fs.readFile(abs, 'utf8');
  const res = await transformWithOxc(source, abs, {
    lang: 'jsx',
    jsx: { runtime: 'automatic', importSource: 'preact' },
  });
  compiledJsx.set(pathToFileURL(abs).href, res.code);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const aliasMatch = /^@ui\/([a-z0-9-]+\.mjs)$/.exec(specifier);
    if (aliasMatch) {
      const target = path.join(LEGACY_MODULES_DIR, aliasMatch[1].replace(/\.mjs$/, '.js'));
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (compiledJsx.has(url)) {
      return { format: 'module', shortCircuit: true, source: compiledJsx.get(url) };
    }
    return nextLoad(url, context);
  },
});

const { chooseChecksumsFile } = await import('../ui-src/store/bridge.js');
const appStore = await import('../ui-src/store/app-store.js');
const composerMod = await import('../ui-src/components/Composer.jsx');
const commandDialogMod = await import('../ui-src/components/CommandDialog.jsx');
const conversationPageMod = await import('../ui-src/pages/ConversationPage.jsx');
const settingsPageMod = await import('../ui-src/pages/SettingsPage.jsx');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function setupTestDom(t) {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const storage = createMemoryStorage();
  window.localStorage = storage;
  window.HTMLElement.prototype.getClientRects = () => [{ top: 0, left: 0, width: 100, height: 24, bottom: 24, right: 100 }];
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.HTMLElement.prototype.showModal = function showModal() { this.open = true; this.setAttribute('open', ''); };
  window.HTMLElement.prototype.close = function close() {
    this.open = false;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
  };

  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  globalThis.Element = window.Element;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.KeyboardEvent = window.KeyboardEvent;
  globalThis.localStorage = storage;
  globalThis.requestAnimationFrame = cb => { cb(Date.now()); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.getComputedStyle = () => ({ maxHeight: '216px', getPropertyValue: () => '' });

  const root = window.document.getElementById('root');
  t.after(async () => {
    render(null, root);
    await new Promise(resolve => setTimeout(resolve, 40));
    appStore.setBridge(null);
    appStore.componentsStateSignal.value = null;
    appStore.providersSummarySignal.value = null;
    appStore.pluginRuntimeSignal.value = null;
    appStore.commandDialogSignal.value = { open: false, version: 0 };
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  return { window, document: window.document, root, storage };
}

function waitMs(ms = 30) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function listFilesRecursive(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await listFilesRecursive(full));
    } else if (entry.isFile() && /\.(js|jsx|mjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

// =========================================================================
// 1. Static Redlines: 0 renderTickSignal, 0 <select>/<option>, frozen files
// =========================================================================
test('W4 static gate: zero renderTickSignal in ui-src/components and ui-src/pages', async () => {
  const dirs = [
    path.join(ROOT, 'ui-src', 'components'),
    path.join(ROOT, 'ui-src', 'pages'),
  ];
  const hits = [];
  for (const dir of dirs) {
    for (const file of await listFilesRecursive(dir)) {
      const content = await fs.readFile(file, 'utf8');
      if (content.includes('renderTickSignal')) {
        hits.push(path.relative(ROOT, file));
      }
    }
  }
  assert.deepEqual(hits, [], `Unexpected renderTickSignal references: ${hits.join(', ')}`);
});

test('W4 static gate: zero native <select> or <option> tags in Phase 2 UI files', async () => {
  const files = [
    'ui-src/pages/SettingsPage.jsx',
    'ui-src/pages/ConversationPage.jsx',
    'ui-src/components/Composer.jsx',
    'ui-src/components/CommandDialog.jsx',
    'ui-src/components/Titlebar.jsx',
  ];
  for (const rel of files) {
    const src = await fs.readFile(path.join(ROOT, rel), 'utf8');
    assert.equal(/<\s*select\b/i.test(src), false, `Native <select> forbidden in ${rel}`);
    assert.equal(/<\s*option\b/i.test(src), false, `Native <option> forbidden in ${rel}`);
  }
});

test('W4 static gate: 3 frozen files untouched, 8 settings tabs locked, CSS ladder 0 violations', async () => {
  const frozen = [
    'ui-src/lib/icons.js',
    'ui-src/styles/layout.css',
    'ui-src/styles/tokens.css',
  ];
  if (existsSync(path.join(ROOT, '.git'))) {
    const diff = execFileSync('git', ['diff', '--name-only', '--', ...frozen], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    assert.equal(diff, '', `Frozen files must remain untouched, found: ${diff}`);
  }

  assert.equal(SETTINGS_TAB_IDS.length, 8);
  assert.equal(filterSettingsSearch('Ollama').some(h => h.page === 'connection'), true);
  assert.equal(filterSettingsSearch('ACP').some(h => h.page === 'connection'), true);
  assert.equal(filterSettingsSearch('chromium').some(h => h.page === 'data'), true);
  assert.equal(filterSettingsSearch('隔离').some(h => h.page === 'extensions'), true);

  const cssPath = path.join(ROOT, 'ui-src', 'styles', 'modules', 'v3-additions.css');
  const css = await fs.readFile(cssPath, 'utf8');
  const { violations, stats } = lintCssContent('ui-src/styles/modules/v3-additions.css', css);
  assert.ok(stats.declarations > 0, 'v3-additions.css must contain declarations');
  assert.deepEqual(violations, [], `CSS spacing ladder violations found: ${JSON.stringify(violations)}`);
});

test('W4 bridge: chooseChecksumsFile returns null safely in browser preview', async () => {
  assert.equal(typeof chooseChecksumsFile, 'function');
  assert.equal(await chooseChecksumsFile(), null);
});

// =========================================================================
// 2. Store: engine capabilities, component.progress delta, drafts, openSearchHit
// =========================================================================
test('W4 store: activeEngineCapabilities, local endpoint & light-chat connection gating', () => {
  const codexCaps = appStore.activeEngineCapabilities({ engine: { kind: 'codex' } });
  assert.equal(codexCaps.toolUse, true);
  assert.equal(codexCaps.steer, true);
  assert.equal(codexCaps.reasoningEffort, true);

  const lcCaps = appStore.activeEngineCapabilities({ engine: { kind: 'light-chat' } });
  assert.equal(lcCaps.toolUse, false);
  assert.equal(lcCaps.steer, false);
  assert.equal(lcCaps.localHttp, true);

  const acpCaps = appStore.activeEngineCapabilities({ engine: { kind: 'acp' } });
  assert.equal(acpCaps.reasoningEffort, false);
  assert.equal(acpCaps.steer, false);
  assert.equal(acpCaps.toolUse, true);

  // Local Ollama endpoint does not require an API key
  const localLightChatState = {
    profileId: 'p-ollama',
    phase: 'disconnected',
    hasKey: false,
    settings: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:14b' },
    engine: { kind: 'light-chat', available: false },
    activeThread: 't1',
    threads: [{ id: 't1', title: 'Local Chat' }],
    items: [],
  };
  assert.equal(appStore.connectionStateOf(localLightChatState).key, 'ready');
  assert.equal(appStore.sendConnectionBlocker(localLightChatState), '');
});

test('W4 store: component.progress delta updates ONLY componentsStateSignal without bumping global ticks', () => {
  appStore.componentsStateSignal.value = {
    cacheDir: '/tmp/components',
    components: { 'codex-engine': { kind: 'codex-engine', status: 'missing' } },
    activeDownloads: {},
  };
  const tickBefore = appStore.renderTickSignal.value;
  const msgVerBefore = appStore.messagesVersionSignal.value;
  const setVerBefore = appStore.settingsVersionSignal.value;

  const handled = appStore.applyStreamDelta({
    kind: 'component.progress',
    progress: {
      kind: 'codex-engine',
      phase: 'downloading',
      receivedBytes: 2560000,
      totalBytes: 10240000,
      percent: 25,
    },
  });
  assert.equal(handled, true);
  assert.equal(appStore.componentsStateSignal.value.activeDownloads['codex-engine'].percent, 25);
  assert.equal(appStore.componentsStateSignal.value.activeDownloads['codex-engine'].phase, 'downloading');
  assert.equal(appStore.renderTickSignal.value, tickBefore);
  assert.equal(appStore.messagesVersionSignal.value, msgVerBefore);
  assert.equal(appStore.settingsVersionSignal.value, setVerBefore);

  // Completion promotes component status to installed
  appStore.applyStreamDelta({
    kind: 'component.progress',
    progress: { kind: 'codex-engine', phase: 'installed', percent: 100 },
  });
  assert.equal(appStore.componentsStateSignal.value.components['codex-engine'].status, 'installed');
});

test('W4 store: attachment draft sanitization and recovery for attachment-only drafts', t => {
  setupTestDom(t);
  const validPng = `data:image/png;base64,${Buffer.from('ok').toString('base64')}`;
  const clean = appStore.sanitizeDraftAttachments([
    { path: '/workspace/spec.md' },
    { image: validPng, name: 'shot.png' },
    { image: 'data:image/bmp;base64,AAAA', name: 'bad.bmp' },
    { invalid: true },
  ]);
  assert.equal(clean.length, 2);
  assert.deepEqual(clean[0], { path: '/workspace/spec.md' });
  assert.deepEqual(clean[1], { image: validPng, name: 'shot.png' });

  appStore.render({
    product: 'The Code',
    sequence: 9001,
    profileId: 'p-draft',
    phase: 'ready',
    hasKey: true,
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    activeThread: 'thread-att',
    threads: [{ id: 'thread-att', title: 'Draft Thread' }],
    items: [],
  });
  appStore.ui.composingNew = false;

  appStore.applyRecoveredDraftEntries([
    {
      kind: 'chat',
      profileId: 'p-draft',
      threadId: 'thread-att',
      text: '',
      attachments: [{ path: '/workspace/design.md' }],
    },
  ]);

  assert.deepEqual(appStore.composerAttachmentsSignal.value, [{ path: '/workspace/design.md' }]);
});

test('W4 store: openSearchHit guards cross-profile & archived hits, mounts virtualized target and flashes', async t => {
  const { document } = setupTestDom(t);
  const messagesEl = document.createElement('section');
  messagesEl.id = 'messages';
  const targetArticle = document.createElement('article');
  targetArticle.className = 'message';
  targetArticle.dataset.key = JSON.stringify(['turn-42', 'item-99']);
  targetArticle.dataset.id = 'item-99';
  messagesEl.appendChild(targetArticle);
  document.body.appendChild(messagesEl);

  appStore.channelOnlineSignal.value = true;
  appStore.render({
    product: 'The Code',
    sequence: 9002,
    profileId: 'p-main',
    phase: 'ready',
    hasKey: true,
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    activeThread: 't-main',
    threads: [{ id: 't-main', title: 'Main Thread' }],
    items: [{ id: 'item-99', turnId: 'turn-42', role: 'assistant', text: 'Found me' }],
  });
  appStore.ui.composingNew = false;

  // 1. Cross-profile warning without switching profile
  let openedCross = false;
  const crossOk = await appStore.openSearchHit(
    { profileId: 'p-other', threadId: 't-other', itemId: 'item-1', turnId: 'turn-1' },
    { onBeforeOpen: () => { openedCross = true; } },
  );
  assert.equal(crossOk, false);
  assert.equal(openedCross, false);
  assert.equal(appStore.getState().profileId, 'p-main');
  assert.match(appStore.toastSignal.value?.text ?? '', /该会话属于其他连接/);

  // 2. Archived warning
  const archivedOk = await appStore.openSearchHit({
    profileId: 'p-main',
    threadId: 't-old',
    archived: true,
    itemId: 'item-1',
  });
  assert.equal(archivedOk, false);
  assert.match(appStore.toastSignal.value?.text ?? '', /已归档/);

  // 3. Same-profile hit calls scrollToMessageKey first and flashes target
  let scrolledKey = null;
  const prevScrollHook = appStore.hooks.scrollToMessageKey;
  appStore.hooks.scrollToMessageKey = key => { scrolledKey = key; return true; };
  t.after(() => { appStore.hooks.scrollToMessageKey = prevScrollHook; });

  let beforeCalled = false;
  const ok = await appStore.openSearchHit(
    { profileId: 'p-main', threadId: 't-main', itemId: 'item-99', turnId: 'turn-42', archived: false },
    { onBeforeOpen: () => { beforeCalled = true; } },
  );
  assert.equal(ok, true);
  assert.equal(beforeCalled, true);
  assert.equal(scrolledKey, JSON.stringify(['turn-42', 'item-99']));
  assert.equal(targetArticle.classList.contains('search-flash'), true);
});

// =========================================================================
// 3. Composer: multi-engine grouping iron rule & capability gating
// =========================================================================
test('W4 Composer: groupModelChoicesByEngine hides station tails and limits 1 station per engine by default', () => {
  const sampleOptions = [
    { choice: { relayId: 'codex-r1', model: 'gpt-5.4' }, relayName: '蜂巢主站', isOfficial: false, available: true, engineKind: 'codex', active: true },
    { choice: { relayId: 'codex-r2', model: 'gpt-5.4-mini' }, relayName: '备用中转站', isOfficial: false, available: true, engineKind: 'codex' },
    { choice: { relayId: 'lc-ollama', model: 'qwen2.5:14b' }, relayName: '本地 Ollama', isOfficial: true, available: true, engineKind: 'light-chat', wireApi: 'ollama', baseUrl: 'http://localhost:11434/v1', active: true },
    { choice: { relayId: 'lc-anth', model: 'claude-sonnet-4' }, relayName: 'Anthropic 备站', isOfficial: false, available: true, engineKind: 'light-chat', wireApi: 'anthropic' },
    { choice: { relayId: 'acp-agy', model: 'agy-default' }, relayName: 'AGY ACP', isOfficial: true, available: true, engineKind: 'acp', preset: 'agy', active: true },
  ];

  // Default mode: 1 station per engine, ZERO station name tail!
  const defaultGroups = composerMod.groupModelChoicesByEngine(sampleOptions, {
    showMultiRelay: false,
    activeRelayId: 'codex-r1',
  });
  assert.equal(defaultGroups.length, 3);
  assert.deepEqual(defaultGroups.map(g => g.engineKey), ['codex', 'light-chat', 'acp']);
  assert.equal(defaultGroups[0].items.length, 1);
  assert.equal(defaultGroups[0].items[0].model, 'gpt-5.4');
  assert.equal(defaultGroups[0].items[0].hint, '');
  assert.equal(defaultGroups[0].items[0].isRelay, true);
  assert.equal(defaultGroups[1].items.length, 1);
  assert.equal(defaultGroups[1].items[0].model, 'qwen2.5:14b');
  assert.equal(defaultGroups[1].items[0].hint, '');
  assert.equal(defaultGroups[1].items[0].isRelay, false);
  assert.equal(defaultGroups[2].items.length, 1);
  assert.equal(defaultGroups[2].items[0].hint, '');

  // Multi-relay enabled: expands all stations & shows relayName hint
  const multiGroups = composerMod.groupModelChoicesByEngine(sampleOptions, {
    showMultiRelay: true,
    activeRelayId: 'codex-r1',
  });
  assert.equal(multiGroups[0].items.length, 2);
  assert.equal(multiGroups[0].items[0].hint, '蜂巢主站');
  assert.equal(multiGroups[0].items[1].hint, '备用中转站');
  assert.equal(multiGroups[1].items.length, 2);
  assert.equal(multiGroups[1].items[1].hint, 'Anthropic 备站');
});

test('W4 Composer DOM: capability gating for light-chat, acp, and non-steerable engines', async t => {
  const { document, root } = setupTestDom(t);
  appStore.channelOnlineSignal.value = true;
  appStore.ui.composingNew = false;

  // Case A: light-chat hides permission selector & disables #composer-attach
  appStore.render({
    product: 'The Code',
    sequence: 9010,
    profileId: 'p-lc',
    phase: 'disconnected',
    hasKey: false,
    settings: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:14b', workspacePath: '/workspace' },
    engine: { kind: 'light-chat', available: true },
    activeThread: 't-lc',
    threads: [{ id: 't-lc', title: 'Light Chat' }],
    items: [],
  });
  render(h(composerMod.Composer, {}), root);
  await waitMs(30);
  assert.equal(document.getElementById('composer-permission'), null);
  assert.equal(document.getElementById('composer-attach')?.disabled, true);

  // Case B: acp hides reasoning effort & keeps single stop button when running with text
  appStore.render({
    product: 'The Code',
    sequence: 9011,
    profileId: 'p-acp',
    phase: 'ready',
    hasKey: true,
    settings: { baseUrl: 'http://localhost', model: 'agy-default', workspacePath: '/workspace' },
    engine: { kind: 'acp', available: true },
    activeThread: 't-acp',
    activeTurn: 'turn-1',
    runningThreads: [{ threadId: 't-acp', turnId: 'turn-1' }],
    threads: [{ id: 't-acp', title: 'ACP Task' }],
    items: [],
  });
  appStore.composerInputSignal.value = 'typed while running';
  render(h(composerMod.Composer, {}), root);
  await waitMs(30);
  assert.equal(document.getElementById('composer-reasoning'), null);
  assert.equal(document.getElementById('send')?.dataset.mode, 'stop');
});

// =========================================================================
// 4. CommandDialog: 160ms debounced SQLite search strictly with { query }
// =========================================================================
test('W4 CommandDialog: debounced SQLite conversationSearch passes strictly { query } and renders 3 groups', async t => {
  const { document, root, window } = setupTestDom(t);
  const calls = [];
  appStore.setBridge({
    invoke: async (method, params) => {
      calls.push({ method, params });
      if (method === 'conversationSearch') {
        return {
          matches: [
            {
              profileId: 'p-cmd',
              threadId: 't-sql',
              title: 'SQLite 目标会话',
              itemId: 'item-7',
              turnId: 'turn-3',
              snippet: '命中关键词测试摘要',
              role: 'assistant',
              updatedAt: Date.now(),
              archived: false,
            },
          ],
        };
      }
      return {};
    },
  });
  appStore.channelOnlineSignal.value = true;
  appStore.catalogRowsSignal.value = [
    { profileId: 'p-cmd', threadId: 't-cat-1', title: '目录会话测试', workspacePath: '/workspace', archived: false },
  ];
  appStore.render({
    product: 'The Code',
    sequence: 9020,
    profileId: 'p-cmd',
    phase: 'ready',
    hasKey: true,
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    activeThread: 't-cat-1',
    threads: [{ id: 't-cat-1', title: '目录会话测试' }],
    items: [],
  });

  render(h(commandDialogMod.CommandDialog, {}), root);
  appStore.commandDialogSignal.value = { open: true, version: 1 };
  // Wait deterministically for CommandDialog's open-effect (`showModal` + `setQuery('')`) to flush
  // so heavy parallel CPU load never wipes the typed query after `input` is dispatched.
  const openDeadline = Date.now() + 3000;
  while (Date.now() < openDeadline) {
    const dlg = document.getElementById('command-dialog');
    if (dlg && (dlg.open || dlg.hasAttribute('open'))) break;
    await waitMs(15);
  }
  await waitMs(20);

  const input = document.getElementById('command-search');
  assert.ok(input);
  input.value = '测试';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));

  // Wait past 160ms debounce (poll up to 5000ms for determinism under parallel CPU load)
  const searchDeadline = Date.now() + 5000;
  while (Date.now() < searchDeadline) {
    if (
      calls.some(c => c.method === 'conversationSearch')
      && document.querySelector('[data-command-group="sqlite-hits"]')
    ) {
      break;
    }
    await waitMs(25);
  }

  const searchCalls = calls.filter(c => c.method === 'conversationSearch');
  assert.equal(searchCalls.length, 1);
  assert.deepEqual(Object.keys(searchCalls[0].params), ['query']);
  assert.deepEqual(searchCalls[0].params, { query: '测试' });

  const sqliteGroup = document.querySelector('[data-command-group="sqlite-hits"]');
  assert.ok(sqliteGroup, 'SQLite hits group must render');
  assert.match(sqliteGroup.textContent, /SQLite 目标会话/);
  assert.match(sqliteGroup.textContent, /命中关键词测试摘要/);
});

// =========================================================================
// 5. ConversationPage: non-blocking missing-engine banner & live progress modal
// =========================================================================
test('W4 ConversationPage: missing Codex engine banner opens modal, tracks live progress & handles CHECKSUM_REQUIRED', async t => {
  const { document, root } = setupTestDom(t);
  const invokeCalls = [];
  let chosenChecksums = 0;

  appStore.setBridge({
    chooseChecksumsFile: async () => {
      chosenChecksums += 1;
      return '/tmp/checksums.json';
    },
    invoke: async (method, params) => {
      invokeCalls.push({ method, params });
      if (method === 'componentInstall' && !params.checksumsFile) {
        appStore.applyStreamDelta({
          kind: 'component.progress',
          progress: { kind: 'codex-engine', phase: 'downloading', receivedBytes: 512, totalBytes: 1024, percent: 50 },
        });
        const err = new Error('COMPONENT_CHECKSUM_REQUIRED: missing checksums');
        err.code = 'COMPONENT_CHECKSUM_REQUIRED';
        throw err;
      }
      if (method === 'componentInstall' && params.checksumsFile) {
        appStore.applyStreamDelta({
          kind: 'component.progress',
          progress: { kind: 'codex-engine', phase: 'installed', percent: 100 },
        });
        return { ok: true };
      }
      if (method === 'componentsStatus') {
        return {
          cacheDir: '/tmp/components',
          components: { 'codex-engine': { kind: 'codex-engine', status: 'installed' } },
        };
      }
      return {};
    },
  });

  appStore.channelOnlineSignal.value = true;
  appStore.pageSignal.value = 'conversation';
  appStore.componentsStateSignal.value = {
    cacheDir: '/tmp/components',
    components: { 'codex-engine': { kind: 'codex-engine', status: 'missing' } },
    activeDownloads: {},
  };
  appStore.render({
    product: 'The Code',
    sequence: 9030,
    profileId: 'p-codex',
    phase: 'disconnected',
    hasKey: true,
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    engine: { kind: 'codex', available: false },
    activeThread: null,
    threads: [],
    items: [],
  });

  render(h(conversationPageMod.ConversationPage, {}), root);
  await waitMs(40);

  const banner = document.getElementById('missing-engine-banner');
  assert.ok(banner, 'Missing Codex engine banner must render');
  assert.match(banner.textContent, /尚未安装本地 Codex 引擎/);
  assert.ok(document.getElementById('missing-engine-download'));
  assert.ok(document.getElementById('missing-engine-light-chat'));
  assert.ok(document.getElementById('missing-engine-components'));

  // Trigger one-click download -> hits COMPONENT_CHECKSUM_REQUIRED
  document.getElementById('missing-engine-download').click();
  await waitMs(50);

  const modal = document.getElementById('component-download-modal');
  assert.ok(modal, 'Download modal must open');
  assert.match(modal.textContent, /COMPONENT_CHECKSUM_REQUIRED/);
  const pickBtn = document.getElementById('component-pick-checksums');
  assert.ok(pickBtn, 'Checksums picker button must appear on COMPONENT_CHECKSUM_REQUIRED');

  // Pick checksums JSON -> retries download with checksumsFile and succeeds
  pickBtn.click();
  await waitMs(60);
  assert.equal(chosenChecksums, 1);
  assert.equal(
    invokeCalls.some(c => c.method === 'componentInstall' && c.params?.checksumsFile === '/tmp/checksums.json'),
    true,
  );
  assert.equal(document.getElementById('missing-engine-banner'), null, 'Banner auto-hides after Codex engine installs');
});

// =========================================================================
// 6. SettingsPage: Multi-Engine UI, Data Components Manager, PluginRuntimePanel
// =========================================================================
test('W4 SettingsPage: multi-engine mode switcher (Codex / Light-Chat / ACP) with zero native <select>', async t => {
  const { document, root } = setupTestDom(t);
  appStore.setBridge({ invoke: async () => ({ providers: [], configs: [] }) });
  appStore.channelOnlineSignal.value = true;
  appStore.pageSignal.value = 'settings';
  appStore.settingsTabSignal.value = 'connection';
  appStore.settingsSearchSignal.value = '';
  appStore.render({
    product: 'The Code',
    sequence: 9040,
    profileId: 'p-set',
    phase: 'ready',
    hasKey: true,
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    threads: [],
    items: [],
  });

  render(h(settingsPageMod.SettingsPage, {}), root);
  await waitMs(40);

  assert.equal(document.querySelectorAll('select').length, 0);
  assert.ok(document.getElementById('settings-form'));

  // Switch to Light-Chat mode & fill Ollama
  document.querySelector('[data-engine-mode="light-chat"]').click();
  await waitMs(30);
  assert.ok(document.getElementById('light-chat-form'));
  assert.equal(document.querySelectorAll('select').length, 0);

  document.getElementById('light-chat-fill-ollama').click();
  await waitMs(30);
  assert.equal(document.getElementById('light-chat-url').value, 'http://localhost:11434/v1');
  assert.match(document.getElementById('light-chat-form').textContent, /本地 Ollama 可留空/);

  // Switch to ACP mode & verify CustomSelect + custom command inputs
  document.querySelector('[data-engine-mode="acp"]').click();
  await waitMs(30);
  assert.ok(document.getElementById('acp-engine-form'));
  assert.ok(document.getElementById('acp-preset-select'));
  assert.equal(document.querySelectorAll('select').length, 0);
});

test('W4 SettingsPage: Data tab renders #components-settings and PluginRuntimePanel renders isolation counts', async t => {
  const { document, root } = setupTestDom(t);
  appStore.setBridge({ invoke: async () => ({}) });
  appStore.channelOnlineSignal.value = true;
  appStore.pageSignal.value = 'settings';
  appStore.settingsTabSignal.value = 'data';
  appStore.settingsSearchSignal.value = '';
  appStore.componentsStateSignal.value = {
    cacheDir: '/data/components',
    components: {
      'codex-engine': { kind: 'codex-engine', status: 'installed' },
      'playwright-chromium': { kind: 'playwright-chromium', status: 'missing' },
    },
    activeDownloads: {
      'playwright-chromium': { kind: 'playwright-chromium', phase: 'downloading', receivedBytes: 1024 * 1024, totalBytes: 4 * 1024 * 1024, percent: 25 },
    },
  };
  appStore.render({
    product: 'The Code',
    sequence: 9050,
    profileId: 'p-data',
    phase: 'ready',
    hasKey: true,
    installation: { runtimeRoot: '/data' },
    settings: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.4', workspacePath: '/workspace' },
    threads: [],
    items: [],
  });

  render(h(settingsPageMod.SettingsPage, {}), root);
  await waitMs(40);

  const compSection = document.getElementById('components-settings');
  assert.ok(compSection, '#components-settings must exist in data tab');
  assert.match(compSection.textContent, /Codex 引擎 \(codex-engine\)/);
  assert.match(compSection.textContent, /隔离浏览器 \(playwright-chromium\)/);
  assert.match(compSection.textContent, /25%/);

  // Verify PluginRuntimePanel standalone rendering
  const panelHost = document.createElement('div');
  document.body.appendChild(panelHost);
  let startedId = '';
  let stoppedId = '';
  render(
    h(settingsPageMod.PluginRuntimePanel, {
      runtime: {
        registered: [{ id: 'plug-lazy', name: 'Lazy Plugin' }],
        running: [{ id: 'plug-live', name: 'Live Plugin' }],
        faulted: [{ id: 'plug-bad', name: 'Faulted Plugin', error: 'Worker crashed cleanly' }],
      },
      isolation: { isolationLevel: 'worker-sandbox' },
      online: true,
      onStart: id => { startedId = id; },
      onStop: id => { stoppedId = id; },
    }),
    panelHost,
  );
  await waitMs(20);
  assert.match(panelHost.textContent, /worker-sandbox/);
  assert.match(panelHost.textContent, /懒注册 1/);
  assert.match(panelHost.textContent, /运行中 1/);
  assert.match(panelHost.textContent, /已隔离故障 1/);
  assert.match(panelHost.textContent, /Worker crashed cleanly/);
  panelHost.querySelector('[data-plugin-id="plug-live"] button').click();
  panelHost.querySelector('[data-plugin-id="plug-lazy"] button').click();
  assert.equal(stoppedId, 'plug-live');
  assert.equal(startedId, 'plug-lazy');
});
