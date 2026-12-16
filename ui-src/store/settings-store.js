/**
 * Settings domain store: settings shell tabs, appearance, keymaps, desktop
 * close action, notifications, extensions/local-bridge/remote-gateway status,
 * and update state.
 *
 * Isolation guarantee: streaming deltas in `session-store.js` never bump
 * `settingsVersionSignal`.
 */
import { signal } from '@preact/signals';
import { DEFAULT_BINDINGS, KEY_ACTIONS, displayCombo, loadBindings, saveBindings } from '../../ui/keymap.mjs';

/**
 * @typedef {Record<string, string>} KeyBindingsMap
 */

/**
 * @typedef {object} KeyCaptureState
 * @property {string} id
 * @property {string} [label]
 */

/**
 * @typedef {'tray' | 'quit'} DesktopCloseAction
 */

/**
 * @typedef {object} UpdateStatusState
 * @property {'unconfigured' | 'available' | 'current' | 'error'} status
 * @property {string | null} source
 * @property {string | null} downloadUrl
 * @property {string | null} notesUrl
 * @property {string | null} publishUrl
 * @property {string} message
 */

const READONLY_MENU_KEY = 'independent-agent.show-readonly-permission';
const MULTI_RELAY_MODELS_KEY = 'independent-agent.show-multi-relay-models';
const NOTIFY_PREF_KEY = 'independent-agent.notify';

function safeLocalStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readBoolPref(key) {
  try {
    return safeLocalStorage()?.getItem(key) === '1';
  } catch {
    return false;
  }
}

// --- Settings Domain Signals ---
/** @type {import('@preact/signals').Signal<number>} */
export const settingsVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<string>} */
export const settingsTabSignal = signal('general');
/** @type {import('@preact/signals').Signal<string>} */
export const settingsSearchSignal = signal('');
/** @type {import('@preact/signals').Signal<string>} */
export const settingsNavActiveSignal = signal('general');
/** @type {import('@preact/signals').Signal<string>} */
export const settingsFeedbackSignal = signal('');
/** @type {import('@preact/signals').Signal<string>} */
export const settingsErrorSignal = signal('');
/** @type {import('@preact/signals').Signal<string>} */
export const harnessFeedbackSignal = signal('');
/** @type {import('@preact/signals').Signal<string>} */
export const knowledgeErrorSignal = signal('');
/** @type {import('@preact/signals').Signal<string>} */
export const knowledgeTabSignal = signal('rules');
/** @type {import('@preact/signals').Signal<string>} */
export const appearanceStorageErrorSignal = signal('');
/** @type {import('@preact/signals').Signal<DesktopCloseAction>} */
export const closeActionSignal = signal('tray');
/** @type {import('@preact/signals').Signal<string>} */
export const cacheStatsSignal = signal('打开设置时读取本机阅读副本用量。');
/** @type {import('@preact/signals').Signal<boolean>} */
export const quotaPopoverOpenSignal = signal(false);
/** @type {import('@preact/signals').Signal<KeyBindingsMap>} */
export const keyBindingsSignal = signal(loadBindings(safeLocalStorage()));
/** @type {import('@preact/signals').Signal<KeyCaptureState | null>} */
export const keyCaptureSignal = signal(null);
/** @type {import('@preact/signals').Signal<string>} */
export const keymapFeedbackSignal = signal('');
/** @type {import('@preact/signals').Signal<boolean>} */
export const notifyPrefSignal = signal(readBoolPref(NOTIFY_PREF_KEY));
/** @type {import('@preact/signals').Signal<boolean>} */
export const notifyStorageFailedSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const showReadOnlyPermissionSignal = signal(readBoolPref(READONLY_MENU_KEY));
/** @type {import('@preact/signals').Signal<boolean>} */
export const showMultiRelayModelsSignal = signal(readBoolPref(MULTI_RELAY_MODELS_KEY));
/** @type {import('@preact/signals').Signal<object | null>} */
export const localBridgeStateSignal = signal(null);
/** @type {import('@preact/signals').Signal<object | null>} */
export const remoteNodeStateSignal = signal(null);
/** @type {import('@preact/signals').Signal<UpdateStatusState | null>} */
export const updateStatusSignal = signal(null);
/** @type {import('@preact/signals').Signal<number>} */
export const appearanceVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<number>} */
export const notificationPermissionSignal = signal(0);
/** @type {import('@preact/signals').Signal<string>} */
export const settingsScopeSignal = signal('global');
/** @type {import('@preact/signals').Signal<object | null>} */
export const providersSummarySignal = signal(null);
/** @type {import('@preact/signals').Signal<object | null>} */
export const pluginRuntimeSignal = signal(null);
/** @type {import('@preact/signals').Signal<object | null>} */
export const componentsStateSignal = signal(null);

let lastSettingsSignature = '';

/**
 * Increment the settings domain version signal.
 * @returns {number}
 */
export function bumpSettingsVersion() {
  settingsVersionSignal.value += 1;
  return settingsVersionSignal.value;
}

/**
 * Increment the appearance version signal when theme, design, or font size updates.
 * @returns {number}
 */
export function bumpAppearanceVersion() {
  appearanceVersionSignal.value += 1;
  return appearanceVersionSignal.value;
}

/**
 * Increment the desktop notification permission version signal.
 * @returns {number}
 */
export function bumpNotificationPermission() {
  notificationPermissionSignal.value += 1;
  return notificationPermissionSignal.value;
}

/**
 * Check whether a page id belongs to the settings shell navigation group.
 * @param {string} page
 * @returns {boolean}
 */
export function isSettingsShellPage(page) {
  return page === 'settings' || page === 'knowledge' || page === 'extensions';
}

/**
 * Persist preference for showing the read-only approval option in permission menus.
 * @param {boolean} enabled
 * @param {{ onError?: (msg: string) => void }} [options]
 * @returns {boolean}
 */
export function setShowReadOnlyPermission(enabled, { onError } = {}) {
  try {
    const storage = safeLocalStorage();
    if (!storage) throw new Error('storage unavailable');
    storage.setItem(READONLY_MENU_KEY, enabled ? '1' : '0');
  } catch {
    onError?.('保存权限菜单偏好失败。');
    return false;
  }
  showReadOnlyPermissionSignal.value = Boolean(enabled);
  bumpSettingsVersion();
  return true;
}

/**
 * Persist preference for displaying multiple relay stations per engine.
 * @param {boolean} enabled
 * @param {{ onError?: (msg: string) => void }} [options]
 * @returns {boolean}
 */
export function setShowMultiRelayModels(enabled, { onError } = {}) {
  try {
    const storage = safeLocalStorage();
    if (!storage) throw new Error('storage unavailable');
    storage.setItem(MULTI_RELAY_MODELS_KEY, enabled ? '1' : '0');
  } catch {
    onError?.('保存多中转站显示偏好失败。');
    return false;
  }
  showMultiRelayModelsSignal.value = Boolean(enabled);
  bumpSettingsVersion();
  return true;
}

/**
 * Persist current key bindings to localStorage and verify round-trip readback.
 * @param {string} successMessage
 * @returns {boolean}
 */
export function persistKeyBindings(successMessage) {
  try {
    const storage = safeLocalStorage();
    if (!storage) throw new Error('localStorage unavailable');
    const probe = 'independent-agent.keymap-probe.' + crypto.randomUUID();
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    saveBindings(storage, keyBindingsSignal.value);
    const restored = loadBindings(storage);
    if (KEY_ACTIONS.some(({ id }) => restored[id] !== keyBindingsSignal.value[id])) {
      throw new Error('Bindings were not persisted.');
    }
    keymapFeedbackSignal.value = successMessage;
    bumpSettingsVersion();
    return true;
  } catch {
    keymapFeedbackSignal.value = '保存失败：本机存储不可用，重启后不保留。';
    return false;
  }
}

/**
 * Complete an active shortcut key capture and save if conflict-free.
 * @param {string | null} combo
 */
export function finishKeyCapture(combo) {
  const capture = keyCaptureSignal.value;
  keyCaptureSignal.value = null;
  if (!capture) return;
  if (!combo) {
    keymapFeedbackSignal.value = '已取消修改。';
    return;
  }
  const current = keyBindingsSignal.value;
  const conflict = KEY_ACTIONS.find(({ id }) => id !== capture.id && current[id] === combo);
  if (conflict) {
    keymapFeedbackSignal.value = `「${displayCombo(combo)}」已经用于「${conflict.label}」，请换一个组合。`;
    return;
  }
  keyBindingsSignal.value = { ...current, [capture.id]: combo };
  persistKeyBindings('快捷键已保存，只保存在这台电脑上。');
}

/**
 * Reset all keyboard shortcuts to defaults and persist.
 */
export function resetKeyBindings() {
  keyCaptureSignal.value = null;
  keyBindingsSignal.value = { ...DEFAULT_BINDINGS };
  persistKeyBindings('已恢复默认快捷键。');
}

/**
 * Update desktop notification preference and persist to localStorage.
 * @param {boolean} enabled
 * @param {{ onStorageError?: (msg: string) => void, onEnabled?: () => void }} [options]
 */
export function applyNotifyPreference(enabled, { onStorageError, onEnabled } = {}) {
  notifyPrefSignal.value = Boolean(enabled);
  try {
    const storage = safeLocalStorage();
    if (!storage) throw new Error('storage unavailable');
    storage.setItem(NOTIFY_PREF_KEY, enabled ? '1' : '0');
    notifyStorageFailedSignal.value = false;
  } catch {
    notifyStorageFailedSignal.value = true;
    onStorageError?.('通知偏好未能保存（本机存储不可用），本次窗口内有效。');
  }
  if (enabled) onEnabled?.();
  bumpSettingsVersion();
}

/**
 * Synchronize settings/extensions/bridge/remote-gateway signals from a structural host snapshot.
 * @param {Record<string, any> | null | undefined} nextState
 */
export function syncSettingsFromHostState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  const hasProvidersSummary = Object.hasOwn(nextState, 'providersSummary') || Object.hasOwn(nextState, 'providers');
  const nextProvidersSummary = Object.hasOwn(nextState, 'providersSummary')
    ? (nextState.providersSummary ?? null)
    : (Object.hasOwn(nextState, 'providers')
      ? (Array.isArray(nextState.providers)
        ? { providers: nextState.providers, activeProviderId: nextState.activeProviderId ?? null }
        : (nextState.providers ?? null))
      : undefined);
  const hasPluginRuntime = Object.hasOwn(nextState, 'pluginRuntime');
  const nextPluginRuntime = hasPluginRuntime ? (nextState.pluginRuntime ?? null) : undefined;
  const hasComponentsState = Object.hasOwn(nextState, 'componentsState') || Object.hasOwn(nextState, 'components');
  const nextComponentsState = Object.hasOwn(nextState, 'componentsState')
    ? (nextState.componentsState ?? null)
    : (Object.hasOwn(nextState, 'components') ? (nextState.components ?? null) : undefined);

  const sig = JSON.stringify([
    nextState.profileId ?? null,
    nextState.settings ?? null,
    nextState.keyStorage ?? null,
    nextState.extensions?.revision ?? 0,
    nextState.mcp?.revision ?? 0,
    nextState.localBridge ?? null,
    nextState.remoteNode ?? null,
    nextState.quotaSummary ?? null,
    hasProvidersSummary ? nextProvidersSummary : null,
    hasPluginRuntime ? nextPluginRuntime : null,
    hasComponentsState ? nextComponentsState : null,
  ]);
  if (sig !== lastSettingsSignature) {
    lastSettingsSignature = sig;
    localBridgeStateSignal.value = nextState.localBridge ?? null;
    remoteNodeStateSignal.value = nextState.remoteNode ?? null;
    if (hasProvidersSummary && JSON.stringify(providersSummarySignal.value) !== JSON.stringify(nextProvidersSummary)) {
      providersSummarySignal.value = nextProvidersSummary;
    }
    if (hasPluginRuntime && JSON.stringify(pluginRuntimeSignal.value) !== JSON.stringify(nextPluginRuntime)) {
      pluginRuntimeSignal.value = nextPluginRuntime;
    }
    if (hasComponentsState && JSON.stringify(componentsStateSignal.value) !== JSON.stringify(nextComponentsState)) {
      componentsStateSignal.value = nextComponentsState;
    }
    settingsVersionSignal.value += 1;
  }
}

/**
 * Reset settings domain store state (primarily for tests).
 */
export function resetSettingsStore() {
  settingsVersionSignal.value = 0;
  settingsTabSignal.value = 'general';
  settingsSearchSignal.value = '';
  settingsNavActiveSignal.value = 'general';
  settingsFeedbackSignal.value = '';
  settingsErrorSignal.value = '';
  harnessFeedbackSignal.value = '';
  knowledgeErrorSignal.value = '';
  knowledgeTabSignal.value = 'rules';
  appearanceStorageErrorSignal.value = '';
  closeActionSignal.value = 'tray';
  cacheStatsSignal.value = '打开设置时读取本机阅读副本用量。';
  quotaPopoverOpenSignal.value = false;
  keyCaptureSignal.value = null;
  keymapFeedbackSignal.value = '';
  notifyStorageFailedSignal.value = false;
  localBridgeStateSignal.value = null;
  remoteNodeStateSignal.value = null;
  updateStatusSignal.value = null;
  appearanceVersionSignal.value = 0;
  notificationPermissionSignal.value = 0;
  settingsScopeSignal.value = 'global';
  providersSummarySignal.value = null;
  pluginRuntimeSignal.value = null;
  componentsStateSignal.value = null;
  lastSettingsSignature = '';
}
