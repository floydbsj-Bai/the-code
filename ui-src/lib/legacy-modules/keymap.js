/**
 * Bundled ES module migrated from legacy ui/keymap.mjs.
 * @module ui-src/lib/legacy-modules/keymap
 */
// Keyboard shortcuts are a local UI preference: bindings never leave this
// machine and never change what the engine receives.
export const KEYMAP_STORAGE_KEY = 'independent-agent.keymap.v1';
export const KEY_ACTIONS = [
  { id: 'command', label: '快捷操作面板' },
  { id: 'nav', label: '打开或关闭导航' },
  { id: 'newThread', label: '新建会话' },
  { id: 'back', label: '返回上一页' },
  { id: 'help', label: '快捷键速查' },
  { id: 'find', label: '会话内查找' },
];
export const DEFAULT_BINDINGS = Object.freeze({ command: 'Ctrl+K', nav: 'Ctrl+B', newThread: 'Ctrl+N', back: 'Alt+ArrowLeft', help: 'Ctrl+/', find: 'Ctrl+F' });

const NAMED_KEYS = {
  arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
  escape: 'Escape', esc: 'Escape', enter: 'Enter', tab: 'Tab', space: 'Space',
  backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
};

export function comboFromEvent(event) {
  if (!event || typeof event.key !== 'string') return null;
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return null;
  const parts = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  const key = event.key === ' ' ? 'Space' : NAMED_KEYS[event.key.toLowerCase()] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  parts.push(key);
  return parts.join('+');
}

export function normalizeCombo(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 40) return null;
  const parts = value.split('+').map(part => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  const modifiers = [];
  for (const part of parts.slice(0, -1)) {
    const name = { ctrl: 'Ctrl', control: 'Ctrl', meta: 'Ctrl', cmd: 'Ctrl', command: 'Ctrl', alt: 'Alt', option: 'Alt', shift: 'Shift' }[part.toLowerCase()];
    if (!name || modifiers.includes(name)) return null;
    modifiers.push(name);
  }
  const rawKey = parts.at(-1);
  const key = NAMED_KEYS[rawKey.toLowerCase()] ?? (rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
  if (!key || key.length > 20) return null;
  return [...modifiers, key].join('+');
}

export function loadBindings(storage) {
  const bindings = { ...DEFAULT_BINDINGS };
  const overridden = new Set();
  try {
    const saved = JSON.parse(storage?.getItem(KEYMAP_STORAGE_KEY) ?? 'null');
    if (saved && typeof saved === 'object') {
      for (const { id } of KEY_ACTIONS) {
        const combo = normalizeCombo(saved[id]);
        if (combo) { bindings[id] = combo; overridden.add(id); }
      }
    }
  } catch { /* A damaged preference falls back to the defaults. */ }
  // Preserve existing custom bindings when a newly introduced default uses
  // the same combination. An unavailable default stays explicitly unbound.
  const claimed = new Set();
  for (const { id } of [...KEY_ACTIONS.filter(a => overridden.has(a.id)), ...KEY_ACTIONS.filter(a => !overridden.has(a.id))]) {
    if (claimed.has(bindings[id])) bindings[id] = null;
    else if (bindings[id]) claimed.add(bindings[id]);
  }
  return bindings;
}

export function saveBindings(storage, bindings) {
  try { storage?.setItem(KEYMAP_STORAGE_KEY, JSON.stringify(bindings)); return true; } catch { return false; }
}

export function matchKeymapAction(event, bindings) {
  const combo = comboFromEvent(event);
  if (!combo) return null;
  for (const { id } of KEY_ACTIONS) if (bindings[id] === combo) return id;
  return null;
}

// 只用于显示：把存储用的键名（ArrowLeft、Escape…）换成人读得懂的符号/短名，存储值不变。
const DISPLAY_KEYS = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  Escape: 'Esc', Space: '空格', Delete: 'Del', Backspace: '退格', PageUp: 'PgUp', PageDown: 'PgDn',
};
export function displayCombo(combo) {
  if (typeof combo !== 'string' || !combo) return '';
  return combo.split('+').map(part => DISPLAY_KEYS[part] ?? part).join('+');
}

export function keymapHints(bindings) {
  return `${displayCombo(bindings.command) || '未设置'} 快捷操作面板 · ${displayCombo(bindings.nav) || '未设置'} 导航 · ${displayCombo(bindings.newThread) || '未设置'} 新的会话`;
}
