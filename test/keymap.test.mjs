import test from 'node:test';
import assert from 'node:assert/strict';
import { comboFromEvent, normalizeCombo, loadBindings, saveBindings, matchKeymapAction, keymapHints, displayCombo, DEFAULT_BINDINGS, KEYMAP_STORAGE_KEY } from '../ui/keymap.mjs';

const memoryStorage = initial => {
  const map = new Map(Object.entries(initial ?? {}));
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), map };
};

test('comboFromEvent renders modifiers and ignores lone modifier presses', () => {
  assert.equal(comboFromEvent({ key: 'k', ctrlKey: true }), 'Ctrl+K');
  assert.equal(comboFromEvent({ key: 'K', metaKey: true, shiftKey: true }), 'Ctrl+Shift+K');
  assert.equal(comboFromEvent({ key: 'ArrowLeft', altKey: true }), 'Alt+ArrowLeft');
  assert.equal(comboFromEvent({ key: 'Control', ctrlKey: true }), null);
  assert.equal(comboFromEvent({ key: ' ' }), 'Space');
  assert.equal(comboFromEvent(null), null);
});

test('normalizeCombo canonicalizes spellings and rejects junk', () => {
  assert.equal(normalizeCombo('ctrl+k'), 'Ctrl+K');
  assert.equal(normalizeCombo(' Cmd + Shift + p '), 'Ctrl+Shift+P');
  assert.equal(normalizeCombo('alt+arrowleft'), 'Alt+ArrowLeft');
  assert.equal(normalizeCombo(''), null);
  assert.equal(normalizeCombo('Ctrl+Ctrl+K'), null);
  assert.equal(normalizeCombo(42), null);
});

test('loadBindings merges saved overrides over defaults and survives damage', () => {
  const storage = memoryStorage({ [KEYMAP_STORAGE_KEY]: JSON.stringify({ command: 'Ctrl+Shift+P', nav: 'junk junk junk junk junk junk' }) });
  const bindings = loadBindings(storage);
  assert.equal(bindings.command, 'Ctrl+Shift+P');
  assert.equal(bindings.nav, DEFAULT_BINDINGS.nav);
  assert.equal(loadBindings(memoryStorage({ [KEYMAP_STORAGE_KEY]: '{broken' })).newThread, DEFAULT_BINDINGS.newThread);
  const target = memoryStorage();
  assert.equal(saveBindings(target, bindings), true);
  assert.deepEqual(loadBindings(target), bindings);
});

test('matchKeymapAction resolves the configured action only', () => {
  const bindings = { ...DEFAULT_BINDINGS, command: 'Ctrl+Shift+P' };
  assert.equal(matchKeymapAction({ key: 'p', ctrlKey: true, shiftKey: true }, bindings), 'command');
  assert.equal(matchKeymapAction({ key: 'k', ctrlKey: true }, bindings), null, 'the replaced default no longer triggers');
  assert.equal(matchKeymapAction({ key: 'n', ctrlKey: true }, bindings), 'newThread');
  assert.match(keymapHints(bindings), /Ctrl\+Shift\+P 快捷操作/);
});

test('displayCombo shows readable key names without changing stored combos', () => {
  assert.equal(displayCombo('Alt+ArrowLeft'), 'Alt+←');
  assert.equal(displayCombo('Ctrl+Shift+Escape'), 'Ctrl+Shift+Esc');
  assert.equal(displayCombo('Ctrl+K'), 'Ctrl+K');
  assert.equal(displayCombo(undefined), '');
  assert.equal(DEFAULT_BINDINGS.back, 'Alt+ArrowLeft');
});

test('new shortcut defaults do not steal an existing customized combination', () => {
  const storage = memoryStorage({ [KEYMAP_STORAGE_KEY]: JSON.stringify({ nav: 'Ctrl+/' }) });
  const bindings = loadBindings(storage);
  assert.equal(bindings.nav, 'Ctrl+/');
  assert.equal(bindings.help, null);
  assert.equal(matchKeymapAction({ key: '/', ctrlKey: true }, bindings), 'nav');
  assert.equal(loadBindings(memoryStorage()).help, 'Ctrl+/');
});
