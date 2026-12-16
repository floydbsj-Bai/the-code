// Unified send-gate module shared by direct send (Composer), queued send (app-store),
// and future batch-3 remote dispatch. Single source of truth for effective permission,
// relay handoff consent, pre-send key-change gating, and per-thread baseline tracking.

import { detectKeyChanges } from './change-notice.js';

const threadBaselines = new Map();

export function resolveEffectivePermission({
  thread = null,
  composingNew = false,
  analysisDraft = false,
  conversationDefaultPermission = undefined,
  pendingPermission = null,
  settingsExecutionMode = 'project',
} = {}) {
  if (analysisDraft || thread?.analysisOnly) return 'read-only';
  return (!composingNew ? thread?.backgroundPermission : null)
    ?? conversationDefaultPermission
    ?? (composingNew ? pendingPermission || null : thread?.permission ?? null)
    ?? settingsExecutionMode
    ?? 'project';
}

export function getThreadSendBaseline(profileId, threadId) {
  if (!profileId || !threadId) return null;
  return threadBaselines.get(`${profileId}/${threadId}`) ?? null;
}

export function setThreadSendBaseline(profileId, threadId, snapshot) {
  if (!profileId || !threadId || !snapshot) return;
  threadBaselines.set(`${profileId}/${threadId}`, {
    model: snapshot.model ?? null,
    effort: snapshot.effort ?? null,
    permission: snapshot.permission ?? null,
  });
}

export function clearThreadSendBaselines() {
  threadBaselines.clear();
}

export function isRelayHandoffConfirmed(confirmedHandoff, { profileId, threadId, relayId } = {}) {
  return Boolean(
    confirmedHandoff
    && profileId
    && threadId
    && relayId
    && confirmedHandoff.profileId === profileId
    && confirmedHandoff.threadId === threadId
    && confirmedHandoff.relayId === relayId
  );
}

export function evaluateSendGate({
  profileId,
  threadId,
  selection = null,
  baseline = null,
  nextSnapshot = null,
  confirmedHandoff = null,
  confirmedChangeKey = null,
  mode = 'direct', // 'direct' | 'queued' | 'remote'
} = {}) {
  const snapshot = {
    model: nextSnapshot?.model ?? null,
    effort: nextSnapshot?.effort ?? null,
    permission: nextSnapshot?.permission ?? null,
  };
  const handoffMatched = isRelayHandoffConfirmed(confirmedHandoff, {
    profileId,
    threadId,
    relayId: selection?.choice?.relayId,
  });
  const handoffOk = Boolean(selection?.historyChangesRelay && handoffMatched);

  if (selection?.historyChangesRelay && !handoffOk) {
    return {
      allowed: false,
      reason: 'relay_handoff',
      message: mode === 'queued'
        ? '已切换中转站，请恢复到输入框确认带前文发送。'
        : '切换到新中转站会携带本会话前文，请先在上方提示条点「确认切站发送」。',
      snapshot,
      keyChange: null,
      payloadFields: {},
      consumeHandoff: false,
      consumeKeyChange: false,
    };
  }

  const keyChange = detectKeyChanges({
    profileId,
    threadId,
    baseline,
    next: snapshot,
  });
  if (keyChange && confirmedChangeKey !== keyChange.fingerprint) {
    return {
      allowed: false,
      reason: 'key_change',
      message: mode === 'queued'
        ? '检测到关键设置变化，请恢复到输入框确认后再发送。'
        : '检测到关键设置变化，请先在上方明示条点击「确认变化」后再发送。',
      snapshot,
      keyChange,
      payloadFields: {},
      consumeHandoff: false,
      consumeKeyChange: false,
    };
  }

  return {
    allowed: true,
    reason: null,
    message: '',
    snapshot,
    keyChange,
    payloadFields: {
      ...(selection?.choice ? { modelChoice: selection.choice } : {}),
      ...(selection?.historyChangesRelay && handoffOk ? { shareHistoryWith: selection.choice.relayId } : {}),
    },
    consumeHandoff: handoffMatched,
    consumeKeyChange: Boolean(keyChange),
  };
}
