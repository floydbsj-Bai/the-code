/**
 * Conversation workspace view integrating the virtualized MessageList,
 * zero-maintenance ProjectResumeHeader, and FriendlyErrorBar while preserving
 * all existing DOM test anchors, question tray, quick-connect, and find flows.
 * @module ui-src/pages/ConversationPage
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { mountQuickConnect } from '../lib/legacy-modules/quick-connect.js';
import { mountConversationFind } from '../lib/legacy-modules/conversation-find.js';
import { messageKey, splitDiffFiles } from '../lib/legacy-modules/messages.js';
import { submitSettingsSave } from '../lib/legacy-modules/workflow.js';
import { useModalFocus } from '../lib/modal-focus.js';
import { Icon } from '../components/Icons.jsx';
import { Composer } from '../components/Composer.jsx';
import { MessageList } from '../components/MessageList.jsx';
import { FriendlyErrorBar } from '../components/FriendlyErrorBar.jsx';
import { ProjectResumeHeader } from '../components/ProjectResumeHeader.jsx';
import { OnboardingGuide } from '../components/OnboardingGuide.jsx';
import { shouldRequireRelaySwitchConfirmation } from '../lib/quota-summary.js';
import { mountQuestionTray } from '../lib/question-tray.js';
import {
  action,
  activeEngineKind,
  activeItemsSignal,
  activeTurnSignal,
  busySignal,
  channelOnlineSignal,
  componentsStateSignal,
  composingNewSignal,
  connectionStateOf,
  dismissProjectResumeSummary,
  dismissRecoveryNotice,
  displayProjectPath,
  getBridge,
  getComposerInputValue,
  getState,
  hooks,
  hostStateSignal,
  loadProjectResumeSummary,
  monitorOpenSignal,
  monitorPinnedSignal,
  newThread,
  openLocalFileTarget,
  openProjectSnapshots,
  openRightPaneTab,
  pageSignal,
  projectFocusSignal,
  projectNameOf,
  projectResumeSummarySignal,
  providersSummarySignal,
  quickSaveMessageMemory,
  recoveryNoticeSignal,
  rememberChat,
  render,
  retryRecoveryTurn,
  setComposerInputValue,
  showChatActivitySignal,
  showSettings,
  toast,
  toggleMonitorCard,
  ui,
} from '../store/app-store.js';

const COMPONENT_PHASE_LABELS = Object.freeze({
  queued: '准备下载',
  starting: '准备下载',
  downloading: '正在下载',
  verifying: '正在校验 SHA-256',
  extracting: '正在解压',
  activating: '正在生效',
  done: '已安装并生效',
  installed: '已安装并生效',
  completed: '已安装并生效',
  cancelled: '已取消下载',
  error: '安装失败',
  failed: '安装失败',
});

function formatByteSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Derive concise running action text for the active turn.
 * @param {object | null | undefined} cur
 * @returns {string}
 */
function runningActionLabel(cur) {
  if (!cur?.activeTurn) return '';
  const activities = (cur.items ?? []).filter(
    item => item.role === 'activity' && item.turnId === cur.activeTurn && item.status === 'inProgress',
  );
  const last = activities.at(-1);
  if (!last) return '';
  if (last.type === 'commandExecution') return '正在执行命令…';
  if (last.type === 'fileChange') return last.changes?.length ? `正在修改 ${last.changes.length} 个文件…` : '正在修改文件…';
  if (last.type === 'turnPlan') return '正在整理任务计划…';
  if (last.type === 'reasoning') return '正在思考…';
  return '';
}

/**
 * Aggregate the most recent completed turn's file edits and command stats.
 * @param {object | null | undefined} cur
 * @returns {object | null}
 */
function latestTurnSummary(cur) {
  if (!cur || cur.activeTurn || cur.approvals?.length || !cur.items?.length) return null;
  const turnId = [...cur.items].reverse().find(item => item.turnId)?.turnId;
  if (!turnId) return null;
  const turnItems = cur.items.filter(item => item.turnId === turnId);
  if (!turnItems.some(item => item.role === 'activity')) return null;

  const fileChanges = new Map();
  let commands = 0;
  let failedCommands = 0;
  let turnDiffOutput = '';
  let interrupted = false;
  for (const item of turnItems) {
    if (item.type === 'fileChange') {
      for (const change of item.changes ?? []) {
        if (!change?.path) continue;
        const norm = String(change.path).replace(/\\/g, '/').toLowerCase();
        fileChanges.set(norm, change);
      }
    }
    if (item.type === 'commandExecution') {
      commands += 1;
      if (item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0)) failedCommands += 1;
    }
    if (item.type === 'turnDiff' && typeof item.output === 'string' && item.output.trim()) turnDiffOutput = item.output;
    if (['interrupted', 'stopped', 'cancelled'].includes(item.status)) interrupted = true;
  }

  const hasDiff = Boolean(turnDiffOutput);
  let files = [];
  if (hasDiff) {
    const parsed = splitDiffFiles(turnDiffOutput);
    const byRel = new Map(
      [...fileChanges.values()].map(c => [String(c.path).replace(/\\/g, '/').replace(/^.*\//, '').toLowerCase(), c]),
    );
    files = parsed.map(file => {
      const exact = fileChanges.get(file.path.replace(/\\/g, '/').toLowerCase())
        ?? byRel.get(file.path.replace(/\\/g, '/').replace(/^.*\//, '').toLowerCase());
      return exact ? { ...file, path: exact.path, kind: exact.kind ?? file.kind } : file;
    });
  } else {
    files = [...fileChanges.values()];
  }
  if (!files.length && !commands) return null;
  const canRestore = Boolean(cur.currentProject?.id || cur.projects?.some(p => p.path === cur.settings?.workspacePath));
  return { turnId, files, commands, failedCommands, hasDiff, interrupted, canRestore };
}

/**
 * Derive visible message items and render metadata from a host state snapshot.
 * @param {object | null | undefined} cur
 * @param {object} opts
 * @param {boolean} opts.showActivity
 * @param {boolean} opts.online
 * @param {boolean} opts.busy
 * @param {object | null} opts.trayInstance
 * @returns {object}
 */
function buildMessageRenderPayload(cur, { showActivity, online, busy, trayInstance }) {
  if (!cur) {
    return {
      items: [],
      renderKey: `none/none/${showActivity}`,
      activeTurnId: null,
      streamingItemId: null,
      approvals: [],
      hasQuestion: false,
      phase: 'disconnected',
      basePath: '',
      busy,
      channelOnline: online,
      runningLabel: '',
      summary: null,
      showActivity,
    };
  }
  const approvalKeys = new Set(
    (cur.approvals ?? []).map(approval => messageKey({ id: approval.itemId, turnId: approval.turnId })),
  );
  const transcript = trayInstance?.transcript(cur) ?? cur.items ?? [];
  const items = showActivity
    ? transcript
    : transcript.filter(
        item => item.role !== 'activity' || item.type === 'dirSwitch' || approvalKeys.has(messageKey(item)),
      );
  const activeTurnId = online ? (cur.activeTurn ?? null) : null;
  let streamingItemId = null;
  if (activeTurnId) {
    const activeItem = [...items].reverse().find(
      item => item.turnId === activeTurnId && (item.status === 'inProgress' || item.role === 'assistant'),
    );
    if (activeItem) streamingItemId = messageKey(activeItem);
  }
  return {
    items,
    renderKey: `${cur.profileId}/${cur.activeThread}/${showActivity}`,
    activeTurnId,
    streamingItemId,
    approvals: cur.approvals ?? [],
    hasQuestion: Boolean(cur.userQuestions?.length),
    phase: online ? cur.phase : 'disconnected',
    basePath: cur.settings?.workspacePath ?? '',
    busy,
    channelOnline: online,
    runningLabel: runningActionLabel(cur),
    summary: latestTurnSummary(cur),
    showActivity,
  };
}

/**
 * Merge live streaming session signals (`activeItemsSignal`, `activeTurnSignal`)
 * over the latest host state snapshot so streaming deltas update UI immediately.
 * @param {object | null | undefined} hostState
 * @param {Array<object> | undefined} activeItems
 * @param {string | null | undefined} activeTurn
 * @returns {object | null}
 */
function mergeLiveSessionState(hostState, activeItems, activeTurn) {
  if (!hostState) return null;
  const items = Array.isArray(activeItems) ? activeItems : (hostState.items ?? []);
  const turn = activeTurn !== undefined ? activeTurn : (hostState.activeTurn ?? null);
  if (items === hostState.items && turn === hostState.activeTurn) return hostState;
  return { ...hostState, items, activeTurn: turn };
}

/**
 * Resolve the effective recovery notice without letting a stale `state.recoveryNotice`
 * resurrect an explicitly dismissed `recoveryNoticeSignal.value === null`.
 * @param {unknown} signalNotice
 * @param {unknown} hostNotice
 * @param {string | null | undefined} activeThread
 * @returns {any}
 */
export function resolveActiveRecoveryNotice(signalNotice, hostNotice, activeThread) {
  const rawNotice = signalNotice !== undefined ? signalNotice : (hostNotice ?? null);
  if (
    rawNotice
    && typeof rawNotice === 'object'
    && rawNotice.threadId
    && activeThread
    && rawNotice.threadId !== activeThread
  ) {
    return null;
  }
  return rawNotice;
}

export function ConversationPage() {
  void projectFocusSignal.value;
  void providersSummarySignal.value;

  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState(null);
  const [dismissedResumeKey, setDismissedResumeKey] = useState(null);
  const [retryingRecovery, setRetryingRecovery] = useState(false);
  const [rollingBackRecovery, setRollingBackRecovery] = useState(false);
  const [dismissedMissingEngineBanner, setDismissedMissingEngineBanner] = useState(false);
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [downloadPending, setDownloadPending] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [downloadErrorCode, setDownloadErrorCode] = useState('');
  const [checksumsPath, setChecksumsPath] = useState('');
  const [circuitConfirmOpen, setCircuitConfirmOpen] = useState(false);
  const [circuitSwitching, setCircuitSwitching] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try { return sessionStorage.getItem('thecode.onboardingDismissed') === '1'; } catch { return false; }
  });

  const scrollRef = useRef(null);
  const messagesRef = useRef(null);
  const messageListRef = useRef(null);
  const dismissedResumeProjectIdRef = useRef(null);
  const quickConnectRef = useRef(null);
  const findRef = useRef(null);
  const trayElement = useRef(null);
  const tray = useRef(null);
  const downloadModalRef = useRef(null);

  const state = hostStateSignal.value;
  const activeTurn = activeTurnSignal.value;
  const activeItems = activeItemsSignal.value;
  const liveState = mergeLiveSessionState(state, activeItems, activeTurn);
  const componentsState = componentsStateSignal.value;

  const closeDownloadModal = () => setDownloadModalOpen(false);
  useModalFocus(downloadModalRef, downloadModalOpen, {
    initialSelector: '#component-download-cancel, #component-pick-checksums, #component-retry-download, .component-download-card button',
    deps: [downloadModalOpen],
  });

  useEffect(() => {
    if (!downloadModalOpen) return undefined;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeDownloadModal();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [downloadModalOpen]);

  const page = pageSignal.value;
  const composingNew = composingNewSignal.value;
  const showChatActivity = showChatActivitySignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;

  // Authoritative V3 signals: never fall back via `??` when the signal is explicitly `null`.
  const recoveryNotice = resolveActiveRecoveryNotice(
    recoveryNoticeSignal.value,
    state?.recoveryNotice,
    state?.activeThread,
  );
  const rawResumeState = projectResumeSummarySignal.value;
  const projectResumeSummary = rawResumeState !== undefined
    ? (rawResumeState && typeof rawResumeState === 'object' && 'summary' in rawResumeState
        ? (rawResumeState.dismissed ? null : rawResumeState.summary)
        : rawResumeState)
    : (state?.projectResumeSummary ?? null);

  const currentProjectId = state?.currentProject?.id ?? null;

  useEffect(() => {
    if (!recoveryNotice) setDismissedNoticeKey(null);
  }, [recoveryNotice]);

  useEffect(() => {
    if (dismissedResumeProjectIdRef.current && dismissedResumeProjectIdRef.current !== currentProjectId) {
      dismissedResumeProjectIdRef.current = null;
    }
    if (page !== 'conversation' || !online || !currentProjectId) return;
    if (dismissedResumeProjectIdRef.current === currentProjectId) return;
    const curResume = projectResumeSummarySignal.value;
    if (
      curResume
      && curResume.projectId === currentProjectId
      && (curResume.dismissed === true || curResume.loading || curResume.summary)
    ) {
      return;
    }
    void loadProjectResumeSummary(currentProjectId);
  }, [page, online, currentProjectId]);

  useLayoutEffect(() => {
    tray.current = mountQuestionTray(trayElement.current, {
      getState,
      report: toast,
      invoke: (method, params) => getBridge().invoke(method, params),
      accept: next => {
        render(next);
        // The state push can precede the invoke result containing our receipt.
        hooks.renderMessages?.();
      },
    });
    return () => { tray.current?.dispose(); tray.current = null; };
  }, []);

  useLayoutEffect(() => {
    tray.current?.update(liveState, { online, visible: page === 'conversation' && !composingNew });
  }, [liveState, online, page, composingNew]);

  const updateJumpLatest = () => {
    const scroll = scrollRef.current;
    const cur = getState();
    if (!scroll || !cur?.activeThread) {
      setShowJumpLatest(false);
      return;
    }
    setShowJumpLatest(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight >= 110);
  };

  useEffect(() => {
    hooks.quickConnectUI = mountQuickConnect({
      element: quickConnectRef.current,
      getState,
      openSettings: () => showSettings('connection'),
      fetchModels: params => getBridge().invoke('relayModels', params),
      saveAndConnect: async configureParams => {
        let failure = '';
        const invoke = (method, params) => action(method, params, { onError: message => { failure = message; } });
        const outcome = await submitSettingsSave({
          action: invoke,
          configureParams,
          currentProject: getState()?.currentProject,
          shouldRepoint: false,
          hasOtherChanges: true,
        });
        if (!outcome.ok) return { saved: false, connected: false, error: failure || '请检查连接信息后重试。' };
        hooks.loadSettingsFields?.();
        const connected = await invoke('connect', {});
        return {
          saved: true,
          connected: connected?.phase === 'ready',
          error: failure || getState()?.lastError || '请稍后重试连接。',
        };
      },
    });

    hooks.conversationFindUI = mountConversationFind({
      element: findRef.current,
      getContainer: () => messagesRef.current,
      getScrollContainer: () => scrollRef.current,
    });

    hooks.renderMessages = ({ restoring = false } = {}) => {
      const cur = mergeLiveSessionState(getState(), activeItemsSignal.value, activeTurnSignal.value);
      if (!cur || !messageListRef.current) return;
      const payload = buildMessageRenderPayload(cur, {
        showActivity: showChatActivitySignal.value,
        online: channelOnlineSignal.value,
        busy: busySignal.value,
        trayInstance: tray.current,
      });
      messageListRef.current.renderNow({ ...payload, restoring });
      requestAnimationFrame(updateJumpLatest);
    };

    hooks.scrollToMessageKey = (targetKey, opts) => (
      messageListRef.current?.scrollToItemKey(targetKey, opts) ?? false
    );

    hooks.updateMessageActionStates = () => {};

    hooks.syncApprovalButtons = () => {
      messageListRef.current?.syncApprovalButtons(channelOnlineSignal.value, busySignal.value);
    };

    return () => {
      hooks.scrollToMessageKey = null;
    };
  }, []);

  const handleSaveMemory = key => {
    const cur = mergeLiveSessionState(getState(), activeItemsSignal.value, activeTurnSignal.value);
    const item = cur?.items?.find(entry => messageKey(entry) === key);
    if (item) void quickSaveMessageMemory(item);
  };

  const handleOpenExternal = url => getBridge()?.openExternal?.(url);
  const handleOpenLocalFile = target => openLocalFileTarget(target);
  const handleOpenDiffReview = diffPath => openRightPaneTab('diff', diffPath ? { diffPath } : undefined);
  const handleApprove = (token, decision) => { void action('approve', { token, decision }); };

  const handleQuestionFollowup = item => {
    const cur = mergeLiveSessionState(getState(), activeItemsSignal.value, activeTurnSignal.value);
    if (!cur || ui.composingNew || !tray.current?.transcript(cur).includes(item)) return;
    const draft = getComposerInputValue();
    const prompt = '关于刚才的回答「' + item.text + '」，我想补充';
    if (!draft.includes(prompt)) {
      setComposerInputValue(draft ? draft + '\n\n' + prompt : prompt);
      rememberChat(cur, getComposerInputValue());
      hooks.fitComposerInput?.();
    }
    document.getElementById('message-input')?.focus();
  };

  const handleViewChanges = turnId => {
    const cur = mergeLiveSessionState(getState(), activeItemsSignal.value, activeTurnSignal.value);
    const container = messagesRef.current;
    if (!cur || !container) return;
    const diffItem = cur.items?.find(item => item.type === 'turnDiff' && item.turnId === turnId);
    if (diffItem && messageListRef.current?.scrollToItemKey(messageKey(diffItem), { openDetails: true })) {
      return;
    }
    const articles = [...container.querySelectorAll('article.message')];
    const target = articles.reverse().find(el =>
      el.classList.contains('execution-message')
      && !el.classList.contains('turn-summary')
      && !el.classList.contains('approval-standalone'),
    );
    const details = target?.querySelector('details');
    if (details) details.open = true;
    target?.scrollIntoView({ block: 'start' });
  };

  const handleRestore = () => { void openProjectSnapshots(); };

  const conn = liveState ? connectionStateOf(liveState) : null;
  const threadEmpty = Boolean(liveState?.activeThread) && !(liveState?.items?.length) && !liveState?.activeTurn;
  const showWelcome = !liveState || composingNew || !liveState.activeThread || threadEmpty;
  const canStart = conn ? ['ready', 'saved', 'paused', 'connecting'].includes(conn.key) : false;
  const quickSetup = Boolean(quickConnectRef.current?.querySelector('.quick-connect:not([hidden])'));
  const focusName = projectNameOf(displayProjectPath());

  const welcomeTitle = !liveState
    ? '从你的第一个连接开始'
    : canStart
      ? (focusName ? `在 ${focusName} 中，开始新的会话` : '开始新的会话')
      : quickSetup
        ? '从你的第一个连接开始'
        : '先完成连接，就能开始工作';
  const welcomeCopy = !liveState ? '填写中转地址、模型和密钥，即可开始任务。' : conn.detail;
  const welcomeSetupLabel = !liveState ? '去填写连接设置' : conn.actionLabel;
  const hasActivity = Boolean(liveState?.items?.some(item => item.role === 'activity'));

  const handleWelcomeSetup = () => {
    if (liveState?.phase === 'ready') { void newThread(); return; }
    if (conn?.action === 'connect') { void action('connect', {}); return; }
    showSettings('connection');
  };

  const toggleActivity = () => {
    showChatActivitySignal.value = !showChatActivitySignal.value;
    hooks.renderMessages?.();
  };

  const messagePayload = buildMessageRenderPayload(liveState, {
    showActivity: showChatActivity,
    online,
    busy,
    trayInstance: tray.current,
  });

  // Normalize recovery notice for FriendlyErrorBar.
  const recoveryMessage = typeof recoveryNotice === 'string'
    ? recoveryNotice
    : (recoveryNotice?.open === false ? '' : (recoveryNotice?.message ?? recoveryNotice?.text ?? ''));
  const recoveryKey = recoveryNotice && typeof recoveryNotice === 'object'
    ? String(recoveryNotice.id ?? recoveryNotice.seq ?? recoveryNotice.reconciledAt ?? recoveryNotice.code ?? recoveryMessage)
    : recoveryMessage;
  const showFriendlyError = Boolean(
    recoveryMessage && (!dismissedNoticeKey || dismissedNoticeKey !== recoveryKey),
  );
  const recoveryCanRetry = !(recoveryNotice && typeof recoveryNotice === 'object' && recoveryNotice.canRetry === false);
  const recoveryHasSnapshot = Boolean(
    recoveryNotice && typeof recoveryNotice === 'object'
    && (recoveryNotice.canRollback || recoveryNotice.hasSnapshot || recoveryNotice.snapshotId),
  );
  const recoveryTone = (recoveryNotice && typeof recoveryNotice === 'object' && recoveryNotice.tone) || 'error';

  const handleRecoveryRetry = async () => {
    if (retryingRecovery) return;
    const notice = recoveryNotice && typeof recoveryNotice === 'object' ? recoveryNotice : null;
    const targetThread = notice?.threadId ?? liveState?.activeThread ?? null;
    const promptDraft = typeof (notice?.lastPromptPreview ?? notice?.lastPrompt) === 'string'
      ? (notice?.lastPromptPreview ?? notice?.lastPrompt)
      : '';

    // When direct retry is disallowed (attachments, truncated prompt, or explicit draft fallback),
    // restore the prompt draft into the composer for user confirmation without dismissing the bar.
    const shouldFallbackToDraft = Boolean(
      notice
      && (
        notice.canDirectRetry === false
        || notice.draftFallback
        || notice.hasAttachments
        || notice.promptTruncated
      ),
    );
    if (shouldFallbackToDraft) {
      if (promptDraft && !getComposerInputValue().trim()) {
        setComposerInputValue(promptDraft);
        const cur = getState();
        if (cur) rememberChat(cur, promptDraft);
        hooks.fitComposerInput?.();
      }
      document.getElementById('message-input')?.focus();
      return;
    }

    setRetryingRecovery(true);
    try {
      if (liveState && liveState.phase !== 'ready') {
        const connected = await action('connect', {});
        if (connected?.phase !== 'ready') return;
      }
      // Never pass the truncated 2000-char preview as `text`; let the backend resend the full
      // original prompt or return `{ fallbackToDraft: true }` if attachments/truncation apply.
      const outcome = await retryRecoveryTurn({ threadId: targetThread });
      const succeeded = Boolean(
        outcome
        && outcome.fallbackToDraft !== true
        && outcome.ok !== false
        && !outcome.error
        && !['failed', 'rejected', 'error'].includes(outcome.status)
        && (outcome.threadId || outcome.turnId || outcome.activeThread),
      );
      const afterState = getState();
      const sameThread = !targetThread || afterState?.activeThread === targetThread;
      if (succeeded && sameThread && !ui.composingNew) {
        setDismissedNoticeKey(recoveryKey);
      }
    } catch {
      // Preserve recovery notice on failure so the user does not lose context.
    } finally {
      setRetryingRecovery(false);
    }
  };

  const handleRecoveryRollback = async () => {
    if (rollingBackRecovery) return;
    setRollingBackRecovery(true);
    try {
      await openProjectSnapshots();
    } finally {
      setRollingBackRecovery(false);
    }
  };

  const handleRecoveryDismiss = () => {
    setDismissedNoticeKey(recoveryKey);
    void dismissRecoveryNotice(recoveryNotice?.threadId ?? liveState?.activeThread ?? null);
  };

  // Normalize project continuation context for ProjectResumeHeader.
  const resumeCommitKey = typeof projectResumeSummary?.latestCommit === 'object'
    ? (projectResumeSummary?.latestCommit?.hash ?? projectResumeSummary?.latestCommit?.subject ?? '')
    : (projectResumeSummary?.latestCommit ?? projectResumeSummary?.commitSummary ?? '');
  const resumeScopeKey = `${displayProjectPath() ?? ''}|${projectResumeSummary?.branch ?? ''}|${resumeCommitKey}`;
  const resumeDismissed = Boolean(dismissedResumeKey && dismissedResumeKey === resumeScopeKey);
  const handleResumeDismiss = () => {
    setDismissedResumeKey(resumeScopeKey);
    dismissedResumeProjectIdRef.current = currentProjectId;
    dismissProjectResumeSummary();
  };

  const messagesHidden = composingNew || !liveState?.activeThread || showWelcome;

  // Non-blocking on-demand Codex engine bootstrap banner & live progress modal state.
  const currentEngineKind = activeEngineKind(liveState);
  const compItemsMap = componentsState?.components ?? componentsState?.items ?? null;
  const codexCompInfo = compItemsMap?.['codex-engine'] ?? null;
  const codexProgress = componentsState?.activeDownloads?.['codex-engine'] ?? null;
  const codexInstalled = codexCompInfo?.status === 'installed'
    || codexProgress?.phase === 'done'
    || codexProgress?.phase === 'installed'
    || codexProgress?.phase === 'completed';
  const engineReportedMissing = liveState?.engine?.available === false
    || liveState?.engine?.engineAvailable === false
    || liveState?.engineAvailable === false;
  const showMissingEngineBanner = Boolean(
    liveState
    && currentEngineKind === 'codex'
    && liveState.engine
    && engineReportedMissing
    && !codexInstalled
    && !dismissedMissingEngineBanner,
  );

  const startCodexDownload = async ({ checksumsFile = checksumsPath } = {}) => {
    setDownloadModalOpen(true);
    setDownloadError('');
    setDownloadErrorCode('');
    const bridge = getBridge();
    if (typeof bridge?.invoke !== 'function') {
      setDownloadError('当前预览环境不支持本地组件下载。');
      return;
    }
    setDownloadPending(true);
    try {
      const payload = {
        kind: 'codex-engine',
        ...(checksumsFile ? { checksumsFile } : {}),
      };
      const res = await bridge.invoke('componentInstall', payload);
      if (res?.ok === false) {
        const errCode = res.errorCode || res.code || '';
        setDownloadErrorCode(errCode);
        setDownloadError(res.error || res.message || '组件安装失败。');
        return;
      }
      try {
        const statusSnap = await bridge.invoke('componentsStatus', {});
        if (statusSnap && typeof statusSnap === 'object') {
          const prev = componentsStateSignal.value && typeof componentsStateSignal.value === 'object'
            ? componentsStateSignal.value
            : {};
          componentsStateSignal.value = { ...prev, ...statusSnap };
        }
      } catch { /* best-effort status refresh */ }
      toast('Codex 引擎已安装并生效。');
    } catch (error) {
      const message = error?.message || '组件下载失败，请稍后重试。';
      const code = error?.code || error?.errorCode
        || (message.includes('COMPONENT_CHECKSUM_REQUIRED') ? 'COMPONENT_CHECKSUM_REQUIRED' : '');
      setDownloadErrorCode(code);
      setDownloadError(message);
    } finally {
      setDownloadPending(false);
    }
  };

  const handleCancelCodexDownload = async () => {
    const bridge = getBridge();
    if (typeof bridge?.invoke !== 'function') return;
    try {
      await bridge.invoke('componentCancel', { kind: 'codex-engine' });
      setDownloadPending(false);
    } catch (error) {
      toast(error?.message || '取消下载失败');
    }
  };

  const handlePickCodexChecksums = async () => {
    const bridge = getBridge();
    if (typeof bridge?.chooseChecksumsFile !== 'function') {
      toast('当前环境不支持选择本地校验清单文件。');
      return;
    }
    try {
      const chosen = await bridge.chooseChecksumsFile();
      if (!chosen) return;
      setChecksumsPath(chosen);
      await startCodexDownload({ checksumsFile: chosen });
    } catch (error) {
      toast(error?.message || '选择校验清单失败');
    }
  };

  const activeProgressPhase = codexProgress?.phase || (downloadPending ? 'downloading' : (codexInstalled ? 'installed' : ''));
  const activeProgressPercent = Math.max(
    0,
    Math.min(100, Math.round(Number(codexProgress?.percent) || (codexInstalled ? 100 : 0))),
  );
  const isActivelyDownloading = downloadPending || ['queued', 'starting', 'downloading', 'verifying', 'extracting', 'activating'].includes(activeProgressPhase);
  const effectiveDownloadError = downloadError || codexProgress?.error || '';
  const effectiveDownloadErrorCode = downloadErrorCode || codexProgress?.errorCode || '';
  const needsChecksumFile = effectiveDownloadErrorCode === 'COMPONENT_CHECKSUM_REQUIRED'
    || effectiveDownloadError.includes('COMPONENT_CHECKSUM_REQUIRED');

  return (
    <section
      id="conversation-view"
      class="workspace-view"
      aria-label="当前会话"
      hidden={page !== 'conversation'}
      onClick={() => {
        if (monitorOpenSignal.value && !monitorPinnedSignal.value) toggleMonitorCard(false);
      }}
    >
      <div id="conversation-live" class="workspace-view">
        <div ref={findRef} id="conversation-find" hidden />
        {showMissingEngineBanner ? (
          <div id="missing-engine-banner" class="missing-engine-banner" role="status">
            <span class="missing-engine-text">尚未安装本地 Codex 引擎</span>
            <div class="missing-engine-actions">
              <button
                id="missing-engine-download"
                type="button"
                class="button small primary"
                onClick={event => {
                  event.stopPropagation();
                  void startCodexDownload();
                }}
              >
                一键下载
              </button>
              <button
                id="missing-engine-light-chat"
                type="button"
                class="button small"
                onClick={event => {
                  event.stopPropagation();
                  showSettings('connection');
                  hooks.openConnectionEngine?.('light-chat');
                }}
              >
                改用轻聊天
              </button>
              <button
                id="missing-engine-components"
                type="button"
                class="button small"
                onClick={event => {
                  event.stopPropagation();
                  showSettings('data');
                }}
              >
                组件管理
              </button>
              <button
                id="missing-engine-dismiss"
                type="button"
                class="icon-button small"
                aria-label="关闭引擎提示"
                title="关闭"
                onClick={event => {
                  event.stopPropagation();
                  setDismissedMissingEngineBanner(true);
                }}
              >
                <Icon id="i-close" />
              </button>
            </div>
          </div>
        ) : null}
        {state?.relayHealth?.warning ? (() => {
          const warn = state.relayHealth.warning;
          const fb = warn.fallback;
          const hasHistory = shouldRequireRelaySwitchConfirmation({ composingNew, state, liveState });
          const executeSwitchFallback = async ({ startFresh = false } = {}) => {
            if (!fb || circuitSwitching) return;
            setCircuitSwitching(true);
            try {
              const targetProvider = fb.providerId
                ? (state?.providers ?? []).find(p => p && p.id === fb.providerId)
                : null;
              if (!targetProvider) {
                showSettings('connection');
                return;
              }
              if (startFresh) {
                // Create/switch to a fresh blank session BEFORE activating the fallback relay; abort if it fails.
                const created = await Promise.resolve(newThread());
                if (created === false) return;
              }
              const switched = await action('providerUpsert', { ...targetProvider, active: true }, { success: `已切换至备用站：${fb.name}` });
              if (!switched) return;
              await action('dismissRelayHealthWarning', { relayId: warn.relayId }, { silentSuccess: true });
              setCircuitConfirmOpen(false);
            } finally {
              setCircuitSwitching(false);
            }
          };
          return (
            <div id="relay-circuit-banner" class="w5-circuit-banner" role="status">
              <div class="w5-circuit-row">
                <span class="w5-circuit-msg">
                  <span class="w5-health-dot is-danger" aria-hidden="true" />
                  <span>
                    <strong>{warn.relayName}</strong>
                    {` 连续返回 ${warn.lastErrorStatus}（${warn.consecutive5xx} 次${warn.latestLatencyLabel ? ` · 最近探测 ${warn.latestLatencyLabel}` : ''}）`}
                  </span>
                </span>
                <div class="w5-circuit-actions">
                  {fb ? (
                    <button
                      id="relay-circuit-switch"
                      type="button"
                      class="button small primary"
                      disabled={circuitSwitching}
                      onClick={() => {
                        if (hasHistory) setCircuitConfirmOpen(prev => !prev);
                        else void executeSwitchFallback();
                      }}
                    >
                      {`切到 ${fb.name}${fb.latencyMs !== null ? ` (${fb.latencyMs} ms)` : ''}`}
                    </button>
                  ) : (
                    <button
                      id="relay-circuit-settings"
                      type="button"
                      class="button small"
                      onClick={() => showSettings('connection')}
                    >
                      检查站点设置
                    </button>
                  )}
                  <button
                    id="relay-circuit-dismiss"
                    type="button"
                    class="button small"
                    onClick={() => {
                      setCircuitConfirmOpen(false);
                      void action('dismissRelayHealthWarning', { relayId: warn.relayId }, { silentSuccess: true });
                    }}
                  >
                    忽略
                  </button>
                </div>
              </div>
              {circuitConfirmOpen && fb ? (
                <div id="relay-circuit-privacy-confirm" class="w5-circuit-confirm">
                  <span>当前会话已有历史消息。切到另一中转站续聊会把前文发往该站，也可新建空白会话避免外发前文。</span>
                  <div class="w5-circuit-actions">
                    <button
                      id="relay-circuit-confirm-fresh"
                      type="button"
                      class="button small primary"
                      disabled={circuitSwitching}
                      onClick={() => void executeSwitchFallback({ startFresh: true })}
                    >
                      新建会话并切换
                    </button>
                    <button
                      id="relay-circuit-confirm-carry"
                      type="button"
                      class="button small"
                      disabled={circuitSwitching}
                      onClick={() => void executeSwitchFallback({ startFresh: false })}
                    >
                      仍切当前会话
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })() : null}

        <div
          ref={scrollRef}
          class="conversation-scroll"
          id="conversation-scroll"
          onScroll={updateJumpLatest}
        >

          <ProjectResumeHeader
            summary={projectResumeSummary}
            dismissed={resumeDismissed}
            onDismiss={handleResumeDismiss}
          />

          <section id="welcome" class="welcome" data-state={canStart ? 'ready' : 'setup'} hidden={!showWelcome}>
            {(() => {
              const showOnboarding = Boolean(
                !canStart
                && !onboardingDismissed
                && !state?.hasKey
                && !(state?.providers?.length)
                && !state?.activeProvider
              );
              return (
                <>
                  {showOnboarding ? (
                    <OnboardingGuide
                      online={online}
                      onDismiss={() => {
                        setOnboardingDismissed(true);
                        try { sessionStorage.setItem('thecode.onboardingDismissed', '1'); } catch { /* ignore */ }
                      }}
                    />
                  ) : null}
                  <span id="welcome-mark" class="welcome-mark" hidden={!canStart || showOnboarding}>
                    <img class="brand-mark-light" src="./brand-mark.png" alt="" width="512" height="512" />
                    <img class="brand-mark-dark" src="./brand-mark-dark.png" alt="" width="512" height="512" />
                  </span>
                  <h1 id="welcome-title" hidden={showOnboarding}>{welcomeTitle}</h1>
                  <p id="welcome-copy" class="welcome-copy" hidden={canStart || quickSetup || showOnboarding}>{welcomeCopy}</p>
                  <button
                    id="welcome-setup"
                    type="button"
                    class="button primary welcome-cta"
                    data-action={conn?.action ?? ''}
                    hidden={canStart || !welcomeSetupLabel || quickSetup || showOnboarding}
                    onClick={handleWelcomeSetup}
                  >
                    {welcomeSetupLabel}
                  </button>
                  <div ref={quickConnectRef} id="quick-connect" hidden={showOnboarding} />
                </>
              );
            })()}
          </section>

          <button
            id="chat-activity-toggle"
            class="text-button"
            type="button"
            aria-pressed={String(showChatActivity)}
            hidden={composingNew || !hasActivity}
            onClick={toggleActivity}
          >
            {showChatActivity ? '隐藏执行详情' : '显示执行详情'}
          </button>

          <MessageList
            items={messagePayload.items}
            activeTurnId={messagePayload.activeTurnId}
            streamingItemId={messagePayload.streamingItemId}
            renderKey={messagePayload.renderKey}
            approvals={messagePayload.approvals}
            hasQuestion={messagePayload.hasQuestion}
            phase={messagePayload.phase}
            basePath={messagePayload.basePath}
            busy={messagePayload.busy}
            channelOnline={messagePayload.channelOnline}
            runningLabel={messagePayload.runningLabel}
            summary={messagePayload.summary}
            showActivity={messagePayload.showActivity}
            hidden={messagesHidden}
            scrollContainerRef={scrollRef}
            sectionRef={messagesRef}
            controllerRef={messageListRef}
            onStickyChange={setShowJumpLatest}
            saveMemory={handleSaveMemory}
            toast={toast}
            openExternal={handleOpenExternal}
            openLocalFile={handleOpenLocalFile}
            onOpenDiffReview={handleOpenDiffReview}
            onApprove={handleApprove}
            onQuestionFollowup={handleQuestionFollowup}
            onViewChanges={handleViewChanges}
            onRestore={handleRestore}
          />
        </div>

        <button
          id="jump-latest"
          class="button small jump-latest"
          type="button"
          title="回到最新"
          aria-label="回到最新"
          hidden={!showJumpLatest || composingNew}
          onClick={() => {
            if (messageListRef.current) {
              messageListRef.current.scrollToBottom();
            } else if (scrollRef.current) {
              scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
            }
            updateJumpLatest();
          }}
        >
          <Icon id="i-arrow-down" />
        </button>

        <div class="question-lane" ref={trayElement} hidden />

        {showFriendlyError ? (
          <FriendlyErrorBar
            message={recoveryMessage}
            tone={recoveryTone}
            hasSnapshot={recoveryHasSnapshot}
            retrying={retryingRecovery}
            rollingBack={rollingBackRecovery}
            onRetry={recoveryCanRetry ? handleRecoveryRetry : undefined}
            onRollback={handleRecoveryRollback}
            onDismiss={handleRecoveryDismiss}
          />
        ) : null}

        <Composer />
      </div>

      {downloadModalOpen ? (
        <div
          id="component-download-modal"
          class="settings-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="component-download-title"
          onClick={event => {
            if (event.target === event.currentTarget) closeDownloadModal();
          }}
        >
          <div
            ref={downloadModalRef}
            class="settings-modal-card component-download-card"
            onClick={event => event.stopPropagation()}
          >
            <div class="settings-modal-head">
              <h2 id="component-download-title">下载本地 Codex 引擎</h2>
              <button
                type="button"
                class="icon-button small"
                aria-label="关闭下载窗口 Esc"
                title="关闭 Esc"
                onClick={event => {
                  event.stopPropagation();
                  closeDownloadModal();
                }}
              >
                <Icon id="i-close" />
              </button>
            </div>
            <div class="component-download-body">
              <div class="component-progress-meta">
                <span class="component-progress-phase">
                  {COMPONENT_PHASE_LABELS[activeProgressPhase] || '准备下载'}
                </span>
                <span class="component-progress-stats mono">
                  {codexProgress?.totalBytes > 0
                    ? `${formatByteSize(codexProgress.receivedBytes)} / ${formatByteSize(codexProgress.totalBytes)} · ${activeProgressPercent}%`
                    : `${activeProgressPercent}%`}
                </span>
              </div>
              <div
                class="component-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={activeProgressPercent}
              >
                <div class="component-progress-fill" style={{ width: `${activeProgressPercent}%` }} />
              </div>

              {effectiveDownloadError ? (
                <div class="component-error-box" role="alert">
                  <span>{effectiveDownloadError}</span>
                </div>
              ) : null}

              <div class="component-download-actions">
                {isActivelyDownloading ? (
                  <button
                    id="component-download-cancel"
                    type="button"
                    class="button small"
                    onClick={event => {
                      event.stopPropagation();
                      void handleCancelCodexDownload();
                    }}
                  >
                    取消下载
                  </button>
                ) : null}
                {(needsChecksumFile || Boolean(effectiveDownloadError)) ? (
                  <>
                    <button
                      id="component-pick-checksums"
                      type="button"
                      class="button small"
                      onClick={event => {
                        event.stopPropagation();
                        void handlePickCodexChecksums();
                      }}
                    >
                      选择校验清单 JSON
                    </button>
                    <button
                      id="component-retry-download"
                      type="button"
                      class="button small primary"
                      onClick={event => {
                        event.stopPropagation();
                        void startCodexDownload();
                      }}
                    >
                      重试下载
                    </button>
                  </>
                ) : null}
                {codexInstalled && !isActivelyDownloading ? (
                  <button
                    type="button"
                    class="button small primary"
                    onClick={event => {
                      event.stopPropagation();
                      closeDownloadModal();
                    }}
                  >
                    完成
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
