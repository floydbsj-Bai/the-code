import { useEffect, useRef, useState } from 'preact/hooks';
import { parsePreferenceCommand } from '@ui/preference-command.mjs';
import { reasoningChoices, relayCatalogMessage, relayCatalogModels, relayModelId } from '@ui/relay-models.mjs';
import { draftSendBlockReason, projectFocusAfterResume } from '@ui/workflow.mjs';
import { copyText } from '@ui/messages.mjs';
import { Icon } from './Icons.jsx';
import { ProjectIcon } from './ProjectIcon.jsx';
import { resolveEngineBrand } from '../lib/engine-brand.js';
import { detectKeyChanges } from '../lib/change-notice.js';
import {
  evaluateSendGate,
  isRelayHandoffConfirmed,
  resolveEffectivePermission,
} from '../lib/send-gate.js';
import {
  $,
  acceptedDrafts,
  action,
  activeEngineCapabilities,
  activeEngineKind,
  addAttachment,
  addComposerImages,
  attachmentDrafts,
  busyMethodSignal,
  busySignal,
  canChooseDraftWorkspace,
  canCompactActiveThread,
  canStopComposerTurn,
  changeConversationDefault,
  channelOnlineSignal,
  chatDraftKey,
  cleanupInvalidProject,
  compactActiveThread,
  composerActionHarnessNoteSignal,
  composerAttachmentsSignal,
  composerHasRunningTurn,
  composerInputSignal,
  composerMenusCloseTickSignal,
  composerModelId,
  composerNoticeSignal,
  composerReasoningEffort,
  composerRelayModels,
  composerTransitionSignal,
  composingNewSignal,
  controlPendingSignal,
  conversationDefault,
  conversationDefaultsVersionSignal,
  createThread,
  deleteFollowup,
  dismissComposerNotice,
  displayProjectPath,
  draftTransitionSignal,
  draftWorkspace,
  draftWorkspacesVersionSignal,
  draftWriteStatusSignal,
  extraChatDraftSignal,
  folderMenuToggleTickSignal,
  followups,
  followupsVersionSignal,
  getAttachmentDraftKey,
  getBridge,
  getComposerInputValue,
  getDraftPersistence,
  getRouteRevision,
  getState,
  gitMetaSignal,
  go,
  hooks,
  hostStateSignal,
  isArchivedComposer,
  leavePluginAnalysisDraft,
  maintenanceRunning,
  modelDisplayName,
  mountOrSwitchFolder,
  newDraftKey,
  newDraftWorkspaces,
  openRightPaneTab,
  pageSignal,
  permissionName,
  providersSummarySignal,
  showReadOnlyPermissionSignal,
  showMultiRelayModelsSignal,
  getThreadKeyChangeBaseline,
  setThreadKeyChangeBaseline,
  projectFocusSignal,
  projectNameOf,
  quotaPopoverOpenSignal,
  readingComposerImagesSignal,
  reasoningNames,
  refreshGitMeta,
  relayModelsVersionSignal,
  rememberChat,
  removeAttachment,
  render,
  renderControls,
  restoreFollowup,
  saveComposingDraft,
  savingComposerPreferenceSignal,
  selectDraftWorkspace,
  selectOrMoveProject,
  sendConnectionBlocker,
  setComposerAttachments,
  setComposerInputValue,
  showSettings,
  steerNowFollowup,
  steeringAvailable,
  stopComposerTurn,
  submitSteering,
  toast,
  tokenLabel,
  ui,
  analysisDraftSignal,
  workspaceConflictSignal,
  sendingThreadSignal,
} from '../store/app-store.js';
import {
  clearComposerQuotes,
  composePromptWithQuotes,
  composerFocusRequestSignal,
  composerQuotesSignal,
  quoteKindLabel,
  removeComposerQuote,
  removeComposerQuotesByIds,
  restoreComposerQuotes,
} from '../store/composer-quotes.js';

const MODEL_SCOPE_STORAGE_KEY = 'thecode.modelScopeByThread.v1';
const DRAFT_PINNED_STORAGE_KEY = 'thecode.draftPinnedModel.v1';
const MAX_PERSISTED_SCOPES = 120;
const MAX_PERSISTED_DRAFT_PINS = 40;
const threadModelScopeMap = new Map();
const draftPinnedChoiceMap = new Map();
const acceptedQuoteSnapshots = new Map();
const pendingRestoredQuotesByThread = new Map();

function safeModelScopeStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readStoredJsonRecord(storageKey, storage) {
  try {
    const store = safeModelScopeStorage(storage);
    const raw = store?.getItem?.(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredJsonRecord(storageKey, record, storage) {
  try {
    const store = safeModelScopeStorage(storage);
    store?.setItem?.(storageKey, JSON.stringify(record));
  } catch {
    // Ignore storage quota or private mode errors; in-memory Map stays authoritative.
  }
}

function sanitizeDraftPinnedEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model || model.length > 500) return null;
  let choice = null;
  if (raw.choice !== null && raw.choice !== undefined) {
    if (typeof raw.choice !== 'object' || Array.isArray(raw.choice)) return null;
    const relayId = typeof raw.choice.relayId === 'string' ? raw.choice.relayId.trim() : '';
    const choiceModel = typeof raw.choice.model === 'string' ? raw.choice.model.trim() : '';
    if (!relayId || !choiceModel || choiceModel.length > 500) return null;
    choice = { relayId, model: choiceModel };
  }
  return { model, choice };
}

export function makeModelScopeKey({ profileId = null, threadId = null, composingNew = false, draftKey = '' } = {}) {
  const pid = profileId || 'default';
  if (!composingNew && threadId) return `${pid}:thread:${threadId}`;
  return `${pid}:draft:${draftKey || 'new'}`;
}

export function readPersistedModelScope(scopeKey, { pinned = false, storage } = {}) {
  if (scopeKey && threadModelScopeMap.has(scopeKey)) {
    return threadModelScopeMap.get(scopeKey);
  }
  if (scopeKey) {
    const record = readStoredJsonRecord(MODEL_SCOPE_STORAGE_KEY, storage);
    const stored = record[scopeKey];
    if (stored === 'thread' || stored === 'default') {
      threadModelScopeMap.set(scopeKey, stored);
      return stored;
    }
  }
  return pinned ? 'thread' : 'default';
}

export function writePersistedModelScope(scopeKey, scope, { storage } = {}) {
  const normalized = scope === 'default' ? 'default' : 'thread';
  if (!scopeKey) return normalized;
  if (threadModelScopeMap.has(scopeKey)) threadModelScopeMap.delete(scopeKey);
  threadModelScopeMap.set(scopeKey, normalized);
  while (threadModelScopeMap.size > MAX_PERSISTED_SCOPES) {
    const oldest = threadModelScopeMap.keys().next().value;
    if (oldest === undefined) break;
    threadModelScopeMap.delete(oldest);
  }
  const record = readStoredJsonRecord(MODEL_SCOPE_STORAGE_KEY, storage);
  delete record[scopeKey];
  record[scopeKey] = normalized;
  const keys = Object.keys(record);
  if (keys.length > MAX_PERSISTED_SCOPES) {
    for (const k of keys.slice(0, keys.length - MAX_PERSISTED_SCOPES)) {
      delete record[k];
    }
  }
  writeStoredJsonRecord(MODEL_SCOPE_STORAGE_KEY, record, storage);
  return normalized;
}

export function readDraftPinnedChoice(scopeKey, { storage } = {}) {
  if (!scopeKey) return null;
  if (draftPinnedChoiceMap.has(scopeKey)) {
    return draftPinnedChoiceMap.get(scopeKey);
  }
  const record = readStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, storage);
  const validated = sanitizeDraftPinnedEntry(record[scopeKey]);
  if (validated) {
    draftPinnedChoiceMap.set(scopeKey, validated);
    return validated;
  }
  return null;
}

export function writeDraftPinnedChoice(scopeKey, entry, { storage } = {}) {
  if (!scopeKey) return null;
  const validated = sanitizeDraftPinnedEntry(entry);
  const record = readStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, storage);
  if (!validated) {
    draftPinnedChoiceMap.delete(scopeKey);
    if (scopeKey in record) {
      delete record[scopeKey];
      writeStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, record, storage);
    }
    return null;
  }
  if (draftPinnedChoiceMap.has(scopeKey)) draftPinnedChoiceMap.delete(scopeKey);
  draftPinnedChoiceMap.set(scopeKey, validated);
  while (draftPinnedChoiceMap.size > MAX_PERSISTED_DRAFT_PINS) {
    const oldest = draftPinnedChoiceMap.keys().next().value;
    if (oldest === undefined) break;
    draftPinnedChoiceMap.delete(oldest);
  }
  delete record[scopeKey];
  record[scopeKey] = validated;
  const keys = Object.keys(record);
  if (keys.length > MAX_PERSISTED_DRAFT_PINS) {
    for (const k of keys.slice(0, keys.length - MAX_PERSISTED_DRAFT_PINS)) {
      delete record[k];
    }
  }
  writeStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, record, storage);
  return validated;
}

export function clearDraftPinnedChoice(scopeKey, { storage } = {}) {
  if (!scopeKey) return;
  draftPinnedChoiceMap.delete(scopeKey);
  const record = readStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, storage);
  if (scopeKey in record) {
    delete record[scopeKey];
    writeStoredJsonRecord(DRAFT_PINNED_STORAGE_KEY, record, storage);
  }
}

export function resetPersistedModelScopeStore({ storage } = {}) {
  threadModelScopeMap.clear();
  draftPinnedChoiceMap.clear();
  acceptedQuoteSnapshots.clear();
  pendingRestoredQuotesByThread.clear();
  try {
    const store = safeModelScopeStorage(storage);
    store?.removeItem?.(MODEL_SCOPE_STORAGE_KEY);
    store?.removeItem?.(DRAFT_PINNED_STORAGE_KEY);
  } catch {
    // Ignore cleanup errors.
  }
}

export function recordAcceptedQuoteSnapshot(key, { rawText = '', quotes = [], attachments = [] } = {}) {
  if (!key || !Array.isArray(quotes) || !quotes.length) return;
  acceptedQuoteSnapshots.set(key, Object.freeze({
    rawText: String(rawText ?? ''),
    quotes: Object.freeze(quotes.map(item => ({ ...item }))),
    attachments: Object.freeze([...attachments]),
  }));
}

export function reconcileAcceptedQuoteSnapshots(state, {
  composingNew = false,
  onRestoreQuotes = restoreComposerQuotes,
} = {}) {
  if (!state?.profileId) return;
  const profileId = state.profileId;
  const outcomes = new Map();
  for (const entry of state.terminalThreadOutcomes ?? []) {
    if (entry?.threadId && entry?.outcome) outcomes.set(entry.threadId, entry.outcome);
  }
  if (state.activeThread && state.requestOutcome) {
    outcomes.set(state.activeThread, state.requestOutcome);
  }

  for (const [threadId, outcome] of outcomes) {
    const key = `${profileId}/${threadId}`;
    const snap = acceptedQuoteSnapshots.get(key);
    if (!snap) continue;
    acceptedQuoteSnapshots.delete(key);
    if (outcome !== 'failed') continue;
    const visible = !composingNew && state.activeThread === threadId;
    if (visible) {
      onRestoreQuotes([...snap.quotes]);
    } else {
      pendingRestoredQuotesByThread.set(key, snap);
    }
  }

  if (!composingNew && state.activeThread) {
    const activeKey = `${profileId}/${state.activeThread}`;
    const deferred = pendingRestoredQuotesByThread.get(activeKey);
    if (deferred) {
      pendingRestoredQuotesByThread.delete(activeKey);
      onRestoreQuotes([...deferred.quotes]);
    }
  }
}

export function evaluateNewThreadPinGate(pinResult) {
  if (!pinResult?.ok) {
    return {
      proceed: false,
      notifyMessage: pinResult?.stale ? '' : '固定本会话模型失败，已中止发送并保留全部草稿与引用，请重试。',
    };
  }
  if (pinResult.stale) {
    return { proceed: false, notifyMessage: '' };
  }
  return { proceed: true, notifyMessage: '' };
}

export function extractSentQuoteIds({ retryDraft = null, sentQuotes = [] } = {}) {
  if (Array.isArray(retryDraft?.quoteIds) && retryDraft.quoteIds.length) {
    return retryDraft.quoteIds.filter(Boolean);
  }
  return (Array.isArray(sentQuotes) ? sentQuotes : []).map(item => item?.id).filter(Boolean);
}

export function consumeSentQuotesOnSuccess({
  retryDraft = null,
  sentQuotes = [],
  removeQuotesByIds = removeComposerQuotesByIds,
} = {}) {
  const ids = extractSentQuoteIds({ retryDraft, sentQuotes });
  if (ids.length) {
    removeQuotesByIds(ids);
  }
  return ids;
}

export async function pinDraftModelToCreatedThread({
  profileId,
  createdThreadId,
  sourceScopeKey,
  pinnedDraftChoice,
  afterCreate,
  invokeSetModelChoice,
  getLatestState,
  isStillComposingNew,
  storage,
}) {
  if (!pinnedDraftChoice?.model) return { ok: true, stale: false };
  const nextThreadScopeKey = makeModelScopeKey({
    profileId,
    threadId: createdThreadId,
    composingNew: false,
  });
  const choiceToPin = pinnedDraftChoice.choice
    || (afterCreate?.modelSelection?.choice?.relayId
      ? { relayId: afterCreate.modelSelection.choice.relayId, model: pinnedDraftChoice.model }
      : null);

  if (afterCreate?.modelSelection && choiceToPin) {
    const pinnedRes = await invokeSetModelChoice({
      profileId,
      scope: 'thread',
      threadId: createdThreadId,
      choice: choiceToPin,
    });
    const latest = getLatestState();
    const stale = !latest
      || latest.profileId !== profileId
      || latest.activeThread !== createdThreadId
      || !isStillComposingNew();
    if (!pinnedRes) {
      // Failed to pin: preserve draft pinned choice so the user can retry cleanly.
      return { ok: false, stale };
    }
    writePersistedModelScope(nextThreadScopeKey, 'thread', { storage });
    clearDraftPinnedChoice(sourceScopeKey, { storage });
    return { ok: true, stale };
  }

  writePersistedModelScope(nextThreadScopeKey, 'thread', { storage });
  clearDraftPinnedChoice(sourceScopeKey, { storage });
  return { ok: true, stale: false };
}

export async function queueSteeringPromptWithQuotes({
  state,
  rawText,
  sentQuotes,
  attachments,
  canQueueNow,
  followupsMap,
  invokeFollowupSave,
  getLatestState,
  getCurrentInputValue,
  setInputValue,
  rememberDraft,
  fitInput,
  getCurrentAttachments,
  setAttachments,
  removeQuotesByIds = removeComposerQuotesByIds,
  bumpFollowupsVersion,
  notifyRenderControls,
  notifyToast,
}) {
  const quotesSnapshot = Array.isArray(sentQuotes) ? [...sentQuotes] : [];
  const sentQuoteIds = quotesSnapshot.map(q => q.id);
  const attachmentsSnapshot = Array.isArray(attachments) ? [...attachments] : [];
  const composed = composePromptWithQuotes(quotesSnapshot, rawText);
  if (!canQueueNow || (!composed.trim() && !attachmentsSnapshot.length)) return false;
  if (followupsMap.size >= 32) {
    notifyToast?.('待处理的排队消息已满。');
    return false;
  }

  const requestId = crypto.randomUUID();
  const item = {
    profileId: state.profileId,
    threadId: state.activeThread,
    expectedTurnId: state.activeTurn,
    text: composed,
    rawText,
    quotes: quotesSnapshot,
    attachments: attachmentsSnapshot,
    requestId,
    status: 'saving',
  };
  followupsMap.set(requestId, item);
  bumpFollowupsVersion?.();
  notifyRenderControls?.();

  try {
    const savedAttachments = await invokeFollowupSave({
      profileId: item.profileId,
      threadId: item.threadId,
      expectedTurnId: item.expectedTurnId,
      requestId: item.requestId,
      text: item.text,
      attachments: item.attachments,
    });
    item.attachments = savedAttachments ?? item.attachments;
    item.durable = true;
    const latest = getLatestState();
    const stillRunning = latest?.runningThreads?.find(
      turn => turn.threadId === item.threadId && turn.turnId === item.expectedTurnId,
    );
    if (item.status === 'held' || !stillRunning || stillRunning.stopping) {
      item.status = 'held';
      item.reason = item.reason || '当前轮已停止或结束，排队已自动暂停';
    } else {
      item.status = 'waiting';
      item.reason = '';
    }

    // Consume only the exact quote IDs sent in this request (mid-flight new quotes survive intact).
    if (sentQuoteIds.length) {
      removeQuotesByIds(sentQuoteIds);
    }
    if (
      latest?.profileId === item.profileId
      && latest?.activeThread === item.threadId
      && getCurrentInputValue() === rawText
    ) {
      setInputValue('');
      rememberDraft?.(state, '');
      fitInput?.();
    }
    if (attachmentsSnapshot.length) {
      const remaining = getCurrentAttachments().filter(att => !attachmentsSnapshot.includes(att));
      setAttachments(remaining);
    }
    bumpFollowupsVersion?.();
    notifyRenderControls?.();
    return true;
  } catch (error) {
    followupsMap.delete(requestId);
    bumpFollowupsVersion?.();
    notifyRenderControls?.();
    notifyToast?.(`排队保存失败：${error?.message || error}`);
    return false;
  }
}

const COMPOSER_MAX_HEIGHT = 216;
const FOLLOWUP_STATUS_TIPS = {
  saving: '正在加入排队…',
  waiting: '排队中 · 本轮结束后自动发送',
  sending: '正在插队送达…',
  accepted: '已送达',
  held: '已暂停排队 · 点击右侧 ↑ 发送、✎ 编辑或 × 删除',
  rejected: '未能自动送达 · 点击右侧 ↑ 重试、✎ 编辑或 × 删除',
  uncertain: '状态待确认 · 点击右侧 ↑ 重试、✎ 编辑或 × 删除',
};

const ENGINE_GROUP_LABELS = Object.freeze({
  codex: 'Codex',
  'light-chat': '轻聊天',
  acp: 'ACP',
});

function resolveEngineGroupKey(opt, brand) {
  const explicit = String(opt?.engineKind ?? opt?.kind ?? '').trim().toLowerCase();
  if (explicit === 'codex' || explicit === 'light-chat' || explicit === 'acp') return explicit;
  if (brand.engineId === 'codex') return 'codex';
  if (['acp', 'agy', 'claude-code', 'opencode', 'custom-acp'].includes(brand.engineId)) return 'acp';
  if (['light-chat', 'anthropic', 'gemini', 'ollama', 'openai'].includes(brand.engineId)) return 'light-chat';
  return brand.engineId || 'codex';
}

/**
 * Group multi-engine model choices while enforcing the default single-station rule:
 * - When `showMultiRelay === false`: 1 active station per engine, NO station name tail (`hint: ''`).
 * - When `showMultiRelay === true`: expand all stations per engine with `hint: relayName`.
 * @param {Array<object>} options
 * @param {{ showMultiRelay?: boolean, activeRelayId?: string | null, activeProviderId?: string | null }} [config]
 * @returns {Array<{ engineKey: string, label: string, items: Array<object> }>}
 */
export function groupModelChoicesByEngine(options, {
  showMultiRelay = false,
  activeRelayId = null,
  activeProviderId = null,
} = {}) {
  const list = Array.isArray(options) ? options.filter(opt => opt && (opt.choice?.model || opt.model)) : [];
  if (!list.length) return [];

  const groupOrder = [];
  const byGroup = new Map();
  for (const opt of list) {
    const brand = resolveEngineBrand(opt);
    const groupKey = resolveEngineGroupKey(opt, brand);
    if (!byGroup.has(groupKey)) {
      groupOrder.push(groupKey);
      byGroup.set(groupKey, []);
    }
    const isRelay = typeof opt.isOfficial === 'boolean' ? !opt.isOfficial : brand.isRelay;
    const stationId = opt.choice?.relayId ?? opt.relayId ?? opt.providerId ?? opt.relayName ?? 'default';
    byGroup.get(groupKey).push({
      opt,
      model: opt.choice?.model ?? opt.model,
      choice: opt.choice ?? null,
      stationId,
      relayName: typeof opt.relayName === 'string' ? opt.relayName : '',
      available: opt.available !== false,
      brand,
      isRelay,
    });
  }

  return groupOrder.map(groupKey => {
    const rawItems = byGroup.get(groupKey) ?? [];
    let selectedItems = rawItems;
    if (!showMultiRelay) {
      const matchedActive = rawItems.find(item =>
        (activeRelayId && item.stationId === activeRelayId)
        || (activeProviderId && (item.opt.providerId === activeProviderId || item.stationId === activeProviderId)),
      );
      const flaggedActive = rawItems.find(item => item.opt.active === true || item.opt.isActiveStation === true || item.opt.isDefault === true);
      const firstAvailable = rawItems.find(item => item.available);
      const chosenStationId = (matchedActive ?? flaggedActive ?? firstAvailable ?? rawItems[0])?.stationId;
      const seenModels = new Set();
      selectedItems = rawItems.filter(item => {
        if (item.stationId !== chosenStationId) return false;
        if (seenModels.has(item.model)) return false;
        seenModels.add(item.model);
        return true;
      });
    }
    return {
      engineKey: groupKey,
      label: ENGINE_GROUP_LABELS[groupKey] ?? selectedItems[0]?.brand?.engineLabel ?? groupKey,
      items: selectedItems.map(item => ({
        ...item,
        hint: showMultiRelay ? item.relayName : '',
      })),
    };
  }).filter(group => group.items.length > 0);
}

const MENU_TRIGGER_IDS = {
  'permission-menu': 'composer-permission',
  'model-menu': 'composer-model-button',
  'reasoning-menu': 'composer-reasoning',
  'project-menu': 'chip-project',
};

function MenuItem({ label, rawId = '', hint = '', leading = null, checked = false, disabled = false, danger = false, close = true, datasetEffort, onSelect, onCloseMenu }) {
  return (
    <button
      type="button"
      role="menuitem"
      class={danger ? 'menu-item-danger' : undefined}
      data-effort={datasetEffort}
      disabled={disabled}
      onClick={() => {
        if (close) onCloseMenu();
        if (!disabled) onSelect();
      }}
    >
      <span class="menu-check">{checked ? '✓' : ''}</span>
      <span class="menu-main">
        <span class="menu-label-row">
          <span class="menu-label">
            {danger ? <Icon id="i-shield" className="menu-danger-icon" /> : leading}
            {label}
          </span>
          {rawId ? <span class="menu-raw-id mono truncate" title={rawId}>{rawId}</span> : null}
        </span>
        {hint ? <span class="menu-desc">{hint}</span> : null}
      </span>
    </button>
  );
}

export function Composer() {
  void followupsVersionSignal.value;
  void projectFocusSignal.value;
  void relayModelsVersionSignal.value;
  void conversationDefaultsVersionSignal.value;
  void draftWorkspacesVersionSignal.value;
  void extraChatDraftSignal.value;
  const providersSummary = providersSummarySignal.value;

  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const composingNew = composingNewSignal.value;
  const analysisDraft = analysisDraftSignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  const busyMethod = busyMethodSignal.value;
  const controlPending = controlPendingSignal.value;
  const composerTransition = composerTransitionSignal.value;
  const draftTransition = draftTransitionSignal.value;
  const readingImages = readingComposerImagesSignal.value;
  const savingPreferenceInFlight = savingComposerPreferenceSignal.value;
  const inputValue = composerInputSignal.value;
  const attachments = composerAttachmentsSignal.value;
  const draftWriteStatus = draftWriteStatusSignal.value;
  const harnessNote = composerActionHarnessNoteSignal.value;
  const workspaceConflict = workspaceConflictSignal.value;
  const sendingThread = sendingThreadSignal.value;
  const menusCloseTick = composerMenusCloseTickSignal.value;
  const quotes = composerQuotesSignal.value;
  const focusRequestTick = composerFocusRequestSignal.value;

  const draftKey = newDraftKey();
  const isDraftConversation = Boolean(composingNew || !state?.activeThread);
  const modelScopeKey = makeModelScopeKey({
    profileId: state?.profileId,
    threadId: state?.activeThread,
    composingNew,
    draftKey,
  });

  const [openMenu, setOpenMenu] = useState(null);
  const [attachPopoverOpen, setAttachPopoverOpen] = useState(false);
  const [ctxPopoverOpen, setCtxPopoverOpen] = useState(false);
  const [attachPathInput, setAttachPathInput] = useState('');
  const [manualModelInput, setManualModelInput] = useState('');
  const initialPinned = isDraftConversation
    ? Boolean(readDraftPinnedChoice(modelScopeKey)?.model)
    : Boolean(state?.modelSelection?.pinned);
  const [scopeState, setScopeState] = useState(() => ({
    key: modelScopeKey,
    scope: readPersistedModelScope(modelScopeKey, { pinned: initialPinned }),
  }));
  const modelScope = scopeState.key === modelScopeKey
    ? scopeState.scope
    : readPersistedModelScope(modelScopeKey, { pinned: initialPinned });
  const [draftPinTick, setDraftPinTick] = useState(0);
  const [multiRelayChoices, setMultiRelayChoices] = useState(null);
  const [multiRelayLoading, setMultiRelayLoading] = useState(false);
  const [confirmedHandoff, setConfirmedHandoff] = useState(null);
  const [confirmedChangeKey, setConfirmedChangeKey] = useState(null);
  const [slowRestore, setSlowRestore] = useState(false);
  const [slowBackup, setSlowBackup] = useState(false);
  const gitMeta = gitMetaSignal.value;
  const composerNotice = composerNoticeSignal.value;
  const lastChatSend = useRef(null);
  const steeringInFlightRef = useRef(false);
  const [retryingGateway, setRetryingGateway] = useState(false);
  const folderMenuToggleTick = folderMenuToggleTickSignal.value;

  const formRef = useRef(null);
  const inputRef = useRef(null);
  const attachPathRef = useRef(null);
  const ctxBtnRef = useRef(null);
  const ctxPopoverRef = useRef(null);
  const openMenuRef = useRef(openMenu);
  openMenuRef.current = openMenu;
  const ctxOpenRef = useRef(ctxPopoverOpen);
  ctxOpenRef.current = ctxPopoverOpen;
  const lastHandledFocusRef = useRef(focusRequestTick);

  useEffect(() => {
    if (scopeState.key === modelScopeKey) return;
    setScopeState({
      key: modelScopeKey,
      scope: readPersistedModelScope(modelScopeKey, { pinned: initialPinned }),
    });
  }, [modelScopeKey, initialPinned, scopeState.key]);

  useEffect(() => {
    if (!state) return;
    reconcileAcceptedQuoteSnapshots(state, { composingNew });
  }, [state, state?.terminalThreadOutcomes, state?.requestOutcome, state?.activeThread, composingNew]);

  useEffect(() => {
    if (focusRequestTick <= lastHandledFocusRef.current) return;
    lastHandledFocusRef.current = focusRequestTick;
    const el = inputRef.current ?? $('message-input');
    if (!el) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    try { el.setSelectionRange(end, end); } catch { /* Non-selectable element fallback. */ }
  }, [focusRequestTick]);

  const selectModelScope = nextScope => {
    const saved = writePersistedModelScope(modelScopeKey, nextScope);
    setScopeState({ key: modelScopeKey, scope: saved });
  };

  const fitComposerInput = () => {
    const el = inputRef.current ?? $('message-input');
    if (!el || !el.getClientRects().length) return;
    el.style.height = 'auto';
    const ceiling = Math.min(COMPOSER_MAX_HEIGHT, parseFloat(getComputedStyle(el).maxHeight) || COMPOSER_MAX_HEIGHT);
    const next = Math.min(el.scrollHeight, ceiling);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > ceiling ? 'auto' : 'hidden';
  };

  useEffect(() => {
    hooks.fitComposerInput = fitComposerInput;
    hooks.refreshOpenComposerMenus = () => {
      // Preact re-renders open menus reactively via fine-grained signals.
    };
  }, []);

  useEffect(() => {
    setOpenMenu(null);
    setCtxPopoverOpen(false);
  }, [menusCloseTick]);

  useEffect(() => {
    if (folderMenuToggleTick > 0) setOpenMenu('project-menu');
  }, [folderMenuToggleTick]);

  useEffect(() => {
    if (!openMenu) return;
    const menuEl = $(openMenu);
    if (!menuEl) return;
    if (!menuEl.contains(document.activeElement)) {
      menuEl.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [openMenu]);

  useEffect(() => {
    if (attachPopoverOpen) requestAnimationFrame(() => attachPathRef.current?.focus());
  }, [attachPopoverOpen]);

  const showMultiRelay = showMultiRelayModelsSignal.value;
  const activeSelectionRelayId = state?.modelSelection?.choice?.relayId ?? null;
  const isHandoffConfirmedFor = (s) => isRelayHandoffConfirmed(confirmedHandoff, {
    profileId: s?.profileId,
    threadId: s?.activeThread,
    relayId: s?.modelSelection?.choice?.relayId,
  });
  useEffect(() => {
    setConfirmedHandoff(null);
    setConfirmedChangeKey(null);
  }, [state?.profileId, state?.activeThread, activeSelectionRelayId]);

  useEffect(() => {
    if (openMenu !== 'model-menu' || !state?.profileId) return;
    const bridge = getBridge();
    if (typeof bridge?.invoke !== 'function') return;
    if (!showMultiRelay && !state?.modelSelection && !providersSummary?.providers?.length) return;
    let cancelled = false;
    setMultiRelayLoading(true);
    bridge.invoke('modelChoices', { profileId: state.profileId, limit: 100 })
      .then(res => { if (!cancelled) setMultiRelayChoices(res); })
      .catch(() => { if (!cancelled) setMultiRelayChoices(null); })
      .finally(() => { if (!cancelled) setMultiRelayLoading(false); });
    return () => { cancelled = true; };
  }, [openMenu, showMultiRelay, state?.profileId, Boolean(state?.modelSelection), providersSummary]);

  // Global outside-click & Escape handling for composer menus and attach popover.
  useEffect(() => {
    const onPointerDown = event => {
      if (openMenuRef.current && !event.target.closest?.('.menu-wrap')) {
        setOpenMenu(null);
      }
      const popover = $('attach-path-row');
      if (popover && !popover.hidden && !event.target.closest?.('#attach-path-row') && !event.target.closest?.('#composer-attach')) {
        setAttachPopoverOpen(false);
      }
    };
    const onKeyDown = event => {
      const menu = event.target.closest?.('.composer-menu');
      if (menu && !menu.hidden) {
        const items = [...menu.querySelectorAll('button:not(:disabled)')];
        const index = items.indexOf(document.activeElement);
        if (!event.target.matches('input,textarea') && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && items.length) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0
            : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          const trigger = $(MENU_TRIGGER_IDS[menu.id]);
          setOpenMenu(null);
          trigger?.focus({ preventScroll: true });
          requestAnimationFrame(() => {
            if (!openMenuRef.current) trigger?.focus({ preventScroll: true });
          });
          return;
        }
      }
      if (event.key === 'Escape' && openMenuRef.current) {
        event.preventDefault();
        event.stopPropagation();
        const trigger = $(MENU_TRIGGER_IDS[openMenuRef.current]);
        setOpenMenu(null);
        trigger?.focus({ preventScroll: true });
        requestAnimationFrame(() => {
          if (!openMenuRef.current) trigger?.focus({ preventScroll: true });
        });
        return;
      }
      if (event.key === 'Escape') {
        const popover = $('attach-path-row');
        if (popover && !popover.hidden) {
          event.preventDefault();
          event.stopPropagation();
          setAttachPopoverOpen(false);
          $('composer-attach')?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // Dedicated capture-phase outside-click & Escape lifecycle for Qoder context popover only when open.
  useEffect(() => {
    if (!ctxPopoverOpen) return undefined;
    const onPointerDown = event => {
      if (ctxPopoverRef.current?.contains(event.target) || ctxBtnRef.current?.contains(event.target)) return;
      setCtxPopoverOpen(false);
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setCtxPopoverOpen(false);
      ctxBtnRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [ctxPopoverOpen]);

  const toggleMenu = menuId => {
    if (openMenu === menuId) {
      setOpenMenu(null);
      return;
    }
    if (menuId === 'model-menu') {
      setManualModelInput(effectiveModel);
      if (composerRelayModels.snapshot().status === 'idle') void composerRelayModels.request();
    } else if (menuId === 'reasoning-menu') {
      if (composerRelayModels.snapshot().status === 'idle') void composerRelayModels.request();
    }
    setOpenMenu(menuId);
  };

  // --- Computed Composer State ---
  const engineKind = activeEngineKind(state);
  const capabilities = activeEngineCapabilities(state);
  const isLightChat = engineKind === 'light-chat';
  const connected = isLightChat ? Boolean(state && online) : Boolean(state && online && state.phase === 'ready');
  const localPreferenceCommand = () => (analysisDraft ? null : parsePreferenceCommand(getComposerInputValue()));
  const preferenceCommand = analysisDraft ? null : parsePreferenceCommand(inputValue);
  const savingPreference = Boolean(preferenceCommand);
  const running = Boolean(state?.activeTurn);
  const maintaining = maintenanceRunning();
  const canSteer = !composingNew && capabilities.steer && steeringAvailable();
  const archived = isArchivedComposer(state);

  const switchingThread = composerTransition
    || ['newThread', 'resumeThread', 'openLocalThread', 'selectProfile', 'configure', 'projectSwitch'].includes(busyMethod);
  const preparingSend = switchingThread || draftTransition || busyMethod === 'connect';

  const workspaceFailure = canChooseDraftWorkspace() && workspaceConflict?.key === newDraftKey()
    ? workspaceConflict.message
    : '';
  const turnFeedback = state && !composingNew && !running
    ? (state.requestOutcome === 'interrupted' ? '本轮已停止' : state.lastSubmissionError ? '上次任务出现错误，可以发新消息继续。' : '')
    : '';
  const workspaceIssue = state && !composingNew
    && state.issue?.category === 'workspace-busy' && state.issue.threadId === state.activeThread
    ? state.issue.message
    : '';
  const backingUpProject = busyMethod === 'send' && Boolean(state?.projectSnapshots?.busy);
  const resumeFailure = state && !composingNew && !running
    && state.issue?.category === 'conversation-resume' && state.issue.threadId === state.activeThread
    ? state.issue.message
    : '';
  const restoringConversation = busyMethod === 'send' && !composingNew
    && sendingThread === state?.activeThread && !state?.activeConversationLoaded;

  useEffect(() => {
    if (!restoringConversation) {
      setSlowRestore(false);
      return;
    }
    const timer = setTimeout(() => setSlowRestore(true), 500);
    return () => clearTimeout(timer);
  }, [restoringConversation]);

  useEffect(() => {
    if (!backingUpProject) {
      setSlowBackup(false);
      return;
    }
    const timer = setTimeout(() => setSlowBackup(true), 500);
    return () => clearTimeout(timer);
  }, [backingUpProject]);

  // Optimistic UI：后台准备/连接/切换静默完成，<500ms 零内部过程提示；仅真卡住超时或失败才提示
  const sendStageText = !state ? ''
    : readingImages ? '正在读取图片…'
      : slowBackup ? (composingNew ? '上一条任务正在备份项目文件。可以先写这条消息。' : '正在备份项目文件…')
        : slowRestore ? '正在恢复会话…'
          : workspaceFailure || resumeFailure || workspaceIssue || turnFeedback;

  const hasQuotes = !analysisDraft && quotes.length > 0;
  const hasPayload = Boolean(inputValue.trim() || (attachments.length && !analysisDraft) || hasQuotes);
  const sendBlocked = !state || Boolean(sendConnectionBlocker(state))
    || (!composingNew && running && !canSteer)
    || !hasPayload;

  const baseSendDisabled = !state
    ? true
    : savingPreference
      ? !online || savingPreferenceInFlight || preparingSend || readingImages || archived
      : busy || controlPending || composerTransition || draftTransition || readingImages
        || Boolean(state.projectSnapshots?.busy) || (!composingNew && maintaining) || sendBlocked;

  // 单圆键原位变形铁律（绝不同时出现两个圆键！）：
  // 空闲空输入 = 淡灰 ↑（cursor: default）；空闲有字 = 黑底 ↑；
  // 运行中空输入（或不支持 steer）= 黑底 ■（停止本轮）；运行中支持 steer 且有输入 = 原位变形为黑底 ↑（加入排队）！
  const isRunningComposer = Boolean(state && !savingPreference && composerHasRunningTurn());
  const isRunningQueueMode = isRunningComposer && capabilities.steer && hasPayload;
  const isStopMode = isRunningComposer && (!capabilities.steer || !hasPayload);
  const primaryMode = isStopMode ? 'stop' : isRunningQueueMode ? 'queue' : 'send';

  const stopLabel = state?.activeTurnStopping || controlPending ? '停止中' : '停止本轮';
  const sendButtonDisabled = isStopMode
    ? !canStopComposerTurn()
    : isRunningQueueMode
      ? (baseSendDisabled || !connected)
      : baseSendDisabled;
  const sendButtonLabel = isStopMode
    ? stopLabel
    : isRunningQueueMode
      ? '追加到队列'
      : savingPreference
        ? '保存偏好'
        : composingNew
          ? (analysisDraft ? '发送分析' : '发送消息')
          : maintaining
            ? '压缩中'
            : '发送消息';
  const sendButtonTitle = isStopMode
    ? `${stopLabel} · Esc`
    : isRunningQueueMode
      ? '追加到队列 · Enter'
      : !sendButtonDisabled
        ? `${sendButtonLabel} · Enter`
        : sendButtonLabel;

  const queueSubmitDisabled = !isRunningQueueMode || sendButtonDisabled;

  const inputPlaceholder = !online
    ? '连接已断开'
    : composingNew ? '输入任务…'
      : maintaining ? '正在压缩上下文，可先输入后续内容…'
        : canSteer ? '向当前任务追加说明或调整方向…'
          : state?.activeThread ? '继续描述你的任务…'
            : '输入任务…';

  // Model / Reasoning / Permission / Project / Device
  void draftPinTick;
  const thread = state?.threads?.find(item => item.id === state.activeThread);
  const draftPinnedChoice = isDraftConversation ? readDraftPinnedChoice(modelScopeKey) : null;
  const effectiveModel = (isDraftConversation && draftPinnedChoice?.model) || composerModelId();
  const isModelPinned = isDraftConversation
    ? Boolean(draftPinnedChoice?.model)
    : Boolean(state?.modelSelection?.pinned);
  const effort = composerReasoningEffort();
  const catalog = composerRelayModels.snapshot();
  const discoveredModels = relayCatalogModels(catalog);
  const modelInfo = discoveredModels.find(model => relayModelId(model) === effectiveModel);
  const controlsAvailable = Boolean(state?.profileId && online);
  const effortUnavailable = Boolean(
    effort && modelInfo?.reasoningDeclared === true
    && !reasoningChoices(modelInfo).some(choice => choice.effort === effort && choice.enabled)
  );
  const modelLimits = [modelInfo?.image === false ? '不支持图片' : '', modelInfo?.tools === false ? '不支持工具' : ''].filter(Boolean);
  const modelButtonTitle = [effectiveModel ? `原始模型 ID：${effectiveModel}` : '选择模型', ...modelLimits].join(' · ');

  const effectiveMode = resolveEffectivePermission({
    thread,
    composingNew,
    analysisDraft,
    conversationDefaultPermission: conversationDefault('permission'),
    pendingPermission: ui.pendingPermission,
    settingsExecutionMode: state?.settings?.executionMode,
  });
  const permissionText = !state ? '默认权限'
    : effectiveMode === 'read-only' ? '只读 · 写入需审批' : permissionName(effectiveMode);

  const projectPath = displayProjectPath();
  const gitRoot = projectPath || state?.settings?.workspacePath || '';

  useEffect(() => {
    if (!gitRoot || page !== 'conversation') return;
    void refreshGitMeta(gitRoot);
  }, [gitRoot, page, state?.activeTurn]);

  const activeMatchedOption = (multiRelayChoices?.options ?? []).find(opt => {
    const optModel = opt?.choice?.model ?? opt?.model;
    const optRelay = opt?.choice?.relayId ?? opt?.relayId ?? opt?.providerId;
    if (activeSelectionRelayId && optRelay) {
      return optRelay === activeSelectionRelayId && optModel === effectiveModel;
    }
    return optModel === effectiveModel;
  }) ?? null;
  const activeProviderTarget = activeMatchedOption
    ?? state?.activeProvider
    ?? providersSummary?.activeProvider
    ?? (Array.isArray(providersSummary?.providers)
      ? providersSummary.providers.find(p => p.active || p.id === providersSummary?.activeProviderId)
      : null);
  const engineBrand = resolveEngineBrand(activeProviderTarget || state);
  const threadBaselineKey = !composingNew && state?.profileId && state?.activeThread
    ? `${state.profileId}/${state.activeThread}`
    : null;
  if (threadBaselineKey && (state?.items?.length ?? 0) > 0 && !getThreadKeyChangeBaseline(state.profileId, state.activeThread)) {
    setThreadKeyChangeBaseline(state.profileId, state.activeThread, {
      model: effectiveModel || null,
      effort: effort || null,
      permission: effectiveMode || null,
    });
  }
  const activeBaseline = threadBaselineKey ? getThreadKeyChangeBaseline(state.profileId, state.activeThread) : null;
  const keyChangeNotice = !composingNew && state?.activeThread
    ? detectKeyChanges({
      profileId: state.profileId,
      threadId: state.activeThread,
      baseline: activeBaseline,
      next: { model: effectiveModel, effort, permission: effectiveMode },
    })
    : null;
  const currentChangeFingerprint = keyChangeNotice?.fingerprint ?? null;
  useEffect(() => {
    setConfirmedChangeKey(prev => (prev && prev === currentChangeFingerprint ? prev : null));
  }, [currentChangeFingerprint]);

  const revertKeyChanges = async () => {
    if (!activeBaseline || !keyChangeNotice) return;
    setConfirmedChangeKey(null);
    const flagged = new Set(keyChangeNotice.changes.map(c => c.kind));
    try {
      if (flagged.has('permission') && activeBaseline.permission && activeBaseline.permission !== effectiveMode) {
        await changeConversationDefault('permission', activeBaseline.permission);
      }
      if (flagged.has('effort') && activeBaseline.effort && activeBaseline.effort !== effort) {
        await changeConversationDefault('effort', activeBaseline.effort);
      }
      if (flagged.has('model') && activeBaseline.model && activeBaseline.model !== effectiveModel) {
        await chooseComposerModel(activeBaseline.model);
      }
    } catch (error) {
      toast(`恢复原设置失败：${error?.message || error}`);
    }
  };
  const workspaceChoice = draftWorkspace();
  const projectName = state?.projects?.find(project => project.path === projectPath)?.name ?? projectNameOf(projectPath) ?? '选择项目';
  const executionPath = state?.settings?.workspacePath ?? '尚未配置';
  const chipProjectName = !state ? '选择项目'
    : workspaceChoice === 'worktree' ? '独立工作区'
      : workspaceChoice ? `目录：${projectNameOf(workspaceChoice.path) ?? workspaceChoice.path}`
        : projectName;
  const chipProjectTitle = !state ? undefined
    : workspaceChoice === 'worktree' ? `发送时从最近一次提交创建独立工作区\n来源：${executionPath}`
      : `浏览项目：${projectPath ?? '尚未选择'}\n执行目录：${workspaceChoice?.path ?? executionPath}`;

  const usage = state?.usage;
  const usageInput = usage?.last?.inputTokens;
  const usageWindow = usage?.modelContextWindow;
  const usagePercent = Number.isSafeInteger(usageInput) && usageWindow > 0 ? Math.min(100, (usageInput / usageWindow) * 100) : null;
  const usagePillLabel = usagePercent !== null ? `${Math.round(usagePercent)}%` : '';
  const usagePillTitle = usagePercent !== null
    ? `上下文约 ${usagePercent.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%（最近输入 ${tokenLabel(usageInput)} / ${tokenLabel(usageWindow)} · 会话累计 ${tokenLabel(usage.total?.totalTokens)}）`
    : '';

  const hasText = Boolean(inputValue.trim());
  const blockReason = archived ? '该会话已归档，取消归档后可继续。'
    : analysisDraft && composingNew && state?.activeTurn ? '当前任务结束后，请手动发送这份分析草稿。'
      : state && hasText && sendButtonDisabled
        ? draftSendBlockReason({
            connectionBlock: sendConnectionBlocker(state),
            maintenance: maintaining,
            composingNew,
            controlPending,
            busy,
            composerTransition,
            draftTransition,
          })
        : '';
  const actionNoteText = (!composingNew && harnessNote) || blockReason;
  const draftStatusText = page === 'conversation' && draftWriteStatus.error
    ? `草稿尚未保存：${draftWriteStatus.error}`
    : '';

  const currentFollowups = state && !composingNew
    ? [...followups.values()].filter(item => item.profileId === state.profileId && item.threadId === state.activeThread)
    : [];
  const canRestoreFollowup = !busy && !draftTransition && !archived && !hasText && !attachments.length;
  const canCompactNow = canCompactActiveThread(state);
  const canSteerOrSendQueued = Boolean(
    state && online && state.phase === 'ready' && !busy && !controlPending && !maintaining && !archived && !composingNew
    && (!state.activeTurn || steeringAvailable())
  );

  // Close context popover if usage disappears
  useEffect(() => {
    if (usagePercent === null && ctxPopoverOpen) setCtxPopoverOpen(false);
  }, [usagePercent, ctxPopoverOpen]);

  // --- Submit Handlers ---
  async function submitComposerPreference(command) {
    if (sendButtonDisabled || savingComposerPreferenceSignal.value) return;
    if (composerAttachmentsSignal.value.length) {
      toast('保存偏好仅支持文字，请先移除附件。');
      return;
    }
    const currentState = getState();
    const original = getComposerInputValue();
    const revision = getRouteRevision();
    const project = currentState.currentProject;
    if (command.scope === 'project' && ui.composingNew && ui.projectFocus && ui.projectFocus !== project?.path) {
      toast('请先打开要保存偏好的项目，再提交。');
      return;
    }
    savingComposerPreferenceSignal.value = true;
    renderControls();
    try {
      const receipt = await getBridge().invoke('saveComposerPreference', {
        ...command,
        ...(command.scope === 'project' ? { projectId: project?.id ?? null } : {}),
      });
      if (revision === getRouteRevision() && getComposerInputValue() === original) {
        setComposerInputValue('');
        inputRef.current?.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const scope = command.scope === 'project' ? '项目' : '全局';
      toast(receipt.alreadySaved ? `${scope}偏好已存在。` : `${scope}偏好已保存，下次任务生效。`);
    } catch (error) {
      toast(`偏好保存失败，原文已保留。${error.message}`);
    } finally {
      savingComposerPreferenceSignal.value = false;
      renderControls();
    }
  }

  async function submitLocalChat({ textOnly = false, requestedAt, savedDraft = false, retryDraft } = {}) {
    const rawText = retryDraft
      ? (retryDraft.rawText ?? retryDraft.text ?? '')
      : getComposerInputValue();
    const sentQuotes = retryDraft
      ? [...(retryDraft.quotes ?? [])]
      : (ui.analysisDraft ? [] : [...composerQuotesSignal.value]);
    const sentQuoteIds = extractSentQuoteIds({ retryDraft, sentQuotes });
    const text = sentQuotes.length ? composePromptWithQuotes(sentQuotes, rawText) : rawText;
    const currentAttachments = retryDraft?.attachments ?? (textOnly ? [] : [...composerAttachmentsSignal.value]);
    if (!text.trim() && !currentAttachments.length) return;
    if (!getState().activeThread) {
      const created = await createThread({ carryDraft: true });
      if (!created) return;
    }
    const origin = getState();
    const { profileId, activeThread: threadId } = origin;
    if (!savedDraft && !retryDraft) {
      rememberChat(origin, rawText);
      try { await getDraftPersistence().flush(); }
      catch { toast('草稿未保存，暂未发送。请检查提示后重试。'); return; }
    }
    const nowState = getState();
    const nowNeedsReady = activeEngineKind(nowState) !== 'light-chat';
    if (profileId !== nowState.profileId || threadId !== nowState.activeThread || ui.composingNew || busySignal.value || nowState.activeTurn || (nowNeedsReady && nowState.phase !== 'ready')) return;
    const key = `${profileId}/${threadId}`;
    let attempt = retryDraft ? null : ui.submissionIds.get(key);
    if (!attempt || attempt.text !== text || attempt.attachments.length !== currentAttachments.length
      || attempt.attachments.some((item, index) => item !== currentAttachments[index])) {
      attempt = { text, attachments: currentAttachments, requestId: crypto.randomUUID() };
      ui.submissionIds.set(key, attempt);
    }
    const liveThread = nowState.threads?.find(item => item.id === threadId);
    const livePerm = resolveEffectivePermission({
      thread: liveThread,
      composingNew: false,
      conversationDefaultPermission: conversationDefault('permission'),
      settingsExecutionMode: nowState.settings?.executionMode,
    });
    const gate = evaluateSendGate({
      profileId,
      threadId,
      selection: nowState.modelSelection,
      baseline: getThreadKeyChangeBaseline(profileId, threadId),
      nextSnapshot: {
        model: composerModelId() || null,
        effort: composerReasoningEffort() || null,
        permission: livePerm || null,
      },
      confirmedHandoff,
      confirmedChangeKey,
      mode: 'direct',
    });
    if (!gate.allowed) {
      toast(gate.message);
      return;
    }
    if (gate.consumeHandoff) setConfirmedHandoff(null);
    if (gate.consumeKeyChange) setConfirmedChangeKey(null);
    ui.sendingThread = threadId;
    let result;
    try {
      result = await action('send', {
        threadId,
        text,
        requestId: attempt.requestId,
        requestedAt,
        ...(currentAttachments.length ? { attachments: currentAttachments } : {}),
        ...gate.payloadFields,
      });
      if (result?.turnId) {
        lastChatSend.current = {
          profileId,
          threadId,
          turnId: result.turnId,
          text,
          rawText,
          quotes: sentQuotes.map(q => ({ ...q })),
          quoteIds: [...sentQuoteIds],
          attachments: [...currentAttachments],
        };
        setThreadKeyChangeBaseline(profileId, threadId, gate.snapshot);
      }
    } finally {
      ui.sendingThread = null;
    }
    if (result?.duplicate && ['starting', 'uncertain'].includes(result.status)) {
      toast('上次任务出现错误。可以发新消息让我检查。');
    }
    if (result && !['starting', 'uncertain'].includes(result.status)) {
      ui.submissionIds.delete(key);
      if (!ui.composingNew) { ui.pendingPermission = undefined; ui.pendingModel = undefined; }
      const afterState = getState();
      if (['failed', 'interrupted'].includes(result.status) || afterState.requestOutcome === 'failed') {
        if (retryDraft && sentQuotes.length && !ui.composingNew && afterState.profileId === profileId && afterState.activeThread === threadId) {
          restoreComposerQuotes(sentQuotes);
        }
        return;
      }
      if (result.status === 'accepted' && afterState.requestOutcome !== 'completed') {
        const frozenQuotes = Object.freeze(sentQuotes.map(q => ({ ...q })));
        const frozenAttachments = Object.freeze([...currentAttachments]);
        acceptedDrafts.set(key, Object.freeze({
          text: rawText,
          rawText,
          quotes: frozenQuotes,
          attachments: frozenAttachments,
        }));
        if (sentQuotes.length) {
          recordAcceptedQuoteSnapshot(key, {
            rawText,
            quotes: frozenQuotes,
            attachments: frozenAttachments,
          });
        }
      }
      consumeSentQuotesOnSuccess({ retryDraft, sentQuotes });
      if (!textOnly) {
        if (getAttachmentDraftKey() === key) {
          setComposerAttachments(composerAttachmentsSignal.value.filter(item => !currentAttachments.includes(item)));
        } else if (attachmentDrafts.has(key)) {
          const remaining = attachmentDrafts.get(key).filter(item => !currentAttachments.includes(item));
          if (remaining.length) attachmentDrafts.set(key, remaining);
          else attachmentDrafts.delete(key);
        }
      }
      if (!ui.composingNew && afterState.profileId === profileId && afterState.activeThread === threadId && getComposerInputValue() === rawText) {
        setComposerInputValue('');
        fitComposerInput();
        rememberChat(origin, '');
      } else if (ui.drafts.get(key) === rawText) {
        rememberChat(origin, '');
      }
    }
    renderControls();
  }

  async function submitSteeringWithQuotes() {
    if (steeringInFlightRef.current) return;
    const sentQuotes = ui.analysisDraft ? [] : [...composerQuotesSignal.value];
    if (!sentQuotes.length) {
      await submitSteering();
      return;
    }
    const s = getState();
    const canQueueNow = Boolean(
      s && channelOnlineSignal.value && s.phase === 'ready'
      && composerHasRunningTurn() && !s.activeTurnStopping
      && !busySignal.value && !controlPendingSignal.value && !composerTransitionSignal.value
      && !draftTransitionSignal.value && !readingComposerImagesSignal.value
      && !s.projectSnapshots?.busy && !maintenanceRunning() && !sendConnectionBlocker(s)
      && s.activeTurn && s.activeTurn !== 'starting'
    );
    steeringInFlightRef.current = true;
    try {
      await queueSteeringPromptWithQuotes({
        state: s,
        rawText: getComposerInputValue(),
        sentQuotes,
        attachments: [...composerAttachmentsSignal.value],
        canQueueNow,
        followupsMap: followups,
        invokeFollowupSave: payload => getBridge().invoke('followupSave', payload),
        getLatestState: getState,
        getCurrentInputValue: getComposerInputValue,
        setInputValue: setComposerInputValue,
        rememberDraft: rememberChat,
        fitInput: fitComposerInput,
        getCurrentAttachments: () => composerAttachmentsSignal.value,
        setAttachments: setComposerAttachments,
        removeQuotesByIds: removeComposerQuotesByIds,
        bumpFollowupsVersion: () => { followupsVersionSignal.value += 1; },
        notifyRenderControls: renderControls,
        notifyToast: toast,
      });
    } finally {
      steeringInFlightRef.current = false;
    }
  }

  async function retryGateway(compact) {
    const draft = lastChatSend.current;
    if (!canRetryGateway || retryingGateway || !draft) return;
    const revision = getRouteRevision();
    const sameConversation = () => {
      const current = getState();
      return getRouteRevision() === revision && !ui.composingNew && ui.page === 'conversation'
        && current?.profileId === draft.profileId && current.activeThread === draft.threadId;
    };
    setRetryingGateway(true);
    try {
      let continued = null;
      if (compact) {
        const requestId = crypto.randomUUID();
        const receipt = await action('compactThread', { threadId: draft.threadId, requestId });
        if (receipt?.status !== 'accepted') {
          if (sameConversation()) toast('上下文未完成压缩，消息已保留。');
          return;
        }
        const deadline = Date.now() + 120000;
        const continuedHere = () => {
          const current = getState();
          const progress = current.harness?.compaction;
          return !ui.composingNew && ui.page === 'conversation' && current.profileId === draft.profileId
            && progress?.requestId === requestId && progress.continuedFrom === draft.threadId
            && current.activeThread === progress.continuedThreadId ? current.activeThread : null;
        };
        while ((sameConversation() || continuedHere()) && Date.now() < deadline) {
          const progress = getState().harness?.compaction;
          if (continuedHere() || (progress?.requestId === requestId && progress.status !== 'running')) break;
          if (!channelOnlineSignal.value) break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        continued = continuedHere();
        if (!continued && !sameConversation()) return;
        const progress = getState().harness?.compaction;
        if (progress?.requestId !== requestId || progress.status !== 'completed') {
          toast('上下文未完成压缩，消息已保留。');
          return;
        }
      }
      if ((!continued && !sameConversation()) || getState().activeTurn || maintenanceRunning()
        || busySignal.value || controlPendingSignal.value || sendConnectionBlocker(getState())) return;
      await submitLocalChat({ retryDraft: draft });
    } finally {
      setRetryingGateway(false);
    }
  }

  const continuation = getState()?.harness?.compaction?.notice;
  useEffect(() => {
    if (continuation) toast(continuation);
  }, [continuation, getState()?.activeThread]);

  function canSubmitNow() {
    const s = getState();
    if (!s || !channelOnlineSignal.value) return false;
    if (busySignal.value || controlPendingSignal.value || composerTransitionSignal.value || draftTransitionSignal.value || readingComposerImagesSignal.value) return false;
    if (s.projectSnapshots?.busy) return false;
    if (!ui.composingNew && maintenanceRunning()) return false;
    if (sendConnectionBlocker(s)) return false;
    if (!ui.composingNew && s.activeTurn && !steeringAvailable()) return false;
    const hasPayloadNow = Boolean(
      getComposerInputValue().trim()
      || (composerAttachmentsSignal.value.length && !ui.analysisDraft)
      || (composerQuotesSignal.value.length && !ui.analysisDraft)
    );
    return hasPayloadNow;
  }

  async function sendComposingNew(requestedAt) {
    if (!ui.composingNew || !canSubmitNow() || draftTransitionSignal.value) return;
    const conflictKey = newDraftKey();
    const ws = draftWorkspace();
    draftTransitionSignal.value = true;
    renderControls();
    const text = getComposerInputValue();
    const curState = getState();
    const profileId = curState.profileId;
    const sourceScopeKey = makeModelScopeKey({ profileId, composingNew: true, draftKey: conflictKey });
    const pinnedDraftChoice = readDraftPinnedChoice(sourceScopeKey);
    const sourceAttachmentKey = getAttachmentDraftKey();
    const pendingAtt = [...composerAttachmentsSignal.value];
    const pendingPermission = ui.pendingPermission;
    const model = pinnedDraftChoice?.model || composerModelId();
    const analysis = ui.analysisDraft;
    const reasoningEffort = ui.reasoningPending?.model === model ? ui.reasoningPending.effort : undefined;
    try {
      const checkState = getState();
      const checkNeedsReady = activeEngineKind(checkState) !== 'light-chat';
      if (!ui.composingNew || checkState.profileId !== profileId || !channelOnlineSignal.value || (checkNeedsReady && checkState.phase !== 'ready') || busySignal.value || controlPendingSignal.value) return;
      const result = await createThread({
        carryDraft: true,
        model,
        reasoningEffort,
        permission: pendingPermission,
        firstSend: !analysis,
        workspace: ws,
        analysis,
      });
      if (result?.workspaceConflict) {
        ui.workspaceConflict = { ...result.workspaceConflict, key: conflictKey };
        return;
      }
      const afterCreate = getState();
      const createdThreadId = afterCreate?.activeThread;
      if (!result || !createdThreadId || afterCreate.profileId !== profileId || !ui.composingNew) return;
      if (pinnedDraftChoice?.model) {
        const pinResult = await pinDraftModelToCreatedThread({
          profileId,
          createdThreadId,
          sourceScopeKey,
          pinnedDraftChoice,
          afterCreate,
          invokeSetModelChoice: params => action('setModelChoice', params),
          getLatestState: getState,
          isStillComposingNew: () => ui.composingNew,
        });
        const pinGate = evaluateNewThreadPinGate(pinResult);
        if (!pinGate.proceed) {
          if (pinGate.notifyMessage) toast(pinGate.notifyMessage);
          return;
        }
      }
      const postPinState = getState();
      if (!postPinState || postPinState.profileId !== profileId || postPinState.activeThread !== createdThreadId || !ui.composingNew) {
        return;
      }
      if (ui.workspaceConflict?.key === conflictKey) ui.workspaceConflict = null;
      newDraftWorkspaces.delete(conflictKey);
      if (!analysis && sourceAttachmentKey && pendingAtt.length) {
        attachmentDrafts.set(chatDraftKey(postPinState), [...pendingAtt]);
        composerAttachmentsSignal.value = [];
        attachmentDrafts.delete(sourceAttachmentKey);
      }
      const savedDraft = getComposerInputValue() === text;
      if (!savedDraft) {
        setComposerInputValue(text);
        rememberChat(postPinState, text);
      }
      ui.drafts.delete(newDraftKey());
      ui.composingNew = false;
      ui.reasoningPending = undefined;
      ui.projectFocus = projectFocusAfterResume({
        resumedProjectPath: result.currentProject?.path ?? postPinState?.currentProject?.path,
        workspacePath: postPinState?.settings?.workspacePath,
      });
      render(postPinState);
      go('conversation');
      if (analysis) {
        const s = getState();
        const analysisReady = activeEngineKind(s) === 'light-chat' || s.phase === 'ready';
        if (channelOnlineSignal.value && analysisReady && !s.activeTurn && !maintenanceRunning()) {
          await submitLocalChat({ textOnly: true, requestedAt, savedDraft });
        }
      } else {
        draftTransitionSignal.value = false;
        renderControls();
        if (canSubmitNow()) {
          await submitLocalChat({ requestedAt, savedDraft });
        }
      }
    } finally {
      if (analysis && !ui.composingNew) leavePluginAnalysisDraft();
      draftTransitionSignal.value = false;
      renderControls();
    }
  }

  const handleSubmit = async event => {
    event.preventDefault();
    const preference = localPreferenceCommand();
    if (preference) {
      if (event.isTrusted) await submitComposerPreference(preference);
      return;
    }
    if (composerHasRunningTurn() || !canSubmitNow() || busySignal.value || !channelOnlineSignal.value) return;
    const requestedAt = Date.now();
    const curState = getState();
    const needsEngineConnect = activeEngineKind(curState) !== 'light-chat';
    if (needsEngineConnect && curState.phase !== 'ready') {
      const revision = getRouteRevision();
      const { profileId, activeThread } = curState;
      const { composingNew: wasNew, analysisDraft: wasAnalysis, projectFocus: wasFocus, pendingPermission: wasPerm, pendingModel: wasModel } = ui;
      const text = getComposerInputValue();
      const att = [...composerAttachmentsSignal.value];
      const quoteIds = composerQuotesSignal.value.map(item => item.id);
      const ws = draftWorkspace();
      if (!await action('connect')) return;
      const after = getState();
      if (revision !== getRouteRevision() || ui.page !== 'conversation' || profileId !== after.profileId || activeThread !== after.activeThread
        || wasNew !== ui.composingNew || wasAnalysis !== ui.analysisDraft || wasFocus !== ui.projectFocus
        || wasPerm !== ui.pendingPermission || wasModel !== ui.pendingModel || ws !== draftWorkspace()
        || getComposerInputValue() !== text
        || quoteIds.length !== composerQuotesSignal.value.length || quoteIds.some((id, index) => id !== composerQuotesSignal.value[index]?.id)
        || att.length !== composerAttachmentsSignal.value.length || att.some((item, index) => item !== composerAttachmentsSignal.value[index])) {
        toast('会话或发送内容已变化，草稿仍保留，请核对后再发送。');
        return;
      }
      if (!canSubmitNow()) return;
    }
    if (needsEngineConnect && getState()?.phase !== 'ready') return;
    if (ui.composingNew) {
      await sendComposingNew(requestedAt);
      return;
    }
    if (maintenanceRunning()) return;
    if (getState()?.activeTurn) return;
    await submitLocalChat({ requestedAt });
  };

  const handleInputKeyDown = event => {
    if (event.key === 'Escape' && !event.isComposing && !event.repeat && !openMenu && !attachPopoverOpen && !ctxPopoverOpen && !quotaPopoverOpenSignal.value && isStopMode && canStopComposerTurn()) {
      event.preventDefault();
      event.stopPropagation();
      void stopComposerTurn();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    const preference = localPreferenceCommand();
    if (preference) {
      if (event.isTrusted) void submitComposerPreference(preference);
      return;
    }
    if (composerHasRunningTurn()) {
      if (!queueSubmitDisabled) void submitSteeringWithQuotes();
    } else if (canSubmitNow()) {
      formRef.current?.requestSubmit();
    }
  };

  const handleInputChange = event => {
    const val = event.currentTarget.value;
    composerInputSignal.value = val;
    fitComposerInput();
    if (ui.composingNew) saveComposingDraft();
    else if (state) rememberChat(state, val);
    renderControls();
  };

  const handleInputPaste = event => {
    const clipboard = event.clipboardData;
    const images = Array.from(clipboard?.files ?? []).filter(file => file.type.startsWith('image/'));
    if (images.length) {
      if (!clipboard.getData('text/plain')) event.preventDefault();
      void addComposerImages(images);
    }
    setTimeout(() => {
      fitComposerInput();
      const el = inputRef.current;
      if (el && el.value.length >= el.maxLength) toast('粘贴内容过长，已截断至 50,000 字。');
    }, 0);
  };

  const handleDrop = event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const images = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith('image/'));
    if (images.length) void addComposerImages(images);
    else toast('拖入支持图片，其他附件请从「选择文件或图片」添加。');
  };

  const chooseComposerFiles = async () => {
    const b = getBridge();
    if (typeof b?.chooseAttachments === 'function') {
      try {
        const paths = await b.chooseAttachments();
        for (const p of paths ?? []) addAttachment(p);
      } catch (error) {
        toast(`选择附件失败：${error.message}`);
      }
    } else {
      setAttachPopoverOpen(true);
    }
  };

  const confirmAttachPath = () => {
    if (addAttachment(attachPathInput)) {
      setAttachPathInput('');
      setAttachPopoverOpen(false);
      $('composer-attach')?.focus({ preventScroll: true });
    } else {
      attachPathRef.current?.focus();
    }
  };

  const chooseComposerModel = async (value, explicitChoice = null, { allowFallback = false } = {}) => {
    if (!value || !controlsAvailable) return;
    const currentState = getState();
    const selection = currentState?.modelSelection;
    const profileId = currentState?.profileId;
    const isDraftNow = Boolean(ui.composingNew || !currentState?.activeThread);
    const activeScopeKey = makeModelScopeKey({
      profileId,
      threadId: currentState?.activeThread,
      composingNew: ui.composingNew,
      draftKey: newDraftKey(),
    });
    writePersistedModelScope(activeScopeKey, modelScope);

    if (isDraftNow && modelScope === 'thread') {
      const choice = explicitChoice ?? (selection?.choice?.relayId ? { relayId: selection.choice.relayId, model: value } : null);
      writeDraftPinnedChoice(activeScopeKey, { model: value, choice });
      ui.pendingModel = value;
      saveComposingDraft();
      setDraftPinTick(tick => tick + 1);
      renderControls();
      return;
    }

    if (isDraftNow && modelScope === 'default') {
      clearDraftPinnedChoice(activeScopeKey);
      ui.pendingModel = undefined;
      setDraftPinTick(tick => tick + 1);
    }

    if (selection && profileId) {
      const choice = explicitChoice ?? (selection.choice?.relayId ? { relayId: selection.choice.relayId, model: value } : null);
      if (choice) {
        const useThreadScope = Boolean(currentState?.activeThread && !ui.composingNew && modelScope === 'thread');
        await action('setModelChoice', {
          profileId,
          scope: useThreadScope ? 'thread' : 'default',
          ...(useThreadScope ? { threadId: currentState.activeThread } : {}),
          choice,
        });
        return;
      }
      if (!allowFallback) return;
    }
    await changeConversationDefault('model', value);
  };

  const resetThreadModelChoice = async () => {
    const s = getState();
    const isDraftNow = Boolean(ui.composingNew || !s?.activeThread);
    if (isDraftNow) {
      const activeScopeKey = makeModelScopeKey({
        profileId: s?.profileId,
        composingNew: ui.composingNew,
        draftKey: newDraftKey(),
      });
      clearDraftPinnedChoice(activeScopeKey);
      ui.pendingModel = undefined;
      saveComposingDraft();
      setDraftPinTick(tick => tick + 1);
      renderControls();
      return;
    }
    if (!s?.modelSelection || !s.profileId || !s.activeThread) return;
    await action('setModelChoice', {
      profileId: s.profileId,
      scope: 'thread',
      threadId: s.activeThread,
      choice: null,
    });
  };

  // Build model menu list
  const modelEntries = [];
  if (openMenu === 'model-menu' && state) {
    const seen = new Set();
    const addModel = (value, hint) => { if (!value || seen.has(value)) return; seen.add(value); modelEntries.push([value, hint]); };
    for (const model of discoveredModels) {
      addModel(relayModelId(model), [
        relayModelId(model) === state.settings?.model ? '默认' : '',
        model.image === false ? '不支持图片' : '',
        model.tools === false ? '不支持工具' : '',
      ].filter(Boolean).join(' · '));
    }
    if (state.settings?.model) addModel(state.settings.model, '默认');
    addModel(effectiveModel, '未验证');
  }

  const closeMenu = () => setOpenMenu(null);

  // 真正阻塞或错误统一走输入框正上方柔和中性灰错误提示条，绝不在输入框底下蹦过程小字
  const inlineErrorText = resumeFailure || workspaceFailure || workspaceIssue || draftStatusText || '';
  const showInlineErrorNotice = !composerNotice.open && Boolean(inlineErrorText);
  const showResumeRetryInNotice = Boolean(resumeFailure && !busy && (hasText || attachments.length));

  const noticeDotTone = (composerNotice.open ? (composerNotice.category === 'dir' || composerNotice.category === 'running') : Boolean(workspaceIssue))
    ? 'warning'
    : 'danger';
  const showNoticeSettings = composerNotice.open && ['net', 'auth', 'quota'].includes(composerNotice.category);
  const showNoticeRetry = composerNotice.open && ['net', 'unknown'].includes(composerNotice.category)
    && Boolean(state?.settings && state?.hasKey);
  const showNoticeCleanDir = composerNotice.open && composerNotice.category === 'dir';
  const showNoticeCopy = composerNotice.open && composerNotice.category === 'unknown';
  const showGateway = composerNotice.open && composerNotice.category === 'gateway';
  const lastSent = lastChatSend.current;
  const canRetryGateway = showGateway && !busy && canCompactActiveThread()
    && state?.requestOutcome === 'failed' && lastSent?.profileId === state.profileId
    && lastSent?.threadId === state.activeThread && lastSent.threadId === composerNotice.threadId
    && lastSent.turnId === composerNotice.turnId;

  const activeChannelIsRelay = (() => {
    if (typeof activeMatchedOption?.isOfficial === 'boolean') return !activeMatchedOption.isOfficial;
    const sel = state?.modelSelection;
    if (sel) {
      const official = composingNew ? sel.defaultIsOfficial : sel.isOfficial;
      if (typeof official === 'boolean') return !official;
    }
    return engineBrand.isRelay;
  })();

  const groupedModelChoices = openMenu === 'model-menu' && multiRelayChoices?.options?.length
    ? groupModelChoicesByEngine(multiRelayChoices.options, {
        showMultiRelay,
        activeRelayId: activeSelectionRelayId,
        activeProviderId: state?.activeProvider?.id ?? providersSummary?.activeProviderId ?? null,
      })
    : [];
  const useGroupedModelMenu = Boolean(
    openMenu === 'model-menu'
    && (
      (showMultiRelay && Boolean(state?.modelSelection))
      || groupedModelChoices.length > 1
    ),
  );

  return (
    <div class="composer-area">
      <div class="composer-shell">
        {Boolean(state?.modelSelection?.historyChangesRelay && !composingNew && state?.activeThread) && (
          <div class="composer-notice notice-neutral" role="status">
            <div class="composer-notice-left">
              <span class="composer-notice-dot is-warning" aria-hidden="true" />
              <span class="composer-notice-text">
                {`下条消息将把本会话前文发往 ${state.modelSelection.relayName || '新中转站'}。`}
              </span>
            </div>
            <div class="composer-notice-actions">
              <button
                type="button"
                class="composer-notice-btn"
                onClick={() => void resetThreadModelChoice()}
              >
                切回默认
              </button>
              <button
                type="button"
                class="composer-notice-btn"
                onClick={() => setConfirmedHandoff({
                  profileId: state.profileId,
                  threadId: state.activeThread,
                  relayId: state.modelSelection.choice?.relayId ?? null,
                })}
              >
                {isHandoffConfirmedFor(state) ? '已确认切站' : '确认切站发送'}
              </button>
            </div>
          </div>
        )}
        {Boolean(keyChangeNotice && !composingNew && state?.activeThread) && (
          <div class="composer-notice notice-neutral" role="status" data-key-change-notice="">
            <div class="composer-notice-left">
              <span class={`composer-notice-dot is-${keyChangeNotice.tone === 'warning' ? 'warning' : 'neutral'}`} aria-hidden="true" />
              <span class="composer-notice-text">{keyChangeNotice.summaryText}</span>
            </div>
            <div class="composer-notice-actions">
              <button
                type="button"
                class="composer-notice-btn"
                onClick={() => void revertKeyChanges()}
              >
                保持原设置
              </button>
              <button
                type="button"
                class="composer-notice-btn"
                onClick={() => setConfirmedChangeKey(keyChangeNotice.fingerprint)}
              >
                {confirmedChangeKey === keyChangeNotice.fingerprint ? '已确认变化' : '确认变化'}
              </button>
            </div>
          </div>
        )}
        {Boolean(state?.intentReview?.length) && (
          <div class="composer-notice notice-neutral" role="status">
            <div class="composer-notice-left">
              <span class="composer-notice-text">
                {`上次有 ${state.intentReview.length} 项操作待核对（${[...new Set(state.intentReview.map(entry => entry.summary))].join('、')}）。`}
              </span>
            </div>
            <div class="composer-notice-actions">
              <button type="button" class="composer-notice-btn" onClick={() => {
                void getBridge().invoke('acknowledgeIntentReview', { threadId: state.activeThread }).catch(error => toast(error.message));
              }}>已核对，继续</button>
            </div>
          </div>
        )}
        {/* 统一错误提示条：紧贴输入框正上方浮现，锁定柔和中性灰底色 + 语义小圆点 */}
        {composerNotice.open || showInlineErrorNotice ? (
          <div id="composer-notice" class="composer-notice notice-neutral" role="alert">
            <div class="composer-notice-left">
              <span class={`composer-notice-dot is-${noticeDotTone}`} aria-hidden="true" />
              <span class="composer-notice-text">{composerNotice.open ? composerNotice.text : inlineErrorText}</span>
            </div>
            <div class="composer-notice-actions">
              {showGateway ? (
                <>
                  <button type="button" class="composer-notice-btn is-primary" disabled={!canRetryGateway || retryingGateway} onClick={() => void retryGateway(true)}>
                    压缩上下文并重试
                  </button>
                  <button type="button" class="composer-notice-btn" disabled={!canRetryGateway || retryingGateway} onClick={() => void retryGateway(false)}>
                    直接重试
                  </button>
                </>
              ) : null}
              {showResumeRetryInNotice ? (
                <button
                  id="composer-resume-retry"
                  type="button"
                  class="composer-notice-btn is-primary"
                  disabled={sendButtonDisabled}
                  onClick={() => formRef.current?.requestSubmit()}
                >
                  重试
                </button>
              ) : null}
              {showNoticeSettings ? (
                <button
                  type="button"
                  class="composer-notice-btn"
                  onClick={() => {
                    showSettings('connection');
                    if (composerNotice.category === 'auth' || !state?.hasKey) {
                      requestAnimationFrame(() => $('api-key')?.focus());
                    }
                  }}
                >
                  去设置
                </button>
              ) : null}
              {showNoticeCleanDir ? (
                <button
                  type="button"
                  class="composer-notice-btn"
                  onClick={() => setOpenMenu('project-menu')}
                >
                  清理目录
                </button>
              ) : null}
              {showNoticeCopy ? (
                <button
                  type="button"
                  class="composer-notice-btn"
                  onClick={() => {
                    void copyText(composerNotice.detail || composerNotice.text)
                      .then(() => toast('已复制错误诊断信息'))
                      .catch(() => {});
                  }}
                >
                  复制详情
                </button>
              ) : null}
              {showNoticeRetry ? (
                <button
                  type="button"
                  class="composer-notice-btn is-primary"
                  onClick={() => {
                    dismissComposerNotice();
                    void action('connect', {}, { success: '已重新连接' });
                  }}
                >
                  重试
                </button>
              ) : null}
              {composerNotice.open ? (
                <button
                  id="dismiss-error"
                  type="button"
                  class="ghost-icon-btn composer-notice-close"
                  aria-label="关闭提示"
                  title="关闭提示"
                  onClick={() => dismissComposerNotice()}
                >
                  <Icon id="i-close" />
                </button>
              ) : null}
            </div>
            {showGateway ? (
              <details key={composerNotice.seq} class="composer-gateway-details">
                <summary>查看详情</summary>
                <pre>{composerNotice.detail}</pre>
                <button type="button" class="composer-notice-btn" onClick={() => {
                  void copyText(composerNotice.detail).then(() => toast('已复制错误诊断信息')).catch(() => {});
                }}>复制详情</button>
              </details>
            ) : null}
          </div>
        ) : null}

        {/* 极简纯图标排队条（输入框正上方，彻底去文字标签，右侧 3 枚同等尺寸纯细线图标 + 悬停黑底解释气泡） */}
        <ul id="composer-followups" class="queued-stack" aria-label="排队消息" aria-live="polite" hidden={!currentFollowups.length}>
          {currentFollowups.map(item => {
            const previewText = [item.text, item.attachments?.length ? `${item.attachments.length} 个附件` : ''].filter(Boolean).join(' · ') || item.preview || '';
            item.preview = previewText;
            const statusTip = item.reason || FOLLOWUP_STATUS_TIPS[item.status] || FOLLOWUP_STATUS_TIPS.waiting;
            const canActOnItem = ['waiting', 'held', 'rejected', 'uncertain'].includes(item.status);
            const canEditItem = canActOnItem && canRestoreFollowup;
            const canSteerItem = ['waiting', 'held', 'rejected'].includes(item.status) && canSteerOrSendQueued;
            return (
              <li key={item.requestId} class="composer-followup queued-chip" data-status={item.status}>
                <div class="queued-chip-left">
                  <span
                    class={`queued-dot-icon is-${item.status}`}
                    title={statusTip}
                    aria-label={statusTip}
                  >
                    {item.status === 'accepted' ? (
                      <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M3.2 8.4l3.1 3.1 6.5-6.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    ) : item.status === 'held' || item.status === 'rejected' || item.status === 'uncertain' ? (
                      <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <rect x="6.5" y="5.5" width="3.5" height="13" rx="1.4" fill="currentColor" stroke="none" />
                        <rect x="14" y="5.5" width="3.5" height="13" rx="1.4" fill="currentColor" stroke="none" />
                      </svg>
                    ) : (
                      <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    )}
                  </span>
                  <span class="composer-followup-preview queued-text" title={previewText}>{previewText}</span>
                </div>
                <div class="queued-chip-actions">
                  <button
                    type="button"
                    class="queued-icon-btn is-primary"
                    data-queued-action="steer"
                    data-tip={state?.activeTurn ? '立即插队发送' : '立即发送'}
                    aria-label="立即插队发送"
                    disabled={!canSteerItem}
                    onClick={() => void steerNowFollowup(item)}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M12 19V5M6 11l6-6 6 6" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="queued-icon-btn"
                    data-queued-action="edit"
                    data-tip={canRestoreFollowup ? '编辑' : '请先清空输入框再编辑'}
                    aria-label="编辑"
                    disabled={!canEditItem}
                    onClick={() => void restoreFollowup(item)}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M16.5 3.8a2.1 2.1 0 0 1 3 3L8.2 18.1 4 19.5l1.4-4.2L16.5 3.8Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="queued-icon-btn is-danger"
                    data-queued-action="delete"
                    data-tip="删除"
                    aria-label="删除"
                    disabled={!canActOnItem}
                    onClick={() => void deleteFollowup(item)}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
                    </svg>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>

        <form
          ref={formRef}
          id="composer"
          class="composer"
          onSubmit={handleSubmit}
          onDragOver={event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
          onDrop={handleDrop}
        >
          {hasQuotes ? (
            <div id="composer-quotes" class="composer-quotes-strip" role="list" aria-label="已引用内容">
              {quotes.map(item => {
                const badgeText = item.label || quoteKindLabel(item.kind);
                const fullTitle = [badgeText, item.summary, item.selector && !item.summary.includes(item.selector) ? item.selector : '']
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <span key={item.id} class={`composer-quote-chip is-${item.kind}`} role="listitem" title={fullTitle}>
                    <span class="composer-quote-kind">{badgeText}</span>
                    <span class="composer-quote-summary">{item.summary}</span>
                    <button
                      type="button"
                      class="composer-quote-remove"
                      aria-label={`移除引用 ${item.summary}`}
                      title="移除此引用"
                      disabled={busy || draftTransition}
                      onClick={() => removeComposerQuote(item.id)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
              {quotes.length >= 2 ? (
                <button
                  type="button"
                  class="composer-quotes-clear"
                  aria-label="清空全部引用"
                  disabled={busy || draftTransition}
                  onClick={() => clearComposerQuotes()}
                >
                  清空
                </button>
              ) : null}
            </div>
          ) : null}
          <label class="sr-only" for="message-input">给 Agent 的任务或追加指令</label>
          <textarea
            ref={inputRef}
            id="message-input"
            rows={1}
            maxLength={50000}
            placeholder={inputPlaceholder}
            spellcheck={false}
            title="Enter 发送 · Shift+Enter 换行"
            aria-describedby="composer-action-note message-counter"
            readOnly={archived || savingPreferenceInFlight}
            value={inputValue}
            onInput={handleInputChange}
            onKeyDown={handleInputKeyDown}
            onPaste={handleInputPaste}
          />
          <span id="message-counter" class="sr-only">
            {`${inputValue.length.toLocaleString('en-US')} / 50,000`}
          </span>

          <div id="composer-attachments" class="composer-attachments" hidden={analysisDraft || !attachments.length}>
            {attachments.map((item, index) => {
              const label = item.name ?? item.path?.split(/[\\/]/).filter(Boolean).at(-1) ?? item.path;
              return (
                <span key={`${item.path ?? item.name}-${index}`} class="attachment-chip" title={item.path ?? label}>
                  {item.image ? <img src={item.image} alt="" /> : null}
                  <span>{label}</span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${label}`}
                    disabled={busy || draftTransition}
                    onClick={() => removeAttachment(index)}
                  >
                    ×
                  </button>
                </span>
              );
            })}
          </div>

          {/* 屏幕阅读器无障碍状态区（视觉彻底静默，绝不在输入框底下蹦多余过程小字） */}
          <p id="composer-send-stage" class="sr-only" role="status" aria-live="polite" hidden={!sendStageText || Boolean(inlineErrorText)}>
            {inlineErrorText ? '' : sendStageText}
          </p>

          <div id="attach-path-row" class="attach-popover" hidden={!attachPopoverOpen} role="dialog" aria-label="添加附件文件">
            <div class="attach-popover-head">
              <span>添加附件文件</span>
              <button
                id="attach-path-close"
                type="button"
                class="icon-button small"
                aria-label="关闭附件添加"
                title="关闭附件添加"
                onClick={() => setAttachPopoverOpen(false)}
              >
                <Icon id="i-close" />
              </button>
            </div>
            <p class="attach-popover-note">填写本机文件的完整路径。图片会作为图片发送，其他文件由 Agent 按路径读取。</p>
            <div class="attach-popover-row">
              <input
                ref={attachPathRef}
                id="attach-path"
                type="text"
                placeholder="本机文件完整路径"
                autocomplete="off"
                aria-label="附件文件路径"
                value={attachPathInput}
                onInput={event => setAttachPathInput(event.currentTarget.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); confirmAttachPath(); }
                  else if (event.key === 'Escape') { event.preventDefault(); setAttachPopoverOpen(false); }
                }}
              />
              <button id="attach-path-add" type="button" class="button" onClick={confirmAttachPath}>
                添加附件
              </button>
            </div>
          </div>

          <div class="composer-toolbar">
            <div class="composer-left">
              <button
                id="composer-attach"
                type="button"
                class="text-button"
                aria-label="添加文件或图片"
                title={analysisDraft ? '插件分析只发送文字' : !capabilities.toolUse ? '轻聊天模式不支持附件' : '添加文件或图片'}
                disabled={analysisDraft || !capabilities.toolUse}
                onClick={() => void chooseComposerFiles()}
              >
                <Icon id="i-plus" />
              </button>

              {capabilities.toolUse ? (
                <div class="menu-wrap">
                  <button
                    id="composer-permission"
                    type="button"
                    class={`permission-button${effectiveMode === 'full' ? ' elevated' : ''}`}
                    aria-label={`执行权限：${permissionText}`}
                    aria-haspopup="menu"
                    aria-controls="permission-menu"
                    aria-expanded={String(openMenu === 'permission-menu')}
                    title={`执行权限：${permissionText}`}
                    disabled={!controlsAvailable}
                    onClick={() => { if (controlsAvailable) toggleMenu('permission-menu'); }}
                  >
                    <Icon id="i-shield" className="permission-shield-icon" />
                    <span id="permission-label">{permissionText}</span>
                    <Icon id="i-chevron" className="permission-chevron" />
                  </button>
                  <div id="permission-menu" class="composer-menu" role="menu" aria-label="执行权限" hidden={openMenu !== 'permission-menu'}>
                    {openMenu === 'permission-menu' && state ? (
                      <>
                        {[
                          ['read-only', '修改或执行命令前先询问'],
                          ['project', '项目内自动执行，越界时询问'],
                          ['full', '按系统权限直接执行，无隔离'],
                        ].filter(([value]) => value !== 'read-only' || showReadOnlyPermissionSignal.value).map(([value, hint]) => (
                          <MenuItem
                            key={value}
                            label={permissionName(value)}
                            hint={hint}
                            danger={value === 'full'}
                            checked={conversationDefault('permission') === value}
                            onSelect={() => void changeConversationDefault('permission', value)}
                            onCloseMenu={closeMenu}
                          />
                        ))}
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>

            <div class="composer-actions">
              <div class="composer-model-group">
                <div class="menu-wrap">
                  <button
                    id="composer-model-button"
                    type="button"
                    class="model-button"
                    aria-label="模型"
                    aria-haspopup="menu"
                    aria-controls="model-menu"
                    aria-expanded={String(openMenu === 'model-menu')}
                    title={[modelButtonTitle, engineBrand.tooltip].filter(Boolean).join('\n')}
                    data-model-disabled={String(!controlsAvailable)}
                    disabled={!controlsAvailable}
                    onClick={() => { if (controlsAvailable) toggleMenu('model-menu'); }}
                  >
                    {isModelPinned ? <span class="model-pinned-dot" aria-hidden="true" /> : null}
                    <span
                      class={`engine-brand-icon ${activeChannelIsRelay ? 'is-relay' : 'is-official'}`}
                      data-engine={engineBrand.engineId}
                      data-channel={activeChannelIsRelay ? 'relay' : 'official'}
                      aria-hidden="true"
                    >
                      <Icon id={engineBrand.iconId} />
                    </span>
                    <span id="model-button-label">{effectiveModel ? modelDisplayName(effectiveModel) : '选择模型'}</span>
                  </button>
                  <div id="model-menu" class="composer-menu composer-menu-right" role="menu" aria-label="模型" hidden={openMenu !== 'model-menu'}>
                    {openMenu === 'model-menu' && state ? (
                      <>
                        <div class="model-scope-header">
                          <div class="model-scope-row">
                            <div class="model-scope-seg" role="group" aria-label="模型生效范围">
                              <button
                                type="button"
                                class={`model-scope-btn${modelScope === 'thread' ? ' is-active' : ''}`}
                                data-model-scope="thread"
                                aria-pressed={String(modelScope === 'thread')}
                                onClick={event => { event.stopPropagation(); selectModelScope('thread'); }}
                              >
                                仅本会话
                              </button>
                              <button
                                type="button"
                                class={`model-scope-btn${modelScope === 'default' ? ' is-active' : ''}`}
                                data-model-scope="default"
                                aria-pressed={String(modelScope === 'default')}
                                onClick={event => { event.stopPropagation(); selectModelScope('default'); }}
                              >
                                全局默认
                              </button>
                            </div>
                            {isModelPinned ? (
                              <button
                                type="button"
                                class="model-scope-reset"
                                onClick={event => { event.stopPropagation(); closeMenu(); void resetThreadModelChoice(); }}
                              >
                                恢复默认
                              </button>
                            ) : null}
                          </div>
                          {isDraftConversation ? (
                            <p class="model-scope-hint" role="note">
                              {modelScope === 'thread' ? '选定后作为本会话默认' : '选定后作为全局默认'}
                            </p>
                          ) : null}
                        </div>
                        <p class="field-note relay-model-menu-status" role="status" hidden={!relayCatalogMessage(catalog)}>{relayCatalogMessage(catalog)}</p>
                        {useGroupedModelMenu ? (
                          multiRelayLoading && !groupedModelChoices.length ? (
                            <p class="field-note relay-model-menu-status">正在加载引擎模型…</p>
                          ) : groupedModelChoices.map(group => (
                            <div key={group.engineKey} class="model-engine-group" data-engine-group={group.engineKey}>
                              {groupedModelChoices.length > 1 ? (
                                <div class="menu-group">{group.label}</div>
                              ) : null}
                              {group.items.map(item => {
                                const display = modelDisplayName(item.model);
                                const isSelected = item.choice && state.modelSelection?.choice?.relayId
                                  ? (state.modelSelection.choice.relayId === item.choice.relayId && state.modelSelection.choice.model === item.choice.model)
                                  : item.model === effectiveModel;
                                return (
                                  <MenuItem
                                    key={`${group.engineKey}:${item.stationId}:${item.model}`}
                                    label={display}
                                    rawId={showMultiRelay && item.model !== display ? item.model : ''}
                                    hint={item.hint}
                                    leading={(
                                      <span
                                        class={`engine-brand-icon ${item.isRelay ? 'is-relay' : 'is-official'}`}
                                        data-engine={item.brand.engineId}
                                        data-channel={item.isRelay ? 'relay' : 'official'}
                                        aria-hidden="true"
                                      >
                                        <Icon id={item.brand.iconId} />
                                      </span>
                                    )}
                                    checked={isSelected}
                                    disabled={!controlsAvailable || !item.available}
                                    onSelect={() => void chooseComposerModel(item.model, item.choice)}
                                    onCloseMenu={closeMenu}
                                  />
                                );
                              })}
                            </div>
                          ))
                        ) : modelEntries.map(([value, hint]) => {
                          const display = modelDisplayName(value);
                          return (
                            <MenuItem
                              key={value}
                              label={display}
                              rawId={value !== display ? value : ''}
                              hint={hint}
                              leading={(
                                <span
                                  class={`engine-brand-icon ${activeChannelIsRelay ? 'is-relay' : 'is-official'}`}
                                  data-engine={engineBrand.engineId}
                                  data-channel={activeChannelIsRelay ? 'relay' : 'official'}
                                  aria-hidden="true"
                                >
                                  <Icon id={engineBrand.iconId} />
                                </span>
                              )}
                              checked={value === effectiveModel}
                              disabled={!controlsAvailable}
                              onSelect={() => void chooseComposerModel(value)}
                              onCloseMenu={closeMenu}
                            />
                          );
                        })}
                        <MenuItem
                          label="刷新模型列表"
                          disabled={catalog.status === 'loading' || !composerRelayModels.available()}
                          close={false}
                          onSelect={() => void composerRelayModels.request({ force: true })}
                          onCloseMenu={closeMenu}
                        />
                        <div class="composer-model-manual">
                          <label for="composer-manual-model">自定义模型 ID</label>
                          <input
                            id="composer-manual-model"
                            data-manual-model=""
                            autocomplete="off"
                            maxLength={500}
                            value={manualModelInput}
                            disabled={!controlsAvailable}
                            onInput={event => setManualModelInput(event.currentTarget.value)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' && !event.isComposing) {
                                event.preventDefault();
                                event.stopPropagation();
                                const v = manualModelInput.trim();
                                if (!v) return;
                                closeMenu();
                                void chooseComposerModel(v);
                              }
                            }}
                          />
                          <button
                            type="button"
                            class="button small"
                            disabled={!controlsAvailable}
                            onClick={() => {
                              const v = manualModelInput.trim();
                              if (!v) { $('composer-manual-model')?.focus(); return; }
                              closeMenu();
                              void chooseComposerModel(v);
                            }}
                          >
                            使用
                          </button>
                        </div>
                      </>
                    ) : null}
                  </div>
                </div>

                {capabilities.reasoningEffort ? (
                  <div class="menu-wrap">
                    <button
                      id="composer-reasoning"
                      type="button"
                      class="model-button composer-effort-button"
                      aria-label="推理强度"
                      aria-haspopup="menu"
                      aria-controls="reasoning-menu"
                      aria-expanded={String(openMenu === 'reasoning-menu')}
                      title="推理强度"
                      disabled={!controlsAvailable}
                      onClick={() => { if (controlsAvailable) toggleMenu('reasoning-menu'); }}
                    >
                      <span id="reasoning-button-label" class="model-effort">
                        {effortUnavailable ? `${reasoningNames[effort] ?? effort} 不适用` : (effort ? (reasoningNames[effort] ?? effort) : '默认')}
                      </span>
                      <Icon id="i-chevron" />
                    </button>
                    <div id="reasoning-menu" class="composer-menu composer-menu-right" role="menu" aria-label="推理强度" hidden={openMenu !== 'reasoning-menu'}>
                      {openMenu === 'reasoning-menu' && state ? (
                        <>
                          <MenuItem
                            label="默认"
                            checked={(effort ?? null) === null}
                            onSelect={() => void changeConversationDefault('effort', null)}
                            onCloseMenu={closeMenu}
                          />
                          {reasoningChoices(modelInfo).map(({ effort: e, enabled }) => (
                            <MenuItem
                              key={e}
                              label={reasoningNames[e] ?? e}
                              hint={enabled ? '' : '当前模型不支持'}
                              checked={e === (effort ?? null)}
                              disabled={!enabled}
                              datasetEffort={e}
                              onSelect={() => void changeConversationDefault('effort', e)}
                              onCloseMenu={closeMenu}
                            />
                          ))}
                        </>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 单圆键原位变形槽位（永远只有 1 枚 32×32px 圆键：空闲 ↑ / 运行空输入 ■ / 运行打字原位变 ↑） */}
              <button
                id="send"
                class="send-button"
                type={isStopMode || isRunningQueueMode ? 'button' : 'submit'}
                aria-label={sendButtonLabel}
                title={sendButtonTitle}
                data-mode={primaryMode}
                data-steering={String(isRunningQueueMode)}
                disabled={sendButtonDisabled}
                onClick={isStopMode || isRunningQueueMode ? event => {
                  event.preventDefault();
                  if (localPreferenceCommand()) return;
                  if (isStopMode) {
                    void stopComposerTurn();
                  } else if (isRunningQueueMode) {
                    void submitSteeringWithQuotes();
                  }
                } : undefined}
              >
                {isStopMode ? (
                  <svg class="ico-stop" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="none" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="9" height="9" rx="2.2" fill="currentColor" />
                  </svg>
                ) : (
                  <svg class="ico-up" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M8 12.5V3.5M4.2 7.2L8 3.4l3.8 3.8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                )}
                <span id="send-label" class="sr-only">{sendButtonLabel}</span>
              </button>
            </div>
          </div>
        </form>

        <div class="composer-meta-bar">
          <div class="composer-meta-left">
            {state ? (
              <span
                id="chip-device"
                class="composer-meta-static"
                title={workspaceChoice === 'worktree' ? '发送时从最近一次提交创建独立工作区' : '当前运行在本机项目目录'}
              >
                <Icon id="i-monitor" />
                <span id="chip-device-name">{workspaceChoice === 'worktree' ? '独立工作区' : '本地'}</span>
              </span>
            ) : null}

            {state ? (
              <div class="menu-wrap">
                <button
                  type="button"
                  class="composer-meta-item"
                  id="chip-project"
                  aria-haspopup="menu"
                  aria-controls="project-menu"
                  aria-expanded={String(openMenu === 'project-menu')}
                  title={chipProjectTitle}
                  onClick={() => toggleMenu('project-menu')}
                >
                  <ProjectIcon
                    icon={state?.currentProject?.icon}
                    color={state?.currentProject?.color}
                    size={13.5}
                  />
                  <span id="chip-project-name">{chipProjectName}</span>
                </button>
                <div id="project-menu" class="composer-menu" role="menu" aria-label="项目与工作目录" hidden={openMenu !== 'project-menu'}>
                  {openMenu === 'project-menu' ? (
                    <>
                      <div class="menu-group">工作目录</div>
                      {(state.projects ?? []).map(project => {
                        if (project.pathValid === false) {
                          return (
                            <div key={project.id} class="project-menu-invalid-row">
                              <button
                                type="button"
                                class="project-menu-invalid-main"
                                onClick={() => {
                                  closeMenu();
                                  void selectOrMoveProject(project.id);
                                }}
                              >
                                <span class="project-menu-invalid-name">{project.name}</span>
                                <span class="project-menu-invalid-hint">目录不存在</span>
                              </button>
                              <button
                                type="button"
                                class="project-menu-remove-btn"
                                onClick={e => {
                                  e.stopPropagation();
                                  void cleanupInvalidProject(project.id);
                                }}
                              >
                                移除
                              </button>
                            </div>
                          );
                        }
                        const focused = project.path === projectPath;
                        return (
                          <MenuItem
                            key={project.id}
                            label={project.name}
                            hint={project.path}
                            checked={focused && !workspaceChoice}
                            disabled={busy || controlPending || composerTransition || draftTransition}
                            onSelect={() => {
                              if (workspaceChoice) selectDraftWorkspace();
                              void selectOrMoveProject(project.id);
                            }}
                            onCloseMenu={closeMenu}
                          />
                        );
                      })}
                      {canChooseDraftWorkspace() ? (
                        <>
                          <div class="menu-group">隔离与自定义</div>
                          <MenuItem
                            label="使用当前项目目录"
                            hint="恢复为当前项目目录"
                            checked={!workspaceChoice}
                            disabled={busy || controlPending || composerTransition || draftTransition}
                            onSelect={() => selectDraftWorkspace()}
                            onCloseMenu={closeMenu}
                          />
                          <MenuItem
                            label="在独立工作区运行"
                            hint="从最近一次 Git 提交创建独立副本"
                            checked={workspaceChoice === 'worktree'}
                            disabled={busy || controlPending || composerTransition || draftTransition}
                            onSelect={() => selectDraftWorkspace('worktree')}
                            onCloseMenu={closeMenu}
                          />
                        </>
                      ) : null}
                      {getBridge()?.chooseWorkspace ? (
                        <div class="project-menu-footer">
                          <MenuItem
                            label="选择其他文件夹…"
                            hint={workspaceChoice?.path}
                            checked={Boolean(workspaceChoice?.path)}
                            disabled={busy || controlPending || composerTransition || draftTransition}
                            onSelect={async () => {
                              try {
                                const directory = await getBridge().chooseWorkspace();
                                if (directory) await mountOrSwitchFolder(directory);
                              } catch { toast('无法打开目录选择器，请重试。'); }
                            }}
                            onCloseMenu={closeMenu}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}

            {gitMeta?.isRepo && gitMeta?.branch ? (
              <button
                id="chip-git-branch"
                type="button"
                class="composer-meta-item"
                title="点击查看右侧代码改动 Diff"
                onClick={() => openRightPaneTab('diff')}
              >
                <Icon id="i-git-branch" />
                <span class="mono">{gitMeta.branch}</span>
                {gitMeta.dirtyCount > 0 ? (
                  <span class="composer-diff-badge">{`+${gitMeta.dirtyCount}`}</span>
                ) : null}
              </button>
            ) : null}
          </div>

          {/* 方案 A：Qoder 迷你斜纹上下文条 + 百分比（与左下角双色圆环形成「一圆一条」零混淆分工） */}
          {usagePercent !== null ? (
            <div class="composer-meta-right">
              <button
                ref={ctxBtnRef}
                id="composer-ctx-trigger"
                type="button"
                class={`ctx-qoder-btn${ctxPopoverOpen ? ' is-active' : ''}`}
                aria-label={`当前会话上下文已用 ${Math.round(usagePercent)}%`}
                aria-haspopup="dialog"
                aria-expanded={String(ctxPopoverOpen)}
                aria-controls="ctx-popover"
                title={usagePillTitle}
                onClick={event => {
                  event.stopPropagation();
                  setOpenMenu(null);
                  setAttachPopoverOpen(false);
                  quotaPopoverOpenSignal.value = false;
                  setCtxPopoverOpen(prev => !prev);
                }}
              >
                <span class="ctx-qoder-track" aria-hidden="true">
                  <span class="ctx-qoder-fill" style={{ width: `${Math.round(usagePercent)}%` }} />
                </span>
                <span class="ctx-qoder-pct mono">{usagePillLabel}</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* 上下文明细与一键压缩浮卡 */}
        {ctxPopoverOpen && usagePercent !== null ? (
          <div
            ref={ctxPopoverRef}
            id="ctx-popover"
            class="ctx-popover floating-card"
            role="dialog"
            aria-label="当前会话上下文"
            onClick={event => event.stopPropagation()}
          >
            <div class="qp-head">
              <span class="qp-title">当前会话上下文</span>
              <span class="ctx-pop-ratio mono">{`${tokenLabel(usageInput)} / ${tokenLabel(usageWindow)}`}</span>
            </div>
            <div class="qp-bar ctx-pop-bar" aria-hidden="true">
              <div class="qp-bar-used" style={{ width: `${Math.round(usagePercent)}%` }} />
            </div>
            <div class="qp-rows ctx-pop-rows">
              <div class="qp-row">
                <span>最近一次输入</span>
                <span class="mono">{tokenLabel(usageInput)}</span>
              </div>
              {Number.isSafeInteger(usage?.last?.cachedInputTokens) ? (
                <div class="qp-row">
                  <span>缓存命中</span>
                  <span class="mono">{tokenLabel(usage.last.cachedInputTokens)}</span>
                </div>
              ) : null}
              {Number.isSafeInteger(usage?.last?.outputTokens) ? (
                <div class="qp-row">
                  <span>最近一次输出</span>
                  <span class="mono">{tokenLabel(usage.last.outputTokens)}</span>
                </div>
              ) : null}
              {Number.isSafeInteger(usage?.total?.totalTokens) ? (
                <div class="qp-row">
                  <span>会话累计 Token</span>
                  <span class="mono">{tokenLabel(usage.total.totalTokens)}</span>
                </div>
              ) : null}
            </div>
            <button
              id="btn-compact-context"
              type="button"
              class="ctx-pop-btn"
              disabled={!canCompactNow}
              title={canCompactNow ? '调用引擎压缩当前会话上下文' : '请等待当前任务结束后再压缩'}
              onClick={() => {
                setCtxPopoverOpen(false);
                void compactActiveThread();
              }}
            >
              {maintaining ? '正在压缩上下文…' : '压缩上下文释放空间'}
            </button>
            <p class="ctx-pop-anchor" id="ctx-caliber-anchor">
              口径：仅反映本段对话记忆占比，与左下角账户余额无关。
            </p>
          </div>
        ) : null}

        {/* 屏幕阅读器保留状态语义，视觉零噪点 */}
        <p class="sr-only" role="status" aria-live="polite" hidden={!draftStatusText || Boolean(inlineErrorText)}>
          {inlineErrorText ? '' : draftStatusText}
        </p>
        <p id="composer-action-note" class="sr-only" role="status" aria-live="polite" hidden={!actionNoteText}>
          {actionNoteText}
        </p>
      </div>
    </div>
  );
}
