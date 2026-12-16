import { signal, batch } from '@preact/signals';
import { createRelayModels, relayCatalogModels, relayModelId, relayModelRequest } from '@ui/relay-models.mjs';
import { createDraftPersistence } from '@ui/draft-persistence.mjs';
import { mountExtensions } from '@ui/extensions.mjs';
import { mountAppearance } from '@ui/appearance.mjs';
import { messageKey } from '@ui/messages.mjs';
import { projectFocusAfterResume, projectFocusAfterRepoint, readingMessageTarget } from '@ui/workflow.mjs';
import { comboFromEvent, displayCombo, matchKeymapAction } from '@ui/keymap.mjs';
import { extractThreadArtifacts } from '../lib/thread-monitor.js';
import { isLocalEndpoint } from '../lib/engine-brand.js';
import {
  canGoBack,
  createNavHistory,
  pruneHistoryThread,
  pushNavHistory,
  stepHistorySkippingInvalid,
} from '../lib/nav-history.js';
import { normalizeSettingsTab } from '../lib/settings-catalog.js';
import { formatModelDisplayName } from '../lib/model-display.js';
import { getFrozenIconSpec, renderFrozenIconSvgString } from '../lib/icons.js';
import {
  evaluateSendGate,
  getThreadSendBaseline,
  resolveEffectivePermission,
  setThreadSendBaseline,
} from '../lib/send-gate.js';
import { resolveBridge } from './bridge.js';
import { closeAllCustomSelects } from '../components/CustomSelect.jsx';
import {
  activeThreadSignal,
  activeTurnSignal,
  threadsSignal,
  activeItemsSignal,
  messagesVersionSignal,
  recoveryNoticeSignal,
  unreadCompletedThreadsSignal,
  catalogRowsSignal,
  archivedVersionSignal,
  pendingResumeSignal,
  showChatActivitySignal,
  sessionWindowSizeSignal,
  sessionItemsMap,
  streamingItemSignals,
  chatPositions,
  bumpMessagesVersion,
  getSessionItems,
  getStreamingItemSignal,
  getMessageWindow,
  expandMessageWindow,
  resetMessageWindow,
  markThreadRead,
  setRecoveryNotice,
  clearRecoveryNotice,
  resetDeltaSequence,
  syncSessionFromHostState,
  applySnapshot,
  applyStreamDelta as applySessionStreamDelta,
  sessionCacheKey,
} from './session-store.js';
import {
  reasoningNames,
  composerVersionSignal,
  composerInputSignal,
  composerAttachmentsSignal,
  composingNewSignal,
  analysisDraftSignal,
  composerTransitionSignal,
  draftTransitionSignal,
  unassignedMergingSignal,
  readingComposerImagesSignal,
  savingComposerPreferenceSignal,
  draftWriteStatusSignal,
  draftPendingVisibleSignal,
  followupsVersionSignal,
  workspaceConflictSignal,
  sendingThreadSignal,
  pendingModelSignal,
  pendingPermissionSignal,
  reasoningPendingSignal,
  modelCompareVisibleSignal,
  modelCompareDialogSignal,
  composerActionHarnessNoteSignal,
  composerMenusCloseTickSignal,
  relayModelsVersionSignal,
  conversationDefaultsVersionSignal,
  draftWorkspacesVersionSignal,
  extraChatDraftSignal,
  composerNoticeSignal,
  newDraftPresets,
  newDraftWorkspaces,
  pendingConversationDefaults,
  attachmentDrafts,
  followups,
  acceptedDrafts,
  bumpComposerVersion,
  bumpRelayModelsVersion,
  bumpConversationDefaultsVersion,
  bumpDraftWorkspacesVersion,
  permissionName,
  ordinaryDraftThreadId,
  chatDraftKey,
  chatDraftIdentity,
  formDraftKeyOf,
  setComposerInputValue,
  getComposerInputValue,
  closeComposerMenus,
  syncComposerFromHostState,
} from './composer-store.js';
import {
  RIGHT_PANE_BUILTIN_TABS,
  createDefaultRightPaneTabs,
  workspaceVersionSignal,
  projectsSignal,
  currentProjectSignal,
  projectFocusSignal,
  projectResumeSummarySignal,
  projectModalSignal,
  monitorOpenSignal,
  monitorPinnedSignal,
  terminalOpenSignal,
  terminalHeightSignal,
  rightPaneOpenSignal,
  rightPaneTabSignal,
  rightPaneActiveTabSignal,
  rightPaneTabsSignal,
  rightPaneExpandedSignal,
  rightPaneDiffFocusSignal,
  rightPaneWidthSignal,
  rightPaneDismissedSignal,
  rightPaneBadgeSignal,
  rightPanePreviewFileSignal,
  renamingHeaderSignal,
  folderMenuToggleTickSignal,
  gitMetaSignal,
  snapshotsSummarySignal,
  snapshotsDialogSignal,
  projectRenameDrafts,
  projectRemovalsInFlight,
  bumpWorkspaceVersion,
  projectNameOf,
  openFolderMenu,
  toggleTerminalPane,
  setTerminalHeight,
  setRightPaneWidth,
  toggleRightPaneExpanded,
  closeRightPaneManually,
  openProjectModal,
  closeProjectModal,
  syncRightPaneTabKind,
  upsertRightPaneFileTab as upsertRightPaneFileTabDomain,
  openRightPaneWebTab as openRightPaneWebTabDomain,
  updateRightPaneWebTab,
  clearRightPaneFileTabs as clearRightPaneFileTabsDomain,
  syncWorkspaceFromHostState,
} from './workspace-store.js';
import {
  settingsVersionSignal,
  settingsTabSignal,
  settingsSearchSignal,
  settingsNavActiveSignal,
  settingsFeedbackSignal,
  settingsErrorSignal,
  harnessFeedbackSignal,
  knowledgeErrorSignal,
  knowledgeTabSignal,
  appearanceStorageErrorSignal,
  closeActionSignal,
  cacheStatsSignal,
  quotaPopoverOpenSignal,
  keyBindingsSignal,
  keyCaptureSignal,
  keymapFeedbackSignal,
  notifyPrefSignal,
  notifyStorageFailedSignal,
  showReadOnlyPermissionSignal,
  showMultiRelayModelsSignal,
  localBridgeStateSignal,
  remoteNodeStateSignal,
  updateStatusSignal,
  appearanceVersionSignal,
  notificationPermissionSignal,
  settingsScopeSignal,
  providersSummarySignal,
  pluginRuntimeSignal,
  componentsStateSignal,
  bumpSettingsVersion,
  bumpAppearanceVersion,
  bumpNotificationPermission,
  isSettingsShellPage as isSettingsShellPageDomain,
  setShowReadOnlyPermission as setShowReadOnlyPermissionDomain,
  setShowMultiRelayModels as setShowMultiRelayModelsDomain,
  finishKeyCapture,
  persistKeyBindings,
  resetKeyBindings,
  applyNotifyPreference,
  syncSettingsFromHostState,
} from './settings-store.js';

export {
  // Session domain store
  activeThreadSignal,
  activeTurnSignal,
  threadsSignal,
  activeItemsSignal,
  messagesVersionSignal,
  recoveryNoticeSignal,
  unreadCompletedThreadsSignal,
  catalogRowsSignal,
  archivedVersionSignal,
  pendingResumeSignal,
  showChatActivitySignal,
  sessionWindowSizeSignal,
  sessionItemsMap,
  streamingItemSignals,
  chatPositions,
  bumpMessagesVersion,
  getSessionItems,
  getStreamingItemSignal,
  getMessageWindow,
  expandMessageWindow,
  resetMessageWindow,
  markThreadRead,
  setRecoveryNotice,
  clearRecoveryNotice,
  resetDeltaSequence,
  applySnapshot,
  sessionCacheKey,
  // Composer domain store
  reasoningNames,
  composerVersionSignal,
  composerInputSignal,
  composerAttachmentsSignal,
  composingNewSignal,
  analysisDraftSignal,
  composerTransitionSignal,
  draftTransitionSignal,
  unassignedMergingSignal,
  readingComposerImagesSignal,
  savingComposerPreferenceSignal,
  draftWriteStatusSignal,
  draftPendingVisibleSignal,
  followupsVersionSignal,
  workspaceConflictSignal,
  sendingThreadSignal,
  pendingModelSignal,
  pendingPermissionSignal,
  reasoningPendingSignal,
  modelCompareVisibleSignal,
  modelCompareDialogSignal,
  composerActionHarnessNoteSignal,
  composerMenusCloseTickSignal,
  relayModelsVersionSignal,
  conversationDefaultsVersionSignal,
  draftWorkspacesVersionSignal,
  extraChatDraftSignal,
  composerNoticeSignal,
  newDraftPresets,
  newDraftWorkspaces,
  pendingConversationDefaults,
  attachmentDrafts,
  followups,
  acceptedDrafts,
  bumpComposerVersion,
  bumpRelayModelsVersion,
  bumpConversationDefaultsVersion,
  bumpDraftWorkspacesVersion,
  permissionName,
  ordinaryDraftThreadId,
  chatDraftKey,
  chatDraftIdentity,
  formDraftKeyOf,
  setComposerInputValue,
  getComposerInputValue,
  closeComposerMenus,
  // Workspace domain store
  RIGHT_PANE_BUILTIN_TABS,
  createDefaultRightPaneTabs,
  workspaceVersionSignal,
  projectsSignal,
  currentProjectSignal,
  projectFocusSignal,
  projectResumeSummarySignal,
  projectModalSignal,
  monitorOpenSignal,
  monitorPinnedSignal,
  terminalOpenSignal,
  terminalHeightSignal,
  rightPaneOpenSignal,
  rightPaneTabSignal,
  rightPaneActiveTabSignal,
  rightPaneTabsSignal,
  rightPaneExpandedSignal,
  rightPaneDiffFocusSignal,
  rightPaneWidthSignal,
  rightPaneDismissedSignal,
  rightPaneBadgeSignal,
  rightPanePreviewFileSignal,
  renamingHeaderSignal,
  folderMenuToggleTickSignal,
  gitMetaSignal,
  snapshotsSummarySignal,
  snapshotsDialogSignal,
  projectRenameDrafts,
  projectRemovalsInFlight,
  bumpWorkspaceVersion,
  projectNameOf,
  openFolderMenu,
  toggleTerminalPane,
  setTerminalHeight,
  setRightPaneWidth,
  toggleRightPaneExpanded,
  closeRightPaneManually,
  openProjectModal,
  closeProjectModal,
  updateRightPaneWebTab,
  // Settings domain store
  settingsVersionSignal,
  settingsTabSignal,
  settingsSearchSignal,
  settingsNavActiveSignal,
  settingsFeedbackSignal,
  settingsErrorSignal,
  harnessFeedbackSignal,
  knowledgeErrorSignal,
  knowledgeTabSignal,
  appearanceStorageErrorSignal,
  closeActionSignal,
  cacheStatsSignal,
  quotaPopoverOpenSignal,
  keyBindingsSignal,
  keyCaptureSignal,
  keymapFeedbackSignal,
  notifyPrefSignal,
  notifyStorageFailedSignal,
  showReadOnlyPermissionSignal,
  showMultiRelayModelsSignal,
  localBridgeStateSignal,
  remoteNodeStateSignal,
  updateStatusSignal,
  appearanceVersionSignal,
  notificationPermissionSignal,
  settingsScopeSignal,
  providersSummarySignal,
  pluginRuntimeSignal,
  componentsStateSignal,
  bumpSettingsVersion,
  bumpAppearanceVersion,
  bumpNotificationPermission,
  finishKeyCapture,
  persistKeyBindings,
  resetKeyBindings,
};

export const $ = id => document.getElementById(id);

export const pageNames = {
  conversation: '会话',
  automations: '自动化',
  bot: '自主助手 Bot',
  knowledge: '规则与记忆',
  settings: '设置',
  extensions: '插件中心',
};

const navigationPreferenceKey = 'independent-agent.navigation.v1';
const METHOD_DISMISS_RECOVERY_NOTICE = 'dismissRecoveryNotice';
const METHOD_RETRY_LAST_TURN = 'retryLastTurn';

function readNavigationPreference() {
  try { return JSON.parse(window.localStorage.getItem(navigationPreferenceKey))?.collapsed === true; }
  catch { return false; }
}
function readContextPreference() {
  try { return window.localStorage.getItem('thecode.contextOpen') === '1'; }
  catch { return false; }
}

// --- App-Shell & Navigation Reactive Signals ---
export const hostStateSignal = signal(null);
export const renderTickSignal = signal(0);
export const pageSignal = signal('conversation');
export const overlaySignal = signal(null);
export const navHiddenSignal = signal(readNavigationPreference());
export const contextOpenSignal = signal(readContextPreference());
export const channelOnlineSignal = signal(true);
export const busySignal = signal(false);
export const busyMethodSignal = signal(null);
export const controlPendingSignal = signal(false);
export const toastSignal = signal({ open: false, text: '', actions: [], tone: null });
export const errorBannerSignal = signal({
  open: false,
  title: '出现错误',
  text: '',
  hint: '',
  hasDetails: false,
  detailText: '',
});
export const navHistorySignal = signal(createNavHistory());
export const readingRouteSignal = signal(null);
export const commandDialogSignal = signal({ open: false, version: 0 });
export const shortcutsDialogSignal = signal({ open: false, version: 0 });
export const topSearchOpenSignal = signal(false);

export function setShowReadOnlyPermission(enabled) {
  setShowReadOnlyPermissionDomain(enabled, { onError: msg => toast(msg) });
}

export function setShowMultiRelayModels(enabled) {
  setShowMultiRelayModelsDomain(enabled, { onError: msg => toast(msg) });
}

export const getThreadKeyChangeBaseline = getThreadSendBaseline;
export const setThreadKeyChangeBaseline = setThreadSendBaseline;

// --- Shared Mutable Store State & Registries ---
export const ui = {
  get page() { return pageSignal.value; },
  set page(v) { pageSignal.value = v; },
  get composingNew() { return composingNewSignal.value; },
  set composingNew(v) { composingNewSignal.value = Boolean(v); },
  get analysisDraft() { return analysisDraftSignal.value; },
  set analysisDraft(v) { analysisDraftSignal.value = v; },
  get projectFocus() { return projectFocusSignal.value; },
  set projectFocus(v) { projectFocusSignal.value = v; },
  get overlay() { return overlaySignal.value; },
  set overlay(v) { overlaySignal.value = v; },
  get navHidden() { return navHiddenSignal.value; },
  set navHidden(v) { navHiddenSignal.value = Boolean(v); },
  get contextOpen() { return contextOpenSignal.value; },
  set contextOpen(v) { contextOpenSignal.value = Boolean(v); },
  get pendingPermission() { return pendingPermissionSignal.value; },
  set pendingPermission(v) { pendingPermissionSignal.value = v; },
  get pendingModel() { return pendingModelSignal.value; },
  set pendingModel(v) { pendingModelSignal.value = v; },
  get reasoningPending() { return reasoningPendingSignal.value; },
  set reasoningPending(v) { reasoningPendingSignal.value = v; },
  get pendingResume() { return pendingResumeSignal.value; },
  set pendingResume(v) { pendingResumeSignal.value = v; },
  get readingRoute() { return readingRouteSignal.value; },
  set readingRoute(v) { readingRouteSignal.value = v; },
  get workspaceConflict() { return workspaceConflictSignal.value; },
  set workspaceConflict(v) { workspaceConflictSignal.value = v; },
  get sendingThread() { return sendingThreadSignal.value; },
  set sendingThread(v) { sendingThreadSignal.value = v; },
  knowledgeLoaded: false,
  settingsProfile: undefined,
  get settingsScope() { return settingsScopeSignal.value; },
  set settingsScope(v) { settingsScopeSignal.value = v ?? 'global'; },
  drafts: new Map(),
  formDrafts: new Map(),
  returnFocus: null,
  rulesBaseline: '',
  memoryBaseline: '',
  submissionIds: new Map(),
  harnessProfile: undefined,
  harnessBaseline: null,
  harnessSignature: '',
  ordinaryDraftPresets: undefined,
};

export const hooks = {
  renderMessages: null,
  scrollToMessageKey: null,
  updateMessageActionStates: null,
  syncApprovalButtons: null,
  loadSettingsFields: null,
  renderSettingsControls: null,
  resetCacheClear: null,
  showSettingsSection: null,
  syncSettingsNav: null,
  openConnectionAdvanced: null,
  openConnectionEngine: null,
  settingsDirty: null,
  loadKnowledge: null,
  syncKnowledgeProject: null,
  renderKnowledgeList: null,
  renderAutoMemory: null,
  openMemoryEditorForSaved: null,
  openMemoryEditorForItem: null,
  updateKnowledgeCounters: null,
  fitComposerInput: null,
  refreshOpenComposerMenus: null,
  openModelComparison: null,
  refreshModelComparison: null,
  workflowUI: null,
  workspaceUI: null,
  extensionsUI: null,
  historyUI: null,
  appearanceUI: null,
  quickConnectUI: null,
  conversationFindUI: null,
  settingsRelayField: null,
};

const manuallyStoppedTurns = new Set();
const autoQueueInFlight = new Set();
export const pagePositions = new Map();

let state = null;
let bridge = null;
let draftPersistence = null;
let routeRevision = 0;
let attachmentDraftKey;
let suppressNextChatPositionRestore = false;
let followupPumpScheduled = false;
let toastTimer;
let draftPendingTimer;
let chatPositionReady = false;
let chatPositionTimer;
let savedChatPosition = '';
let errorSeq = 0;
let errorInstance = null;
let dismissedError = null;
let notifyTestPending = false;
let commandReturnFocus = null;
let shortcutReturnFocus = null;
let unsubscribeBridge = null;
let unsubscribeDeltaBridge = null;
let appListenersAbort = null;
let initialized = false;

const notifySnapshot = { approvals: new Set(), running: new Map() };
let autoConnectAttemptedProfile = null;
let catalogRequestSeq = 0;
let gitRequestSeq = 0;
let snapshotsRequestSeq = 0;
let lastAutoResumeProjectId = null;
let lastAutoResumeLoadedAt = 0;
let dismissedResumeProjectId = null;
let resumeSummaryLoadSeq = 0;
let lastDeliveredArtifactSig = '';
let restoringNavHistory = false;
let navigatingHistory = false;

export const composerRelayModels = createRelayModels({
  getRequest: () => relayModelRequest(state?.settings?.baseUrl, '', state),
  getOwner: () => state?.profileId ?? '',
  invoke: (method, params) => bridge.invoke(method, params),
  onChange: () => {
    if (!state) return;
    bumpRelayModelsVersion();
    hooks.refreshOpenComposerMenus?.();
  },
});

export function getState() { return state; }
export function getBridge() { return bridge; }
export function setBridge(nextBridge) { bridge = nextBridge; }
export function getDraftPersistence() { return draftPersistence; }
export function getRouteRevision() { return routeRevision; }
export function getAttachmentDraftKey() { return attachmentDraftKey; }
export function setCommandReturnFocus(el) { commandReturnFocus = el; }
export function getCommandReturnFocus() { return commandReturnFocus; }
export function setShortcutReturnFocus(el) { shortcutReturnFocus = el; }
export function getShortcutReturnFocus() { return shortcutReturnFocus; }

export function bumpRenderTick() {
  renderTickSignal.value += 1;
}

export const selectedRemoteTarget = () => null;
export const displayProjectPath = () => ui.projectFocus ?? state?.settings?.workspacePath ?? null;
export const tokenLabel = value => (Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('zh-CN') : '未上报');
export const modelDisplayName = id => {
  void relayModelsVersionSignal.value;
  const catalogMatch = relayCatalogModels(composerRelayModels.snapshot()).find(model => relayModelId(model) === id);
  return formatModelDisplayName(id, catalogMatch?.displayName);
};

const DEFAULT_ENGINE_CAPABILITIES = Object.freeze({
  codex: Object.freeze({
    streaming: true,
    toolUse: true,
    fileEdit: true,
    approvals: true,
    steer: true,
    reasoningEffort: true,
    threadResume: true,
    localHttp: true,
    cloudSafe: true,
  }),
  acp: Object.freeze({
    streaming: true,
    toolUse: true,
    fileEdit: true,
    approvals: true,
    steer: false,
    reasoningEffort: false,
    threadResume: true,
    localHttp: false,
    cloudSafe: false,
  }),
  'light-chat': Object.freeze({
    streaming: true,
    toolUse: false,
    fileEdit: false,
    approvals: false,
    steer: false,
    reasoningEffort: true,
    threadResume: true,
    localHttp: true,
    cloudSafe: true,
  }),
});

/**
 * Resolve the active V3 engine kind (`'codex' | 'light-chat' | 'acp'`) from host state.
 * @param {Record<string, any> | null | undefined} [value]
 * @returns {'codex' | 'light-chat' | 'acp'}
 */
export function activeEngineKind(value = state) {
  const raw = [
    value?.engine?.kind,
    value?.activeProvider?.engineKind,
    value?.provider?.engineKind,
    value?.settings?.engineKind,
    value?.settings?.engine,
    value?.activeProvider?.kind,
    value?.provider?.kind,
    value?.settings?.wireApi,
    value?.activeProvider?.wireApi,
    value?.provider?.wireApi,
  ].find(item => typeof item === 'string' && item.trim());
  const normalized = String(raw || '').trim().toLowerCase();
  if (
    normalized === 'light-chat'
    || normalized === 'lightchat'
    || normalized === 'openai-chat'
    || normalized === 'anthropic'
    || normalized === 'anthropic-messages'
    || normalized === 'gemini'
    || normalized === 'google-gemini'
    || normalized === 'ollama'
  ) {
    return 'light-chat';
  }
  if (
    normalized === 'acp'
    || normalized === 'claude-code'
    || normalized === 'agy'
    || normalized === 'opencode'
    || normalized === 'custom-acp'
  ) {
    return 'acp';
  }
  return 'codex';
}

/**
 * Derive the 9-flag capability matrix for the active engine from `state.engine.capabilities`
 * or the canonical V3 engine kind matrix.
 * @param {Record<string, any> | null | undefined} [value]
 * @returns {{
 *   streaming: boolean,
 *   toolUse: boolean,
 *   fileEdit: boolean,
 *   approvals: boolean,
 *   steer: boolean,
 *   reasoningEffort: boolean,
 *   threadResume: boolean,
 *   localHttp: boolean,
 *   cloudSafe: boolean,
 * }}
 */
export function activeEngineCapabilities(value = state) {
  const kind = activeEngineKind(value);
  const base = DEFAULT_ENGINE_CAPABILITIES[kind] ?? DEFAULT_ENGINE_CAPABILITIES.codex;
  const rawCaps = value?.engine?.capabilities;
  if (!rawCaps || typeof rawCaps !== 'object') {
    return { ...base };
  }
  return {
    streaming: Boolean(rawCaps.streaming ?? base.streaming),
    toolUse: Boolean(rawCaps.toolUse ?? base.toolUse),
    fileEdit: Boolean(rawCaps.fileEdit ?? base.fileEdit),
    approvals: Boolean(rawCaps.approvals ?? base.approvals),
    steer: Boolean(rawCaps.steer ?? base.steer),
    reasoningEffort: Boolean(rawCaps.reasoningEffort ?? base.reasoningEffort),
    threadResume: Boolean(rawCaps.threadResume ?? base.threadResume),
    localHttp: Boolean(rawCaps.localHttp ?? base.localHttp),
    cloudSafe: Boolean(rawCaps.cloudSafe ?? base.cloudSafe),
  };
}

function isLocalConnection(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.settings?.isLocal === true || value.activeProvider?.isLocal === true || value.provider?.isLocal === true) {
    return true;
  }
  const url = value.activeProvider?.baseUrl ?? value.provider?.baseUrl ?? value.settings?.baseUrl ?? '';
  return isLocalEndpoint(url);
}

export function isSettingsShellPage(page = ui.page) {
  return isSettingsShellPageDomain(page);
}

export function syncNativeTheme() {
  try {
    const mode = hooks.appearanceUI?.themeMode ?? document.documentElement.dataset.themeMode ?? document.documentElement.dataset.theme;
    Promise.resolve(window.independentAgent?.setTheme?.(mode)).catch(() => {});
  } catch { /* Browser preview has no native frame. */ }
}

export function setContextOpen(open) {
  ui.contextOpen = open;
  try { window.localStorage.setItem('thecode.contextOpen', open ? '1' : '0'); }
  catch { /* The window keeps its current preference. */ }
}

export function connectionStateOf(value) {
  const engineKind = activeEngineKind(value);
  const local = isLocalConnection(value);
  if (!value?.settings && !value?.activeProvider) {
    return {
      key: 'unconfigured',
      top: '未连接',
      small: '尚未保存连接',
      detail: '还没有保存连接：填写中转地址、模型和密钥后即可开始。',
      action: 'settings',
      actionLabel: '去填写连接设置',
    };
  }
  if (engineKind === 'light-chat') {
    if (!value.hasKey && !local) {
      return {
        key: 'nokey',
        top: '未连接',
        small: '地址已保存 · 缺密钥',
        detail: '直连地址与模型已保存，还差密钥：在设置中填写密钥后即可开始轻聊天。',
        action: 'settings',
        actionLabel: '去填写密钥',
      };
    }
    if (value.chatPaused) {
      return { key: 'paused', top: '已手动断开', small: '已手动断开', detail: '仍可查看记录和编辑草稿。', action: null, actionLabel: '' };
    }
    return {
      key: 'ready',
      top: '轻聊天直连',
      small: '轻聊天直连',
      detail: local ? '本地直连端点已就绪，可直接发送。' : '轻聊天直连已就绪，输入消息后直接发送。',
      action: null,
      actionLabel: '',
    };
  }
  if (value.phase === 'ready') {
    return { key: 'ready', top: '引擎已连接', small: '引擎已连接', detail: '连接已保存，密钥已就绪，引擎正在运行。', action: null, actionLabel: '' };
  }
  if (value.phase === 'connecting') {
    return { key: 'connecting', top: '连接中', small: '连接中', detail: '已保存连接，正在后台连接', action: null, actionLabel: '' };
  }
  const failed = Boolean(value.lastError);
  if (!value.hasKey && !local && engineKind !== 'acp') {
    return {
      key: 'nokey',
      top: '未连接',
      small: '地址已保存 · 缺密钥',
      detail: `${failed ? '上次启动失败（原因见顶部提示）。' : ''}中转地址与模型已保存，还差密钥：在设置中填写密钥后即可启动引擎。`,
      action: 'settings',
      actionLabel: '去填写密钥',
    };
  }
  if (value.chatPaused) {
    return { key: 'paused', top: '已手动断开', small: '已手动断开', detail: '仍可查看记录和编辑草稿。', action: null, actionLabel: '' };
  }
  return { key: 'saved', top: '可开始会话', small: '已保存连接', detail: '输入消息后直接发送。', action: null, actionLabel: '' };
}

export function connectionToneOf(conn) {
  if (conn.key === 'ready') return { tone: 'ok', label: '可开始会话' };
  if (conn.key === 'connecting') return { tone: 'busy', label: '连接中' };
  if (conn.key === 'offline' || (state?.lastError && state.issue?.category !== 'workspace-busy')) {
    return { tone: 'error', label: conn.key === 'offline' ? '界面断开' : '连接出错' };
  }
  return {
    tone: 'idle',
    label: conn.key === 'saved' ? '可开始会话' : conn.key === 'paused' ? '已手动断开' : '待设置',
  };
}

export function conversationDefault(key) {
  void conversationDefaultsVersionSignal.value;
  return pendingConversationDefaults.get(key)?.value
    ?? (pendingConversationDefaults.has(key) ? null : state?.conversationDefaults?.[key]);
}

export async function changeConversationDefault(key, value) {
  const profileId = state?.profileId;
  if (!profileId || !channelOnlineSignal.value) return false;
  const pending = { value };
  pendingConversationDefaults.set(key, pending);
  bumpConversationDefaultsVersion();
  try {
    const saved = await bridge.invoke('conversationDefaults', { profileId, [key]: value });
    if (state) {
      state = { ...state, conversationDefaults: saved };
      hostStateSignal.value = state;
    }
    return true;
  } catch (error) {
    toast(`全局设置保存失败：${error.message}`);
    return false;
  } finally {
    if (pendingConversationDefaults.get(key) === pending) pendingConversationDefaults.delete(key);
    bumpConversationDefaultsVersion();
  }
}

export function savedExecutionMode() {
  return state?.settings?.executionMode ?? 'project';
}

export function savedRememberKey() {
  return Boolean(state?.keyStorage?.available && (!state.hasKey || state.keyStorage.remembered));
}

export function savedHarnessPreferences() {
  const source = state?.harness?.preferences ?? state?.settings ?? {};
  return {
    reasoningEffort: source.reasoningEffort ?? null,
    contextWindow: source.contextWindow ?? null,
    autoCompactTokenLimit: source.autoCompactTokenLimit ?? null,
  };
}

export function composerModelId() {
  const thread = state?.threads?.find(item => item.id === state.activeThread);
  if (!ui.composingNew && thread && state?.modelSelection?.choice?.model) {
    return state.modelSelection.choice.model;
  }
  if ((ui.composingNew || !thread) && !ui.pendingModel && state?.modelSelection?.defaultChoice?.model) {
    return state.modelSelection.defaultChoice.model;
  }
  return conversationDefault('model')
    || (ui.composingNew || !thread ? ui.pendingModel || state?.lastUsedModel : thread.model)
    || state?.settings?.model
    || '';
}

export function composerReasoningEffort() {
  const globalEffort = conversationDefault('effort');
  if (globalEffort !== undefined) return globalEffort;
  const thread = state?.threads?.find(item => item.id === state.activeThread);
  const choice = ui.composingNew || !thread ? ui.reasoningPending : thread.reasoning;
  return choice?.model === composerModelId() ? choice.effort : savedHarnessPreferences().reasoningEffort;
}

export function maintenanceRunning() {
  return state?.harness?.compaction?.status === 'running'
    || ['compacting', 'maintenance'].includes(state?.activeTurn);
}

export function steeringAvailable() {
  if (!activeEngineCapabilities(state).steer) return false;
  return Boolean(
    state?.activeThread
    && state?.activeTurn
    && state.activeTurn !== 'starting'
    && !state.activeTurnStopping
    && !maintenanceRunning()
  );
}

export function composerHasRunningTurn() {
  return ui.page === 'conversation' && !ui.composingNew && !selectedRemoteTarget() && Boolean(state?.activeTurn);
}

export function canStopComposerTurn() {
  const readyForStop = state?.phase === 'ready' || activeEngineKind(state) === 'light-chat';
  return composerHasRunningTurn()
    && !state.activeTurnStopping
    && !controlPendingSignal.value
    && channelOnlineSignal.value
    && readyForStop;
}

export function holdThreadFollowups(profileId, threadId, expectedTurnId = null, reason = '当前轮已停止，排队已自动暂停') {
  if (!profileId || !threadId) return 0;
  if (expectedTurnId) {
    manuallyStoppedTurns.add(`${profileId}/${threadId}/${expectedTurnId}`);
    if (manuallyStoppedTurns.size > 64) {
      manuallyStoppedTurns.delete(manuallyStoppedTurns.values().next().value);
    }
  }
  let changed = 0;
  for (const item of followups.values()) {
    if (item.profileId !== profileId || item.threadId !== threadId) continue;
    if (item.status === 'waiting' || item.status === 'saving') {
      item.status = 'held';
      item.reason = reason;
      changed += 1;
    }
  }
  if (changed) followupsVersionSignal.value += 1;
  if (bridge) {
    // 整线程暂停：与前端内存暂停同作用域，防止异轮排队项留在磁盘未暂停
    void bridge.invoke('followupHold', { profileId, threadId }).catch(() => {});
  }
  return changed;
}

export function stopComposerTurn() {
  if (!canStopComposerTurn()) return;
  holdThreadFollowups(state.profileId, state.activeThread, state.activeTurn);
  return action('interrupt', { threadId: state.activeThread, expectedTurnId: state.activeTurn });
}

export function canCompactActiveThread(value = state) {
  return Boolean(
    value?.activeThread
    && !ui.composingNew
    && channelOnlineSignal.value
    && value.phase === 'ready'
    && !value.activeTurn
    && !maintenanceRunning()
    && !busySignal.value
    && !controlPendingSignal.value
    && !isArchivedComposer(value)
  );
}

export async function compactActiveThread() {
  if (!canCompactActiveThread()) return null;
  return action(
    'compactThread',
    { threadId: state.activeThread, requestId: crypto.randomUUID() },
    { success: '已开始压缩上下文' },
  );
}

export function isArchivedComposer(value = state) {
  return !ui.composingNew
    && Boolean(value?.activeThread && value.threads?.some(thread => thread.id === value.activeThread && thread.archived));
}

export function sendConnectionBlocker(value = state) {
  if (!channelOnlineSignal.value) return '界面连接中断，恢复后可发送。';
  if (isArchivedComposer(value)) return '该会话已归档，取消归档后可继续。';
  const engineKind = activeEngineKind(value);
  const local = isLocalConnection(value);
  if (engineKind === 'light-chat') {
    if (!value?.settings && !value?.activeProvider) return '请在「连接设置」填写直连地址与模型并保存。';
    if (!value.hasKey && !local) return '请在「连接设置」填写 API 密钥并保存。';
    if (value.chatPaused) return '你已手动断开连接，草稿仍可编辑。';
    return '';
  }
  if (value?.phase === 'ready') return '';
  if (value?.phase === 'connecting') return '正在启动引擎，草稿会保留。';
  if (!value?.settings && !value?.activeProvider) return '请在「连接设置」填写中转地址、模型与密钥，再保存连接。';
  if (!value.hasKey && !local && engineKind !== 'acp') return '请在「连接设置」为当前中转填写密钥并保存。';
  if (value.chatPaused) return '你已手动断开连接，草稿仍可编辑。';
  return '';
}

const DRAFT_IMAGE_PREFIX = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/;
const MAX_DRAFT_IMAGE_CHARS = 4 * 1024 * 1024;
const MAX_DRAFT_TOTAL_ATTACHMENTS_CHARS = 8 * 1024 * 1024;

/**
 * Filter and clone attachments into the strict schema accepted by `DraftStore` (`draftSave`).
 * @param {Array<object> | null | undefined} list
 * @returns {Array<{ path: string } | { image: string, name?: string }>}
 */
export function sanitizeDraftAttachments(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  let totalSize = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (out.length >= 8) break;
    if (typeof item.path === 'string' && item.path.trim() && item.path.length <= 1024 && !/[\x00-\x1f\x7f]/.test(item.path)) {
      const bytes = item.path.length + 16;
      if (totalSize + bytes > MAX_DRAFT_TOTAL_ATTACHMENTS_CHARS) continue;
      totalSize += bytes;
      out.push({ path: item.path });
    } else if (typeof item.image === 'string' && DRAFT_IMAGE_PREFIX.test(item.image) && item.image.length <= MAX_DRAFT_IMAGE_CHARS) {
      const safeName = typeof item.name === 'string'
        && item.name.trim()
        && item.name.length <= 256
        && !/[\x00-\x1f\x7f]/.test(item.name)
        ? item.name
        : undefined;
      const bytes = item.image.length + (safeName ? safeName.length : 0) + 32;
      if (totalSize + bytes > MAX_DRAFT_TOTAL_ATTACHMENTS_CHARS) continue;
      totalSize += bytes;
      out.push(safeName !== undefined ? { image: item.image, name: safeName } : { image: item.image });
    }
  }
  return out;
}

function attachmentsForDraftKey(key, override) {
  if (override !== undefined) return Array.isArray(override) ? [...override] : [];
  if (key && key === attachmentDraftKey) return [...composerAttachmentsSignal.value];
  return [...(attachmentDrafts.get(key) ?? [])];
}

// --- Drafts & Chat Position ---
export function storeFormDraft(identity, payload) {
  ui.formDrafts.set(formDraftKeyOf(identity), payload);
  draftPersistence?.set(identity, { ...identity, text: JSON.stringify(payload) });
}

export function clearFormDraft(identity) {
  ui.formDrafts.delete(formDraftKeyOf(identity));
  draftPersistence?.set(identity, null);
}

export function rememberChat(value, text, attachmentsOverride = undefined) {
  const safeText = String(text ?? '');
  const key = chatDraftKey(value);
  const currentAttachments = attachmentsForDraftKey(key, attachmentsOverride);
  if (currentAttachments.length) attachmentDrafts.set(key, [...currentAttachments]);
  else attachmentDrafts.delete(key);
  ui.drafts.set(key, safeText);
  const identity = chatDraftIdentity(value);
  if (identity) {
    const persistable = sanitizeDraftAttachments(currentAttachments);
    const hasContent = Boolean(safeText.trim() || persistable.length);
    draftPersistence?.set(
      identity,
      hasContent
        ? {
            ...identity,
            text: safeText,
            ...(persistable.length ? { attachments: persistable } : {}),
          }
        : null,
    );
  }
}

export function newDraftIdentity(value = state, analysis = ui.analysisDraft) {
  const profileId = value?.profileId ?? 'unconfigured';
  const base = ordinaryDraftThreadId(value);
  const extraDraft = extraChatDraftSignal.value;
  const extra = extraDraft?.profileId === profileId && extraDraft.threadId.startsWith(`${base}-`)
    ? extraDraft.threadId
    : null;
  return { kind: 'chat', profileId, threadId: analysis && value?.profileId ? analysis : extra ?? base };
}

export function newDraftKey(value = state, analysis = ui.analysisDraft) {
  const { profileId, threadId } = newDraftIdentity(value, analysis);
  return `${profileId}/${threadId}`;
}

export function canChooseDraftWorkspace() {
  if (ui.analysisDraft || selectedRemoteTarget() || !state?.currentProject) return false;
  if (ui.composingNew || !state.activeThread) return true;
  return !(state.items?.length) && !state.activeTurn;
}

export function draftWorkspace() {
  void draftWorkspacesVersionSignal.value;
  return canChooseDraftWorkspace() ? newDraftWorkspaces.get(newDraftKey()) : undefined;
}

export function selectDraftWorkspace(workspace) {
  const key = newDraftKey();
  if (workspace) newDraftWorkspaces.set(key, workspace);
  else newDraftWorkspaces.delete(key);
  bumpDraftWorkspacesVersion();
  if (ui.workspaceConflict?.key === key) ui.workspaceConflict = null;
  renderControls();
  $('chip-project')?.focus();
}

export function leavePluginAnalysisDraft() {
  if (!ui.analysisDraft) return;
  const presets = ui.ordinaryDraftPresets;
  ui.pendingModel = presets?.profileId === state?.profileId ? presets.model : undefined;
  ui.pendingPermission = presets?.profileId === state?.profileId ? presets.permission : undefined;
  ui.reasoningPending = presets?.profileId === state?.profileId ? presets.reasoning : undefined;
  ui.ordinaryDraftPresets = undefined;
  ui.analysisDraft = false;
}

export async function persistChatPosition() {
  clearTimeout(chatPositionTimer);
  if (!chatPositionReady || !state?.profileId || !state.currentProject || ui.analysisDraft) return;
  const draft = ui.composingNew || !state.activeThread;
  const next = {
    profileId: state.profileId,
    projectId: state.currentProject.id,
    threadId: draft ? null : state.activeThread,
    model: draft ? ui.pendingModel || null : null,
    permission: draft ? ui.pendingPermission || null : null,
    ...(draft && ui.reasoningPending ? { reasoning: ui.reasoningPending } : {}),
  };
  const key = JSON.stringify(next);
  if (key === savedChatPosition) return;
  if (await bridge.invoke('saveChatPosition', next)) savedChatPosition = key;
}

export function listPluginAnalysisDrafts() {
  const prefix = `${state?.profileId}/new-plugin-analysis-`;
  return [...ui.drafts]
    .filter(([key, text]) => key.startsWith(prefix) && text?.trim())
    .map(([key, text]) => ({ id: key.split('/')[1], name: /^插件：([^\r\n]{1,90})$/m.exec(text)?.[1] || '' }));
}

export function loadComposingDraft() {
  setComposerInputValue(ui.drafts.get(newDraftKey()) ?? '');
  selectAttachmentDraft({ force: true });
  if (!ui.analysisDraft) {
    const presets = newDraftPresets.get(newDraftKey());
    ui.pendingModel = presets?.model;
    ui.pendingPermission = presets?.permission;
    ui.reasoningPending = presets?.reasoning;
  }
  bumpComposerVersion();
}

export function saveComposingDraft(attachmentsOverride = undefined) {
  if (!state) return;
  const text = getComposerInputValue();
  const key = newDraftKey();
  const currentAttachments = attachmentsForDraftKey(key, attachmentsOverride);
  if (currentAttachments.length) attachmentDrafts.set(key, [...currentAttachments]);
  else attachmentDrafts.delete(key);
  ui.drafts.set(key, text);
  const identity = newDraftIdentity();
  const persistable = ui.analysisDraft ? [] : sanitizeDraftAttachments(currentAttachments);
  const hasContent = Boolean(text.trim() || persistable.length);
  if (!ui.analysisDraft && hasContent) {
    newDraftPresets.set(key, {
      model: ui.pendingModel,
      permission: ui.pendingPermission,
      reasoning: ui.reasoningPending,
    });
  } else if (!ui.analysisDraft) {
    newDraftPresets.delete(key);
  }
  draftPersistence?.set(
    identity,
    hasContent
      ? {
          ...identity,
          text,
          ...(persistable.length ? { attachments: persistable } : {}),
          ...(ui.pendingModel ? { model: ui.pendingModel } : {}),
          ...(ui.pendingPermission ? { permission: ui.pendingPermission } : {}),
          ...(ui.reasoningPending ? { reasoningModel: ui.reasoningPending.model, effort: ui.reasoningPending.effort } : {}),
        }
      : null,
  );
}

export function exitComposingNew() {
  if (!ui.composingNew) return;
  saveComposingDraft();
  leavePluginAnalysisDraft();
  ui.reasoningPending = undefined;
  ui.pendingPermission = undefined;
  ui.pendingModel = undefined;
  ui.composingNew = false;
  setComposerInputValue(ui.drafts.get(chatDraftKey(state)) ?? '');
  selectAttachmentDraft({ force: true });
  render(state);
  renderControls();
}

export async function newThread({ analysis = false } = {}) {
  const newThreadBtn = $('new-thread');
  if (newThreadBtn?.disabled) return;
  hooks.conversationFindUI?.close();
  if (!ui.composingNew && state) rememberChat(state, getComposerInputValue());
  if (ui.analysisDraft !== analysis) {
    if (ui.composingNew) saveComposingDraft();
    if (analysis && !ui.analysisDraft) {
      ui.ordinaryDraftPresets = {
        profileId: state.profileId,
        model: ui.pendingModel,
        permission: ui.pendingPermission,
        reasoning: ui.reasoningPending,
      };
      ui.pendingModel = composerModelId() || undefined;
      ui.pendingPermission = 'read-only';
      ui.reasoningPending = undefined;
    } else if (!analysis) {
      leavePluginAnalysisDraft();
    }
    ui.analysisDraft = analysis;
  }
  ui.composingNew = true;
  monitorOpenSignal.value = false;
  monitorPinnedSignal.value = false;
  rightPaneOpenSignal.value = false;
  rightPaneExpandedSignal.value = false;
  renamingHeaderSignal.value = false;
  loadComposingDraft();
  render(state);
  go('conversation', { history: false });
  recordNavSnapshot({ page: 'conversation', composingNew: true, threadId: null });
  renderControls();
  $('message-input')?.focus({ preventScroll: true });
}

export async function preparePluginAnalysis({ id, text } = {}) {
  if (typeof id !== 'string' || !/^new-plugin-analysis-[a-f0-9]{24}$/.test(id)) return;
  if (!state?.profileId || $('new-thread')?.disabled) {
    toast('当前无法打开草稿，请保存连接或稍后从插件中心重试。');
    return;
  }
  const key = newDraftKey(state, id);
  const saved = ui.drafts.get(key);
  if (!saved?.trim() && !text) return;
  await newThread({ analysis: id });
  if (!ui.composingNew || !ui.analysisDraft || newDraftKey() !== key) return;
  if (saved?.trim()) return;
  setComposerInputValue(text);
  $('message-input')?.dispatchEvent(new Event('input', { bubbles: true }));
  try { await draftPersistence.flush(); }
  catch { toast('分析草稿仍在输入框，保存失败时可先复制。'); }
}

export function switchNewDraft(threadId) {
  if (!ui.composingNew || ui.analysisDraft || busySignal.value || composerTransitionSignal.value || draftTransitionSignal.value) return;
  saveComposingDraft();
  extraChatDraftSignal.value = threadId === ordinaryDraftThreadId(state) ? null : { profileId: state.profileId, threadId };
  loadComposingDraft();
  render(state);
  $('message-input')?.focus();
}

export function addExtraChatDraft() {
  if (!state?.currentProject) return;
  switchNewDraft(`${ordinaryDraftThreadId(state)}-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`);
}

export async function releaseUnassignedDraft(text) {
  try {
    draftPersistence?.set({ kind: 'chat', profileId: 'unconfigured', threadId: 'new' }, null);
    await draftPersistence.flush();
    if (ui.drafts.get('unconfigured/new') === text) ui.drafts.delete('unconfigured/new');
  } catch { /* The visible temporary copy remains recoverable in this window. */ }
  bumpComposerVersion();
}

export async function mergeUnassignedDraft() {
  const text = ui.drafts.get('unconfigured/new');
  if (!state?.profileId || !text?.trim() || unassignedMergingSignal.value) return;
  unassignedMergingSignal.value = true;
  try {
    const current = getComposerInputValue();
    setComposerInputValue(!current.trim() || current === text ? text : current + '\n\n' + text);
    saveComposingDraft();
    await releaseUnassignedDraft(text);
    hooks.fitComposerInput?.();
    renderControls();
    $('message-input')?.focus();
  } finally {
    unassignedMergingSignal.value = false;
  }
}

export async function createThread({ carryDraft = false, model, reasoningEffort, permission, firstSend, workspace, analysis = false } = {}) {
  if (composerTransitionSignal.value) return null;
  const previous = state;
  const composingNew = ui.composingNew;
  const sourceKey = composingNew ? newDraftKey() : chatDraftKey(previous);
  const sourceIdentity = newDraftIdentity(previous, composingNew && ui.analysisDraft);
  const text = getComposerInputValue();
  composerTransitionSignal.value = true;
  renderControls();
  try {
    if (composingNew) saveComposingDraft();
    else rememberChat(previous, text);
    await draftPersistence.flush();
    const result = await action('newThread', {
      model, permission, reasoningEffort, firstSend, workspace, ...(analysis ? { analysis } : {}),
    });
    if (result?.workspaceConflict) return result;
    if (!result || !carryDraft || previous.profileId !== state.profileId || (!composingNew && previous.activeThread) || !state.activeThread) {
      return result;
    }
    setComposerInputValue(text);
    rememberChat(state, text);
    await draftPersistence.flush();
    ui.drafts.delete(sourceKey);
    newDraftPresets.delete(sourceKey);
    draftPersistence.set(sourceIdentity, null);
    return result;
  } catch (error) {
    toast(`草稿保存未完成，请保留当前输入：${error.message}`);
    return null;
  } finally {
    composerTransitionSignal.value = false;
    renderControls();
  }
}

export async function prepareHistoryContinuation(text) {
  if (!state || busySignal.value || composerTransitionSignal.value) {
    toast('当前操作尚未完成，请稍后建立草稿。');
    return;
  }
  const previous = ui.drafts.get(newDraftKey(state, false)) ?? '';
  let mode = 'replace';
  if (previous.trim()) {
    if (document.getElementById('history-continuation-choice')) return;
    mode = await new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.id = 'history-continuation-choice';
      dialog.setAttribute('aria-labelledby', 'history-continuation-choice-title');
      const title = document.createElement('h2');
      title.id = 'history-continuation-choice-title';
      title.textContent = '新任务草稿已有未发送内容';
      const description = document.createElement('p');
      description.textContent = '请选择如何放入所选记录。按 Esc 可取消，保留现有草稿。';
      const actionsEl = document.createElement('div');
      actionsEl.className = 'history-actions';
      const finish = choice => { dialog.close(); dialog.remove(); resolve(choice); };
      for (const [choice, label] of [['replace', '替换'], ['append', '追加到末尾']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button';
        button.textContent = label;
        button.addEventListener('click', () => finish(choice));
        actionsEl.append(button);
      }
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
      dialog.append(title, description, actionsEl);
      document.body.append(dialog);
      dialog.showModal();
      actionsEl.lastElementChild.focus();
    });
    if (!mode) return;
  }
  if (!state || busySignal.value || composerTransitionSignal.value) {
    toast('当前操作尚未完成，请稍后建立草稿。');
    return;
  }
  if ((ui.drafts.get(newDraftKey(state, false)) ?? '') !== previous) {
    toast('新任务草稿已变化，请重新选择所选记录的放入方式。');
    return;
  }
  await newThread();
  if (!ui.composingNew) return;
  setComposerInputValue(mode === 'append' ? previous + '\n\n' + text : text);
  saveComposingDraft();
  await draftPersistence?.flush();
  go('conversation');
  toast('所选资料已放入新任务草稿。核对内容与连接后再发送。');
}

// --- Attachments & Followups ---
export function selectAttachmentDraft({ force = false } = {}) {
  const key = ui.composingNew ? newDraftKey() : chatDraftKey(state);
  if (!force && key === attachmentDraftKey) return;
  if (attachmentDraftKey && attachmentDraftKey !== key) {
    const current = composerAttachmentsSignal.value;
    if (current.length) attachmentDrafts.set(attachmentDraftKey, [...current]);
    else attachmentDrafts.delete(attachmentDraftKey);
  }
  attachmentDraftKey = key;
  composerAttachmentsSignal.value = [...(attachmentDrafts.get(key) ?? [])];
}

function persistCurrentDraftAttachments(nextAttachments) {
  const key = ui.composingNew ? newDraftKey() : chatDraftKey(state);
  attachmentDraftKey = key;
  if (nextAttachments.length) attachmentDrafts.set(key, [...nextAttachments]);
  else attachmentDrafts.delete(key);
  if (!state) return;
  if (ui.composingNew) saveComposingDraft(nextAttachments);
  else rememberChat(state, getComposerInputValue(), nextAttachments);
}

export function setComposerAttachments(next) {
  const copy = [...next];
  composerAttachmentsSignal.value = copy;
  persistCurrentDraftAttachments(copy);
  renderControls();
}

export function addAttachment(filePath) {
  const clean = String(filePath ?? '').trim();
  if (!clean) return false;
  const current = composerAttachmentsSignal.value;
  if (current.length >= 8) { toast('附件最多添加 8 个。'); return false; }
  if (current.some(item => item.path === clean)) { toast('这个文件已经在附件里了。'); return false; }
  setComposerAttachments([...current, { path: clean }]);
  return true;
}

export function removeAttachment(index) {
  if (busySignal.value || draftTransitionSignal.value) return;
  const next = [...composerAttachmentsSignal.value];
  next.splice(index, 1);
  setComposerAttachments(next);
}

const isComposerImage = file => /^image\/(?:png|jpeg|gif|webp|bmp)$/.test(file.type);
export const canAddComposerImages = () => Boolean(
  state && !busySignal.value && !draftTransitionSignal.value && !readingComposerImagesSignal.value
  && !ui.analysisDraft && !selectedRemoteTarget() && !isArchivedComposer(state)
  && activeEngineCapabilities(state).toolUse
);

export async function addComposerImages(files) {
  if (!canAddComposerImages()) { toast('当前会话不能添加图片。'); return; }
  const target = attachmentDraftKey;
  readingComposerImagesSignal.value = true;
  renderControls();
  try {
    const current = [...composerAttachmentsSignal.value];
    let size = current.reduce((total, item) => total + (item.image?.length ?? 0), 0);
    for (const file of files) {
      if (!isComposerImage(file)) { toast('请使用 PNG、JPEG、GIF、WebP 或 BMP 图片。'); continue; }
      if (current.length >= 8) { toast('附件最多添加 8 个。'); break; }
      if (!file.size || size + Math.ceil(file.size / 3) * 4 + 32 > 24 * 1024 * 1024) {
        toast('粘贴或拖入的图片合计最多 18 MiB。');
        continue;
      }
      const image = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      if (target !== attachmentDraftKey) return;
      if (!current.some(item => item.image === image)) {
        current.push({ image, name: file.name || '剪贴板图片' });
        size += image.length;
      }
    }
    if (target === attachmentDraftKey) {
      composerAttachmentsSignal.value = current;
      persistCurrentDraftAttachments(current);
    }
  } catch {
    toast('读取图片失败，请重新添加。');
  } finally {
    readingComposerImagesSignal.value = false;
    renderControls();
  }
}

export function reconcileAcceptedDrafts() {
  for (const { threadId, outcome } of state.terminalThreadOutcomes ?? []) {
    const key = `${state.profileId}/${threadId}`;
    const draft = acceptedDrafts.get(key);
    if (!draft) continue;
    acceptedDrafts.delete(key);
    if (outcome !== 'failed' || ui.drafts.get(key)?.trim() || attachmentDrafts.get(key)?.length) continue;
    const visible = !ui.composingNew && threadId === state.activeThread;
    if (visible && (getComposerInputValue().trim() || composerAttachmentsSignal.value.length)) continue;
    ui.drafts.set(key, draft.text);
    const persistable = sanitizeDraftAttachments(draft.attachments);
    if (draft.text.trim() || persistable.length) {
      const identity = { kind: 'chat', profileId: state.profileId, threadId };
      draftPersistence?.set(identity, {
        ...identity,
        text: draft.text,
        ...(persistable.length ? { attachments: persistable } : {}),
      });
    }
    if (visible) {
      setComposerInputValue(draft.text);
      composerAttachmentsSignal.value = [...draft.attachments];
    }
    if (draft.attachments.length) {
      attachmentDrafts.set(key, [...draft.attachments]);
    }
  }
}

const sameFollowupTurn = (a, b) =>
  a.profileId === b.profileId && a.threadId === b.threadId && a.expectedTurnId === b.expectedTurnId;

function followupPayload({ profileId, threadId, expectedTurnId, requestId, text, attachments }) {
  return { profileId, threadId, expectedTurnId, requestId, text, attachments };
}

export async function removeFollowup(item) {
  if (item.durable) {
    await bridge.invoke('followupDelete', {
      requestId: item.requestId,
      profileId: item.profileId,
      threadId: item.threadId,
      expectedTurnId: item.expectedTurnId,
    });
  }
  followups.delete(item.requestId);
  followupsVersionSignal.value += 1;
}

export async function deleteFollowup(item) {
  if (!item || followups.get(item.requestId) !== item) return false;
  if (['sending', 'saving', 'deleting'].includes(item.status)) return false;
  if (item.status === 'uncertain' && !window.confirm('这条消息可能已送达，确认从排队列表移除？')) return false;
  const prevStatus = item.status;
  item.status = 'deleting';
  followupsVersionSignal.value += 1;
  try {
    await removeFollowup(item);
    return true;
  } catch (error) {
    if (followups.get(item.requestId) === item) {
      item.status = prevStatus;
      followupsVersionSignal.value += 1;
    }
    toast(`删除排队失败：${error.message}`);
    return false;
  }
}

export async function submitSteering() {
  const text = getComposerInputValue();
  const attachments = [...composerAttachmentsSignal.value];
  const canQueueNow = Boolean(
    state && channelOnlineSignal.value && state.phase === 'ready'
    && composerHasRunningTurn() && !state.activeTurnStopping
    && !busySignal.value && !controlPendingSignal.value && !composerTransitionSignal.value
    && !draftTransitionSignal.value && !readingComposerImagesSignal.value
    && !state.projectSnapshots?.busy && !maintenanceRunning() && !sendConnectionBlocker(state)
    && state.activeTurn && state.activeTurn !== 'starting'
  );
  if (!canQueueNow || (!text.trim() && !attachments.length)) return;
  if (followups.size >= 32) { toast('待处理的排队消息已满。'); return; }
  const requestId = crypto.randomUUID();
  const item = {
    profileId: state.profileId,
    threadId: state.activeThread,
    expectedTurnId: state.activeTurn,
    text,
    attachments,
    requestId,
    status: 'saving',
  };
  followups.set(requestId, item);
  setComposerInputValue('');
  composerAttachmentsSignal.value = [];
  rememberChat(state, '');
  hooks.fitComposerInput?.();
  followupsVersionSignal.value += 1;
  renderControls();
  try {
    item.attachments = await bridge.invoke('followupSave', followupPayload(item));
    item.durable = true;
    const stopKey = `${item.profileId}/${item.threadId}/${item.expectedTurnId}`;
    const stillRunning = state?.runningThreads?.find(turn => turn.threadId === item.threadId && turn.turnId === item.expectedTurnId);
    if (item.status === 'held' || manuallyStoppedTurns.has(stopKey) || !stillRunning || stillRunning.stopping) {
      item.status = 'held';
      item.reason = item.reason || '当前轮已停止或结束，排队已自动暂停';
    } else {
      item.status = 'waiting';
      item.reason = '';
    }
  } catch (error) {
    item.status = 'held';
    item.reason = error.message;
    toast(`排队保存失败：${error.message}`);
  }
  followupsVersionSignal.value += 1;
  scheduleFollowups();
}

function threadOutcomeOf(value, threadId) {
  if (!value || !threadId) return null;
  if (value.activeThread === threadId) return value.requestOutcome ?? null;
  return value.terminalThreadOutcomes?.find(entry => entry.threadId === threadId)?.outcome ?? null;
}

async function sendQueuedFollowup(item) {
  if (!item || followups.get(item.requestId) !== item) return false;
  if (!state || !channelOnlineSignal.value || state.phase !== 'ready') return false;
  if (state.profileId !== item.profileId || state.activeThread !== item.threadId || ui.composingNew || isArchivedComposer(state)) return false;
  if (state.activeTurn || busySignal.value || controlPendingSignal.value || maintenanceRunning()) return false;
  const threadKey = `${item.profileId}/${item.threadId}`;
  if (autoQueueInFlight.has(threadKey)) return false;
  const queuedThread = state.threads?.find(t => t.id === item.threadId);
  const queuedPerm = resolveEffectivePermission({
    thread: queuedThread,
    composingNew: false,
    conversationDefaultPermission: conversationDefault('permission'),
    settingsExecutionMode: state.settings?.executionMode,
  });
  const gate = evaluateSendGate({
    profileId: item.profileId,
    threadId: item.threadId,
    selection: state.modelSelection,
    baseline: getThreadSendBaseline(item.profileId, item.threadId),
    nextSnapshot: {
      model: composerModelId() || null,
      effort: composerReasoningEffort() || null,
      permission: queuedPerm || null,
    },
    mode: 'queued',
  });
  if (!gate.allowed) {
    item.status = 'held';
    item.reason = gate.message;
    followupsVersionSignal.value += 1;
    return false;
  }
  autoQueueInFlight.add(threadKey);
  item.status = 'sending';
  item.reason = '';
  // 绑定稳定幂等键，防止未决重试换新 UUID 导致后端无法去重
  item.sendRequestId = item.sendRequestId || crypto.randomUUID();
  followupsVersionSignal.value += 1;
  try {
    const result = await action('send', {
      threadId: item.threadId,
      text: item.text,
      requestId: item.sendRequestId,
      requestedAt: Date.now(),
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...gate.payloadFields,
    });
    // 严格白名单判定已确认送达
    if (result && ['accepted', 'completed'].includes(result.status)) {
      setThreadSendBaseline(item.profileId, item.threadId, gate.snapshot);
      const nextTurnId = result.turnId || state?.activeTurn || null;
      if (nextTurnId && nextTurnId !== 'starting') {
        // 将同会话后续排队项对齐到新回合，防止新回合结束时失配
        for (const other of followups.values()) {
          if (other !== item && other.profileId === item.profileId && other.threadId === item.threadId && other.status === 'waiting') {
            other.expectedTurnId = nextTurnId;
          }
        }
      }
      try {
        await removeFollowup(item);
      } catch (err) {
        // 不静默伪造清理成功：标为 accepted 终态防重发，并提示用户可手动清理
        item.status = 'accepted';
        item.reason = `消息已发送，但排队副本清理失败：${err?.message || '请稍后重试'}`;
        followupsVersionSignal.value += 1;
      }
      return true;
    }
    if (!result || ['starting', 'uncertain'].includes(result.status)) {
      item.status = 'uncertain';
      item.reason = result?.error || '发送回执待确认，请核对会话记录后再决定是否重发';
    } else {
      item.status = 'held';
      item.reason = result?.error || '发送未完成，已暂停排队';
    }
    followupsVersionSignal.value += 1;
    return false;
  } finally {
    autoQueueInFlight.delete(threadKey);
  }
}

export async function steerNowFollowup(item) {
  if (!item || followups.get(item.requestId) !== item) return false;
  if (!state || !channelOnlineSignal.value || state.phase !== 'ready') return false;
  if (['sending', 'saving', 'deleting', 'accepted', 'uncertain'].includes(item.status)) return false;
  if (item.profileId !== state.profileId || item.threadId !== state.activeThread || ui.composingNew) return false;
  if (busySignal.value || controlPendingSignal.value || maintenanceRunning() || isArchivedComposer(state)) return false;

  // 若当前会话空闲（例如手动停止后变为 held），点 ↑ 直接作为新消息发送
  if (!state.activeTurn) {
    return sendQueuedFollowup(item);
  }
  if (!steeringAvailable()) return false;

  item.status = 'sending';
  item.reason = '';
  followupsVersionSignal.value += 1;

  const sameTurn = item.expectedTurnId === state.activeTurn;
  if (sameTurn) {
    await deliverFollowup(item);
    return item.status === 'accepted';
  }

  // 来自已结束旧回合的排队项：绑定稳定幂等键在新运行回合中立即插队发送
  if (item.steerTurnId !== state.activeTurn) {
    item.steerTurnId = state.activeTurn;
    item.steerRequestId = crypto.randomUUID();
  }
  try {
    const receipt = await bridge.invoke('steer', {
      profileId: item.profileId,
      threadId: item.threadId,
      expectedTurnId: state.activeTurn,
      requestId: item.steerRequestId,
      text: item.text,
      attachments: item.attachments ?? [],
      durable: false,
    });
    if (receipt?.status === 'accepted') {
      item.status = 'accepted';
      item.attachments = [];
      try {
        await removeFollowup(item);
      } catch (err) {
        item.reason = `已插队送达，但清理副本失败：${err?.message || '请稍后重试'}`;
        followupsVersionSignal.value += 1;
      }
      return true;
    }
    item.status = receipt?.status === 'rejected' ? 'rejected' : 'uncertain';
    item.reason = receipt?.error || '插队发送未成功';
  } catch (error) {
    item.status = 'uncertain';
    item.reason = error.message;
  }
  followupsVersionSignal.value += 1;
  return false;
}

export function scheduleFollowups() {
  if (!followups.size || followupPumpScheduled) return;
  followupPumpScheduled = true;
  queueMicrotask(() => {
    followupPumpScheduled = false;
    let changed = false;
    let autoDispatched = false;
    const pending = [...followups.values()];
    for (const [index, item] of pending.entries()) {
      if (item.status !== 'waiting') continue;
      const runningForThread = state?.runningThreads?.find(turn => turn.threadId === item.threadId);
      const stopKey = `${item.profileId}/${item.threadId}/${item.expectedTurnId}`;
      const activeStopKey = runningForThread ? `${item.profileId}/${item.threadId}/${runningForThread.turnId}` : null;
      if (!channelOnlineSignal.value || item.profileId !== state?.profileId || state?.phase !== 'ready') {
        item.status = 'held';
        item.reason = '连接中断，排队已暂停';
        changed = true;
        continue;
      }
      if (manuallyStoppedTurns.has(stopKey) || (activeStopKey && manuallyStoppedTurns.has(activeStopKey)) || runningForThread?.stopping) {
        item.status = 'held';
        item.reason = '当前轮已停止，排队已自动暂停';
        changed = true;
        continue;
      }
      // 仅当会话正在运行且正是本项所绑定回合时继续安静排队；若跳到未知回合则稳妥暂停防错借终态
      if (runningForThread) {
        if (item.expectedTurnId && runningForThread.turnId !== 'starting' && runningForThread.turnId !== item.expectedTurnId) {
          item.status = 'held';
          item.reason = '原任务已切换，排队已暂停';
          changed = true;
        }
        continue;
      }

      // 当前轮次已结束：严格核验是自然完成还是中断/失败（守住 Codex 手动停止防连环误发反例）
      const outcome = threadOutcomeOf(state, item.threadId);
      if (outcome !== 'completed') {
        item.status = 'held';
        item.reason = outcome === 'interrupted' ? '当前轮已停止，排队已自动暂停' : '原任务已结束，排队已暂停';
        changed = true;
        continue;
      }

      // 前序存在未完成或暂停项时，不越序自动发送
      if (pending.slice(0, index).some(other => other.profileId === item.profileId && other.threadId === item.threadId && other.status !== 'accepted')) {
        continue;
      }

      // 仅对当前活跃未归档会话的队首自动出队发送（后台非活跃会话不悄悄抢跑）
      if (item.threadId !== state.activeThread || ui.composingNew || isArchivedComposer(state)) {
        item.status = 'held';
        item.reason = '本轮已结束，切回后可点击发送';
        changed = true;
        continue;
      }
      const threadKey = `${item.profileId}/${item.threadId}`;
      if (autoDispatched || autoQueueInFlight.has(threadKey) || state.activeTurn || busySignal.value || controlPendingSignal.value || maintenanceRunning() || draftTransitionSignal.value || composerTransitionSignal.value) {
        continue;
      }
      autoDispatched = true;
      void sendQueuedFollowup(item);
    }
    if (changed) followupsVersionSignal.value += 1;
  });
}

async function deliverFollowup(item) {
  const { requestId } = item;
  try {
    const receipt = await bridge.invoke('steer', { ...followupPayload(item), durable: true });
    item.status = ['accepted', 'rejected'].includes(receipt?.status) ? receipt.status : 'uncertain';
    item.reason = receipt?.error;
  } catch (error) {
    item.status = 'uncertain';
    item.reason = error.message;
  }
  if (item.status === 'accepted') {
    item.attachments = [];
    setTimeout(() => {
      followups.delete(requestId);
      followupsVersionSignal.value += 1;
    }, 600);
  }
  followupsVersionSignal.value += 1;
  scheduleFollowups();
}

export async function restoreFollowup(item) {
  if (!['waiting', 'held', 'rejected', 'uncertain'].includes(item.status)
    || state?.profileId !== item.profileId
    || state?.activeThread !== item.threadId
    || draftTransitionSignal.value
    || getComposerInputValue().trim()
    || composerAttachmentsSignal.value.length) return;
  if (item.status === 'uncertain' && !window.confirm('这条消息可能已送达。取回草稿后，请先核对会话记录。')) return;
  item.status = item.status === 'waiting' ? 'held' : item.status;
  draftTransitionSignal.value = true;
  setComposerInputValue(item.text);
  composerAttachmentsSignal.value = [...item.attachments];
  rememberChat(state, item.text);
  hooks.fitComposerInput?.();
  renderControls();
  $('message-input')?.focus();
  try {
    await removeFollowup(item);
  } catch (error) {
    toast(`恢复副本未移除：${error.message}`);
  } finally {
    draftTransitionSignal.value = false;
    renderControls();
  }
}

// --- Toast & Issue Banner ---
export function dismissToast() {
  clearTimeout(toastTimer);
  toastSignal.value = { open: false, text: '', actions: [], tone: null };
}

export function toast(text, { actionLabel, onAction, actions, duration, tone } = {}) {
  const items = Array.isArray(actions)
    ? actions.filter(item => item?.label && item?.onClick)
    : (actionLabel && onAction ? [{ label: actionLabel, onClick: onAction }] : []);
  toastSignal.value = { open: true, text: String(text ?? ''), actions: items, tone: tone ?? null };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastSignal.value = { open: false, text: '', actions: [], tone: null };
  }, duration ?? (items.length ? 8000 : 3500));
}

function issueIdentity(issue, text) {
  if (issue && Number.isSafeInteger(issue.seq)) return `host:${issue.seq}`;
  if (issue) return `fp:${issue.title ?? ''}|${issue.message ?? text}|${issue.detail ?? ''}`;
  return null;
}

function mapIssueCategory(issue, message = '') {
  const cat = issue?.category;
  if (cat === 'directory') return 'dir';
  if (cat === 'running-guard') return 'running';
  if (cat === 'auth') return 'auth';
  if (cat === 'quota' || cat === 'rate') return 'quota';
  if (['network', 'stream', 'engine', 'request', 'sandbox', 'context'].includes(cat)) return 'net';
  const text = String(message || issue?.message || '');
  if (/目录.*不存在|所选.*目录不可用|工作目录不存在/.test(text)) return 'dir';
  if (/正在运行任务|任务运行中|后台任务/.test(text)) return 'running';
  if (/中转|连接|密钥|API|超时|网络|引擎/.test(text)) return 'net';
  return 'unknown';
}

function gatewayNotice(issue, detail) {
  const status = issue?.httpStatusCode;
  if (status === 504 || /\b504\b/.test(detail)) return '中转网关响应超时（504），可能是会话上下文较长或上游暂时拥堵。';
  if (status === 502 || /\b502\b/.test(detail)) return '中转网关暂时无法连接上游（502），可以稍后重试。';
  if (/\bcf-ray\b/i.test(detail)) return '中转网关暂时未能完成请求，可以稍后重试。';
  if (/stream disconnected before completion|stream closed before response\.completed/i.test(detail)) return '中转流式连接意外中断，可点重试继续。';
  return '';
}

export function showComposerNotice({ category = 'unknown', text = '', detail = '' } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return;
  composerNoticeSignal.value = {
    open: true,
    category,
    text: cleanText,
    detail: String(detail || cleanText),
    seq: ++errorSeq,
  };
}

export function dismissComposerNotice() {
  dismissedError = errorInstance ? { seq: errorInstance.seq } : null;
  composerNoticeSignal.value = { ...composerNoticeSignal.value, open: false };
  errorBannerSignal.value = { ...errorBannerSignal.value, open: false };
}

export function toggleMonitorCard(force) {
  const next = typeof force === 'boolean' ? force : !monitorOpenSignal.value;
  monitorOpenSignal.value = next;
  if (!next) monitorPinnedSignal.value = false;
  if (next && monitorPinnedSignal.value) {
    rightPaneOpenSignal.value = false;
    rightPaneExpandedSignal.value = false;
  }
  if (next) {
    void refreshGitMeta();
    void refreshSnapshotsSummary();
  }
}

export function toggleMonitorPin() {
  const nextPinned = !monitorPinnedSignal.value;
  monitorPinnedSignal.value = nextPinned;
  monitorOpenSignal.value = true;
  if (nextPinned) {
    rightPaneOpenSignal.value = false;
    rightPaneExpandedSignal.value = false;
    toast('已钉住到右侧');
  } else {
    toast('已恢复悬浮卡片');
  }
}

export function upsertRightPaneFileTab(file, options = {}) {
  return upsertRightPaneFileTabDomain(file, {
    ...options,
    unregisterHtmlPreview: params => bridge?.unregisterHtmlPreview?.(params),
  });
}

export function openRightPaneWebTab(initialUrl = '') {
  openRightPaneWebTabDomain(initialUrl, {
    unregisterHtmlPreview: params => bridge?.unregisterHtmlPreview?.(params),
  });
}

export function clearRightPaneFileTabs() {
  clearRightPaneFileTabsDomain({
    unregisterHtmlPreview: params => bridge?.unregisterHtmlPreview?.(params),
  });
}

export function closeRightPaneTab(tabId) {
  const current = rightPaneTabsSignal.value;
  const idx = current.findIndex(t => t.id === tabId);
  if (idx < 0) return;
  const removed = current[idx];
  const next = current.filter(t => t.id !== tabId);
  rightPaneTabsSignal.value = next;
  if (removed?.kind === 'file') {
    void bridge?.unregisterHtmlPreview?.({ tabId }).catch?.(() => {});
  }
  if (!next.length) {
    // 关光最后一张标签自动优雅收起整个右侧工作区，绝不留大白空板
    rightPaneOpenSignal.value = false;
    rightPaneExpandedSignal.value = false;
    rightPaneDismissedSignal.value = true;
    syncRightPaneTabKind(null);
    bumpWorkspaceVersion();
    return;
  }
  if (rightPaneActiveTabSignal.value === tabId) {
    const fallback = next[Math.max(0, idx - 1)] || next[0];
    syncRightPaneTabKind(fallback);
  }
  bumpWorkspaceVersion();
}

export function toggleRightPane(force) {
  const next = typeof force === 'boolean' ? force : !rightPaneOpenSignal.value;
  if (!next) {
    rightPaneOpenSignal.value = false;
    rightPaneExpandedSignal.value = false;
    bumpWorkspaceVersion();
    return;
  }
  // 若所有标签已被关光，再次点 ◫ 自动恢复默认标签（文件资源管理器）
  if (!rightPaneTabsSignal.value.length) {
    const restored = { ...RIGHT_PANE_BUILTIN_TABS.explorer };
    rightPaneTabsSignal.value = [restored];
    syncRightPaneTabKind(restored);
  } else if (!rightPaneTabsSignal.value.some(t => t.id === rightPaneActiveTabSignal.value)) {
    syncRightPaneTabKind(rightPaneTabsSignal.value[0]);
  }
  rightPaneOpenSignal.value = true;
  rightPaneDismissedSignal.value = false;
  rightPaneBadgeSignal.value = false;
  if (monitorPinnedSignal.value) {
    monitorPinnedSignal.value = false;
    monitorOpenSignal.value = false;
  }
  bumpWorkspaceVersion();
  void refreshGitMeta();
  void refreshSnapshotsSummary();
}

export function openRightPaneTab(tab = 'explorer', previewFile = undefined) {
  if (tab === 'preview' && previewFile) {
    upsertRightPaneFileTab(previewFile, { activate: true, openPane: true });
    return;
  }
  if (tab === 'web') {
    openRightPaneWebTab(typeof previewFile === 'string' ? previewFile : previewFile?.url || '');
    return;
  }
  if (tab === 'diff' && previewFile?.diffPath) {
    rightPaneDiffFocusSignal.value = previewFile.diffPath;
  }
  if (Object.hasOwn(RIGHT_PANE_BUILTIN_TABS, tab)) {
    if (!rightPaneTabsSignal.value.some(t => t.id === tab)) {
      rightPaneTabsSignal.value = [...rightPaneTabsSignal.value, { ...RIGHT_PANE_BUILTIN_TABS[tab] }];
    }
    rightPaneActiveTabSignal.value = tab;
    rightPaneTabSignal.value = tab;
  } else if (typeof tab === 'string' && (tab.startsWith('file:') || tab.startsWith('web:'))) {
    const found = rightPaneTabsSignal.value.find(t => t.id === tab);
    if (found) {
      syncRightPaneTabKind(found);
    } else {
      if (!rightPaneTabsSignal.value.some(t => t.id === 'explorer')) {
        rightPaneTabsSignal.value = [...rightPaneTabsSignal.value, { ...RIGHT_PANE_BUILTIN_TABS.explorer }];
      }
      rightPaneActiveTabSignal.value = 'explorer';
      rightPaneTabSignal.value = 'explorer';
    }
  } else {
    if (!rightPaneTabsSignal.value.some(t => t.id === 'explorer')) {
      rightPaneTabsSignal.value = [...rightPaneTabsSignal.value, { ...RIGHT_PANE_BUILTIN_TABS.explorer }];
    }
    rightPaneActiveTabSignal.value = 'explorer';
    rightPaneTabSignal.value = 'explorer';
  }
  if (previewFile !== undefined && tab === 'preview') rightPanePreviewFileSignal.value = previewFile;
  rightPaneOpenSignal.value = true;
  rightPaneDismissedSignal.value = false;
  rightPaneBadgeSignal.value = false;
  if (monitorPinnedSignal.value) monitorPinnedSignal.value = false;
  monitorOpenSignal.value = false;
  bumpWorkspaceVersion();
  if (tab === 'diff') void refreshGitMeta();
  if (tab === 'snapshots') void refreshSnapshotsSummary();
}

export function notifyAgentArtifactDelivered(artifact) {
  if (!artifact?.path) return;
  const composerEl = $('message-input');
  const wasInComposer = document.activeElement === composerEl;
  const entry = upsertRightPaneFileTab(
    { path: artifact.path, relativePath: artifact.relativePath, name: artifact.name },
    { activate: !rightPaneDismissedSignal.value, openPane: false }
  );
  if (!entry) return;
  if (rightPaneDismissedSignal.value) {
    rightPaneBadgeSignal.value = true;
  } else {
    rightPaneOpenSignal.value = true;
    rightPaneBadgeSignal.value = false;
    if (monitorPinnedSignal.value) {
      monitorPinnedSignal.value = false;
      monitorOpenSignal.value = false;
    }
  }
  if (wasInComposer) requestAnimationFrame(() => composerEl?.focus({ preventScroll: true }));
}

function canAutoLoadProjectResumeSummary() {
  if (!bridge || !channelOnlineSignal.value) return false;
  if (typeof bridge.getProjectResumeSummary === 'function') return true;
  // In browser preview (no window.independentAgent), fallback invoke is available.
  return typeof window === 'undefined' || !window.independentAgent;
}

export async function loadProjectResumeSummary(projectId = null, { force = false } = {}) {
  if (!bridge || !channelOnlineSignal.value) return null;
  const targetId = projectId ?? state?.currentProject?.id ?? null;
  if (!targetId) return null;
  if (!force && dismissedResumeProjectId === targetId) return null;
  const now = Date.now();
  if (!force && targetId === lastAutoResumeProjectId && (now - lastAutoResumeLoadedAt) < 2000) {
    return projectResumeSummarySignal.value?.summary ?? null;
  }
  if (force || targetId !== dismissedResumeProjectId) {
    dismissedResumeProjectId = null;
  }
  lastAutoResumeProjectId = targetId;
  lastAutoResumeLoadedAt = now;
  const reqSeq = ++resumeSummaryLoadSeq;
  projectResumeSummarySignal.value = {
    ...projectResumeSummarySignal.value,
    projectId: targetId,
    loading: true,
    error: '',
    dismissed: false,
  };
  try {
    const summary = typeof bridge.getProjectResumeSummary === 'function'
      ? await bridge.getProjectResumeSummary(targetId)
      : await bridge.invoke('projectResumeSummary', { projectId: targetId });
    if (reqSeq !== resumeSummaryLoadSeq) return null;
    if (dismissedResumeProjectId === targetId) return null;
    projectResumeSummarySignal.value = {
      projectId: targetId,
      loading: false,
      summary: summary ?? null,
      error: '',
      dismissed: false,
    };
    bumpWorkspaceVersion();
    return summary ?? null;
  } catch (error) {
    if (reqSeq !== resumeSummaryLoadSeq) return null;
    if (dismissedResumeProjectId === targetId) return null;
    projectResumeSummarySignal.value = {
      projectId: targetId,
      loading: false,
      summary: null,
      error: error?.message || '读取项目续接摘要失败',
      dismissed: false,
    };
    bumpWorkspaceVersion();
    return null;
  }
}

function maybeAutoLoadProjectResumeSummary(projectId = null, { force = false } = {}) {
  const targetId = projectId ?? state?.currentProject?.id ?? null;
  if (!targetId || !canAutoLoadProjectResumeSummary()) return null;
  if (!force && dismissedResumeProjectId === targetId) return null;
  return loadProjectResumeSummary(targetId, { force });
}

export function dismissProjectResumeSummary() {
  const currentId = projectResumeSummarySignal.value?.projectId ?? state?.currentProject?.id ?? null;
  dismissedResumeProjectId = currentId;
  resumeSummaryLoadSeq += 1;
  projectResumeSummarySignal.value = {
    projectId: currentId,
    loading: false,
    summary: null,
    error: '',
    dismissed: true,
  };
  bumpWorkspaceVersion();
}

export async function dismissRecoveryNotice(threadId = null) {
  const targetThread = threadId ?? state?.activeThread ?? null;
  clearRecoveryNotice(targetThread);
  if (!bridge || !channelOnlineSignal.value) return null;
  try {
    const result = await bridge.invoke(METHOD_DISMISS_RECOVERY_NOTICE, targetThread ? { threadId: targetThread } : {});
    if (result?.product) render(result);
    return result;
  } catch (error) {
    toast(error?.message || '关闭恢复提示失败');
    return null;
  }
}

export async function retryRecoveryTurn(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const targetThread = opts.threadId ?? state?.activeThread ?? null;
  if (!targetThread) return null;
  const explicitText = typeof opts.text === 'string' && opts.text.trim() ? opts.text : null;
  const notice = recoveryNoticeSignal.value ?? state?.recoveryNotice ?? null;
  if (!explicitText && notice && (notice.canDirectRetry === false || notice.draftFallback === true || notice.hasAttachments || notice.promptTruncated)) {
    const fallbackPrompt = notice.lastPromptPreview ?? notice.lastPrompt ?? '';
    if (fallbackPrompt && !getComposerInputValue().trim()) {
      setComposerInputValue(fallbackPrompt);
      hooks.fitComposerInput?.();
    }
    $('message-input')?.focus?.({ preventScroll: true });
    toast('上一条消息包含附件或内容过长，已填回输入框草稿，请核对后再发送。');
    return { fallbackToDraft: true };
  }
  return action(METHOD_RETRY_LAST_TURN, {
    threadId: targetThread,
    ...(explicitText ? { text: explicitText } : {}),
  });
}

export const retryRecoveryNotice = retryRecoveryTurn;

export async function refreshConversationCatalog() {
  if (!bridge || !channelOnlineSignal.value) return;
  const stamp = ++catalogRequestSeq;
  try {
    const result = await bridge.invoke('conversationCatalog', {});
    if (stamp !== catalogRequestSeq) return;
    catalogRowsSignal.value = Array.isArray(result?.conversations) ? result.conversations : [];
    archivedVersionSignal.value += 1;
  } catch { /* keep last catalog */ }
}

export async function refreshGitMeta(rootOverride) {
  const targetRoot = rootOverride ?? displayProjectPath() ?? state?.settings?.workspacePath ?? '';
  if (!targetRoot || !bridge || !channelOnlineSignal.value) {
    gitMetaSignal.value = null;
    return null;
  }
  const stamp = ++gitRequestSeq;
  try {
    const status = await bridge.invoke('workspaceGitStatus', { root: targetRoot, includeStats: true });
    if (stamp !== gitRequestSeq) return null;
    if (!status?.isRepo && !status?.available) {
      gitMetaSignal.value = { isRepo: false, branch: null, root: targetRoot, staged: [], unstaged: [], untracked: [], added: 0, removed: 0, dirtyCount: 0, reason: status?.reason || '' };
      return gitMetaSignal.value;
    }
    const staged = status.staged ?? [];
    const unstaged = status.unstaged ?? [];
    const untracked = status.untracked ?? [];
    const dirtyCount = staged.length + unstaged.length + untracked.length;
    const meta = {
      isRepo: true,
      branch: status.branch || 'main',
      root: status.root || targetRoot,
      staged,
      unstaged,
      untracked,
      added: Number(status.added) || 0,
      removed: Number(status.removed) || 0,
      dirtyCount,
      truncated: Boolean(status.truncated),
    };
    gitMetaSignal.value = meta;
    return meta;
  } catch {
    if (stamp === gitRequestSeq) gitMetaSignal.value = null;
    return null;
  }
}

export async function refreshSnapshotsSummary(projectIdOverride) {
  const stamp = ++snapshotsRequestSeq;
  const project = projectIdOverride
    ? state?.projects?.find(p => p.id === projectIdOverride)
    : state?.currentProject;
  if (!project?.id || !bridge || !channelOnlineSignal.value) {
    snapshotsSummarySignal.value = { projectId: null, count: 0, snapshots: [], loading: false, error: '' };
    return;
  }
  snapshotsSummarySignal.value = { ...snapshotsSummarySignal.value, projectId: project.id, loading: true, error: '' };
  try {
    const result = await bridge.invoke('projectSnapshotList', { projectId: project.id });
    if (stamp !== snapshotsRequestSeq) return;
    const list = result?.snapshots ?? [];
    snapshotsSummarySignal.value = { projectId: project.id, count: list.length, snapshots: list, loading: false, error: '' };
  } catch (error) {
    if (stamp !== snapshotsRequestSeq) return;
    snapshotsSummarySignal.value = { projectId: project.id, count: 0, snapshots: [], loading: false, error: error?.message || '读取恢复点失败' };
  }
}

export function showIssue(issue, message, { event = false } = {}) {
  if (issue?.category === 'workspace-busy' || (issue?.category === 'conversation-resume' && state?.phase === 'ready')) {
    errorBannerSignal.value = { ...errorBannerSignal.value, open: false };
    return;
  }
  const text = message ?? issue?.message ?? '';
  const key = issueIdentity(issue, text);
  if (!errorInstance || event || key === null || errorInstance.key !== key) {
    errorInstance = { text, issue, key, seq: ++errorSeq };
  }
  if (dismissedError?.seq === errorInstance.seq) return;
  const category = mapIssueCategory(issue, text);
  const summaryText = issue?.message || String(message ?? '') || issue?.title || '出现错误';
  const detailText = issue ? [issue.title, issue.message, issue.hint, issue.detail].filter(Boolean).join('\n') : String(message ?? '');
  const gatewayText = gatewayNotice(issue, `${text}\n${detailText}`);
  composerNoticeSignal.value = {
    open: true,
    category: gatewayText ? 'gateway' : category,
    text: gatewayText || summaryText,
    detail: detailText,
    seq: errorInstance.seq,
    threadId: issue?.threadId,
    turnId: issue?.turnId,
  };
  errorBannerSignal.value = {
    open: false,
    title: issue?.title ?? '出现错误',
    text: gatewayText || summaryText,
    hint: issue?.hint ?? '',
    hasDetails: Boolean(issue),
    detailText,
  };
}

export function dismissError() {
  dismissComposerNotice();
}

export function setChannelOnline(online) {
  if (channelOnlineSignal.value === online) return;
  channelOnlineSignal.value = online;
  if (state) hooks.workspaceUI?.update(state, { online });
  if (state) hooks.extensionsUI?.update(state, { online, busy: busySignal.value });
  if (state) hooks.historyUI?.update(state, { online, busy: busySignal.value });
  if (!online) showIssue(null, '界面连接中断，正在尝试恢复连接…', { event: true });
  renderControls();
  if (state?.activeThread) hooks.renderMessages?.();
}

// --- Core Host Action Dispatcher ---
export async function action(method, params = {}, { close = false, success, onError } = {}) {
  if (!channelOnlineSignal.value) {
    toast('界面连接中断，恢复后再操作。');
    return null;
  }
  if (method === 'disconnect' && (state?.runningThreads?.length || state?.approvalThreads?.length)) {
    const parts = [];
    if (state.runningThreads.length) parts.push(`停止 ${state.runningThreads.length} 个会话的任务`);
    if (state.approvalThreads.length) parts.push(`作废 ${state.approvalThreads.length} 个会话的待审批`);
    if (!window.confirm(`确认断开？断开会${parts.join('并')}，并停止当前引擎。`)) return null;
  }
  const originPage = ui.page;
  const control = ['interrupt', 'disconnect', 'forgetKey'].includes(method);
  if (!control && hooks.extensionsUI?.pending) {
    toast('扩展操作尚未完成，请稍候。');
    return null;
  }
  if (draftTransitionSignal.value && ['configure', 'selectProfile', 'connect'].includes(method)) return null;
  const changesProfile = (method === 'selectProfile' && params.profileId !== state?.profileId)
    || (method === 'configure' && ['baseUrl', 'model', 'workspacePath'].some(key => params[key] !== state?.settings?.[key]));
  if (changesProfile && hooks.extensionsUI && !hooks.extensionsUI.confirmProfileChange()) return null;
  if (control ? controlPendingSignal.value : busySignal.value || controlPendingSignal.value) return null;
  if (control) controlPendingSignal.value = true;
  else {
    busySignal.value = true;
    busyMethodSignal.value = method;
  }
  renderControls();
  try {
    const result = await bridge.invoke(method, params);
    if (result?.product) render(result);
    settingsErrorSignal.value = '';
    knowledgeErrorSignal.value = '';
    if (close) go('conversation');
    if (success) toast(success);
    return result;
  } catch (error) {
    if (onError) onError(error.message);
    else if (originPage === 'knowledge' && ui.page === originPage) knowledgeErrorSignal.value = error.message;
    else if (originPage === 'settings' && ui.page === originPage) settingsErrorSignal.value = error.message;
    else showIssue(state?.lastError === error.message ? state.issue : null, error.message, { event: true });
    return null;
  } finally {
    if (control) controlPendingSignal.value = false;
    else {
      busySignal.value = false;
      busyMethodSignal.value = null;
    }
    renderControls();
  }
}

// --- Notifications ---
export function fireNotification(title, body) {
  try {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted') new Notification(title, { body });
    else if (Notification.permission === 'default') {
      void Notification.requestPermission().then(permission => {
        if (permission === 'granted' && notifyTestPending) new Notification(title, { body });
        notifyTestPending = false;
        bumpNotificationPermission();
      });
    }
  } catch { /* Notifications are best-effort. */ }
}

export function setNotifyPreference(enabled) {
  applyNotifyPreference(enabled, {
    onStorageError: msg => toast(msg),
    onEnabled: () => {
      notifyTestPending = true;
      fireNotification('通知已开启', '任务完成或等待审批时，会在这里提醒你。');
    },
  });
  bumpNotificationPermission();
}

function updateNotifications() {
  const running = new Map((state.runningThreads ?? []).map(({ threadId, turnId }) => [threadId, turnId]));
  const approvals = new Set(state.approvalThreads ?? []);
  const title = threadId => state.threads.find(thread => thread.id === threadId)?.title ?? '会话';
  let finishedActive = false;
  const newlyUnread = [];

  if (state.phase === 'ready') {
    for (const [threadId, turnId] of notifySnapshot.running) {
      if (turnId !== 'starting' && !running.has(threadId)) {
        if (notifyPrefSignal.value) fireNotification('任务已结束', title(threadId));
        if (threadId === state.activeThread && !ui.composingNew && ui.page === 'conversation') {
          finishedActive = true;
        } else {
          newlyUnread.push(threadId);
        }
      }
    }
  }
  if (notifyPrefSignal.value) {
    for (const threadId of approvals) {
      if (!notifySnapshot.approvals.has(threadId)) fireNotification('等待审批', title(threadId));
    }
  }

  if (newlyUnread.length) {
    const nextUnread = new Set(unreadCompletedThreadsSignal.value);
    for (const tid of newlyUnread) nextUnread.add(tid);
    unreadCompletedThreadsSignal.value = nextUnread;
  }

  if (finishedActive) {
    void refreshGitMeta();
    void refreshSnapshotsSummary();
    const artifacts = extractThreadArtifacts(state.items ?? [], displayProjectPath() ?? state.settings?.workspacePath ?? '');
    const visual = artifacts.find(item => item.primaryVisual);
    if (visual) {
      const sig = `${state.activeThread}:${visual.path}:${state.items?.length ?? 0}`;
      if (sig !== lastDeliveredArtifactSig) {
        lastDeliveredArtifactSig = sig;
        notifyAgentArtifactDelivered(visual);
      }
    }
  }

  notifySnapshot.approvals = approvals;
  notifySnapshot.running = running;
}

// --- Panels, Overlays & Navigation ---
export function focusableElements(panel) {
  if (!panel) return [];
  return [...panel.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],summary,[tabindex]:not([tabindex="-1"])')]
    .filter(el => el.getClientRects().length && !el.closest('[inert]'));
}

export function updatePanels() {
  const design = hooks.appearanceUI?.design ?? document.documentElement.dataset.design ?? 'familiar';
  const inSettingsShell = isSettingsShellPage(ui.page);
  const context = ui.overlay === 'context' || (ui.contextOpen && ui.page === 'conversation' && innerWidth > 1150);
  document.body.dataset.contextOpen = String(context);
  document.body.dataset.navHidden = String(ui.navHidden);
  document.body.dataset.navOverlay = String(ui.overlay === 'nav');
  document.body.dataset.contextOverlay = String(ui.overlay === 'context');
  document.body.dataset.settingsShell = String(inSettingsShell);
  const contextEl = $('context-panel');
  const sidebarEl = $('sidebar');
  const settingsSidebarEl = $('settings-sidebar');
  const activeNavEl = inSettingsShell ? settingsSidebarEl : sidebarEl;
  if (contextEl) contextEl.hidden = !context;
  const navExpanded = ui.overlay === 'nav' || (!ui.navHidden && innerWidth > 860 && design !== 'orbit');
  const toggleNavBtn = $('toggle-nav');
  if (toggleNavBtn) {
    toggleNavBtn.setAttribute('aria-expanded', String(navExpanded));
    toggleNavBtn.setAttribute('aria-controls', inSettingsShell ? 'settings-sidebar' : 'sidebar');
    const persistentNav = innerWidth > 860 && design !== 'orbit' && !ui.overlay;
    const navLabel = persistentNav ? (navExpanded ? '折叠侧栏' : '展开侧栏') : (navExpanded ? '关闭导航抽屉' : '打开导航抽屉');
    toggleNavBtn.setAttribute('aria-label', navLabel);
    toggleNavBtn.title = `${navLabel} ${displayCombo(keyBindingsSignal.value.nav)}`;
  }
  const closeNavBtn = $('close-nav');
  if (closeNavBtn) closeNavBtn.title = ui.overlay === 'nav' ? '关闭导航（Esc）' : '关闭导航';
  const toggleCtxBtn = $('toggle-context');
  if (toggleCtxBtn) {
    toggleCtxBtn.setAttribute('aria-expanded', String(context));
    toggleCtxBtn.title = context ? '收起任务上下文面板（当前已展开）' : '展开任务上下文面板（当前已收起）';
  }
  const backdrop = $('panel-backdrop');
  if (backdrop) backdrop.hidden = !ui.overlay;
  const active = ui.overlay === 'nav' ? activeNavEl : contextEl;
  for (const panel of [sidebarEl, settingsSidebarEl, contextEl]) {
    if (!panel) continue;
    if (ui.overlay && panel === active) {
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
    } else {
      panel.removeAttribute('role');
      panel.removeAttribute('aria-modal');
    }
    const isInactiveNav = (panel === sidebarEl && inSettingsShell) || (panel === settingsSidebarEl && !inSettingsShell);
    const isCollapsedDesktop = panel === sidebarEl && !inSettingsShell && !ui.overlay && ui.navHidden;
    panel.inert = Boolean(ui.overlay && panel !== active)
      || isInactiveNav
      || (panel === activeNavEl && !ui.overlay && innerWidth <= 860)
      || isCollapsedDesktop;
  }
  const mainPanel = document.querySelector('.main-panel');
  if (mainPanel) mainPanel.inert = Boolean(ui.overlay);
}

export function closeOverlay(restore = true) {
  const previous = ui.returnFocus;
  ui.overlay = null;
  ui.returnFocus = null;
  updatePanels();
  if (restore) previous?.focus({ preventScroll: true });
}

export function openOverlay(name) {
  const returnFocus = ui.returnFocus ?? document.activeElement;
  closeOverlay(false);
  ui.returnFocus = returnFocus;
  ui.overlay = name;
  updatePanels();
  const panel = $(name === 'nav' ? (isSettingsShellPage(ui.page) ? 'settings-sidebar' : 'sidebar') : 'context-panel');
  const controls = focusableElements(panel);
  (controls.find(el => el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-current') === 'true') ?? controls[0])?.focus({ preventScroll: true });
}

export function toggleNav() {
  const design = hooks.appearanceUI?.design ?? document.documentElement.dataset.design ?? 'familiar';
  if (ui.overlay === 'nav') closeOverlay();
  else if (innerWidth <= 860 || design === 'orbit') openOverlay('nav');
  else {
    ui.navHidden = !ui.navHidden;
    try { window.localStorage.setItem(navigationPreferenceKey, JSON.stringify({ collapsed: ui.navHidden })); }
    catch { /* Navigation remains usable for this window. */ }
    updatePanels();
    const activeNavEl = isSettingsShellPage(ui.page) ? $('settings-sidebar') : $('sidebar');
    if (ui.navHidden && activeNavEl?.contains(document.activeElement)) $('toggle-nav')?.focus({ preventScroll: true });
  }
}

export function toggleContext() {
  if (ui.overlay === 'context') closeOverlay();
  else if (innerWidth <= 1150 || ui.page !== 'conversation') openOverlay('context');
  else {
    setContextOpen(!ui.contextOpen);
    updatePanels();
  }
}

function queryMessageNodes(messagesEl) {
  if (!messagesEl) return [];
  const articles = messagesEl.querySelectorAll?.('article.message[data-key]');
  if (articles?.length) return [...articles];
  const tagged = messagesEl.querySelectorAll?.('[data-key]');
  if (tagged?.length) return [...tagged];
  return [...(messagesEl.children ?? [])].filter(el => el?.dataset?.key);
}

export function captureChatPosition() {
  if (!state?.activeThread || ui.page !== 'conversation') return;
  const scroll = $('conversation-scroll');
  if (!scroll || !scroll.getClientRects().length) return;
  const messagesEl = $('messages');
  const scrollTopEdge = scroll.getBoundingClientRect().top;
  const anchor = queryMessageNodes(messagesEl).find(el => el.getBoundingClientRect().bottom > scrollTopEdge) ?? null;
  chatPositions.set(`${state.profileId}/${state.activeThread}`, {
    top: scroll.scrollTop,
    key: anchor?.dataset.key,
    offset: anchor ? anchor.getBoundingClientRect().top - scrollTopEdge : 0,
  });
}

export function restoreChatPosition() {
  if (!state) return;
  const key = `${state.profileId}/${state.activeThread}`;
  const saved = chatPositions.get(key);
  requestAnimationFrame(() => {
    if (!state || key !== `${state.profileId}/${state.activeThread}`) return;
    const scroll = $('conversation-scroll');
    const messagesEl = $('messages');
    if (!scroll || !messagesEl) return;
    if (saved?.key && typeof hooks.scrollToMessageKey === 'function') {
      const handled = hooks.scrollToMessageKey(saved.key, { offset: saved.offset ?? 0 });
      if (handled) return;
    }
    const anchor = saved?.key
      ? queryMessageNodes(messagesEl).find(el => el.dataset.key === saved.key) ?? null
      : null;
    if (anchor) scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - saved.offset;
    else scroll.scrollTop = saved?.top ?? scroll.scrollHeight;
  });
}

export function toggleTopSearch(force) {
  const next = typeof force === 'boolean' ? force : !topSearchOpenSignal.value;
  topSearchOpenSignal.value = next;
}

export function recordNavSnapshot(override = null) {
  if (restoringNavHistory) return;
  const page = override?.page ?? ui.page;
  const entry = override ?? {
    page,
    settingsTab: page === 'settings' ? settingsTabSignal.value : null,
    composingNew: ui.composingNew || !state?.activeThread,
    threadId: page === 'conversation' && !ui.composingNew ? state?.activeThread ?? null : null,
    profileId: state?.profileId ?? null,
    reading: ui.readingRoute,
  };
  navHistorySignal.value = pushNavHistory(navHistorySignal.value, entry);
}

export function pruneNavHistoryThread(threadId, profileId = state?.profileId ?? null) {
  if (!threadId) return;
  navHistorySignal.value = pruneHistoryThread(navHistorySignal.value, threadId, profileId);
}

function isNavEntryValidForCurrentState(entry) {
  if (!entry) return false;
  if (entry.page === 'conversation' && !entry.composingNew && entry.threadId) {
    if (entry.profileId && state?.profileId && entry.profileId !== state.profileId) return false;
    return Boolean(state?.threads?.some(t => t.id === entry.threadId && !t.archived));
  }
  return true;
}

async function applyNavHistoryEntry(entry) {
  if (!entry) return 'missing';
  const startRevision = routeRevision;
  if (entry.page === 'conversation') {
    if (entry.composingNew || !entry.threadId) {
      restoringNavHistory = true;
      try {
        if (!ui.composingNew && state) rememberChat(state, getComposerInputValue());
        renamingHeaderSignal.value = false;
        monitorOpenSignal.value = false;
        monitorPinnedSignal.value = false;
        if (!ui.composingNew) {
          ui.composingNew = true;
          loadComposingDraft();
          render(state);
        }
        go('conversation', { history: false });
        renderControls();
        return 'ok';
      } finally {
        restoringNavHistory = false;
      }
    }
    if (!isNavEntryValidForCurrentState(entry)) return 'missing';
    if (state.activeThread === entry.threadId) {
      restoringNavHistory = true;
      try {
        renamingHeaderSignal.value = false;
        if (ui.composingNew) exitComposingNew();
        go('conversation', { history: false });
        return 'ok';
      } finally {
        restoringNavHistory = false;
      }
    }
    if (!channelOnlineSignal.value || busySignal.value || controlPendingSignal.value) return 'aborted';
    const opened = await openLocalConversation(
      { profileId: entry.profileId || state.profileId, threadId: entry.threadId, archived: false },
      { recordHistory: false }
    );
    if (routeRevision !== startRevision && (ui.page !== 'conversation' || state?.activeThread !== entry.threadId)) {
      return 'aborted';
    }
    return opened ? 'ok' : 'aborted';
  }
  restoringNavHistory = true;
  try {
    renamingHeaderSignal.value = false;
    if (entry.page === 'settings') {
      const targetTab = normalizeSettingsTab(entry.settingsTab || 'general');
      settingsSearchSignal.value = '';
      if (state && ui.settingsProfile !== state.profileId) hooks.loadSettingsFields?.();
      settingsErrorSignal.value = '';
      renderControls();
      void refreshCacheStats();
      go('settings', { history: false, settingsTab: targetTab });
      requestAnimationFrame(() => hooks.syncSettingsNav?.());
      return 'ok';
    }
    if (entry.page === 'knowledge') {
      settingsSearchSignal.value = '';
      if (!ui.knowledgeLoaded) hooks.loadKnowledge?.();
      else hooks.syncKnowledgeProject?.();
      hooks.updateKnowledgeCounters?.();
      go('knowledge', { history: false });
      return 'ok';
    }
    if (entry.page === 'extensions') {
      settingsSearchSignal.value = '';
      go('extensions', { history: false });
      return 'ok';
    }
    go(entry.page, { history: false, reading: entry.reading });
    return 'ok';
  } finally {
    restoringNavHistory = false;
  }
}

async function stepNavigationHistory(direction) {
  if (navigatingHistory) return false;
  navigatingHistory = true;
  try {
    const snapshot = navHistorySignal.value;
    const { history: planned, entry } = stepHistorySkippingInvalid(snapshot, direction, isNavEntryValidForCurrentState);
    if (!entry) {
      if (planned !== snapshot) navHistorySignal.value = planned;
      return false;
    }
    const status = await applyNavHistoryEntry(entry);
    if (status === 'ok') {
      navHistorySignal.value = planned;
      return true;
    }
    if (status === 'missing' && entry.threadId) {
      navHistorySignal.value = pruneHistoryThread(snapshot, entry.threadId, entry.profileId);
    }
    return false;
  } finally {
    navigatingHistory = false;
  }
}

export function navigateBack() {
  return stepNavigationHistory(-1);
}

export function navigateForward() {
  return stepNavigationHistory(1);
}

export function go(page, { focus = true, history = true, reading = ui.readingRoute, settingsTab = null } = {}) {
  const previous = ui.page;
  const previousTab = settingsTabSignal.value;
  if (page !== 'conversation' && hooks.conversationFindUI?.isOpen()) hooks.conversationFindUI.close();
  if (!isSettingsShellPage(page) && settingsSearchSignal.value) {
    settingsSearchSignal.value = '';
  }
  if (page === 'knowledge') {
    settingsTabSignal.value = 'knowledge';
    settingsNavActiveSignal.value = 'knowledge';
  } else if (page === 'extensions') {
    settingsTabSignal.value = 'extensions';
    settingsNavActiveSignal.value = 'extensions';
  } else if (page === 'settings' && settingsTab) {
    const normalized = normalizeSettingsTab(settingsTab);
    settingsTabSignal.value = normalized;
    settingsNavActiveSignal.value = normalized;
  }
  const activeSettingsTab = page === 'settings' ? settingsTabSignal.value : null;
  const tabChanged = page === 'settings' && previous === 'settings' && activeSettingsTab !== previousTab;
  if (previous !== page) {
    if (keyCaptureSignal.value) {
      finishKeyCapture(null);
      keymapFeedbackSignal.value = '已取消修改（已离开设置页）。';
    }
    if (previous === 'settings') hooks.resetCacheClear?.();
    closeAllCustomSelects();
  }
  if (previous !== page || tabChanged || (page === 'reading' && JSON.stringify(reading) !== JSON.stringify(ui.readingRoute))) {
    routeRevision++;
    if (previous === 'conversation') captureChatPosition();
    hooks.workflowUI?.captureReading();
    const oldPanel = $(({ conversation: 'conversation-scroll', reading: 'reading-scroll' })[previous] ?? previous + '-page');
    pagePositions.set(previous, { top: oldPanel?.scrollTop ?? 0, focus: document.activeElement });
  }
  if (page === 'reading') ui.readingRoute = reading;
  ui.page = page;
  document.body.dataset.page = page;
  if (history && !restoringNavHistory) {
    recordNavSnapshot({
      page,
      settingsTab: activeSettingsTab,
      composingNew: page === 'conversation' ? (ui.composingNew || !state?.activeThread) : false,
      threadId: page === 'conversation' && !ui.composingNew ? state?.activeThread ?? null : null,
      profileId: state?.profileId ?? null,
      reading,
    });
  }
  closeComposerMenus();
  closeOverlay(false);
  updatePanels();
  updateDocumentTitle();
  hooks.workflowUI?.pageChanged();
  if (state) renderControls();
  if (page === 'conversation') requestAnimationFrame(() => { hooks.fitComposerInput?.(); });
  const saved = pagePositions.get(page);
  const panel = $(({ conversation: 'conversation-scroll', reading: 'reading-scroll' })[page] ?? page + '-page');
  if (panel) {
    if (page === 'settings' && tabChanged) panel.scrollTop = 0;
    else if (saved) panel.scrollTop = saved.top;
  }
  if (focus) {
    requestAnimationFrame(() => {
      const p = $(({ conversation: 'conversation-scroll', reading: 'reading-scroll' })[page] ?? page + '-page');
      const target = (saved?.focus?.isConnected && p?.contains(saved.focus) && !tabChanged)
        ? saved.focus
        : page === 'conversation'
          ? $('message-input')
          : page === 'bot'
            ? $('bot-page-title')
            : page === 'knowledge'
              ? $('knowledge-title')
              : page === 'extensions'
                ? $('extensions-title')
                : p?.querySelector('h1,[role="heading"]') ?? $('settings-title');
      const focusTarget = target ?? p?.querySelector('h1,[role="heading"]') ?? p;
      if (p && focusTarget === p && !p.hasAttribute('tabindex')) p.setAttribute('tabindex', '-1');
      focusTarget?.focus({ preventScroll: true });
    });
  }
}

export function returnToPreviousPage() {
  void navigateBack();
}

export function returnToTask() {
  exitComposingNew();
  go('conversation');
  if (state?.approvals?.length) $('messages')?.querySelector('.approval-card button')?.focus({ preventScroll: true });
  else $('message-input')?.focus({ preventScroll: true });
}

export function showSettings(targetTab = null, { focus = true, history = true } = {}) {
  if (!state) return;
  const resolved = targetTab ? normalizeSettingsTab(targetTab) : 'general';
  settingsSearchSignal.value = '';
  if (resolved === 'knowledge') {
    showKnowledge({ focus, history });
    return;
  }
  if (resolved === 'extensions') {
    go('extensions', { focus, history });
    return;
  }
  if (ui.settingsProfile !== state.profileId) hooks.loadSettingsFields?.();
  settingsErrorSignal.value = '';
  renderControls();
  void refreshCacheStats();
  go('settings', { focus, history, settingsTab: resolved });
  requestAnimationFrame(() => hooks.syncSettingsNav?.());
}

export function showKnowledge({ memories = false, item, sourceContext, focus = true, history = true } = {}) {
  if (!state) return;
  settingsSearchSignal.value = '';
  if (!ui.knowledgeLoaded) hooks.loadKnowledge?.();
  else hooks.syncKnowledgeProject?.();
  knowledgeTabSignal.value = memories ? 'memories' : 'rules';
  if (item) hooks.openMemoryEditorForItem?.(item, sourceContext);
  hooks.updateKnowledgeCounters?.();
  go('knowledge', { focus, history });
}

export function showConversationFind() {
  if (!state?.activeThread || !state.items?.length) {
    toast('先打开一个有内容的会话，再查找其中的消息。');
    return;
  }
  if (ui.composingNew || ui.page !== 'conversation') {
    exitComposingNew();
    go('conversation');
  }
  hooks.conversationFindUI?.open();
}

export function showCommands() {
  const dialog = $('command-dialog');
  if (dialog && !dialog.open) commandReturnFocus = document.activeElement;
  closeOverlay(false);
  commandDialogSignal.value = { open: true, version: commandDialogSignal.value.version + 1 };
}

export function showShortcutHelp() {
  const dialog = $('shortcuts-dialog');
  if (dialog?.open) {
    $('close-shortcuts')?.focus();
    return;
  }
  shortcutReturnFocus = commandReturnFocus ?? document.activeElement;
  closeOverlay(false);
  shortcutsDialogSignal.value = { open: true, version: shortcutsDialogSignal.value.version + 1 };
}

export function updateDocumentTitle() {
  const routes = { ...pageNames, conversation: '会话', reading: '会话' };
  const root = state?.settings?.workspacePath;
  const projectName = root ? projectNameOf(root) : '尚未选择执行项目';
  let name = projectName;
  if (ui.page === 'reading') {
    const row = (state?.profiles ?? []).find(profile => profile.id === ui.readingRoute?.profileId);
    const readingRoot = row?.settings?.workspacePath;
    name = readingRoot ? projectNameOf(readingRoot) : '本机保存的会话';
  } else if (ui.page === 'workspace') {
    name = state?.workspace?.name ?? '尚未打开项目';
  } else if (ui.page === 'history') {
    name = '本机资料';
  } else if (ui.page === 'appearance') {
    name = hooks.appearanceUI?.name ?? '界面偏好';
  } else if (ui.page === 'conversation' && ui.projectFocus) {
    name = projectNameOf(ui.projectFocus) ?? name;
  }
  if (ui.page === 'conversation') {
    const thread = state?.threads?.find(item => item.id === state?.activeThread);
    name = `${name} · ${!ui.composingNew && thread ? thread.title || '新的会话' : '新的会话'}`;
  } else if (ui.page === 'reading') {
    name = $('reading-title')?.textContent?.trim() || '会话';
  }
  document.title = ui.page === 'conversation' && (ui.composingNew || (!state?.activeThread && !state?.threads?.length))
    ? '新的会话 — The Code'
    : `${routes[ui.page] ?? '工作空间'}${state?.activeThread && ui.page === 'conversation' ? ` · ${state.threads?.find(thread => thread.id === state.activeThread)?.title ?? name}` : ` · ${name}`} — The Code`;
}

// --- Cache Stats ---
export async function refreshCacheStats() {
  cacheStatsSignal.value = '正在读取…';
  if (!state?.profileId) {
    cacheStatsSignal.value = '尚未保存连接，没有本机阅读副本。';
    return;
  }
  try {
    const stats = await bridge.invoke('conversationCacheStats', {});
    const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;
    const displayName = profileId => {
      const profile = (state.profiles ?? []).find(item => item.id === profileId);
      if (!profile) return '已移除的连接';
      const project = profile.settings.workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? profile.settings.workspacePath;
      let host = profile.settings.baseUrl;
      try { host = new URL(profile.settings.baseUrl).host; } catch { /* keep raw */ }
      return `${project} · ${profile.settings.model} · ${host}`;
    };
    const current = stats.profiles.find(profile => profile.profileId === state.profileId);
    const others = stats.profiles.filter(profile => profile.profileId !== state.profileId);
    const lines = [`当前连接（${displayName(state.profileId)}）的阅读副本：${current?.entries ?? 0} 个会话 · ${kb(current?.bytes ?? 0)}。`];
    if (others.length) {
      const entries = others.reduce((sum, profile) => sum + profile.entries, 0);
      const bytes = others.reduce((sum, profile) => sum + profile.bytes, 0);
      lines.push(`其他连接：${others.length} 个连接 · ${entries} 个会话 · ${kb(bytes)}（清除按钮只清当前连接）。`);
      for (const profile of others) lines.push(`· ${displayName(profile.profileId)}：${profile.entries} 个会话 · ${kb(profile.bytes)}`);
    }
    cacheStatsSignal.value = lines.join('\n');
  } catch (error) {
    cacheStatsSignal.value = `阅读副本用量读取失败：${error.message}`;
  }
}

// --- Conversation / Project Operations ---
export async function openLocalConversation(row, { recordHistory = true, restorePosition = true } = {}) {
  if (row.archived || row.profileId !== state?.profileId) return false;
  markThreadRead(row.threadId);
  if (row.threadId === state.activeThread) {
    const wasComposing = ui.composingNew;
    const prevPage = ui.page;
    if (ui.composingNew) exitComposingNew();
    if (prevPage !== 'conversation') go('conversation', { history: false });
    if (recordHistory && (wasComposing || prevPage !== 'conversation')) {
      recordNavSnapshot({ page: 'conversation', composingNew: false, threadId: row.threadId, profileId: row.profileId });
    }
    return true;
  }
  if (!channelOnlineSignal.value || busySignal.value || controlPendingSignal.value) return false;
  const revision = routeRevision;
  captureChatPosition();
  const prevSuppress = suppressNextChatPositionRestore;
  if (!restorePosition) suppressNextChatPositionRestore = true;
  try {
    const result = await action('openLocalThread', { profileId: row.profileId, threadId: row.threadId });
    if (revision !== routeRevision) return true;
    if (!result) return false;
    if (recordHistory) {
      recordNavSnapshot({ page: 'conversation', composingNew: false, threadId: row.threadId, profileId: row.profileId });
    }
    exitComposingNew();
    rightPaneDismissedSignal.value = false;
    rightPaneBadgeSignal.value = false;
    rightPanePreviewFileSignal.value = null;
    rightPaneExpandedSignal.value = false;
    renamingHeaderSignal.value = false;
    ui.projectFocus = projectFocusAfterResume({
      resumedProjectPath: result.currentProject?.path,
      workspacePath: result.settings?.workspacePath,
    });
    render(state);
    go('conversation', { history: false });
    if (restorePosition) restoreChatPosition();
    void refreshGitMeta();
    void refreshSnapshotsSummary();
    return true;
  } finally {
    suppressNextChatPositionRestore = prevSuppress;
  }
}

function resolveSearchHitTargetKey(hit) {
  if (!hit || typeof hit !== 'object') return '';
  if (typeof hit.turnId === 'string' && hit.turnId && typeof hit.itemId === 'string' && hit.itemId) {
    return messageKey({ id: hit.itemId, turnId: hit.turnId });
  }
  if (typeof hit.key === 'string' && hit.key) return hit.key;
  if (typeof hit.itemId === 'string' && hit.itemId) return hit.itemId;
  if (Number.isInteger(hit.index) && Array.isArray(state?.items) && hit.index >= 0 && hit.index < state.items.length) {
    return messageKey(state.items[hit.index]);
  }
  return '';
}

/**
 * Open a full-text search hit in the conversation view, enforcing cross-profile and archive guards,
 * mounting virtualized message slices before scrolling, and highlighting the target message.
 * @param {object} hit
 * @param {{ onBeforeOpen?: () => void }} [options]
 * @returns {Promise<boolean>}
 */
export async function openSearchHit(hit, { onBeforeOpen } = {}) {
  const current = state;
  if (!hit || !current) return false;
  if (hit.profileId && current.profileId && hit.profileId !== current.profileId) {
    toast('该会话属于其他连接，请先在设置中切换连接。');
    return false;
  }
  if (hit.archived) {
    toast('该会话已归档，请到「设置 · 数据与归档」中恢复后再打开。');
    return false;
  }
  onBeforeOpen?.();
  const opened = await openLocalConversation(
    { profileId: hit.profileId ?? current.profileId, threadId: hit.threadId, archived: false },
    { restorePosition: false },
  );
  if (!opened) return false;

  const scheduleFrame = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (fn => setTimeout(fn, 0));

  const tryLocateAndFlash = () => {
    const targetKey = resolveSearchHitTargetKey(hit);
    if (targetKey) hooks.scrollToMessageKey?.(targetKey);
    const container = $('messages');
    const target = readingMessageTarget(container, hit);
    if (!target) return null;
    container?.querySelectorAll('.search-flash').forEach(el => el.classList.remove('search-flash'));
    target.scrollIntoView?.({ block: 'center' });
    target.classList.add('search-flash');
    return target;
  };

  const immediateTarget = tryLocateAndFlash();
  const flashMatch = (attempt = 0) => {
    const found = tryLocateAndFlash();
    if (found) return;
    if (attempt < 6) scheduleFrame(() => flashMatch(attempt + 1));
  };
  if (!immediateTarget) {
    scheduleFrame(() => flashMatch(0));
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (!immediateTarget.isConnected || !immediateTarget.classList.contains('search-flash')) {
        flashMatch(0);
      }
    });
  }
  return true;
}

export async function selectSidebarProject(projectPath, projectId) {
  if (!projectPath) return false;
  if (!projectId || projectId === state?.currentProject?.id) {
    ui.projectFocus = projectPath;
    render(state);
    void refreshGitMeta(projectPath);
    return true;
  }
  const proj = state?.projects?.find(p => p.id === projectId);
  if (proj && proj.pathValid === false) {
    showComposerNotice({
      category: 'dir',
      text: '所选目录在磁盘上已不存在，已保持当前工作区不受影响',
    });
    return false;
  }
  const result = await action('projectSwitch', { projectId }, {
    onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
  });
  if (result) {
    if (composerNoticeSignal.value.category === 'dir') dismissComposerNotice();
    ui.projectFocus = result.currentProject?.path ?? projectPath;
    if (!result.activeThread) {
      ui.composingNew = true;
      setComposerInputValue(ui.drafts.get(newDraftKey(result)) ?? '');
    }
    render(state);
    void refreshGitMeta(ui.projectFocus);
    void refreshSnapshotsSummary(result.currentProject?.id);
    void maybeAutoLoadProjectResumeSummary(result.currentProject?.id, { force: true });
    toast(`已挂载目录：${result.currentProject?.name ?? projectNameOf(projectPath) ?? ''}`);
  }
  return Boolean(result);
}

// Unified seamless working directory switcher (bottom bar menu + existing conversation in-place re-mount).
export async function selectOrMoveProject(projectId) {
  const proj = state?.projects?.find(p => p.id === projectId);
  if (!proj) return false;
  if (proj.pathValid === false) {
    showComposerNotice({
      category: 'dir',
      text: '所选目录在磁盘上已不存在，已保持当前工作区不受影响',
    });
    return false;
  }
  const inExistingThread = !ui.composingNew && Boolean(state?.activeThread) && ((state?.items?.length ?? 0) > 0 || Boolean(state?.activeTurn));
  if (inExistingThread) {
    return moveThreadToProject(state.activeThread, projectId);
  }
  return selectSidebarProject(proj.path, proj.id);
}

export async function mountOrSwitchFolder(directoryPath) {
  if (!directoryPath) return false;
  const inExistingThread = !ui.composingNew && Boolean(state?.activeThread) && ((state?.items?.length ?? 0) > 0 || Boolean(state?.activeTurn));
  if (inExistingThread) {
    const result = await action('threadMoveProject', { threadId: state.activeThread, path: directoryPath }, {
      onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
    });
    if (result) {
      if (composerNoticeSignal.value.category === 'dir') dismissComposerNotice();
      ui.projectFocus = result.currentProject?.path ?? directoryPath;
      render(state);
      void refreshConversationCatalog();
      void refreshGitMeta(ui.projectFocus);
      void refreshSnapshotsSummary(result.currentProject?.id);
      toast(`已切换目录：${result.currentProject?.name ?? projectNameOf(directoryPath)}`);
    }
    return Boolean(result);
  }
  const result = await action('projectCreate', { path: directoryPath }, {
    onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
  });
  if (result) {
    if (composerNoticeSignal.value.category === 'dir') dismissComposerNotice();
    ui.projectFocus = result.currentProject?.path ?? directoryPath;
    render(state);
    void refreshConversationCatalog();
    void refreshGitMeta(ui.projectFocus);
    void refreshSnapshotsSummary(result.currentProject?.id);
    toast(`已挂载目录：${result.currentProject?.name ?? projectNameOf(directoryPath)}`);
  }
  return Boolean(result);
}

export async function moveThreadToProject(threadId, projectId, { unpin = false } = {}) {
  if (!threadId) return false;
  const thread = state?.threads?.find(t => t.id === threadId);
  const running = state?.runningThreads?.some(turn => turn.threadId === threadId);
  const currentPid = thread?.projectId ?? null;
  if (running && currentPid !== (projectId ?? null)) {
    showComposerNotice({
      category: 'running',
      text: `「${thread?.title || '该会话'}」正在运行任务，完成后再跨目录移动`,
    });
    return false;
  }
  const result = await action('threadMoveProject', { threadId, projectId: projectId ?? null, unpin }, {
    onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
  });
  if (result) {
    if (composerNoticeSignal.value.category === 'dir') dismissComposerNotice();
    if (threadId === state?.activeThread && result.currentProject) {
      ui.projectFocus = result.currentProject.path;
    }
    render(state);
    void refreshConversationCatalog();
    void refreshGitMeta();
    void refreshSnapshotsSummary();
    const nextProjectId = result.currentProject?.id ?? projectId ?? null;
    if (nextProjectId) {
      void maybeAutoLoadProjectResumeSummary(nextProjectId, { force: nextProjectId !== currentPid });
    }
    if (projectId === null) {
      toast(`已将「${thread?.title || '会话'}」移入最近`);
    } else {
      const dest = result.projects?.find(p => p.id === projectId);
      toast(`已移至 ${dest?.name ?? '目标项目'}`);
    }
  }
  return Boolean(result);
}

export async function cleanupInvalidProject(projectId) {
  if (!projectId) return false;
  const result = await action('projectRemove', { projectId, cleanupInvalid: true }, {
    onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
  });
  if (result) {
    if (composerNoticeSignal.value.category === 'dir') dismissComposerNotice();
    ui.projectFocus = result.currentProject?.path ?? result.settings?.workspacePath ?? null;
    render(state);
    void refreshConversationCatalog();
    void refreshGitMeta();
    toast('已移除失效旧目录');
  }
  return Boolean(result);
}

export async function togglePinProject(project) {
  if (!project?.id) return false;
  const nextPinned = !project.pinned;
  const result = await action('projectUpdate', { projectId: project.id, pinned: nextPinned }, {
    onError: msg => toast(msg || '置顶操作失败'),
  });
  if (result) {
    render(getState());
    toast(nextPinned ? `已置顶项目「${project.name}」` : `已取消置顶「${project.name}」`);
  }
  return Boolean(result);
}

export async function removeProjectFromList(project) {
  if (!project?.id) return false;
  const result = await action('projectRemove', { projectId: project.id }, {
    onError: msg => toast(msg || '无法移除该项目', { tone: 'error', duration: 6000 }),
  });
  if (result) {
    ui.projectFocus = result.currentProject?.path ?? result.settings?.workspacePath ?? null;
    render(getState());
    void refreshConversationCatalog();
    void refreshGitMeta();
    toast(`已从列表移除项目「${project.name}」（硬盘文件完好未动）`);
  }
  return Boolean(result);
}

export async function forkActiveThread() {
  if (!state?.activeThread) return false;
  const result = await action('threadFork', { threadId: state.activeThread }, {
    onError: msg => showComposerNotice({ category: mapIssueCategory(null, msg), text: msg }),
  });
  if (result) {
    ui.composingNew = false;
    rightPaneDismissedSignal.value = false;
    render(state);
    go('conversation', { history: false });
    recordNavSnapshot({ page: 'conversation', composingNew: false, threadId: result.activeThread, profileId: result.profileId });
    void refreshConversationCatalog();
    toast('已创建会话分叉，保留原上下文');
  }
  return Boolean(result);
}

export async function openProjectInApp(target, targetPath) {
  const pathToOpen = targetPath || displayProjectPath() || state?.settings?.workspacePath;
  if (!pathToOpen) { toast('尚未选择项目目录'); return; }
  if (typeof bridge?.openInApp !== 'function') {
    toast('当前预览模式不支持外部程序打开，已复制路径');
    navigator.clipboard?.writeText(pathToOpen).catch(() => {});
    return;
  }
  try {
    await bridge.openInApp(target, pathToOpen);
    const label = target === 'vscode' ? 'VS Code' : target === 'explorer' ? '资源管理器' : '系统终端';
    toast(`已在 ${label} 打开 ${projectNameOf(pathToOpen) || pathToOpen}`);
  } catch (error) {
    toast(error?.message || '打开失败');
  }
}

export async function openLocalFileTarget({ path: filePath, line = null } = {}) {
  if (!filePath) return;
  const root = displayProjectPath() || state?.settings?.workspacePath || '';
  const normFile = String(filePath).replace(/\\/g, '/');
  const normRoot = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const isAbs = /^(?:[a-zA-Z]:\/|\/)/.test(normFile);
  const inside = Boolean(normRoot && normFile.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`));
  if (inside) {
    const rel = normFile.slice(normRoot.length + 1);
    openRightPaneTab('preview', { path: normFile, relativePath: rel, name: normFile.split('/').pop(), line });
    return;
  }
  if (!isAbs && normRoot && !normFile.startsWith('..')) {
    const rel = normFile.replace(/^\.\//, '');
    openRightPaneTab('preview', { path: `${normRoot}/${rel}`, relativePath: rel, name: rel.split('/').pop(), line });
    return;
  }
  if (typeof bridge?.openLocalFile === 'function') {
    try {
      await bridge.openLocalFile(filePath);
      return;
    } catch { /* fall through to copy */ }
  }
  try {
    await navigator.clipboard?.writeText(filePath);
    toast(`已复制本地路径：${filePath}`);
  } catch {
    toast(`本地文件：${filePath}`);
  }
}

export async function resumeReading(record) {
  if (record.archived || busySignal.value || controlPendingSignal.value || !channelOnlineSignal.value) return;
  if (record.profileId !== state.profileId || !state.settings || !state.hasKey) {
    ui.pendingResume = { profileId: record.profileId, threadId: record.threadId, title: record.title };
    showSettings('connection');
    hooks.openConnectionAdvanced?.({ profileId: record.profileId });
    renderControls();
    toast('请核对所属连接。连接就绪后可继续此会话。');
    return;
  }
  if (state.phase !== 'ready') {
    const revision = routeRevision;
    if (sendConnectionBlocker(state) || !await action('connect') || revision !== routeRevision || state.profileId !== record.profileId) return;
  }
  captureChatPosition();
  const result = await action('resumeThread', { threadId: record.threadId });
  if (result) {
    if (ui.pendingResume?.threadId === record.threadId) ui.pendingResume = null;
    ui.projectFocus = projectFocusAfterResume({
      resumedProjectPath: result.currentProject?.path ?? state?.currentProject?.path,
      workspacePath: state?.settings?.workspacePath,
    });
    render(state);
    go('conversation');
    restoreChatPosition();
  }
}

export async function addProject() {
  openProjectModal('create');
}

export function prepareChatProject(root) {
  if (!root || busySignal.value || state?.phase !== 'disconnected') {
    toast('先断开引擎，再调整会话项目。');
    return;
  }
  showSettings('connection');
  hooks.openConnectionAdvanced?.({ workspacePath: root });
  toast('项目已填入连接草稿。请核对地址、模型与密钥，再保存。');
}

export async function quickSaveMessageMemory(item, sourceContext) {
  if (!state || !item?.text?.trim()) return;
  for (const menu of document.querySelectorAll('.message-action-menu[open]')) menu.open = false;
  const sourceBase = sourceContext ?? { threadId: state.activeThread, profileId: state.profileId };
  const source = {
    ...sourceBase,
    itemId: item.id,
    ...(typeof item.turnId === 'string' && item.turnId ? { turnId: item.turnId } : {}),
  };
  const scope = state.currentProject ? 'project' : 'global';
  const text = item.text.slice(0, 800);
  const beforeIds = new Set((state.knowledge?.memories ?? []).map(memory => memory.id));
  try {
    const result = await bridge.invoke('saveMemory', {
      revision: state.knowledge?.revision ?? 0,
      scope,
      text,
      enabled: true,
      source,
    });
    if (result?.product) render(result);
    const saved = (state.knowledge?.memories ?? []).find(memory => !beforeIds.has(memory.id))
      ?? (state.knowledge?.memories ?? []).findLast(memory => memory.text === text && memory.scope === scope);
    const scopeLabel = scope === 'project' ? '当前项目' : '全局';
    const actions = [];
    if (saved) {
      actions.push({
        label: '撤销',
        onClick: () => {
          void action(
            'deleteMemory',
            { revision: state.knowledge.revision, id: saved.id, scope: saved.scope },
            { success: '已撤销刚才保存的记忆。' }
          );
        },
      });
      actions.push({
        label: '去编辑',
        onClick: () => {
          showKnowledge({ memories: true });
          hooks.openMemoryEditorForSaved?.(saved);
        },
      });
    }
    toast(`已静默存入${scopeLabel}记忆，下次任务生效。`, { actions, duration: 8000 });
  } catch (error) {
    toast(error.message, { tone: 'error', duration: 6000 });
  }
}

// --- Project Snapshots Dialog ---
export async function openProjectSnapshots(root) {
  const project = root ? state?.projects?.find(item => item.path === root) : state?.currentProject;
  if (!project) {
    toast('先选择一个已登记的项目，再查看恢复点。');
    return;
  }
  snapshotsDialogSignal.value = {
    open: true,
    projectId: project.id,
    context: '',
    limits: '',
    status: '正在读取恢复点…',
    snapshots: [],
    preview: null,
    pending: false,
  };
  try {
    const result = await bridge.invoke('projectSnapshotList', { projectId: project.id });
    const limits = result.limits;
    snapshotsDialogSignal.value = {
      ...snapshotsDialogSignal.value,
      open: true,
      projectId: project.id,
      context: `${result.project.name} · ${result.project.path}`,
      limits: `工程暂定上限为项目 ${limits.totalBytes / 1024 ** 3} GiB、单文件 ${limits.fileBytes / 1024 ** 3} GiB、${limits.files} 个条目，另预留 ${limits.reserveBytes / 1048576} MiB 磁盘余量；超限会停止发送，避免生成残缺快照。在 Git 项目中，.gitignore 忽略项与大于 2 MiB 的未跟踪文件默认跳过，并在恢复时原样保留（即将被覆盖或移除的文件都会先存入恢复前安全恢复点）。内容相同的文件只保存一次，未变化文件复用已有备份。链接仅保留链接本身，外部目标内容不包含。恢复点保存在 ${result.backupRoot}，需单独保全该目录。`,
      status: result.snapshots.length
        ? '选择一个任务前恢复点，先查看影响。'
        : '当前目录没有可用恢复点。应用数据快照不含项目恢复点；迁移时需单独带回备份目录。下一次发送任务前会自动保存。',
      snapshots: result.snapshots,
      preview: null,
    };
  } catch (error) {
    snapshotsDialogSignal.value = { ...snapshotsDialogSignal.value, status: error.message };
  }
}

// --- Incremental Delta Patching (Isolated to Session / Component Store) ---
/**
 * Apply an on-demand component download/verification progress delta without triggering global rerenders.
 * @param {object} ev
 * @returns {boolean}
 */
export function applyComponentProgressDelta(ev) {
  if (!ev || typeof ev !== 'object' || ev.kind !== 'component.progress') return false;
  const prog = ev.progress && typeof ev.progress === 'object' ? ev.progress : ev;
  const kind = typeof prog.kind === 'string' && prog.kind.trim() ? prog.kind.trim() : '';
  if (!kind) return false;
  const current = componentsStateSignal.value && typeof componentsStateSignal.value === 'object'
    ? componentsStateSignal.value
    : {};
  const prevDownloads = current.activeDownloads && typeof current.activeDownloads === 'object'
    ? current.activeDownloads
    : {};
  const prevEntry = prevDownloads[kind] && typeof prevDownloads[kind] === 'object' ? prevDownloads[kind] : {};
  const phase = typeof prog.phase === 'string' && prog.phase ? prog.phase : (prevEntry.phase ?? 'downloading');
  const nextEntry = {
    ...prevEntry,
    kind,
    phase,
    receivedBytes: Number.isFinite(Number(prog.receivedBytes)) ? Number(prog.receivedBytes) : (prevEntry.receivedBytes ?? 0),
    totalBytes: Number.isFinite(Number(prog.totalBytes)) ? Number(prog.totalBytes) : (prevEntry.totalBytes ?? 0),
    percent: Number.isFinite(Number(prog.percent)) ? Number(prog.percent) : (prevEntry.percent ?? 0),
    ...(prog.error !== undefined ? { error: prog.error } : {}),
    ...(prog.errorCode !== undefined ? { errorCode: prog.errorCode } : {}),
  };
  let nextComponents = current.components;
  if (phase === 'done' || phase === 'installed' || phase === 'completed') {
    nextEntry.percent = 100;
    const prevCompMap = current.components && typeof current.components === 'object' ? current.components : {};
    const prevComp = prevCompMap[kind] && typeof prevCompMap[kind] === 'object' ? prevCompMap[kind] : { kind };
    nextComponents = {
      ...prevCompMap,
      [kind]: {
        ...prevComp,
        kind,
        status: 'installed',
      },
    };
  }
  componentsStateSignal.value = {
    ...current,
    ...(nextComponents ? { components: nextComponents } : {}),
    activeDownloads: {
      ...prevDownloads,
      [kind]: nextEntry,
    },
  };
  return true;
}

/**
 * Unified delta entry point routing `component.progress` exclusively to `componentsStateSignal`
 * and delegating message/turn deltas to `session-store.js`.
 * @param {object} ev
 * @param {object} [options]
 * @returns {boolean}
 */
export function applyStreamDelta(ev, options = {}) {
  if (ev && typeof ev === 'object' && ev.kind === 'component.progress') {
    return applyComponentProgressDelta(ev);
  }
  return applySessionStreamDelta(ev, options);
}

export function applyDelta(delta) {
  if (!delta || typeof delta !== 'object') return;
  if (delta.kind === 'component.progress') {
    applyComponentProgressDelta(delta);
    return;
  }
  if (!state) return;
  applyStreamDelta(delta, {
    getHostState: () => state,
    onMessagesUpdated: () => {
      if (state?.activeThread) hooks.renderMessages?.({ restoring: false });
    },
  });
}

// --- Render Controls & Main State Render ---
export function renderControls() {
  if (!state) return;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  hooks.updateKnowledgeCounters?.();
  hooks.extensionsUI?.update(state, { online, busy });
  hooks.historyUI?.update(state, { online, busy });
  if (state.activeThread) hooks.updateMessageActionStates?.();
  hooks.workflowUI?.update(state, { online, busy });

  // Harness composer action note
  const compaction = state.harness?.compaction;
  const currentCompaction = !compaction?.threadId || compaction.threadId === state.activeThread;
  const compactionNotes = {
    running: '正在压缩当前会话上下文，草稿会保留。',
    completed: '上下文压缩已完成。',
    failed: '上下文压缩出错，请查看错误信息后再试。',
    uncertain: '上下文压缩出错，请检查后再试。',
    interrupted: '上下文压缩已停止，草稿会保留。',
  };
  const lastSteer = state.harness?.steering?.filter(item => item.threadId === state.activeThread).at(-1);
  const steerNote = lastSteer?.status === 'uncertain' && !followups.has(lastSteer.requestId) ? '最近一次追加出错。' : '';
  const note = maintenanceRunning()
    ? compactionNotes.running
    : steerNote
      || (!state.activeTurn && currentCompaction ? compactionNotes[compaction?.status] : '')
      || (state.activeTurn === 'starting' ? '正在启动当前任务，准备好后可追加指令。' : '');
  composerActionHarnessNoteSignal.value = note;

  scheduleFollowups();
  hooks.syncApprovalButtons?.();
  hooks.renderSettingsControls?.();

  clearTimeout(chatPositionTimer);
  if (chatPositionReady && !busy && !composerTransitionSignal.value && !draftTransitionSignal.value) {
    chatPositionTimer = setTimeout(() => void persistChatPosition().catch(() => {}), 150);
  }
}

export function render(next, { reconnect = false } = {}) {
  if (!next) return;
  if (reconnect) resetDeltaSequence();
  if (state && !reconnect && next.sequence < state.sequence) return;
  if (!state || chatDraftKey(state) !== chatDraftKey(next) || (ui.composingNew && newDraftKey(state) !== newDraftKey(next))) {
    if (state) {
      if (ui.composingNew) saveComposingDraft();
      else if (!state.activeThread || (next.threads ?? []).some(t => t.id === state.activeThread)) {
        rememberChat(state, getComposerInputValue());
      }
    }
    setComposerInputValue(ui.drafts.get(ui.composingNew ? newDraftKey(next) : chatDraftKey(next)) ?? '');
  }
  const profileChanged = Boolean(state) && state.profileId !== next.profileId;
  const projectChanged = Boolean(state) && state.currentProject?.id !== next.currentProject?.id;
  if (state?.profileId !== next.profileId || state?.currentProject?.id !== next.currentProject?.id) {
    ui.pendingModel = undefined;
    ui.pendingPermission = undefined;
    ui.reasoningPending = undefined;
    if (ui.composingNew && !ui.analysisDraft) {
      const presets = newDraftPresets.get(newDraftKey(next));
      ui.pendingModel = presets?.model;
      ui.pendingPermission = presets?.permission;
      ui.reasoningPending = presets?.reasoning;
    }
  }
  if (state?.activeThread && (state.activeThread !== next.activeThread || state.profileId !== next.profileId)) {
    captureChatPosition();
  }
  const chatChanged = state?.activeThread !== next.activeThread || state?.profileId !== next.profileId;

  batch(() => {
    state = next;
    hostStateSignal.value = next;
    syncSessionFromHostState(next, { reconnect });
    syncComposerFromHostState(next);
    syncWorkspaceFromHostState(next);
    syncSettingsFromHostState(next);
    selectAttachmentDraft();
    reconcileAcceptedDrafts();
    if (!state.lastError) errorInstance = null;
  });

  // First state arrived: remove booting class synchronously before paint.
  document.documentElement.removeAttribute('data-booting');
  hooks.quickConnectUI?.update(state);
  hooks.fitComposerInput?.();

  if (ui.page === 'settings' && ui.settingsProfile !== state.profileId) hooks.loadSettingsFields?.();
  hooks.settingsRelayField?.update(state.harness?.relayCatalog);
  composerRelayModels.update(state.harness?.relayCatalog);
  if (ui.page === 'settings' && profileChanged) void refreshCacheStats();
  if ((projectChanged || reconnect) && state.currentProject?.id) {
    void maybeAutoLoadProjectResumeSummary(state.currentProject.id, { force: projectChanged });
  }

  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  hooks.extensionsUI?.update(state, { online, busy });
  hooks.workflowUI?.update(state, { online, busy });

  updateDocumentTitle();
  updateNotifications();

  if (state.activeThread) hooks.renderMessages?.({ restoring: chatChanged });
  if (hooks.conversationFindUI?.isOpen()) {
    if (!state.activeThread || ui.composingNew) hooks.conversationFindUI.close();
    else hooks.conversationFindUI.refresh();
  }
  if (chatChanged && !suppressNextChatPositionRestore) restoreChatPosition();
  hooks.syncApprovalButtons?.();
  if (ui.page === 'knowledge') {
    hooks.renderKnowledgeList?.();
    hooks.renderAutoMemory?.();
  }
  hooks.syncKnowledgeProject?.();
  renderControls();

  if (state.lastError) showIssue(state.issue, state.lastError);
  else if (composerNoticeSignal.value.open && !['dir', 'running'].includes(composerNoticeSignal.value.category)) {
    composerNoticeSignal.value = { ...composerNoticeSignal.value, open: false };
    errorBannerSignal.value = { ...errorBannerSignal.value, open: false };
  }
}

// --- Unsaved Changes & Window Globals ---
export function hasUnsavedChanges() {
  if (busySignal.value || controlPendingSignal.value || composerTransitionSignal.value || draftTransitionSignal.value) return true;
  if (hooks.extensionsUI?.pending) return true;
  if (draftWriteStatusSignal.value.error) return true;
  if (draftPersistence?.hasPending()) return true;
  return false;
}

/**
 * Hydrate persisted chat text, attachment lists, presets, and form drafts into in-memory draft stores.
 * @param {Array<object>} recoveredDrafts
 */
export function applyRecoveredDraftEntries(recoveredDrafts) {
  for (const entry of recoveredDrafts ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'chat' && typeof entry.threadId === 'string' && entry.threadId.startsWith('new-proj-')) {
      newDraftPresets.set(`${entry.profileId}/${entry.threadId}`, {
        model: entry.model,
        permission: entry.permission,
        reasoning: entry.reasoningModel ? { model: entry.reasoningModel, effort: entry.effort } : undefined,
      });
    }
    if (entry.kind === 'chat' && typeof entry.profileId === 'string' && typeof entry.threadId === 'string') {
      const chatKey = `${entry.profileId}/${entry.threadId}`;
      if (typeof entry.text === 'string') ui.drafts.set(chatKey, entry.text);
      const recoveredAttachments = sanitizeDraftAttachments(entry.attachments);
      if (recoveredAttachments.length) {
        attachmentDrafts.set(chatKey, recoveredAttachments);
      }
    } else if (entry.kind === 'form') {
      try { ui.formDrafts.set(`${entry.formId}/${entry.scopeId}`, JSON.parse(entry.text)); }
      catch { /* A damaged form payload is ignored; the saved form values remain. */ }
    }
    if (entry.kind === 'form' && entry.formId === 'project-rename') {
      try {
        const payload = JSON.parse(entry.text);
        if (typeof payload?.name === 'string') projectRenameDrafts.set(entry.scopeId, payload.name);
      } catch { /* Damaged rename payload ignored. */ }
    }
  }
  if (state) selectAttachmentDraft({ force: true });
}

// --- App Initialization ---
export async function initApp() {
  if (initialized) return;
  initialized = true;

  // Fallback: remove booting state after 4s if host never delivers initial state.
  setTimeout(() => document.documentElement.removeAttribute('data-booting'), 4000);

  window.independentAgentHasUnsavedChanges = hasUnsavedChanges;
  window.independentAgentFlushDrafts = async () => {
    if (state) {
      if (ui.composingNew) saveComposingDraft();
      else rememberChat(state, getComposerInputValue());
    }
    await draftPersistence?.flush();
    await persistChatPosition();
    return true;
  };
  window.independentAgentOpenSettings = section => {
    if (!state) return;
    if (section === 'shortcuts') { showShortcutHelp(); return; }
    showSettings(section || 'general');
  };

  // Global keyboard shortcuts & focus trap (bound via AbortController so disposeApp cleanly releases all listeners)
  appListenersAbort?.abort();
  appListenersAbort = new AbortController();
  const listenerOpts = { signal: appListenersAbort.signal };

  document.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.target.closest?.('.xterm')) return;
    if (keyCaptureSignal.value) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') finishKeyCapture(null);
      else {
        const combo = comboFromEvent(event);
        if (combo) finishKeyCapture(combo);
      }
      return;
    }
    const MODAL_SELECTOR = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
    const modal = document.querySelector(MODAL_SELECTOR);
    if (modal && modal.id !== 'command-dialog') return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === ',') {
      if (!document.querySelector(MODAL_SELECTOR)) {
        event.preventDefault();
        showSettings();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'f') {
      if (!document.querySelector(MODAL_SELECTOR)) {
        event.preventDefault();
        toggleTopSearch();
      }
      return;
    }
    const keyAction = matchKeymapAction(event, keyBindingsSignal.value);
    if (keyAction === 'find') {
      if (ui.page === 'conversation' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        showConversationFind();
      }
    } else if (keyAction === 'help') {
      if (!document.querySelector('dialog[open]')) {
        event.preventDefault();
        showShortcutHelp();
      }
    } else if (keyAction === 'command') {
      event.preventDefault();
      if (!$('shortcuts-dialog')?.open) showCommands();
    } else if (keyAction === 'nav') {
      event.preventDefault();
      if (!$('command-dialog')?.open) toggleNav();
    } else if (keyAction === 'newThread') {
      event.preventDefault();
      if (!$('command-dialog')?.open && !ui.overlay) void newThread();
    } else if (keyAction === 'back' && !$('command-dialog')?.open && !ui.overlay && canGoBack(navHistorySignal.value)) {
      event.preventDefault();
      void navigateBack();
    } else if (event.key === 'Escape' && ui.overlay) {
      event.preventDefault();
      event.stopPropagation();
      closeOverlay();
    } else if (event.key === 'Escape' && topSearchOpenSignal.value) {
      event.preventDefault();
      event.stopPropagation();
      topSearchOpenSignal.value = false;
      $('titlebar-search-btn')?.focus({ preventScroll: true });
    } else if (
      event.key === 'Escape'
      && !$('command-dialog')?.open
      && ui.page !== 'conversation'
      && (event.target?.id === 'settings-search' || !event.target?.closest?.('input, textarea, select, [contenteditable], .settings-select, .custom-select'))
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.target?.id === 'settings-search' && settingsSearchSignal.value) {
        settingsSearchSignal.value = '';
      } else {
        settingsSearchSignal.value = '';
        go('conversation');
      }
    } else if (event.key === 'Tab' && ui.overlay) {
      const active = $(ui.overlay === 'nav' ? (isSettingsShellPage(ui.page) ? 'settings-sidebar' : 'sidebar') : 'context-panel');
      const focusable = focusableElements(active);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      else if (active && !active.contains(document.activeElement)) { event.preventDefault(); first?.focus(); }
    } else if ($('command-dialog')?.open && event.target.id === 'command-search' && event.key === 'ArrowDown') {
      event.preventDefault();
      $('command-items')?.querySelector('button:not(:disabled)')?.focus();
    }
  }, listenerOpts);

  document.addEventListener('pointerdown', event => {
    if (!keyCaptureSignal.value || ui.page !== 'settings') return;
    if (event.target.closest?.('#keymap-list') || event.target.closest?.('#keymap-reset')) return;
    finishKeyCapture(null);
  }, listenerOpts);

  window.addEventListener('resize', () => {
    if (ui.overlay) closeOverlay();
    else updatePanels();
    hooks.fitComposerInput?.();
  }, listenerOpts);

  window.addEventListener('beforeunload', event => {
    if (!window.independentAgent && hasUnsavedChanges()) event.preventDefault();
  }, listenerOpts);

  go('conversation', { focus: false, history: false });

  try {
    bridge = await resolveBridge({ onOnlineChange: setChannelOnline });
    if (typeof bridge?.getDesktopPrefs === 'function') {
      void bridge.getDesktopPrefs().then(p => {
        if (p?.closeAction === 'quit' || p?.closeAction === 'tray') {
          closeActionSignal.value = p.closeAction;
        }
      }).catch(() => {});
    }
    try {
      for (const item of await bridge.invoke('followupList')) followups.set(item.requestId, { ...item, durable: true });
      followupsVersionSignal.value += 1;
    } catch (error) {
      toast(`无法读取待处理的追加：${error.message}`);
    }

    let recoveredDrafts = [];
    try {
      recoveredDrafts = await bridge.invoke('draftList');
    } catch (error) {
      toast(`恢复草稿失败，原文件已保留：${error.message}`);
    }

    applyRecoveredDraftEntries(recoveredDrafts);

    draftPersistence = createDraftPersistence({
      invoke: (method, params) => bridge.invoke(method, params),
      onStatus: next => {
        draftWriteStatusSignal.value = next;
        if (!next.pending) {
          clearTimeout(draftPendingTimer);
          draftPendingTimer = undefined;
          draftPendingVisibleSignal.value = false;
        } else if (!draftPendingTimer) {
          draftPendingTimer = setTimeout(() => {
            draftPendingTimer = undefined;
            if (draftWriteStatusSignal.value.pending && ui.page === 'conversation' && (getComposerInputValue().trim() || composerAttachmentsSignal.value.length > 0)) {
              draftPendingVisibleSignal.value = true;
            }
          }, 700);
        }
      },
    });

    hooks.appearanceUI = mountAppearance({
      onChange: ({ theme, themeMode }) => {
        const nativeArg = themeMode || theme;
        if (nativeArg) void bridge?.setTheme?.(nativeArg).catch(() => {});
        bumpAppearanceVersion();
      },
    });
    const initialNativeTheme = hooks.appearanceUI?.themeMode || hooks.appearanceUI?.theme;
    if (initialNativeTheme) void bridge?.setTheme?.(initialNativeTheme).catch(() => {});

    hooks.extensionsUI = mountExtensions({
      element: $('extensions-page'),
      invoke: (method, params) => bridge.invoke(method, params),
      chooseSource: bridge.chooseExtensionSource ? () => bridge.chooseExtensionSource() : undefined,
      onState: render,
      onConfigure: () => showSettings('connection'),
      onAnalyze: preparePluginAnalysis,
      listAnalysisDrafts: listPluginAnalysisDrafts,
      toast,
      draftPersistence,
      formDrafts: ui.formDrafts,
      frozenIcons: { getFrozenIconSpec, renderFrozenIconSvgString },
    });

    let catalogSig = '';
    hooks.workflowUI = {
      update(next, options = {}) {
        const currentSig = JSON.stringify([next?.profiles?.length, next?.threads, next?.projects, next?.localConversations?.revision]);
        if (currentSig !== catalogSig && (options.online ?? channelOnlineSignal.value)) {
          catalogSig = currentSig;
          void refreshConversationCatalog();
        }
      },
      pageChanged() {},
      captureReading() {},
      refresh: () => refreshConversationCatalog(),
      async openById(profileId, threadId) {
        const row = catalogRowsSignal.value.find(item => item.profileId === profileId && item.threadId === threadId)
          ?? { profileId, threadId, archived: false };
        await openLocalConversation(row);
      },
      archivedRows: () => catalogRowsSignal.value.filter(row => row.archived),
      unarchiveRow: async row => {
        try {
          await bridge.invoke('conversationUpdate', { profileId: row.profileId, threadId: row.threadId, archived: false });
          toast('已取消归档。');
          await refreshConversationCatalog();
        } catch (error) {
          toast(`操作未完成：${error.message}`);
        }
      },
    };

    const initial = await bridge.invoke('state');
    const scopedDraft = newDraftIdentity(initial, false);
    const legacyKey = `${scopedDraft.profileId}/new`;
    const targetDraftKey = newDraftKey(initial, false);
    const legacy = ui.drafts.get(legacyKey);
    const legacyAttachments = attachmentDrafts.get(legacyKey);
    if ((legacy || legacyAttachments?.length) && scopedDraft.threadId !== 'new' && !ui.drafts.has(targetDraftKey) && !attachmentDrafts.has(targetDraftKey)) {
      if (legacy) ui.drafts.set(targetDraftKey, legacy);
      if (legacyAttachments?.length) attachmentDrafts.set(targetDraftKey, legacyAttachments);
      try {
        draftPersistence.set(scopedDraft, {
          ...scopedDraft,
          text: legacy ?? '',
          ...(legacyAttachments?.length ? { attachments: legacyAttachments } : {}),
        });
        await draftPersistence.flush();
        draftPersistence.set({ ...scopedDraft, threadId: 'new' }, null);
        await draftPersistence.flush();
      } catch {
        toast('新会话草稿已保留，稍后可重试保存。');
      }
    }

    unsubscribeBridge = bridge.subscribe(render, { onDelta: applyDelta });
    if (typeof bridge.subscribeDelta === 'function') {
      unsubscribeDeltaBridge = bridge.subscribeDelta(applyDelta);
    }
    const restoredDraft = initial.chatPosition?.threadId === null;
    ui.composingNew = restoredDraft;
    render(initial);
    selectAttachmentDraft({ force: true });
    navHistorySignal.value = createNavHistory({
      page: 'conversation',
      composingNew: restoredDraft || !initial.activeThread,
      threadId: restoredDraft ? null : initial.activeThread ?? null,
      profileId: initial.profileId ?? null,
    });
    if (restoredDraft) {
      const recovered = newDraftPresets.get(newDraftKey());
      ui.pendingModel = recovered?.model ?? (initial.chatPosition.model || undefined);
      ui.pendingPermission = recovered?.permission ?? (initial.chatPosition.permission || undefined);
      ui.reasoningPending = recovered?.reasoning ?? initial.chatPosition.reasoning;
    }
    chatPositionReady = true;
    renderControls();
    void refreshConversationCatalog();
    void refreshGitMeta();
    void refreshSnapshotsSummary();
    if (initial.currentProject?.id) {
      void maybeAutoLoadProjectResumeSummary(initial.currentProject.id, { force: true });
    }
    // Silent auto-connect when profile & key (or local endpoint) are ready and user didn't pause chat.
    if (
      initial.settings && (initial.hasKey || isLocalConnection(initial)) && initial.phase === 'disconnected'
      && !initial.chatPaused && !initial.lastError
      && autoConnectAttemptedProfile !== initial.profileId
    ) {
      autoConnectAttemptedProfile = initial.profileId;
      void action('connect', {}, {
        onError: msg => showComposerNotice({ category: mapIssueCategory(state?.issue, msg), text: msg }),
      });
    }
    if (restoredDraft || initial.activeThread) {
      $('message-input')?.focus({ preventScroll: true });
      if (initial.activeThread) restoreChatPosition();
    }
  } catch (error) {
    errorBannerSignal.value = {
      open: true,
      title: '出现错误',
      text: error.message,
      hint: '',
      hasDetails: false,
      detailText: '',
    };
  }
}

export function disposeApp() {
  appListenersAbort?.abort();
  appListenersAbort = null;
  clearTimeout(toastTimer); toastTimer = undefined;
  clearTimeout(draftPendingTimer); draftPendingTimer = undefined;
  clearTimeout(chatPositionTimer); chatPositionTimer = undefined;
  void bridge?.unregisterHtmlPreview?.({}).catch?.(() => {});
  void bridge?.setWebPreviewOrigins?.([]).catch?.(() => {});
  hooks.appearanceUI?.dispose?.();
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  unsubscribeDeltaBridge?.();
  unsubscribeDeltaBridge = null;
  initialized = false;
}
