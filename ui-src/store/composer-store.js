/**
 * Composer domain store: draft input, attachments, model/effort/relay selection
 * presets, queued follow-ups, send/stop state, and composer-scoped notices.
 *
 * Isolation guarantee: streaming deltas in `session-store.js` never bump
 * `composerVersionSignal`.
 */
import { signal } from '@preact/signals';

/**
 * @typedef {object} ComposerAttachment
 * @property {string} [path]
 * @property {string} [image]
 * @property {string} [name]
 */

/**
 * @typedef {object} ComposerNotice
 * @property {boolean} open
 * @property {'net' | 'auth' | 'quota' | 'dir' | 'running' | 'gateway' | 'unknown'} category
 * @property {string} text
 * @property {string} detail
 * @property {number} seq
 * @property {string} [threadId]
 * @property {string} [turnId]
 */

/**
 * @typedef {object} DraftWriteStatus
 * @property {boolean} pending
 * @property {string | null} error
 */

/**
 * @typedef {object} DraftPreset
 * @property {string} [model]
 * @property {string} [permission]
 * @property {{ model: string, effort: string | null }} [reasoning]
 */

/**
 * @typedef {object} FollowupItem
 * @property {string} requestId
 * @property {string} profileId
 * @property {string} threadId
 * @property {string} expectedTurnId
 * @property {string} text
 * @property {ComposerAttachment[]} attachments
 * @property {'saving' | 'waiting' | 'sending' | 'held' | 'accepted' | 'rejected' | 'uncertain' | 'deleting'} status
 * @property {string} [reason]
 * @property {boolean} [durable]
 * @property {string} [sendRequestId]
 * @property {string} [steerTurnId]
 * @property {string} [steerRequestId]
 */

export const reasoningNames = {
  none: '不启用',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '超高',
  persistent: '持续推理',
};

// --- Composer Domain Signals ---
/** @type {import('@preact/signals').Signal<number>} */
export const composerVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<string>} */
export const composerInputSignal = signal('');
/** @type {import('@preact/signals').Signal<ComposerAttachment[]>} */
export const composerAttachmentsSignal = signal([]);
/** @type {import('@preact/signals').Signal<boolean>} */
export const composingNewSignal = signal(false);
/** @type {import('@preact/signals').Signal<string | false>} */
export const analysisDraftSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const composerTransitionSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const draftTransitionSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const unassignedMergingSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const readingComposerImagesSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const savingComposerPreferenceSignal = signal(false);
/** @type {import('@preact/signals').Signal<DraftWriteStatus>} */
export const draftWriteStatusSignal = signal({ pending: false, error: null });
/** @type {import('@preact/signals').Signal<boolean>} */
export const draftPendingVisibleSignal = signal(false);
/** @type {import('@preact/signals').Signal<number>} */
export const followupsVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<{ key?: string, message?: string } | null>} */
export const workspaceConflictSignal = signal(null);
/** @type {import('@preact/signals').Signal<string | null>} */
export const sendingThreadSignal = signal(null);
/** @type {import('@preact/signals').Signal<string | undefined>} */
export const pendingModelSignal = signal(undefined);
/** @type {import('@preact/signals').Signal<string | undefined>} */
export const pendingPermissionSignal = signal(undefined);
/** @type {import('@preact/signals').Signal<{ model: string, effort: string | null } | undefined>} */
export const reasoningPendingSignal = signal(undefined);
/** @type {import('@preact/signals').Signal<boolean>} */
export const modelCompareVisibleSignal = signal(false);
/** @type {import('@preact/signals').Signal<{ open: boolean, columns: Array<object> }>} */
export const modelCompareDialogSignal = signal({ open: false, columns: [] });
/** @type {import('@preact/signals').Signal<string>} */
export const composerActionHarnessNoteSignal = signal('');
/** @type {import('@preact/signals').Signal<number>} */
export const composerMenusCloseTickSignal = signal(0);
/** @type {import('@preact/signals').Signal<number>} */
export const relayModelsVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<number>} */
export const conversationDefaultsVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<number>} */
export const draftWorkspacesVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<{ profileId: string, threadId: string } | null>} */
export const extraChatDraftSignal = signal(null);
/** @type {import('@preact/signals').Signal<ComposerNotice>} */
export const composerNoticeSignal = signal({
  open: false,
  category: 'unknown',
  text: '',
  detail: '',
  seq: 0,
});

// --- Composer Registries ---
/** @type {Map<string, DraftPreset>} */
export const newDraftPresets = new Map();
/** @type {Map<string, any>} */
export const newDraftWorkspaces = new Map();
/** @type {Map<string, { value: any }>} */
export const pendingConversationDefaults = new Map();
/** @type {Map<string, ComposerAttachment[]>} */
export const attachmentDrafts = new Map();
/** @type {Map<string, FollowupItem>} */
export const followups = new Map();
/** @type {Map<string, { text: string, attachments: ComposerAttachment[] }>} */
export const acceptedDrafts = new Map();

let lastComposerSignature = '';
let lastConversationDefaultsSignature = '';
let lastRelayCatalogSignature = '';

/**
 * Increment the composer domain version signal.
 * @returns {number}
 */
export function bumpComposerVersion() {
  composerVersionSignal.value += 1;
  return composerVersionSignal.value;
}

/**
 * Increment the relay models catalog version signal.
 * @returns {number}
 */
export function bumpRelayModelsVersion() {
  relayModelsVersionSignal.value += 1;
  return relayModelsVersionSignal.value;
}

/**
 * Increment the conversation defaults version signal.
 * @returns {number}
 */
export function bumpConversationDefaultsVersion() {
  conversationDefaultsVersionSignal.value += 1;
  return conversationDefaultsVersionSignal.value;
}

/**
 * Increment the draft workspaces version signal.
 * @returns {number}
 */
export function bumpDraftWorkspacesVersion() {
  draftWorkspacesVersionSignal.value += 1;
  return draftWorkspacesVersionSignal.value;
}

/**
 * Map internal execution permission mode to localized label.
 * @param {string | null | undefined} mode
 * @returns {string}
 */
export function permissionName(mode) {
  return { 'read-only': '只读审批', project: '项目内自动', full: '完全访问' }[mode] ?? '默认权限';
}

/**
 * Compute the ordinary new-conversation draft thread identifier for the current project.
 * @param {Record<string, any> | null | undefined} value
 * @returns {string}
 */
export const ordinaryDraftThreadId = value =>
  (value?.profileId && value.currentProject?.id ? 'new-' + value.currentProject.id : 'new');

/**
 * Compute the draft storage key for the active conversation or project draft.
 * @param {Record<string, any> | null | undefined} value
 * @returns {string}
 */
export const chatDraftKey = value =>
  `${value?.profileId ?? 'unconfigured'}/${value?.activeThread ?? ordinaryDraftThreadId(value)}`;

/**
 * Compute the persistence identity for a chat draft.
 * @param {Record<string, any> | null | undefined} value
 * @returns {{ kind: 'chat', profileId: string, threadId: string } | null}
 */
export function chatDraftIdentity(value) {
  if (value?.profileId) {
    return { kind: 'chat', profileId: value.profileId, threadId: value.activeThread ?? ordinaryDraftThreadId(value) };
  }
  if (!value?.activeThread) return { kind: 'chat', profileId: 'unconfigured', threadId: 'new' };
  return null;
}

/**
 * Compute the lookup key for a persisted form draft.
 * @param {{ formId: string, scopeId: string }} identity
 * @returns {string}
 */
export function formDraftKeyOf(identity) {
  return `${identity.formId}/${identity.scopeId}`;
}

/**
 * Update the composer input signal and synchronize the textarea element if mounted.
 * @param {string | null | undefined} text
 */
export function setComposerInputValue(text) {
  const value = String(text ?? '');
  composerInputSignal.value = value;
  if (typeof document !== 'undefined') {
    const el = document.getElementById('message-input');
    if (el && el.value !== value) el.value = value;
  }
  bumpComposerVersion();
}

/**
 * Read the current composer input text from the DOM textarea or signal fallback.
 * @returns {string}
 */
export function getComposerInputValue() {
  if (typeof document !== 'undefined') {
    const el = document.getElementById('message-input');
    if (el) return el.value;
  }
  return composerInputSignal.value;
}

/**
 * Signal all open composer popover menus to close.
 */
export function closeComposerMenus() {
  composerMenusCloseTickSignal.value += 1;
}

/**
 * Synchronize composer domain version from a structural host state snapshot
 * only when composer-relevant fields actually changed.
 * @param {Record<string, any> | null | undefined} nextState
 */
export function syncComposerFromHostState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  const defaultsSig = JSON.stringify(nextState.conversationDefaults ?? null);
  if (defaultsSig !== lastConversationDefaultsSignature) {
    lastConversationDefaultsSignature = defaultsSig;
    conversationDefaultsVersionSignal.value += 1;
  }
  const relaySig = JSON.stringify(nextState.harness?.relayCatalog ?? null);
  if (relaySig !== lastRelayCatalogSignature) {
    lastRelayCatalogSignature = relaySig;
    relayModelsVersionSignal.value += 1;
  }
  const sig = JSON.stringify([
    nextState.profileId ?? null,
    nextState.phase ?? null,
    nextState.hasKey ?? false,
    nextState.chatPaused ?? false,
    nextState.activeThread ?? null,
    nextState.activeTurn ?? null,
    nextState.activeTurnStopping ?? false,
    nextState.lastUsedModel ?? null,
    nextState.conversationDefaults ?? null,
    nextState.modelSelection ?? null,
    nextState.harness?.compaction ?? null,
    nextState.projectSnapshots?.busy ?? false,
    nextState.currentProject?.id ?? null,
  ]);
  if (sig !== lastComposerSignature) {
    lastComposerSignature = sig;
    composerVersionSignal.value += 1;
  }
}

/**
 * Reset composer domain signals (primarily for tests).
 */
export function resetComposerStore() {
  composerVersionSignal.value = 0;
  composerInputSignal.value = '';
  composerAttachmentsSignal.value = [];
  composingNewSignal.value = false;
  analysisDraftSignal.value = false;
  composerTransitionSignal.value = false;
  draftTransitionSignal.value = false;
  unassignedMergingSignal.value = false;
  readingComposerImagesSignal.value = false;
  savingComposerPreferenceSignal.value = false;
  draftWriteStatusSignal.value = { pending: false, error: null };
  draftPendingVisibleSignal.value = false;
  followupsVersionSignal.value = 0;
  workspaceConflictSignal.value = null;
  sendingThreadSignal.value = null;
  pendingModelSignal.value = undefined;
  pendingPermissionSignal.value = undefined;
  reasoningPendingSignal.value = undefined;
  modelCompareVisibleSignal.value = false;
  modelCompareDialogSignal.value = { open: false, columns: [] };
  composerActionHarnessNoteSignal.value = '';
  composerMenusCloseTickSignal.value = 0;
  relayModelsVersionSignal.value = 0;
  conversationDefaultsVersionSignal.value = 0;
  draftWorkspacesVersionSignal.value = 0;
  extraChatDraftSignal.value = null;
  composerNoticeSignal.value = { open: false, category: 'unknown', text: '', detail: '', seq: 0 };
  newDraftPresets.clear();
  newDraftWorkspaces.clear();
  pendingConversationDefaults.clear();
  attachmentDrafts.clear();
  followups.clear();
  acceptedDrafts.clear();
  lastComposerSignature = '';
  lastConversationDefaultsSignature = '';
  lastRelayCatalogSignature = '';
}
