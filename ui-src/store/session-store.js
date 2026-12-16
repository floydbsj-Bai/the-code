/**
 * Session domain store: active thread/session signals, profile-isolated LRU
 * message map, per-item streaming signals, incremental delta patcher, friendly
 * recovery notice state, and pagination/window helpers.
 *
 * Isolation guarantee: `applyStreamDelta()` ONLY updates message items,
 * per-item streaming signals, and `messagesVersionSignal` — never triggering
 * unrelated domain signals or full-app re-render ticks.
 */
import { signal } from '@preact/signals';

/**
 * @typedef {object} SessionMessageItem
 * @property {string} id
 * @property {string} type
 * @property {'user' | 'assistant' | 'activity'} [role]
 * @property {string} [turnId]
 * @property {string} [clientId]
 * @property {string} [status]
 * @property {string} [text]
 * @property {string} [output]
 * @property {string} [command]
 * @property {Array<object>} [changes]
 * @property {Array<object>} [plan]
 * @property {Array<object>} [images]
 */

/**
 * @typedef {object} SessionDeltaPacket
 * @property {number} [seq]
 * @property {number} [sequence]
 * @property {number} [deltaSequence]
 * @property {'item.delta' | 'item.upsert' | 'turn.status'} [kind]
 * @property {string | null} [profileId]
 * @property {string | null} threadId
 * @property {string | null} [turnId]
 * @property {string | null} [itemId]
 * @property {string | null} [field]
 * @property {string | null} [delta]
 * @property {string} [itemType]
 * @property {'user' | 'assistant' | 'activity'} [role]
 * @property {number} [summaryIndex]
 * @property {string} [method]
 * @property {Record<string, any>} [params]
 * @property {SessionMessageItem} [item]
 * @property {string} [status]
 */

/**
 * @typedef {object} RecoveryNotice
 * @property {string} code
 * @property {'error' | 'warning' | 'info'} [tone]
 * @property {string} title
 * @property {string} message
 * @property {string} [threadId]
 * @property {boolean} canRetry
 * @property {boolean} [canDirectRetry]
 * @property {boolean} [draftFallback]
 * @property {boolean} [hasAttachments]
 * @property {boolean} [promptTruncated]
 * @property {boolean} canRollback
 * @property {string | null} snapshotId
 * @property {string | null} lastPrompt
 * @property {string | null} [lastPromptPreview]
 * @property {string | null} [lastPromptFull]
 * @property {string} [reconciledAt]
 * @property {string} [source]
 */

/**
 * @typedef {object} SessionThreadSummary
 * @property {string} id
 * @property {string} [title]
 * @property {string | null} [projectId]
 * @property {boolean} [archived]
 * @property {string} [model]
 * @property {string} [permission]
 * @property {RecoveryNotice | null} [recoveryNotice]
 */

/**
 * @typedef {object} SessionWindowSlice
 * @property {SessionMessageItem[]} items
 * @property {number} total
 * @property {number} startIndex
 * @property {boolean} hasMore
 * @property {number} remaining
 */

const DELTA_LIMIT = 200_000;
const MAX_SESSION_ITEMS = 500;
const MAX_CACHED_SESSIONS = 64;
const MAX_REASONING_PARTS = 100;
const DEFAULT_WINDOW_SIZE = 80;
const TERMINAL_ITEM_STATUSES = new Set(['completed', 'failed', 'declined', 'interrupted']);

const DELTA_SPEC = new Map([
  ['item/agentMessage/delta', ['agentMessage', 'assistant', 'text', false]],
  ['item/plan/delta', ['plan', 'assistant', 'text', false]],
  ['item/commandExecution/outputDelta', ['commandExecution', 'activity', 'output', true]],
  ['item/fileChange/outputDelta', ['fileChange', 'activity', 'output', true]],
  ['item/reasoning/summaryTextDelta', ['reasoning', 'activity', 'text', false]],
]);

// --- Session Domain Signals ---
/** @type {import('@preact/signals').Signal<string | null>} */
export const activeThreadSignal = signal(null);
/** @type {import('@preact/signals').Signal<string | null>} */
export const activeTurnSignal = signal(null);
/** @type {import('@preact/signals').Signal<SessionThreadSummary[]>} */
export const threadsSignal = signal([]);
/** @type {import('@preact/signals').Signal<SessionMessageItem[]>} */
export const activeItemsSignal = signal([]);
/** @type {import('@preact/signals').Signal<number>} */
export const messagesVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<RecoveryNotice | null>} */
export const recoveryNoticeSignal = signal(null);
/** @type {import('@preact/signals').Signal<Set<string>>} */
export const unreadCompletedThreadsSignal = signal(new Set());
/** @type {import('@preact/signals').Signal<Array<object>>} */
export const catalogRowsSignal = signal([]);
/** @type {import('@preact/signals').Signal<number>} */
export const archivedVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<{ profileId: string, threadId: string, title?: string } | null>} */
export const pendingResumeSignal = signal(null);
/** @type {import('@preact/signals').Signal<boolean>} */
export const showChatActivitySignal = signal(false);
/** @type {import('@preact/signals').Signal<number>} */
export const sessionWindowSizeSignal = signal(DEFAULT_WINDOW_SIZE);

// --- Profile-Isolated Per-Thread Message LRU & Fine-Grained Item Signals ---
/** @type {Map<string, SessionMessageItem[]>} */
export const sessionItemsMap = new Map();
/** @type {Map<string, import('@preact/signals').Signal<SessionMessageItem | null>>} */
export const streamingItemSignals = new Map();
/** @type {Map<string, { top: number, key?: string, offset: number }>} */
export const chatPositions = new Map();
/** @type {Map<string, string[]>} */
const reasoningSummaryParts = new Map();

let currentProfileId = null;
let lastDeltaSequence = 0;
let lastHostSequence = 0;

/**
 * Build a profile-isolated session cache key (`${profileId}::${threadId}`).
 * @param {string | null | undefined} profileId
 * @param {string} threadId
 * @returns {string}
 */
export function sessionCacheKey(profileId, threadId) {
  return `${profileId || '_'}::${threadId}`;
}

/**
 * Build a stable lookup key for a per-item streaming signal.
 * @param {string} profileId
 * @param {string} threadId
 * @param {string} itemId
 * @param {string} [turnId]
 * @returns {string}
 */
function itemSignalKey(profileId, threadId, itemId, turnId = '') {
  const scope = sessionCacheKey(profileId, threadId);
  return turnId ? `${scope}::${turnId}::${itemId}` : `${scope}::${itemId}`;
}

/**
 * Store items for a `(profileId, threadId)` key with bounded LRU eviction.
 * @param {string} key
 * @param {SessionMessageItem[]} items
 */
function setSessionCacheLru(key, items) {
  if (sessionItemsMap.has(key)) sessionItemsMap.delete(key);
  sessionItemsMap.set(key, items);
  while (sessionItemsMap.size > MAX_CACHED_SESSIONS) {
    const oldestKey = sessionItemsMap.keys().next().value;
    if (!oldestKey) break;
    sessionItemsMap.delete(oldestKey);
    const prefix = `${oldestKey}::`;
    for (const sigKey of streamingItemSignals.keys()) {
      if (sigKey.startsWith(prefix)) streamingItemSignals.delete(sigKey);
    }
    for (const partKey of reasoningSummaryParts.keys()) {
      if (partKey.startsWith(prefix)) reasoningSummaryParts.delete(partKey);
    }
  }
}

/**
 * Increment the message-stream version signal without touching unrelated stores.
 * @returns {number}
 */
export function bumpMessagesVersion() {
  messagesVersionSignal.value += 1;
  return messagesVersionSignal.value;
}

/**
 * Read the current item list for a thread from the profile-isolated LRU map.
 * @param {string | null | undefined} threadId
 * @param {string | null | undefined} [profileId]
 * @returns {SessionMessageItem[]}
 */
export function getSessionItems(threadId, profileId = currentProfileId) {
  if (!threadId) return [];
  const key = sessionCacheKey(profileId, threadId);
  const hit = sessionItemsMap.get(key);
  if (hit) {
    sessionItemsMap.delete(key);
    sessionItemsMap.set(key, hit);
    return hit;
  }
  return [];
}

/**
 * Obtain or create a fine-grained signal for a single streaming item so
 * individual message cards can subscribe without full-list re-renders.
 * @param {string} threadId
 * @param {string} itemId
 * @param {string} [turnId]
 * @param {string | null | undefined} [profileId]
 * @returns {import('@preact/signals').Signal<SessionMessageItem | null>}
 */
export function getStreamingItemSignal(threadId, itemId, turnId = '', profileId = currentProfileId) {
  const key = itemSignalKey(profileId, threadId, itemId, turnId);
  let itemSig = streamingItemSignals.get(key);
  if (!itemSig) {
    const existing = getSessionItems(threadId, profileId).find(
      item => item.id === itemId && (!turnId || !item.turnId || item.turnId === turnId),
    ) ?? null;
    itemSig = signal(existing);
    streamingItemSignals.set(key, itemSig);
  }
  return itemSig;
}

/**
 * Update any subscribed fine-grained item signals for an updated item.
 * @param {string | null | undefined} profileId
 * @param {string} threadId
 * @param {SessionMessageItem} item
 */
function notifyStreamingItemSignals(profileId, threadId, item) {
  if (!threadId || !item?.id || !streamingItemSignals.size) return;
  const bareKey = itemSignalKey(profileId, threadId, item.id, '');
  const bareSig = streamingItemSignals.get(bareKey);
  if (bareSig) bareSig.value = item;
  if (item.turnId) {
    const qualifiedKey = itemSignalKey(profileId, threadId, item.id, item.turnId);
    const qualifiedSig = streamingItemSignals.get(qualifiedKey);
    if (qualifiedSig) qualifiedSig.value = item;
  }
}

/**
 * Return a bounded tail window of messages for paginated / virtualized rendering.
 * @param {SessionMessageItem[]} items
 * @param {{ limit?: number, offsetFromEnd?: number }} [options]
 * @returns {SessionWindowSlice}
 */
export function getMessageWindow(items, { limit = sessionWindowSizeSignal.value, offsetFromEnd = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const safeLimit = Math.max(1, Math.floor(Number(limit) || DEFAULT_WINDOW_SIZE));
  const safeOffset = Math.max(0, Math.floor(Number(offsetFromEnd) || 0));
  const endIndex = Math.max(0, total - safeOffset);
  const startIndex = Math.max(0, endIndex - safeLimit);
  return {
    items: list.slice(startIndex, endIndex),
    total,
    startIndex,
    hasMore: startIndex > 0,
    remaining: startIndex,
  };
}

/**
 * Expand the visible message window by `step` messages.
 * @param {number} [step]
 * @returns {number}
 */
export function expandMessageWindow(step = DEFAULT_WINDOW_SIZE) {
  const increment = Math.max(1, Math.floor(Number(step) || DEFAULT_WINDOW_SIZE));
  sessionWindowSizeSignal.value = Math.min(MAX_SESSION_ITEMS, sessionWindowSizeSignal.value + increment);
  return sessionWindowSizeSignal.value;
}

/**
 * Reset the visible message window size (e.g. when switching threads).
 * @param {number} [size]
 * @returns {number}
 */
export function resetMessageWindow(size = DEFAULT_WINDOW_SIZE) {
  sessionWindowSizeSignal.value = Math.max(1, Math.min(MAX_SESSION_ITEMS, Math.floor(Number(size) || DEFAULT_WINDOW_SIZE)));
  return sessionWindowSizeSignal.value;
}

/**
 * Clear the unread indicator for a completed thread.
 * @param {string | null | undefined} threadId
 */
export function markThreadRead(threadId) {
  if (!threadId) return;
  const current = unreadCompletedThreadsSignal.value;
  if (!current.has(threadId)) return;
  const next = new Set(current);
  next.delete(threadId);
  unreadCompletedThreadsSignal.value = next;
}

/**
 * Set the active thread's human-friendly recovery notice.
 * @param {RecoveryNotice | null} notice
 */
export function setRecoveryNotice(notice) {
  recoveryNoticeSignal.value = notice ?? null;
}

/**
 * Clear the active thread's recovery notice if it matches `threadId` (or unconditionally when omitted).
 * @param {string | null} [threadId]
 */
export function clearRecoveryNotice(threadId = null) {
  const current = recoveryNoticeSignal.value;
  if (!current) return;
  if (threadId && current.threadId && current.threadId !== threadId) return;
  recoveryNoticeSignal.value = null;
}

/**
 * Reset the monotonic delta sequence watermark (e.g. on reconnect).
 */
export function resetDeltaSequence() {
  lastDeltaSequence = 0;
}

/**
 * Locate an existing item index using strict `turnId`+`id` correlation.
 * When `turnId` is omitted, requires an unambiguous single match so multi-turn
 * reused item IDs can never cross-contaminate.
 * @param {SessionMessageItem[]} items
 * @param {string} itemId
 * @param {string | undefined} turnId
 * @returns {number}
 */
function findItemIndex(items, itemId, turnId) {
  if (turnId) {
    const exact = items.findIndex(item => item.id === itemId && item.turnId === turnId);
    if (exact >= 0) return exact;
    const untagged = items.flatMap((item, i) => (item.id === itemId && !item.turnId ? [i] : []));
    return untagged.length === 1 ? untagged[0] : -1;
  }
  const matches = items.flatMap((item, i) => (item.id === itemId ? [i] : []));
  return matches.length === 1 ? matches[0] : -1;
}

/**
 * Synchronize session domain signals from an authoritative host state snapshot.
 * Protects already-merged streaming items against older snapshots (`next.deltaSequence < lastDeltaSequence`)
 * and isolates/clears per-thread caches when switching profiles.
 * @param {Record<string, any> | null | undefined} nextState
 * @param {{ reconnect?: boolean }} [options]
 */
export function syncSessionFromHostState(nextState, { reconnect = false } = {}) {
  if (!nextState || typeof nextState !== 'object') return;
  const nextProfileId = nextState.profileId ?? null;
  const profileChanged = currentProfileId !== null && nextProfileId !== currentProfileId;

  if (profileChanged) {
    sessionItemsMap.clear();
    streamingItemSignals.clear();
    reasoningSummaryParts.clear();
    lastDeltaSequence = 0;
  }
  currentProfileId = nextProfileId;
  if (reconnect) lastDeltaSequence = 0;

  const prevHostSeq = lastHostSequence;
  const nextHostSeq = Number.isSafeInteger(nextState.sequence) ? nextState.sequence : null;
  const nextDeltaSeq = Number.isSafeInteger(nextState.deltaSequence) ? nextState.deltaSequence : null;

  const nextThread = nextState.activeThread ?? null;
  const prevThread = activeThreadSignal.value;
  const threadChanged = prevThread !== nextThread || profileChanged;
  if (threadChanged) {
    activeThreadSignal.value = nextThread;
    resetMessageWindow(DEFAULT_WINDOW_SIZE);
  }

  const nextTurn = nextState.activeTurn ?? null;
  if (activeTurnSignal.value !== nextTurn) {
    activeTurnSignal.value = nextTurn;
  }

  if (Array.isArray(nextState.threads)) {
    threadsSignal.value = nextState.threads;
  }

  const nextNotice = nextState.recoveryNotice ?? null;
  const prevNotice = recoveryNoticeSignal.value;
  if (JSON.stringify(prevNotice) !== JSON.stringify(nextNotice)) {
    recoveryNoticeSignal.value = nextNotice;
  }

  const key = nextThread ? sessionCacheKey(nextProfileId, nextThread) : null;
  const staleDeltaSnapshot = Boolean(
    !reconnect
    && !threadChanged
    && key
    && nextDeltaSeq !== null
    && nextDeltaSeq < lastDeltaSequence
    && sessionItemsMap.has(key),
  );

  if (nextHostSeq !== null && (reconnect || nextHostSeq > prevHostSeq)) {
    lastHostSequence = nextHostSeq;
  }
  if (nextDeltaSeq !== null && (reconnect || nextDeltaSeq > lastDeltaSequence)) {
    lastDeltaSequence = nextDeltaSeq;
  }

  if (nextThread && key) {
    if (staleDeltaSnapshot) {
      // Preserve already-merged streaming items so a delayed snapshot never rolls back text.
      const merged = sessionItemsMap.get(key) ?? [];
      nextState.items = merged;
      activeItemsSignal.value = merged;
      return;
    }
    const nextItems = Array.isArray(nextState.items) ? nextState.items : [];
    setSessionCacheLru(key, nextItems);
    if (reasoningSummaryParts.size) {
      const scopePrefix = `${key}::`;
      const activePartKeys = new Set();
      for (const item of nextItems) {
        if (!item?.id || TERMINAL_ITEM_STATUSES.has(item.status)) continue;
        activePartKeys.add(itemSignalKey(nextProfileId, nextThread, item.id, ''));
        if (item.turnId) {
          activePartKeys.add(itemSignalKey(nextProfileId, nextThread, item.id, item.turnId));
        }
      }
      for (const partKey of reasoningSummaryParts.keys()) {
        if (partKey.startsWith(scopePrefix) && !activePartKeys.has(partKey)) {
          reasoningSummaryParts.delete(partKey);
        }
      }
    }
    activeItemsSignal.value = nextItems;
    if (streamingItemSignals.size) {
      for (const item of nextItems) {
        notifyStreamingItemSignals(nextProfileId, nextThread, item);
      }
    }
    messagesVersionSignal.value += 1;
  } else if (threadChanged) {
    activeItemsSignal.value = [];
    messagesVersionSignal.value += 1;
  }
}

/** Alias for `syncSessionFromHostState`. */
export const applySnapshot = syncSessionFromHostState;

/**
 * Apply an incremental streaming delta packet to ONLY the target item and
 * `messagesVersionSignal`, breaking the full-app recompute cascade.
 *
 * Accepts both V3 compact delta packets (`{ seq, kind, profileId, threadId, turnId, itemId, field, delta }`)
 * and legacy delta packets (`{ sequence, deltaSequence, threadId, method, params }`).
 *
 * @param {SessionDeltaPacket | null | undefined} ev
 * @param {{ getHostState?: () => (Record<string, any> | null), onMessagesUpdated?: (info: { restoring: boolean, delta: SessionDeltaPacket }) => void }} [options]
 * @returns {boolean} True when the delta mutated session state.
 */
export function applyStreamDelta(ev, options = {}) {
  if (!ev || typeof ev !== 'object') return false;
  const hostState = typeof options.getHostState === 'function' ? options.getHostState() : null;
  const effectiveProfileId = currentProfileId ?? hostState?.profileId ?? null;

  // Reject cross-profile delta packets before advancing sequence watermarks.
  if (typeof ev.profileId === 'string' && ev.profileId && effectiveProfileId && ev.profileId !== effectiveProfileId) {
    return false;
  }

  const activeThread = activeThreadSignal.value ?? hostState?.activeThread ?? null;
  const threadId = typeof ev.threadId === 'string' && ev.threadId ? ev.threadId : null;
  if (!threadId) return false;

  const currentHostSeq = Number.isSafeInteger(hostState?.sequence) ? hostState.sequence : lastHostSequence;
  if (Number.isSafeInteger(ev.sequence) && Number.isSafeInteger(currentHostSeq) && ev.sequence < currentHostSeq) {
    return false;
  }
  const incomingSeq = Number.isSafeInteger(ev.seq)
    ? ev.seq
    : Number.isSafeInteger(ev.deltaSequence)
      ? ev.deltaSequence
      : null;
  if (incomingSeq !== null && incomingSeq <= lastDeltaSequence) {
    return false;
  }

  const commitSeq = () => {
    if (incomingSeq !== null && incomingSeq > lastDeltaSequence) {
      lastDeltaSequence = incomingSeq;
    }
  };

  if (ev.kind === 'turn.status') {
    const status = typeof ev.delta === 'string' ? ev.delta : (typeof ev.status === 'string' ? ev.status : '');
    if (!status) return false;
    commitSeq();
    if (threadId === activeThread) {
      const eventTurnId = typeof ev.turnId === 'string' && ev.turnId ? ev.turnId : null;
      if (status === 'inProgress' && eventTurnId) {
        activeTurnSignal.value = eventTurnId;
      } else if (TERMINAL_ITEM_STATUSES.has(status)) {
        // Only clear activeTurnSignal if the terminal event matches the active turn (or has no turnId).
        if (!eventTurnId || !activeTurnSignal.value || eventTurnId === activeTurnSignal.value) {
          activeTurnSignal.value = null;
        }
      }
      messagesVersionSignal.value += 1;
      options.onMessagesUpdated?.({ restoring: false, delta: ev });
      return true;
    }
    return false;
  }

  const cacheProfileId = effectiveProfileId ?? (typeof ev.profileId === 'string' ? ev.profileId : null);
  const cacheKey = sessionCacheKey(cacheProfileId, threadId);
  const baseItems = sessionItemsMap.get(cacheKey)
    ?? (hostState?.activeThread === threadId && Array.isArray(hostState.items) ? hostState.items : []);

  if (ev.kind === 'item.upsert') {
    const incoming = ev.item;
    if (!incoming || typeof incoming !== 'object' || typeof incoming.id !== 'string' || !incoming.id) return false;
    commitSeq();
    const items = [...baseItems];
    const turnId = typeof incoming.turnId === 'string' && incoming.turnId
      ? incoming.turnId
      : (typeof ev.turnId === 'string' && ev.turnId ? ev.turnId : undefined);
    const idx = findItemIndex(items, incoming.id, turnId);
    const nextItem = {
      ...incoming,
      ...(turnId && !incoming.turnId ? { turnId } : {}),
    };
    if (idx >= 0) items[idx] = nextItem;
    else items.push(nextItem);
    if (TERMINAL_ITEM_STATUSES.has(nextItem.status) && reasoningSummaryParts.size) {
      reasoningSummaryParts.delete(itemSignalKey(cacheProfileId, threadId, nextItem.id, ''));
      if (turnId) {
        reasoningSummaryParts.delete(itemSignalKey(cacheProfileId, threadId, nextItem.id, turnId));
      }
    }
    const bounded = items.length > MAX_SESSION_ITEMS ? items.slice(-MAX_SESSION_ITEMS) : items;
    setSessionCacheLru(cacheKey, bounded);
    notifyStreamingItemSignals(cacheProfileId, threadId, nextItem);
    if (threadId === activeThread) {
      if (hostState && hostState.activeThread === threadId) hostState.items = bounded;
      activeItemsSignal.value = bounded;
      messagesVersionSignal.value += 1;
      options.onMessagesUpdated?.({ restoring: false, delta: ev });
    }
    return true;
  }

  // Filter out non-summary raw reasoning text deltas (aligned with execution-items.mjs).
  if (ev.method === 'item/reasoning/textDelta') return false;

  // `item.delta` (V3 compact packet) or legacy `{ method, params }` delta packet.
  const spec = typeof ev.method === 'string' ? DELTA_SPEC.get(ev.method) : null;
  const legacyParams = ev.params && typeof ev.params === 'object' ? ev.params : null;
  const isCompactDelta = ev.kind === 'item.delta' || (!ev.kind && typeof ev.itemId === 'string' && typeof ev.delta === 'string');
  if (!isCompactDelta && !spec) return false;

  const itemId = typeof ev.itemId === 'string' && ev.itemId
    ? ev.itemId
    : (typeof legacyParams?.itemId === 'string' && legacyParams.itemId ? legacyParams.itemId : '');
  const chunk = typeof ev.delta === 'string'
    ? ev.delta
    : (typeof legacyParams?.delta === 'string' ? legacyParams.delta : '');
  if (!itemId || !chunk) return false;

  const turnId = typeof ev.turnId === 'string' && ev.turnId
    ? ev.turnId
    : (typeof legacyParams?.turnId === 'string' && legacyParams.turnId ? legacyParams.turnId : undefined);
  const field = typeof ev.field === 'string' && ev.field
    ? ev.field
    : (spec?.[2] ?? 'text');
  const itemType = typeof ev.itemType === 'string' && ev.itemType
    ? ev.itemType
    : (spec?.[0] ?? (field === 'output' ? 'commandExecution' : 'agentMessage'));
  const role = ev.role ?? spec?.[1] ?? (field === 'output' ? 'activity' : 'assistant');
  const keepTail = field === 'output' || Boolean(spec?.[3]);
  const rawSummaryIndex = ev.summaryIndex ?? legacyParams?.summaryIndex;
  const isReasoningSummary = itemType === 'reasoning' || ev.method === 'item/reasoning/summaryTextDelta';

  if (isReasoningSummary && rawSummaryIndex !== undefined) {
    if (!Number.isInteger(rawSummaryIndex) || rawSummaryIndex < 0 || rawSummaryIndex >= MAX_REASONING_PARTS) {
      return false;
    }
  }

  const items = [...baseItems];
  const idx = findItemIndex(items, itemId, turnId);
  if (idx >= 0) {
    const existing = items[idx];
    if (TERMINAL_ITEM_STATUSES.has(existing.status)) return false;
    if (existing.type && itemType && existing.type !== itemType) return false;
  } else if (!turnId && items.filter(value => value.id === itemId).length > 1) {
    return false;
  }

  // Payload validated: now safely advance monotonic watermark.
  commitSeq();

  let updatedItem;
  if (isReasoningSummary && Number.isInteger(rawSummaryIndex)) {
    const partsKey = itemSignalKey(cacheProfileId, threadId, itemId, turnId || '');
    const existing = idx >= 0 ? items[idx] : null;
    const prevParts = reasoningSummaryParts.get(partsKey)
      ?? (existing?.text ? existing.text.split('\n') : []);
    const parts = [...prevParts];
    parts[rawSummaryIndex] = ((parts[rawSummaryIndex] ?? '') + chunk).slice(0, DELTA_LIMIT);
    reasoningSummaryParts.set(partsKey, parts);
    const joined = parts.map(p => p ?? '').join('\n').slice(0, DELTA_LIMIT);
    updatedItem = existing
      ? { ...existing, text: joined }
      : {
          id: itemId,
          type: 'reasoning',
          role: 'activity',
          text: joined,
          ...(turnId ? { turnId } : {}),
          status: 'inProgress',
        };
    if (idx >= 0) items[idx] = updatedItem;
    else items.push(updatedItem);
  } else if (idx >= 0) {
    const existing = items[idx];
    const prevText = typeof existing[field] === 'string' ? existing[field] : '';
    const combined = prevText + chunk;
    const nextVal = combined.length > DELTA_LIMIT
      ? (keepTail ? combined.slice(-DELTA_LIMIT) : combined.slice(0, DELTA_LIMIT))
      : combined;
    updatedItem = { ...existing, [field]: nextVal };
    items[idx] = updatedItem;
  } else {
    const nextVal = chunk.length > DELTA_LIMIT
      ? (keepTail ? chunk.slice(-DELTA_LIMIT) : chunk.slice(0, DELTA_LIMIT))
      : chunk;
    updatedItem = {
      id: itemId,
      type: itemType,
      role,
      text: field === 'text' ? nextVal : '',
      ...(field === 'output' ? { output: nextVal } : {}),
      ...(turnId ? { turnId } : {}),
      status: 'inProgress',
    };
    items.push(updatedItem);
  }

  const bounded = items.length > MAX_SESSION_ITEMS ? items.slice(-MAX_SESSION_ITEMS) : items;
  setSessionCacheLru(cacheKey, bounded);
  notifyStreamingItemSignals(cacheProfileId, threadId, updatedItem);

  if (threadId === activeThread) {
    if (hostState && hostState.activeThread === threadId) {
      hostState.items = bounded;
    }
    activeItemsSignal.value = bounded;
    messagesVersionSignal.value += 1;
    options.onMessagesUpdated?.({ restoring: false, delta: ev });
  }
  return true;
}

/**
 * Reset all session store state (used in tests and full app disposal).
 */
export function resetSessionStore() {
  activeThreadSignal.value = null;
  activeTurnSignal.value = null;
  threadsSignal.value = [];
  activeItemsSignal.value = [];
  messagesVersionSignal.value = 0;
  recoveryNoticeSignal.value = null;
  unreadCompletedThreadsSignal.value = new Set();
  catalogRowsSignal.value = [];
  archivedVersionSignal.value = 0;
  pendingResumeSignal.value = null;
  showChatActivitySignal.value = false;
  sessionWindowSizeSignal.value = DEFAULT_WINDOW_SIZE;
  sessionItemsMap.clear();
  streamingItemSignals.clear();
  chatPositions.clear();
  reasoningSummaryParts.clear();
  currentProfileId = null;
  lastDeltaSequence = 0;
  lastHostSequence = 0;
}
