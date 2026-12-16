import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { LOCAL_DEVICE } from '../profile-store.mjs';
import { APPROVAL_METHODS } from '../rpc.mjs';
import { USER_INPUT_METHOD } from './user-questions.mjs';
import { PROVIDER } from '../policy.mjs';
import { V3_CODEX_PROVIDER_KEY, executionPolicy, redact } from '../v3/provider-policy.mjs';

const ACCEPTED_MODEL_PROVIDERS = new Set([PROVIDER, V3_CODEX_PROVIDER_KEY, 'openai', 'ollama']);
import { MODEL_ID, resolveReasoningEffort } from '../relay-models.mjs';
import { selectedChoice } from './relay-selection.mjs';
import { EXECUTION_LIMITS, executionItemKey, messageImages, projectExecutionItem, upsertExecutionItem, reduceExecutionNotification, finishExecutionTurn, hydrateExecutionItems } from '../execution-items.mjs';
import { projectTokenUsage } from '../connection-status.mjs';
import { FORM_DRAFT_IDS, UNCONFIGURED_PROFILE_ID } from '../draft-store.mjs';
import { FOLLOWUP_ID } from '../followup-store.mjs';
import { requireDiskBudget } from '../resource-guard.mjs';
import { projectApprovalAllowed } from './project-approval.mjs';
import { WriterLimits } from './writer-limits.mjs';
import { normalizeWorkspacePath } from '../workspace-files.mjs';
import { buildProvisionalTitle, isDefaultThreadTitle, scrubTitleSecrets, shouldAutoTitle } from '../auto-title.mjs';
import { ID, STREAMING_DELTA_METHODS, TERMINAL_TURNS, emptyCompaction, isDirectoryPath, needsSubmissionReview, staleConnection } from './engine-verifier.mjs';
import { gatewayTimeout, makeRelayCard, relayCardInstructions, RELAY_CONTINUED_TEXT, unsupportedCompaction } from '../relay-compact.mjs';

const DELTA_METHOD_META = new Map([
  ['item/agentMessage/delta', { itemType: 'agentMessage', role: 'assistant', field: 'text' }],
  ['item/plan/delta', { itemType: 'plan', role: 'assistant', field: 'text' }],
  ['item/commandExecution/outputDelta', { itemType: 'commandExecution', role: 'activity', field: 'output' }],
  ['item/fileChange/outputDelta', { itemType: 'fileChange', role: 'activity', field: 'output' }],
  ['item/reasoning/summaryTextDelta', { itemType: 'reasoning', role: 'activity', field: 'text' }],
  ['item/reasoning/textDelta', { itemType: 'reasoning', role: 'activity', field: 'text' }],
]);

const SAFELY_CLOSED_ACTION_STATUSES = new Set(['completed', 'declined']);

export class TurnCoordinator {
  rollovers = new Map();
  gatewayFailures = new Map();
  retiredSharedThreads = new WeakMap();
  reconcileQueues = new Map();

  retireSharedThread(rpc, threadId) {
    if (!rpc || !threadId) return;
    let set = this.retiredSharedThreads.get(rpc);
    if (!set) {
      set = new Set();
      this.retiredSharedThreads.set(rpc, set);
    }
    set.add(threadId);
    const host = this.host;
    host.loadedContexts.delete(threadId);
    for (const [token, approval] of host.approvals) {
      if (approval.threadId === threadId && approval.rpc === rpc) host.approvals.delete(token);
    }
  }

  isSharedThreadRetired(rpc, threadId) {
    return Boolean(rpc && threadId && this.retiredSharedThreads.get(rpc)?.has(threadId));
  }

  constructor(host, slots, memoryBudget) {
    this.host = host;
    const env = process.env.THECODE_HEAVY_SLOTS;
    const override = env === undefined ? undefined : env === 'auto' ? 'auto' : Number(env);
    this.limits = new WriterLimits(host.store.root, slots ?? override, memoryBudget);
  }

  writerCapacity() {
    let writers = 0;
    for (const id of this.host.runningTurns.keys()) {
      if (this.host.runningExecution.get(id)?.executionMode !== 'read-only') writers++;
    }
    return this.limits.view(writers);
  }

  async setWriteConcurrency(params) {
    await this.limits.save(params);
    this.host.publish();
    return this.writerCapacity();
  }

  requireHeavySlot() {
    const { blocked } = this.writerCapacity();
    if (blocked === 'memory') {
      throw Object.assign(new Error('可用内存不足，暂缓新增写入。正在运行的任务不受影响。'), { code: 'HEAVY_SLOT_BUSY', reason: blocked });
    }
    if (blocked) {
      throw Object.assign(new Error('写入任务槽已满，请等当前写入任务结束。'), { code: 'HEAVY_SLOT_BUSY' });
    }
  }

  rememberTurn(threadId, turn) {
    if (typeof turn?.id !== 'string' || typeof turn.status !== 'string') return null;
    const key = JSON.stringify([threadId, turn.id]);
    const previous = this.host.turnStates.get(key);
    if (TERMINAL_TURNS.has(previous)) return previous;
    this.host.turnStates.set(key, turn.status);
    if (this.host.turnStates.size > EXECUTION_LIMITS.items * 2) {
      this.host.turnStates.delete(this.host.turnStates.keys().next().value);
    }
    return turn.status;
  }

  rememberedTurn(threadId, turnId) {
    return this.host.turnStates.get(JSON.stringify([threadId, turnId]));
  }

  markUnfinishedSubmissions(record, threadId) {
    let changed = false;
    for (const submission of Object.values(record.submissions ?? {})) {
      if (threadId && submission.threadId !== threadId) continue;
      if (!['starting', 'accepted'].includes(submission.status)) continue;
      const terminal = submission.turnId && this.rememberedTurn(submission.threadId, submission.turnId);
      submission.status = TERMINAL_TURNS.has(terminal) ? terminal : 'uncertain';
      if (submission.status === 'uncertain') {
        submission.reviewRequired = true;
        delete submission.reviewedAt;
        delete submission.foundInHistory;
      }
      changed = true;
    }
    return changed;
  }

  hasOtherRunningTurns(threadId) {
    return [...this.host.runningTurns.keys()].some(runningThreadId => runningThreadId !== threadId);
  }

  /**
   * Persist a scrubbed pre-compaction checkpoint into primary SQLite before context compaction or rollover.
   * Never throws or blocks compaction if SQLite is unavailable.
   * @param {any} record
   * @param {string} threadId
   * @param {string} [trigger]
   * @param {any} [precomputedCard]
   */
  savePreCompactionCheckpoint(record, threadId, trigger = 'compact', precomputedCard = null) {
    if (!this.checkpointStats) {
      this.checkpointStats = { saved: 0, failed: 0, lastErrorCode: null };
    }
    try {
      const host = this.host;
      if (!host.primaryDb || host.primaryDb.closed || !threadId) return null;
      const entry = record?.threads?.find(t => t.id === threadId) ?? null;
      const items = host.items.get(threadId) ?? [];
      const card = precomputedCard ?? makeRelayCard(items, host.secrets(), entry?.relayCard ?? {});
      if (!card.goal && !card.latestRequest && !card.constraints?.length && !card.files?.length && !card.todo?.length) {
        return null;
      }
      const saved = host.primaryDb.saveThreadCheckpoint({
        threadId,
        sessionId: entry?.sessionId ?? threadId,
        trigger,
        goal: card.goal ?? '',
        latestRequest: card.latestRequest ?? '',
        constraints: card.constraints ?? [],
        files: card.files ?? [],
        todo: card.todo ?? [],
        itemCount: items.length,
        secrets: host.secrets(),
      });
      this.checkpointStats.saved += 1;
      return saved;
    } catch (error) {
      this.checkpointStats.failed += 1;
      this.checkpointStats.lastErrorCode = typeof error?.code === 'string' && error.code ? error.code : 'CHECKPOINT_WRITE_FAILED';
      return null;
    }
  }

  harnessReceipt(requestId, submission) {
    return {
      requestId,
      kind: submission.kind,
      threadId: submission.threadId,
      turnId: submission.turnId,
      expectedTurnId: submission.expectedTurnId ?? null,
      status: submission.receiptStatus ?? (submission.status === 'starting' ? 'uncertain' : TERMINAL_TURNS.has(submission.status) ? 'accepted' : submission.status),
      ...(submission.error ? { error: submission.error } : {}),
      ...(submission.continuedThreadId ? { continuedThreadId: submission.continuedThreadId } : {}),
    };
  }

  restoreCompaction() {
    this.host.threadCompactions.clear();
    for (const [requestId, submission] of Object.entries(this.host.store.selected?.submissions ?? {})) {
      if (submission.kind !== 'compact') continue;
      this.host.compaction = {
        requestId,
        threadId: submission.threadId,
        turnId: submission.turnId,
        status: submission.status === 'completed' ? 'completed' : ['failed', 'interrupted', 'rejected'].includes(submission.status) ? 'failed' : 'uncertain',
        error: submission.error ?? null,
      };
    }
  }

  validateHarnessAction(record, { threadId, requestId, text }, kind, boundProfileId) {
    this.host.store.thread(record, threadId);
    if (boundProfileId === undefined && threadId !== this.host.activeThread) throw new Error('请先打开此会话。');
    if (boundProfileId !== undefined && boundProfileId !== record.id) throw new Error('会话所属连接已改变。');
    if (typeof requestId !== 'string' || !ID.test(requestId)) throw new Error('请求 ID 无效。');
    if (kind === 'steer' && (typeof text !== 'string' || text.length > 50000)) throw new Error('补充指令不能超过 50,000 个字符。');
  }

  followupReceipt(item) {
    if (!Object.hasOwn(this.host.store.index.profiles, item.profileId)) return null;
    const record = this.host.store.index.profiles[item.profileId];
    if (!record.threads.some(thread => thread.id === item.threadId)) return null;
    const receipt = record.submissions?.[item.requestId];
    if (receipt?.kind !== 'steer' || receipt.threadId !== item.threadId || receipt.expectedTurnId !== item.expectedTurnId) return 'held';
    return this.harnessReceipt(item.requestId, receipt).status;
  }

  async saveFollowup({ profileId, threadId, expectedTurnId, text, requestId, attachments }) {
    const host = this.host;
    const record = Object.hasOwn(host.store.index.profiles, profileId) ? host.store.index.profiles[profileId] : null;
    if (!record) throw new Error('追加消息的连接不存在。');
    this.validateHarnessAction(record, { threadId, requestId, text }, 'steer', profileId);
    if (profileId !== record.id || !FOLLOWUP_ID.test(requestId) || typeof expectedTurnId !== 'string' || !ID.test(expectedTurnId)
      || expectedTurnId === 'starting') throw new Error('追加消息的会话或任务无效。');
    host.assertNoSavedKey({ text });
    const attached = await this.attachmentInputs(attachments);
    if (!text.trim() && !attached.inputs.length) throw new Error('请输入补充指令或添加附件。');
    await host.followups.save({ profileId, threadId, expectedTurnId, text, requestId, attachments: attached.recovery, status: 'held', savedAt: Date.now() });
    return attached.recovery;
  }

  draftIdentity(input) {
    const host = this.host;
    if (host.draftError) throw host.draftError;
    if (input.kind === 'chat') {
      // Reserved scope: input written before any connection exists. It never
      // belongs to a profile and may only hold the new thread's text.
      if (input.profileId === UNCONFIGURED_PROFILE_ID) {
        if (input.threadId !== 'new') throw new Error('未配置连接的草稿只属于新会话。');
        return { kind: 'chat', profileId: UNCONFIGURED_PROFILE_ID, threadId: 'new' };
      }
      const record = typeof input.profileId === 'string' && Object.hasOwn(host.store.index.profiles, input.profileId) ? host.store.index.profiles[input.profileId] : null;
      const projectDraftId = typeof input.threadId === 'string' && /^new-(proj-[a-f0-9-]{36})(?:-[a-f0-9]{12})?$/i.exec(input.threadId)?.[1];
      const projectDraft = projectDraftId && Object.hasOwn(host.store.index.projects, projectDraftId);
      if (!record || (input.threadId !== 'new' && !projectDraft && !/^new-plugin-analysis-[a-f0-9]{24}$/.test(input.threadId)
          && !record.threads.some(thread => thread.id === input.threadId) && !host.isDaemonThread?.(input.threadId))) throw new Error('草稿不属于本应用的连接或会话。');
      return { kind: 'chat', profileId: record.id, threadId: input.threadId };
    }
    if (input.kind === 'form') {
      // Form drafts restore into form fields only; they never submit anything.
      // The scope must name the reserved scope, a known profile, or (for the
      // MCP editor) "<profile>:<editor>" with a known profile part.
      const known = scope => scope === UNCONFIGURED_PROFILE_ID || Object.hasOwn(host.store.index.profiles, scope ?? '');
      if (!FORM_DRAFT_IDS.includes(input.formId) || typeof input.scopeId !== 'string') throw new Error('表单草稿类型无效。');
      if ((input.formId === 'rules' || input.formId === 'memory') && input.scopeId !== 'shared') throw new Error('表单草稿范围无效。');
      if ((input.formId === 'settings' || input.formId === 'import') && !known(input.scopeId)) throw new Error('表单草稿不属于本应用的连接。');
      if (input.formId === 'mcp' && !known(input.scopeId.split(':')[0])) throw new Error('表单草稿不属于本应用的连接。');
      if (input.formId === 'project-rename' && !host.store.listProjectsView().some(project => project.id === input.scopeId)) throw new Error('表单草稿不属于本应用的项目。');
      return { kind: 'form', formId: input.formId, scopeId: input.scopeId };
    }
    if (input.kind === 'file') {
      const project = host.workspace.snapshot();
      if (!project || input.workspaceId !== project.id || input.root !== project.root) throw new Error('项目已改变，文件草稿仍保留在当前窗口，请返回原项目后再保存。');
      return { kind: 'file', root: project.root, path: normalizeWorkspacePath(input.path) };
    }
    throw new Error('草稿类型无效。');
  }

  async saveDraft(input) {
    const host = this.host;
    const identity = this.draftIdentity(input);
    host.assertNoSavedKey({ text: input.text });
    // Reuse the file reader's credential, link, size and path checks. This never
    // writes a business file, nor changes the original revision in the draft.
    if (identity.kind === 'file') await host.workspace.invoke('workspaceRead', { workspaceId: input.workspaceId, path: identity.path });
    return host.drafts.save({
      ...identity,
      text: input.text,
      ...(identity.kind === 'file' ? { revision: input.revision } : {}),
      ...(identity.kind === 'chat' ? {
        model: input.model,
        permission: input.permission,
        reasoningModel: input.reasoningModel,
        effort: input.effort,
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      } : {}),
    });
  }

  async deleteDraft(input) {
    const identity = this.draftIdentity(input);
    const entry = this.host.drafts.list().find(entry => Object.entries(identity).every(([key, value]) => entry[key] === value));
    return entry ? this.host.drafts.remove(entry.key) : false;
  }

  async steer({ profileId, threadId, expectedTurnId, text, requestId, attachments = [], durable = false, beforeDispatch, ...extra }, options = {}) {
    const host = this.host;
    if (Object.keys(extra).length || (beforeDispatch !== undefined && typeof beforeDispatch !== 'function')) {
      throw new Error('补充指令包含不支持的参数。');
    }
    if (host.isDaemonThread?.(threadId) || (host.useDaemonExecution?.() && !host.rpc)) {
      return host.steerDaemonTurn({ threadId, text, requestId, attachments });
    }
    const dispatchGuard = typeof beforeDispatch === 'function'
      ? beforeDispatch
      : (typeof options?.beforeDispatch === 'function' ? options.beforeDispatch : null);
    const { rpc, record } = host.requireThreadConnection(threadId);
    this.validateHarnessAction(record, { threadId, requestId, text }, 'steer', profileId);
    if (typeof expectedTurnId !== 'string' || !ID.test(expectedTurnId) || expectedTurnId === 'starting') throw new Error('请等待任务开始后再补充指令。');
    const attached = await this.attachmentInputs(attachments);
    if (!text.trim() && !attached.inputs.length) throw new Error('请输入补充指令或添加附件。');
    const digest = createHash('sha256').update(attached.keys.length ? `${text}\n${attached.keys.join('\n')}` : text).digest('hex');
    const existing = record.submissions?.[requestId];
    if (existing) {
      if (existing.kind !== 'steer' || existing.threadId !== threadId || existing.expectedTurnId !== expectedTurnId || existing.digest !== digest) throw new Error('同一请求 ID 不能用于另一条指令。');
      const pending = host.pendingSteers.get(requestId);
      return pending ? { ...await pending, duplicate: true } : { ...this.harnessReceipt(requestId, existing), duplicate: true };
    }
    const canDeliver = () => (profileId !== undefined || host.activeThread === threadId)
      && host.runningTurns.get(threadId) === expectedTurnId
      && host.threadCompactions.get(threadId)?.status !== 'running'
      && !host.interruptingTurns.has(JSON.stringify([threadId, expectedTurnId]));
    if (!canDeliver()) {
      if (profileId !== undefined) return { requestId, threadId, status: 'rejected', error: '当前任务已结束或暂停。' };
      throw new Error('目标任务已结束或改变，请核对后再发送。');
    }
    const running = host.conversationEngines?.get(threadId);
    if (messageImages(attached.inputs).length && (running ? running.info
      : host.modelService.relayModel(record, host.effectiveModel(record, threadId)))?.image === false) {
      throw new Error('当前模型不支持图片。请移除图片后再追加。');
    }
    const epoch = host.connectionEpoch;
    const followupIdentity = { requestId, profileId, threadId, expectedTurnId };
    const submission = { kind: 'steer', threadId, expectedTurnId, digest, turnId: expectedTurnId, status: 'starting', receiptStatus: 'uncertain' };
    record.submissions ??= {};
    record.submissions[requestId] = submission;
    const run = (async () => {
      let dispatched = false;
      try {
        if (durable && !await host.followups.update(followupIdentity, 'sending')) throw new Error('追加消息未能保存。');
        await host.persistSubmissions();
        host.assertConnection(epoch, record, rpc);
        if (!canDeliver()) throw Object.assign(new Error('目标任务已结束或改变，补充指令未发送。'), { rpcCode: -32600 });
        if (dispatchGuard) {
          const allowed = await dispatchGuard({ profileId, threadId, expectedTurnId, requestId });
          if (allowed === false) {
            throw Object.assign(new Error('补充指令未通过派发前鉴权，已拒绝发送。'), { rpcCode: -32600 });
          }
          host.assertConnection(epoch, record, rpc);
          if (!canDeliver()) throw Object.assign(new Error('目标任务已结束或改变，补充指令未发送。'), { rpcCode: -32600 });
        }
        dispatched = true;
        const input = text.trim() ? [{ type: 'text', text, text_elements: [] }, ...attached.inputs] : attached.inputs;
        const result = await rpc.steerTurn({ threadId, expectedTurnId, clientUserMessageId: requestId, input });
        host.assertConnection(epoch, record, rpc);
        if (result?.turnId !== expectedTurnId) throw new Error('补充指令回执的任务 ID 不一致，请恢复会话核对。');
        submission.receiptStatus = 'accepted';
        submission.status = this.rememberedTurn(threadId, expectedTurnId) ?? 'accepted';
        submission.reviewRequired = false;
      } catch (error) {
        submission.receiptStatus = !dispatched || Number.isInteger(error.rpcCode) ? 'rejected' : 'uncertain';
        submission.status = submission.receiptStatus;
        submission.reviewRequired = submission.status === 'uncertain';
        submission.error = redact(error.message, host.secrets());
      }
      await host.persistSubmissions();
      if (durable && submission.receiptStatus === 'accepted') await host.followups.update(followupIdentity, null).catch(() => {});
      if (host.isConnection(epoch, record, rpc)) host.publish();
      return this.harnessReceipt(requestId, submission);
    })();
    host.pendingSteers.set(requestId, run);
    try { return await run; } finally { if (host.pendingSteers.get(requestId) === run) host.pendingSteers.delete(requestId); }
  }

  async continueLocally(record, rpc, epoch, threadId, progress) {
    const host = this.host;
    if (!host.isConnection(epoch, record, rpc) || host.activeThread !== threadId || host.activeTurn) return;
    const key = `${record.id}/${threadId}`;
    if (this.rollovers.has(key)) return this.rollovers.get(key);
    const operation = this.createContinuation(record, rpc, epoch, threadId, progress);
    this.rollovers.set(key, operation);
    try { return await operation; }
    finally { this.rollovers.delete(key); }
  }

  async createContinuation(record, rpc, epoch, threadId, progress) {
    const host = this.host;
    const original = host.store.thread(record, threadId);
    if (original.archived) return;
    const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
    if (!isDirectoryPath(workspacePath)) throw new Error('原会话工作目录不可用。');
    const card = makeRelayCard(host.items.get(threadId) ?? [], host.secrets(), original.relayCard);
    if (!card.goal && !card.files.length && !card.todo.length && !card.constraints.length) return;
    this.savePreCompactionCheckpoint(record, threadId, 'rollover', card);
    const model = host.effectiveModel(record, threadId);
    const params = {
      ...host.threadOptions(record, threadId), model, ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only',
      developerInstructions: (host.knowledgeService.taskContext(workspacePath, projectId, original).instructions ?? '') + relayCardInstructions(card),
    };
    const target = !original.backgroundPermission && host.relaySelection?.target(record, original, model);
    const { thread } = target ? await host.conversationEngines.open(record, params, target) : await rpc.startThread(params);
    host.assertConnection(epoch, record, rpc);
    await host.store.addThread(record, thread, model, original.reasoning, original.permission, projectId, original.analysisOnly,
      { relayCard: card, continuedFrom: threadId, contextRelayId: host.relaySelection?.lastRelay(record, original) }, original.modelChoice);
    host.assertConnection(epoch, record, rpc);
    host.items.set(thread.id, []);
    const entry = host.store.thread(record, thread.id);
    host.localConversations.observe(record, thread.id, [], host.secrets());
    host.loadedContexts.set(thread.id, host.knowledgeService.taskContext(workspacePath, projectId, entry).digest);
    if (progress) Object.assign(progress, { status: 'completed', continuedThreadId: thread.id });
    const submission = progress?.requestId && record.submissions?.[progress.requestId];
    if (submission) {
      Object.assign(submission, { status: 'completed', receiptStatus: 'accepted', continuedThreadId: thread.id, error: null });
      await host.persistSubmissions();
    }
    if (host.isConnection(epoch, record, rpc) && host.activeThread === threadId && !host.activeTurn) {
      host.activeThread = thread.id;
      host.compaction = { ...emptyCompaction(), status: 'completed', threadId: thread.id,
        requestId: progress?.requestId ?? null, continuedFrom: threadId, continuedThreadId: thread.id, notice: RELAY_CONTINUED_TEXT };
      host.clearIssue();
      host.publish();
    }
    return thread.id;
  }

  rememberCompaction(record, threadId, capability) {
    const host = this.host;
    const engine = host.conversationEngines?.get(threadId);
    return host.relayCompact.remember(engine?.baseUrl ?? record.settings.baseUrl, engine?.model ?? host.effectiveModel(record, threadId), capability);
  }

  async compactThread({ threadId, requestId, ...extra }) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('压缩操作包含不支持的参数。');
    let { rpc, record } = host.requireThreadConnection(threadId);
    this.validateHarnessAction(record, { threadId, requestId }, 'compact');
    const existing = record.submissions?.[requestId];
    if (existing) {
      if (existing.kind !== 'compact' || existing.threadId !== threadId) throw new Error('同一请求 ID 不能用于另一项操作。');
      return { ...this.harnessReceipt(requestId, existing), duplicate: true };
    }
    const entry = host.store.thread(record, threadId);
    if (selectedChoice(host.store.index, entry) || entry.contextRelayId) host.requireRelaySelection();
    const target = !entry.backgroundPermission && host.relaySelection?.forSend(record, entry, host.effectiveModel(record, threadId));
    const engine = host.conversationEngines?.get(threadId);
    if (target && !host.activeTurn && (engine?.relayId !== target.choice.relayId || engine.model !== target.choice.model)) {
      await host.conversationEngines.release(threadId);
      host.loadedContexts.delete(threadId);
    }
    if (!target && this.isSharedThreadRetired(rpc, threadId)) {
      if (this.hasOtherRunningTurns(threadId)) {
        throw new Error('此会话上次请求状态未明，请等待当前其他任务结束后自动重连再继续。');
      }
      const epoch = host.connectionEpoch;
      await host.disconnect();
      host.assertConnection(epoch + 1, record);
      await host.connect();
      host.assertConnection(epoch + 1, record);
      ({ rpc, record } = host.requireThreadConnection(threadId));
    }
    if (!host.activeTurn && !host.loadedContexts.has(threadId)) {
      await host.resumeThread({ threadId });
      ({ rpc, record } = host.requireThreadConnection(threadId));
    }
    if (host.activeTurn || host.compaction.status === 'running') throw new Error('当前任务结束后才能压缩上下文。');
    if (target) {
      host.relaySelection.forSend(record, entry, target.choice.model, target.choice);
      const active = host.conversationEngines.get(threadId);
      if (active?.rpc !== rpc || active.relayId !== target.choice.relayId) throw staleConnection();
    }
    this.savePreCompactionCheckpoint(record, threadId, 'compact');
    const submission = { kind: 'compact', threadId, turnId: null, status: 'starting', receiptStatus: 'uncertain' };
    record.submissions ??= {};
    record.submissions[requestId] = submission;
    const epoch = host.connectionEpoch, pending = { rpc, record, epoch, threadId, submission, observedTurnId: null };
    host.pendingSubmission = pending;
    host.compaction = { ...emptyCompaction(), status: 'running', threadId, requestId };
    host.activeTurn = 'starting';
    host.publish();
    let dispatched = false, fallback = false, retired = false;
    try {
      await host.persistSubmissions();
      host.assertConnection(epoch, record, rpc);
      const capability = await host.relayCompact.get(target?.upstream.baseUrl ?? record.settings.baseUrl, host.effectiveModel(record, threadId)).catch(() => null);
      host.assertConnection(epoch, record, rpc);
      if (capability === 'unsupported' || !rpc.capabilities.compact) {
        fallback = true;
        if (host.runningTurns.get(threadId) === 'starting') host.setRunningTurn(threadId, null);
      } else {
        dispatched = true;
        await rpc.compactThread({ threadId });
      }
      host.assertConnection(epoch, record, rpc);
      submission.turnId = pending.observedTurnId;
      submission.receiptStatus = 'accepted';
      submission.status = this.rememberedTurn(threadId, submission.turnId) ?? 'accepted';
      if (TERMINAL_TURNS.has(submission.status)) host.compaction.status = submission.status === 'completed' ? 'completed' : 'failed';
    } catch (error) {
      const rejected = !dispatched || Number.isInteger(error.rpcCode);
      submission.receiptStatus = rejected ? 'rejected' : 'uncertain';
      submission.status = submission.receiptStatus;
      submission.reviewRequired = !rejected;
      submission.error = redact(error.message, host.secrets());
      fallback = dispatched && rejected;
      if (fallback && unsupportedCompaction(error)) {
        await this.rememberCompaction(record, threadId, 'unsupported').catch(failure => host.error(failure));
      }
      if (host.isConnection(epoch, record, rpc)) {
        const progress = host.threadCompactions.get(threadId);
        if (progress?.requestId === requestId) {
          progress.status = rejected ? 'failed' : 'uncertain';
          progress.error = submission.error;
        }
        if (rejected) {
          if (host.runningTurns.get(threadId) === 'starting') host.setRunningTurn(threadId, null);
        } else {
          const ownedEngine = host.conversationEngines?.detach(threadId, rpc);
          if (ownedEngine) {
            retired = true;
            host.setRunningTurn(threadId, null);
            await ownedEngine.rpc.disconnect().catch(() => {});
          } else {
            // Isolate before any await so late notifications/approvals cannot race in.
            host.setRunningTurn(threadId, null);
            this.retireSharedThread(rpc, threadId);
            if (!this.hasOtherRunningTurns(threadId)) {
              await host.disconnect();
            }
          }
        }
      }
    } finally { if (host.pendingSubmission === pending) host.pendingSubmission = null; }
    if (fallback) {
      const progress = host.threadCompactions.get(threadId);
      const continued = await this.continueLocally(record, rpc, epoch, threadId, progress).catch(error => { host.error(error); });
      if (!continued && progress?.status === 'running') {
        progress.status = 'failed';
        submission.status = submission.receiptStatus = 'rejected';
      }
    }
    await host.persistSubmissions();
    if (host.isConnection(epoch, record, retired ? null : rpc)) host.publish();
    return this.harnessReceipt(requestId, submission);
  }

  async newThread({ model, modelChoice, reasoningEffort, permission, firstSend = false, workspace, comparison = false, analysis = false, ...extra } = {}, background = null) {
    const host = this.host;
    if (Object.keys(extra).length || (model !== undefined && (typeof model !== 'string' || !MODEL_ID.test(model)))) {
      throw new Error('新会话模型无效。');
    }
    if (typeof firstSend !== 'boolean' || (workspace !== undefined && (!firstSend || (
      workspace !== 'worktree' && (!workspace || typeof workspace.path !== 'string' || Object.keys(workspace).length !== 1)
    )))) throw new Error('新会话的工作目录选择无效。');
    if (typeof comparison !== 'boolean' || (comparison && (!model || permission !== 'read-only' || firstSend))) throw new Error('模型对比必须使用指定模型和只读权限。');
    if (typeof analysis !== 'boolean' || (analysis && (comparison || firstSend))) throw new Error('只读分析参数无效。');
    await host.pendingConversationDefaults;
    if (!background && !comparison && host.useDaemonExecution?.()) {
      return host.createDaemonThread({ model, reasoningEffort, permission: analysis ? 'read-only' : permission });
    }
    const { rpc, record } = host.requireConnection();
    const defaults = host.store.index.conversationDefaults ?? {};
    if (modelChoice !== undefined && (background || comparison || model !== undefined)) throw new Error('新会话只能指定一个模型选择。');
    const pinned = modelChoice !== undefined ? host.requireRelaySelection().resolve(modelChoice).choice : null;
    const route = !background && !comparison && (pinned ?? host.store.index.defaultModelChoice);
    if (route) host.requireRelaySelection();
    if (!comparison && !background) {
      model = route?.model ?? defaults.model ?? model;
      permission = analysis ? 'read-only' : defaults.permission ?? permission;
    }
    if (!background && Object.hasOwn(defaults, 'effort')) reasoningEffort = undefined;
    const rememberedModel = record.lastUsedModel;
    const selectedModel = model ?? (typeof rememberedModel === 'string' && MODEL_ID.test(rememberedModel) ? rememberedModel : record.settings.model);
    const target = !background && !comparison && host.relaySelection?.target(record, { modelChoice: pinned }, selectedModel);
    const info = target ? target.info : host.modelService.relayModel(record, selectedModel);
    const effortCheck = resolveReasoningEffort(info, reasoningEffort, { allowUndeclared: Boolean(background) });
    if (!effortCheck.allowed) {
      throw new Error('此模型不支持所选推理档位，请重新选择。');
    }
    if (permission != null && !['read-only', 'project', 'full'].includes(permission)) throw new Error('执行权限选择无效。');
    if (permission === 'read-only' && executionPolicy(record.settings).mcp === 'auto' && host.mcp?.index.servers.some(server => server.enabled)) {
      throw new Error('此连接的 MCP 可自动执行。请先使用默认只读的连接，再建立只读会话。');
    }
    const epoch = host.connectionEpoch;
    let destination = background?.project;
    if (workspace !== undefined) {
      const { project, workspaceConflict } = await host.projectService.firstSendWorkspace(record, workspace);
      host.assertConnection(epoch, record, rpc);
      if (workspaceConflict) return { workspaceConflict };
      destination = project;
    }
    // First-send creation only allocates a thread. The selected permission is
    // applied by turn/start. A writable thread/start would also make the
    // engine persist project trust into the client's managed configuration.
    const startupMode = firstSend || background ? 'read-only' : permission;
    const policy = startupMode ? executionPolicy({ ...record.settings, executionMode: startupMode }) : null;
    const options = host.threadOptions(record);
    if (destination) {
      options.cwd = destination.mounts[LOCAL_DEVICE];
      options.developerInstructions = host.knowledgeService.taskContext(options.cwd, destination.id).instructions;
    }
    const params = {
      ...options,
      ...(!background && !comparison && host.userQuestions?.threadOptions()),
      model: selectedModel,
      ephemeral: false,
      ...(policy ? { approvalPolicy: policy.approval, sandbox: policy.sandbox } : {}),
    };
    const result = target ? await host.conversationEngines.open(record, params, target) : await rpc.startThread(params);
    host.assertConnection(epoch, record, rpc);
    await host.store.addThread(
      record,
      result.thread,
      !background && (route || selectedModel === record.settings.model) ? undefined : selectedModel,
      reasoningEffort === undefined ? undefined : { model: selectedModel, effort: reasoningEffort, ...(target && { relayId: target.choice.relayId }) },
      permission,
      destination?.id,
      analysis,
      background ? { backgroundPermission: permission, title: background.title } : undefined,
      pinned,
    );
    host.assertConnection(epoch, record, rpc);
    if (background) {
      const threadId = result.thread.id;
      host.items.set(threadId, []);
      host.localConversations.observe(record, threadId, [], host.secrets());
      const entry = host.store.thread(record, threadId);
      host.loadedContexts.set(threadId, host.knowledgeService.taskContext(options.cwd, destination.id, entry).digest);
      return { threadId, profileId: record.id, projectPath: options.cwd };
    }
    if (destination) await host.projectService.projectSwitch({ projectId: destination.id });
    host.assertConnection(epoch, record, rpc);
    host.activeThread = result.thread.id;
    host.items.set(host.activeThread, []);
    host.localConversations.observe(record, host.activeThread, host.items.get(host.activeThread), host.secrets());
    const { workspacePath, projectId } = host.threadProjectContext(record, host.activeThread);
    host.loadedContexts.set(host.activeThread, host.knowledgeService.taskContext(workspacePath, projectId).digest);
    host.clearIssue();
    host.publish();
    return host.state();
  }

  chatPosition() {
    const record = this.host.store.selected, saved = this.host.store.index.chatPosition;
    if (!record || !saved || saved.profileId !== record.id || saved.projectId !== record.projectId) return null;
    if (saved.threadId != null) {
      const thread = record.threads.find(entry => entry.id === saved.threadId);
      if (!thread || thread.archived || thread.projectId && thread.projectId !== record.projectId) return null;
    }
    return {
      profileId: record.id,
      projectId: record.projectId,
      threadId: saved.threadId ?? null,
      model: typeof saved.model === 'string' && MODEL_ID.test(saved.model) ? saved.model : null,
      permission: ['read-only', 'project', 'full'].includes(saved.permission) ? saved.permission : null,
      ...(saved.reasoning ? { reasoning: saved.reasoning } : {}),
    };
  }

  async saveChatPosition({ profileId, projectId, threadId, model = null, permission = null, reasoning, ...extra }) {
    const host = this.host;
    const record = host.store.selected;
    if (Object.keys(extra).length || !record || record.id !== profileId || record.projectId !== projectId) return false;
    if (threadId !== null && host.activeThread !== threadId) return false;
    if (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model))) throw new Error('草稿模型无效。');
    if (permission !== null && !['read-only', 'project', 'full'].includes(permission)) throw new Error('草稿权限无效。');
    const previous = host.store.index.chatPosition;
    if (reasoning !== undefined && (threadId !== null || typeof reasoning?.model !== 'string' || !MODEL_ID.test(reasoning.model)
      || (reasoning.effort !== null && (typeof reasoning.effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(reasoning.effort))))) {
      throw new Error('草稿推理档位无效。');
    }
    const next = {
      profileId,
      projectId,
      threadId,
      model,
      permission,
      ...(reasoning ? { reasoning: { model: reasoning.model, effort: reasoning.effort } } : {}),
    };
    if (JSON.stringify(previous) === JSON.stringify(next)) return true;
    host.store.index.chatPosition = next;
    try { await host.store.save(); }
    catch (error) { host.store.index.chatPosition = previous; throw error; }
    return true;
  }

  async setChatPaused(paused) {
    const host = this.host;
    const record = host.store.selected;
    if (!record || (record.chatPaused === true) === paused) return host.state();
    if (paused) record.chatPaused = true;
    else delete record.chatPaused;
    try { await host.store.save(); }
    catch (error) { if (paused) delete record.chatPaused; else record.chatPaused = true; throw error; }
    host.publish();
    return host.state();
  }

  async showLocalThread(record, threadId) {
    const host = this.host;
    if (!host.items.has(threadId)) {
      const cached = await host.localConversations.invoke('conversationRead', { profileId: record.id, threadId }, host.secrets())
        .catch(() => null);
      host.items.set(threadId, cached?.items ?? []);
    }
    if (record !== host.store.selected || !record.threads.some(entry => entry.id === threadId && !entry.archived)) return false;
    host.activeThread = threadId;
    return true;
  }

  async openLocalThread({ profileId, threadId, ...extra }) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('打开会话包含不支持的参数。');
    const record = host.store.selected;
    if (!record || record.id !== profileId) return null;
    const thread = host.store.thread(record, threadId);
    if (thread.archived) return null;
    if (thread.projectId && thread.projectId !== record.projectId) {
      if (!isDirectoryPath(host.store.index.projects[thread.projectId]?.mounts[LOCAL_DEVICE])) return null;
      await host.projectService.projectSwitch({ projectId: thread.projectId });
    }
    if (!await this.showLocalThread(record, threadId)) return null;
    host.publish();
    return host.state();
  }

  hydrate(thread, before = null) {
    const host = this.host;
    const previous = host.items.get(thread.id) ?? [];
    const liveIds = new Set(before ? previous.filter(item => before.get(executionItemKey(item)) !== item).map(executionItemKey) : []);
    host.items.set(thread.id, hydrateExecutionItems(thread, previous, liveIds));
    host.localConversations.observe(host.store.selected, thread.id, host.items.get(thread.id), host.secrets());
  }

  async resumeThread({ threadId }) {
    const host = this.host;
    if (host.isDaemonThread?.(threadId) || (host.useDaemonExecution?.() && !host.store.selected?.threads?.some(t => t.id === threadId))) {
      return host.resumeDaemonThread(threadId);
    }
    let { rpc, record } = host.requireConnection();
    const entry = host.store.thread(record, threadId);
    if (entry.archived) throw new Error('该会话已归档，取消归档后可继续。');
    if (typeof entry.projectId === 'string' && !Object.hasOwn(host.store.index.projects, entry.projectId)) {
      throw new Error('该会话所属项目登记已缺失，无法恢复；请先恢复该项目的登记，或重新添加项目后再继续此会话。');
    }
    if (entry.projectId && entry.projectId !== record.projectId) {
      await host.projectService.projectSwitch({ projectId: entry.projectId });
      ({ rpc, record } = host.requireConnection());
    }
    if (host.runningTurns.has(threadId)) {
      host.activeThread = threadId;
      host.clearIssue();
      host.publish();
      return host.state();
    }
    await host.intentLedger.recover(threadId);
    const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
    const context = host.knowledgeService.taskContext(workspacePath, projectId, entry);
    // Upstream ignores developerInstructions when rejoining an already-loaded
    // thread. A cold resume is required to actually replace that context.
    if (host.conversationEngines?.get(threadId) && host.loadedContexts.get(threadId) !== context.digest) {
      await host.conversationEngines.release(threadId);
    } else if (host.loadedContexts.has(threadId) && host.loadedContexts.get(threadId) !== context.digest) {
      if (host.runningTurns.size) throw new Error('此会话的项目上下文已更新，需要重连引擎。请等待后台任务结束后再继续。');
      const epoch = host.connectionEpoch;
      await host.disconnect();
      host.assertConnection(epoch + 1, record);
      await host.connect();
      // This cold resume deliberately replaces exactly one connection.
      if (host.connectionEpoch !== epoch + 1) throw staleConnection();
      ({ rpc, record } = host.requireConnection());
    }
    const epoch = host.connectionEpoch;
    const before = new Map((host.items.get(threadId) ?? []).map(item => [executionItemKey(item), item]));
    const params = {
      threadId, ...host.threadOptions(record, threadId),
      ...(!entry.backgroundPermission && host.userQuestions?.threadOptions()),
    };
    const target = !entry.backgroundPermission && host.relaySelection?.target(record, entry, params.model);
    if (!target && this.isSharedThreadRetired(rpc, threadId)) {
      if (this.hasOtherRunningTurns(threadId)) {
        // Never resume a retired thread on a dirty shared transport while another turn is active.
        host.activeThread = threadId;
        host.publish();
        return host.state();
      }
      const retiredEpoch = host.connectionEpoch;
      await host.disconnect();
      host.assertConnection(retiredEpoch + 1, record);
      await host.connect();
      if (host.connectionEpoch !== retiredEpoch + 1) throw staleConnection();
      ({ rpc, record } = host.requireConnection());
    }
    const resumeEpoch = host.connectionEpoch;
    const result = target ? await host.conversationEngines.open(record, params, target) : await rpc.resumeThread(params);
    host.assertConnection(resumeEpoch, record, rpc);
    if (result.thread.id !== threadId || (result.thread.modelProvider && !ACCEPTED_MODEL_PROVIDERS.has(result.thread.modelProvider))) throw new Error('恢复的会话归属与当前中转不一致。');
    host.activeThread = threadId;
    host.loadedContexts.set(threadId, context.digest);
    host.hydrate(result.thread, before);
    // A client ID in the persisted user item is the exact correlation supplied
    // to turn/start. Never infer acceptance from matching message text.
    let reconciled = false;
    for (const [requestId, submission] of Object.entries(record.submissions ?? {})) {
      if (submission.threadId !== threadId || !needsSubmissionReview(submission)) continue;
      submission.reviewRequired = true;
      const matched = (result.thread.turns ?? []).find(turn => submission.kind === 'steer'
        ? (turn.items ?? []).some(item => item.type === 'userMessage' && item.clientId === requestId)
        : submission.kind === 'compact'
          ? turn.id === submission.turnId && (turn.items ?? []).some(item => item.type === 'contextCompaction')
          : turn.id === submission.turnId || (turn.items ?? []).some(item => item.type === 'userMessage' && item.clientId === requestId));
      submission.foundInHistory = Boolean(matched);
      if (matched) {
        submission.turnId = matched.id;
        submission.status = matched.status === 'inProgress' ? 'accepted' : matched.status;
        if (submission.kind) submission.receiptStatus = 'accepted';
        if (matched.status === 'completed' && !matched.error) submission.reviewRequired = false;
      }
      reconciled = true;
    }
    if (reconciled) await host.persistSubmissions();
    host.assertConnection(resumeEpoch, record, rpc);
    for (const turn of result.thread.turns ?? []) this.rememberTurn(threadId, turn);
    const running = (result.thread.turns ?? []).find(turn => turn.status === 'inProgress' && !TERMINAL_TURNS.has(this.rememberedTurn(threadId, turn.id)));
    if (!host.runningTurns.has(threadId)) host.setRunningTurn(threadId, running?.id);
    if (!host.runningTurns.has(threadId)) {
      await this.reconcileInterruptedThread(record, threadId, { historyTurns: result.thread.turns ?? [], source: 'resume' });
    }
    host.clearIssue();
    host.publish();
    return host.state();
  }

  /**
   * Resolve the last redacted user prompt with explicit separation between
   * display preview (`preview`), full retryable text (`full`), truncation flag,
   * and attachment presence so retry never silently drops attachments or clips text.
   * @param {object} record
   * @param {string} threadId
   * @param {Array<object>} [dbMessages]
   * @returns {{ preview: string | null, full: string | null, truncated: boolean, hasAttachments: boolean }}
   */
  resolveLastUserPrompt(record, threadId, dbMessages = []) {
    const host = this.host;
    const secrets = host.secrets();
    const latestSubmission = Object.values(record?.submissions ?? {})
      .findLast(s => !s.kind && s.threadId === threadId) ?? null;

    const remembered = host.lastPrompts?.get(threadId);
    if (remembered && typeof remembered === 'object') {
      const full = typeof remembered.full === 'string' ? redact(remembered.full.trim(), secrets) : '';
      const preview = full ? full.slice(0, 2000) : (typeof remembered.preview === 'string' ? redact(remembered.preview.trim(), secrets).slice(0, 2000) : null);
      const hasAttachments = Boolean(remembered.hasAttachments || latestSubmission?.hasAttachments);
      const truncated = Boolean(remembered.truncated);
      if (full || preview || hasAttachments) {
        return { preview: preview || null, full: full || null, truncated, hasAttachments };
      }
    } else if (typeof remembered === 'string' && remembered.trim()) {
      const full = redact(remembered.trim(), secrets);
      return {
        preview: full.slice(0, 2000),
        full,
        truncated: false,
        hasAttachments: Boolean(latestSubmission?.hasAttachments),
      };
    }

    const lastItem = (host.items.get(threadId) ?? [])
      .findLast(item => item?.role === 'user' && ((typeof item.text === 'string' && item.text.trim()) || item.images?.length));
    if (lastItem) {
      const rawText = typeof lastItem.text === 'string' ? lastItem.text.trim() : '';
      const full = rawText ? redact(rawText, secrets) : '';
      const hasAttachments = Boolean(
        latestSubmission?.hasAttachments
        || lastItem.images?.length
        || /\n\n附件：/.test(rawText),
      );
      const truncated = Boolean(lastItem.truncated?.text);
      return {
        preview: full ? full.slice(0, 2000) : null,
        full: truncated ? null : (full || null),
        truncated,
        hasAttachments,
      };
    }

    const lastDbMsg = dbMessages.findLast(msg => msg?.role === 'user' && typeof msg.text === 'string' && msg.text.trim());
    if (lastDbMsg) {
      const rawText = lastDbMsg.text.trim();
      const full = redact(rawText, secrets);
      const hasAttachments = Boolean(
        latestSubmission?.hasAttachments
        || lastDbMsg.meta?.images?.length
        || /\n\n附件：/.test(rawText),
      );
      const truncated = Boolean(lastDbMsg.meta?.truncated?.text);
      return {
        preview: full.slice(0, 2000),
        full: truncated ? null : full,
        truncated,
        hasAttachments,
      };
    }

    if (latestSubmission && (typeof latestSubmission.promptPreview === 'string' || latestSubmission.hasAttachments)) {
      const preview = typeof latestSubmission.promptPreview === 'string'
        ? redact(latestSubmission.promptPreview.trim(), secrets).slice(0, 2000)
        : null;
      const truncated = Boolean(latestSubmission.promptTruncated);
      const hasAttachments = Boolean(latestSubmission.hasAttachments);
      return {
        preview: preview || null,
        full: truncated ? null : (preview || null),
        truncated,
        hasAttachments,
      };
    }

    return { preview: null, full: null, truncated: false, hasAttachments: false };
  }

  /**
   * Compatibility helper returning the redacted display preview of the last user prompt.
   * @param {object} record
   * @param {string} threadId
   * @param {Array<object>} [dbMessages]
   * @returns {string | null}
   */
  findLastUserPrompt(record, threadId, dbMessages = []) {
    return this.resolveLastUserPrompt(record, threadId, dbMessages).preview;
  }

  /**
   * Reconcile interrupted turns and intent-ledger locks per thread (strictly serialized
   * per `threadId` to eliminate concurrent connect/resume races).
   *
   * Safety invariants:
   * - NEVER silently acknowledges unconfirmed write actions (`detectedPendingWrite === true`)
   *   or when authoritative `historyTurns` is absent (`historyTurns === null`).
   * - Only treats `'completed'` and `'declined'` (never `'interrupted'` or unknown) as
   *   safely closed actions.
   * - Never downgrades an existing `interrupted_write_reconciled` warning on a second reconcile.
   *
   * @param {object} record
   * @param {string} threadId
   * @param {{ historyTurns?: Array<object> | null, source?: string, expectedEpoch?: number | null }} [options]
   * @returns {Promise<object | null>}
   */
  reconcileInterruptedThread(record, threadId, options = {}) {
    if (!record || !threadId) return Promise.resolve(null);
    const prev = this.reconcileQueues.get(threadId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this._reconcileInterruptedThreadSerial(record, threadId, options));
    this.reconcileQueues.set(threadId, run);
    run.finally(() => {
      if (this.reconcileQueues.get(threadId) === run) {
        this.reconcileQueues.delete(threadId);
      }
    });
    return run;
  }

  async _reconcileInterruptedThreadSerial(record, threadId, { historyTurns = null, source = 'resume', expectedEpoch = null } = {}) {
    const host = this.host;
    const epoch = expectedEpoch ?? host.connectionEpoch;
    const stillValid = () => !host.closed
      && record === host.store.selected
      && !host.runningTurns.has(threadId)
      && !host.backgroundSessions?.has(threadId)
      && (source === 'init' || host.connectionEpoch === epoch);

    if (!stillValid()) return null;

    await host.intentLedger.recover(threadId);
    if (!stillValid()) return null;

    const pendingEntries = host.intentLedger.review(threadId);
    const uncertainSubmissions = Object.entries(record.submissions ?? {})
      .filter(([, s]) => s.threadId === threadId && !s.kind && needsSubmissionReview(s));
    host.recoveryNotices ??= new Map();
    const existingNotice = host.recoveryNotices.get(threadId) ?? null;

    if (!pendingEntries.length && !uncertainSubmissions.length && !existingNotice) {
      return null;
    }

    let dbMessages = [];
    let dbTurns = [];
    try {
      if (host.primaryDb?.db) {
        const dbSession = host.primaryDb.findSessionByLegacy(record.id, threadId)
          ?? host.primaryDb.findSessionByExternalThread(threadId)
          ?? null;
        if (dbSession) {
          dbMessages = host.primaryDb.getSessionMessages(dbSession.id, { limit: 200, hydrateBlobs: false });
          dbTurns = host.primaryDb.listTurns(dbSession.id, 50);
        }
      }
    } catch { /* best-effort read-only reconciliation against primaryDb */ }

    const completedActionIds = new Set();
    for (const turn of historyTurns ?? []) {
      for (const item of turn?.items ?? []) {
        if (item?.id && SAFELY_CLOSED_ACTION_STATUSES.has(item.status)) {
          completedActionIds.add(item.id);
        }
      }
    }
    for (const item of host.items.get(threadId) ?? []) {
      if (item?.id && SAFELY_CLOSED_ACTION_STATUSES.has(item.status)) {
        completedActionIds.add(item.id);
      }
    }
    for (const msg of dbMessages) {
      const msgItemId = msg?.meta?.itemId ?? msg?.id;
      if (msgItemId && SAFELY_CLOSED_ACTION_STATUSES.has(msg.status)) {
        completedActionIds.add(msgItemId);
      }
    }

    const unresolvedWriteEntries = pendingEntries.filter(
      entry => entry.actionId !== 'turn-dispatch' && !completedActionIds.has(entry.actionId),
    );
    const detectedPendingWrite = unresolvedWriteEntries.length > 0;
    const hasAuthoritativeHistory = Array.isArray(historyTurns);

    // Only auto-acknowledge intent-ledger locks when authoritative history is available
    // AND zero unconfirmed non-fence write actions remain. Never silently clear locks
    // during `init()` / `connect()` (where `historyTurns === null`) or when writes are unresolved!
    if (pendingEntries.length && hasAuthoritativeHistory && !detectedPendingWrite) {
      if (!stillValid()) return null;
      await host.intentLedger.acknowledge(threadId);
      if (!stillValid()) return null;
    }

    const latestSubmission = Object.values(record.submissions ?? {}).findLast(s => !s.kind && s.threadId === threadId) ?? null;
    const matchedCompletedTurn = Boolean(
      latestSubmission?.turnId
      && (
        (historyTurns ?? []).some(t => t.id === latestSubmission.turnId && t.status === 'completed' && !t.error)
        || dbTurns.some(t => (t.engineTurnId === latestSubmission.turnId || t.id === latestSubmission.turnId) && t.status === 'completed' && !t.errorText)
      )
    );
    const remainingPending = host.intentLedger.review(threadId).length;
    if (matchedCompletedTurn && !detectedPendingWrite && !uncertainSubmissions.length && !remainingPending) {
      host.recoveryNotices.delete(threadId);
      return null;
    }

    // Never downgrade an existing high-alert write warning to a generic turn warning
    // on a subsequent reconciliation pass.
    const preserveHighAlert = existingNotice?.code === 'interrupted_write_reconciled' && !matchedCompletedTurn;
    const effectivePendingWrite = detectedPendingWrite || preserveHighAlert;

    const snapshotId = latestSubmission?.projectSnapshotId ?? existingNotice?.snapshotId ?? null;
    const canRollback = Boolean(snapshotId);
    const promptInfo = this.resolveLastUserPrompt(record, threadId, dbMessages);
    const lastPromptPreview = promptInfo.preview ?? existingNotice?.lastPromptPreview ?? existingNotice?.lastPrompt ?? null;
    const hasAttachments = Boolean(promptInfo.hasAttachments || existingNotice?.hasAttachments);
    const promptTruncated = Boolean(promptInfo.truncated || existingNotice?.promptTruncated);
    const lastPromptFull = (!hasAttachments && !promptTruncated)
      ? (promptInfo.full ?? existingNotice?.lastPromptFull ?? null)
      : null;
    const canDirectRetry = Boolean(lastPromptFull) && !hasAttachments && !promptTruncated;
    const draftFallback = !canDirectRetry;

    const notice = {
      code: effectivePendingWrite ? 'interrupted_write_reconciled' : 'interrupted_turn_reconciled',
      tone: effectivePendingWrite ? 'warning' : 'error',
      title: effectivePendingWrite ? '上次请求中断，存在未确认写入' : '上次请求在断网或重启时中断',
      message: effectivePendingWrite
        ? (canRollback
          ? '上次请求在断网或重启时中断，检测到未确认的命令或文件写入；建议先核对或回退到本轮前恢复点，确认后可直接重试或发送新消息。'
          : '上次请求在断网或重启时中断，检测到未确认的命令或文件写入；请核对文件改动后再重试或发送新消息。')
        : (canRollback
          ? '上次请求在断网或重启时中断，未检测到未完成的后台写入；可直接重试或回退到本轮前恢复点。'
          : '上次请求在断网或重启时中断，未检测到未完成的后台写入；可直接重试。'),
      threadId,
      canRetry: true,
      canDirectRetry,
      draftFallback,
      hasAttachments,
      promptTruncated,
      canRollback,
      snapshotId,
      lastPrompt: lastPromptPreview,
      lastPromptPreview,
      lastPromptFull,
      reconciledAt: new Date().toISOString(),
      source,
    };
    host.recoveryNotices.set(threadId, notice);
    return notice;
  }

  /**
   * Dismiss a thread's recovery notice and explicitly acknowledge residual stale intent locks.
   * @param {{ threadId?: string }} [params]
   */
  async dismissRecoveryNotice({ threadId, ...extra } = {}) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('关闭恢复提示包含不支持的参数。');
    const targetThread = threadId ?? host.activeThread;
    if (targetThread) {
      host.recoveryNotices?.delete(targetThread);
      if (!host.runningTurns.has(targetThread) && host.intentLedger.review(targetThread).length) {
        await host.intentLedger.acknowledge(targetThread);
      }
      if (!host.lastIssue?.threadId || host.lastIssue.threadId === targetThread) {
        host.clearIssue();
      }
    }
    host.publish();
    return host.state();
  }

  /**
   * One-click retry for an interrupted turn using the full non-truncated prompt.
   *
   * Atomicity guarantee: never mutates `record.submissions`, `intentLedger`, or
   * `recoveryNotices` before `this.send()` succeeds; if sending fails, all prior
   * recovery metadata remains completely intact.
   *
   * @param {{ threadId?: string, text?: string, requestId?: string }} [params]
   */
  async retryLastTurn({ threadId, text, requestId, ...extra } = {}) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('重试操作包含不支持的参数。');
    const targetThread = threadId ?? host.activeThread;
    if (!targetThread) throw new Error('请先打开需要重试的会话。');
    if (host.runningTurns.has(targetThread) || host.backgroundSessions?.has(targetThread)) {
      throw new Error('当前任务仍在运行，请等待或停止后再重试。');
    }
    const { record } = host.requireThreadConnection(targetThread);
    host.store.thread(record, targetThread);
    const notice = host.recoveryNotices?.get(targetThread) ?? null;
    const explicitText = typeof text === 'string' && text.trim() ? text : null;

    let prompt = explicitText;
    if (!prompt) {
      const promptInfo = this.resolveLastUserPrompt(record, targetThread);
      const needsDraftFallback = Boolean(
        notice?.canDirectRetry === false
        || notice?.draftFallback === true
        || notice?.hasAttachments
        || notice?.promptTruncated
        || promptInfo.hasAttachments
        || promptInfo.truncated,
      );
      if (needsDraftFallback) {
        throw Object.assign(
          new Error('上一条消息包含附件或内容过长，请先在输入框核对草稿后再发送。'),
          { code: 'RECOVERY_DRAFT_FALLBACK' },
        );
      }
      prompt = notice?.lastPromptFull ?? notice?.lastPrompt ?? promptInfo.full ?? null;
    }
    if (!prompt || !prompt.trim()) throw new Error('未找到可重试的上一条消息内容。');

    // Locate ONLY the single most recent target submission on this thread.
    const targetEntry = Object.entries(record.submissions ?? {})
      .findLast(([, s]) => !s.kind && s.threadId === targetThread && (needsSubmissionReview(s) || s.foundInHistory === true));
    const targetSubmissionId = targetEntry?.[0] ?? null;

    const sent = await this.send(
      {
        threadId: targetThread,
        text: prompt,
        requestId: typeof requestId === 'string' && ID.test(requestId) ? requestId : randomUUID(),
      },
      null,
      { allowRetryOfSubmissionId: targetSubmissionId },
    );

    // Clean up ONLY the targeted submission & stale recovery state AFTER send() succeeds.
    if (targetSubmissionId && record.submissions?.[targetSubmissionId]) {
      const targetSubmission = record.submissions[targetSubmissionId];
      const retriedAt = new Date().toISOString();
      targetSubmission.reviewedAt = targetSubmission.reviewedAt ?? retriedAt;
      targetSubmission.reviewRequired = false;
      targetSubmission.retriedAt = retriedAt;
      await host.persistSubmissions();
    }
    host.recoveryNotices?.delete(targetThread);
    if (host.intentLedger.review(targetThread).length) {
      await host.intentLedger.acknowledge(targetThread);
    }
    host.publish();
    return sent;
  }

  async reviewSubmission({ threadId, requestId, ...extra }) {
    const host = this.host;
    const { record } = host.requireConnection();
    if (Object.keys(extra).length) throw new Error('核对操作包含不支持的参数。');
    host.store.thread(record, threadId);
    if (threadId !== host.activeThread || host.activeTurn) throw new Error('请先恢复原会话并等待当前任务结束，再核对提交。');
    const submission = record.submissions?.[requestId];
    if (!submission || submission.threadId !== threadId || !needsSubmissionReview(submission)) throw new Error('此提交无需核对或不属于当前会话。');
    if (submission.foundInHistory == null) throw new Error('请先恢复会话核对历史结果。');
    submission.reviewedAt = new Date().toISOString();
    submission.reviewRequired = false;
    host.recoveryNotices?.delete(threadId);
    await host.store.save();
    host.clearIssue();
    host.publish();
    return host.state();
  }

  async attachmentInputs(attachments) {
    if (!Array.isArray(attachments) || attachments.length > 8) throw new Error('附件最多添加 8 个文件。');
    const inputs = [], names = [], keys = [], filePaths = [], recovery = [];
    let imageCharacters = 0;
    for (const item of attachments) {
      if (typeof item?.image === 'string') {
        imageCharacters += item.image.length;
        const payload = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/.exec(item.image);
        if (imageCharacters > 24 * 1024 * 1024 || !payload) throw new Error('图片格式不支持或粘贴、拖入的图片合计超过 18 MiB。');
        const base64 = item.image.slice(payload[0].length);
        if (!base64 || base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('图片数据无效。');
        const name = typeof item.name === 'string' ? item.name.replace(/[\x00-\x1f/\\]/g, '').slice(0, 120) : '';
        names.push(name || '图片');
        recovery.push({ image: item.image, name: name || '图片' });
        keys.push(`image:${createHash('sha256').update(item.image).digest('hex')}`);
        inputs.push({ type: 'image', url: item.image });
        continue;
      }
      if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path) || item.path.length > 4096) throw new Error('附件路径无效。');
      const info = await fs.stat(item.path).catch(() => null);
      if (!info?.isFile()) throw new Error(`附件文件不存在或不是普通文件：${item.path}`);
      names.push(path.basename(item.path));
      const extension = /\.(png|jpe?g|gif|webp|bmp)$/i.exec(item.path)?.[1].toLowerCase();
      if (extension) {
        const mime = /^jpe?g$/.test(extension) ? 'jpeg' : extension;
        const prefix = `data:image/${mime};base64,`;
        const limit = Math.floor((24 * 1024 * 1024 - imageCharacters - prefix.length) / 4) * 3;
        if (!info.size || info.size > limit) throw new Error('图片合计最多 18 MiB。');
        const file = await fs.open(item.path, 'r');
        let data;
        try { data = await file.read(Buffer.alloc(info.size + 1), 0, info.size + 1, 0); }
        finally { await file.close(); }
        if (data.bytesRead !== info.size) throw new Error('图片读取过程中发生变化，请重新添加。');
        const url = prefix + data.buffer.subarray(0, data.bytesRead).toString('base64');
        imageCharacters += url.length;
        recovery.push({ image: url, name: path.basename(item.path) });
        keys.push(`image:${createHash('sha256').update(url).digest('hex')}`);
        inputs.push({ type: 'image', url });
      } else {
        keys.push(item.path);
        filePaths.push(item.path);
        recovery.push({ path: item.path });
      }
    }
    if (filePaths.length) inputs.push({ type: 'text', text: `用户在对话中添加了附件文件，请按需读取：\n${filePaths.join('\n')}`, text_elements: [] });
    return { inputs, names, keys, recovery };
  }

  sendTiming(trace, stage) {
    const acceptedMs = Math.round(performance.now() - trace.acceptedAt);
    this.host.emit('sendTiming', {
      id: trace.id,
      stage,
      acceptedMs,
      ...(trace.preparationMs !== null ? { sinceSubmitMs: trace.preparationMs + acceptedMs } : {}),
    });
  }

  async send({ threadId, text, requestId, attachments = [], requestedAt, comparison = false, modelChoice, shareHistoryWith, ...other }, background = null, internal = null) {
    const host = this.host;
    if (Object.keys(other).length || typeof comparison !== 'boolean') throw new Error('消息包含不支持的参数。');
    if (!background && !comparison && (host.isDaemonThread?.(threadId) || (host.useDaemonExecution?.() && !host.rpc))) {
      const attached = attachments?.length ? await this.attachmentInputs(attachments) : { inputs: [], names: [], keys: [], recovery: [] };
      return host.sendDaemonTurn({ threadId, text, requestId, attachments: attached.inputs });
    }
    let { rpc, record } = host.requireThreadConnection(threadId);
    const entry = host.store.thread(record, threadId);
    if (entry.archived) throw new Error('该会话已归档，取消归档后可发送。');
    if (!background && threadId !== host.activeThread) throw new Error('请先打开此会话。');
    if (typeof text !== 'string' || text.length > 50000) throw new Error('消息不能超过 50,000 个字符。');
    if (typeof requestId !== 'string' || !ID.test(requestId)) throw new Error('消息请求 ID 无效。');
    record.submissions ??= {};
    const attached = await this.attachmentInputs(attachments);
    await host.pendingConversationDefaults;
    if (!text.trim() && !attached.inputs.length) throw new Error('请输入消息或添加附件。');
    const digest = createHash('sha256').update(attached.keys.length ? `${text}\n${attached.keys.join('\n')}` : text).digest('hex');
    const existing = record.submissions[requestId];
    if (existing) {
      if (existing.kind || existing.threadId !== threadId || existing.digest !== digest) throw new Error('同一请求 ID 不能用于另一条消息。');
      return { ...existing, duplicate: true };
    }
    if (host.runningTurns.has(threadId)) throw new Error('当前任务仍在运行，请等待或停止后再发送。');
    if (this.rollovers.has(`${record.id}/${threadId}`)) throw new Error('正在准备会话接力，请稍后发送。');
    const hadWriteNoticeBeforeSend = host.recoveryNotices?.get(threadId)?.code === 'interrupted_write_reconciled';
    const preparationMs = Number.isSafeInteger(requestedAt) ? Date.now() - requestedAt : -1;
    const trace = {
      id: randomUUID(),
      acceptedAt: performance.now(),
      preparationMs: preparationMs >= 0 && preparationMs <= 600000 ? preparationMs : null,
    };
    this.sendTiming(trace, 'accepted');
    if (comparison && entry.permission !== 'read-only') throw new Error('模型对比只能在只读会话中运行。');
    const model = comparison ? entry.model ?? record.settings.model : host.effectiveModel(record, threadId);
    const paired = selectedChoice(host.store.index, entry);
    const foreground = !background && !comparison && !entry.backgroundPermission;
    if (paired || entry.contextRelayId || host.conversationEngines?.get(threadId) || modelChoice !== undefined || shareHistoryWith !== undefined) {
      host.requireRelaySelection();
      if (!foreground) throw new Error('此操作不支持更改会话的中转站。');
    }
    const target = foreground && host.relaySelection?.forSend(record, entry, model, modelChoice, shareHistoryWith);
    const remote = target && target.upstream.baseUrl !== record.settings.baseUrl;
    const info = target ? target.info : host.modelService.relayModel(record, model);
    if (attached.inputs.some(input => ['image', 'localImage'].includes(input.type)) && info?.image === false) {
      throw new Error('所选模型不支持图片。请换模型或移除图片后发送。');
    }
    const choice = entry.reasoning?.model === model && (entry.reasoning.relayId
      ? entry.reasoning.relayId === target?.choice.relayId : !remote) ? entry.reasoning : null;
    const defaults = host.store.index.conversationDefaults;
    const globalEffort = !entry.backgroundPermission && defaults && Object.hasOwn(defaults, 'effort');
    if (!globalEffort && choice?.effort) {
      const choiceCheck = resolveReasoningEffort(info, choice.effort, { allowUndeclared: Boolean(entry.backgroundPermission) });
      if (!choiceCheck.allowed) throw new Error('此会话的推理档位当前不可用，请刷新模型列表或重新选择。');
    }
    const preference = globalEffort ? defaults.effort : choice ? choice.effort : record.settings.reasoningEffort;
    const allowUndeclared = Boolean(globalEffort || entry.backgroundPermission);
    const effortCheck = resolveReasoningEffort(info, preference, { allowUndeclared });
    if (globalEffort && preference != null && !effortCheck.allowed) {
      throw new Error('当前模型不支持所选推理档位，请重新选择推理档位或切换模型。');
    }
    const effort = effortCheck.effort;
    const execution = host.effectiveSettings(record, threadId);
    if (background) execution.executionMode = background.permission;
    if (comparison) execution.executionMode = 'read-only';
    // The engine keeps an explicit effort sticky within a loaded thread. A
    // fresh resume with the chosen model and clean config removes that value.
    if (target && ((!effort && host.engineReasoning.has(threadId))
      || host.conversationEngines.get(threadId)?.relayId !== target.choice.relayId)) {
      await host.conversationEngines.release(threadId);
      host.loadedContexts.delete(threadId);
    } else if ((!effort && host.engineReasoning.has(threadId)) || this.isSharedThreadRetired(rpc, threadId)) {
      const retiredShared = this.isSharedThreadRetired(rpc, threadId);
      if (background) {
        throw new Error(retiredShared
          ? '此会话上次请求状态未明，请等待当前其他任务结束并在前台重连后再继续。'
          : '此会话需要在前台重新连接以应用推理偏好。');
      }
      if (host.runningTurns.size) {
        throw new Error(retiredShared
          ? '此会话上次请求状态未明，请等待当前其他任务结束后自动重连再继续。'
          : '此会话需要重连以应用推理偏好。请等待后台任务结束后再发送。');
      }
      const epoch = host.connectionEpoch;
      await host.disconnect();
      host.assertConnection(epoch + 1, record);
      await host.connect();
      host.assertConnection(epoch + 1, record);
      await host.resumeThread({ threadId });
      ({ rpc, record } = host.requireThreadConnection(threadId));
    }
    const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
    const writer = host.projectService.writerAt(record, workspacePath, threadId, true);
    const policy = executionPolicy(execution);
    const writable = policy.sandbox !== 'read-only';
    if (writer && writable) {
      throw Object.assign(new Error('项目目录已有写入任务，请待其完成。'), { code: 'WORKSPACE_BUSY' });
    }
    if (writable) {
      this.requireHeavySlot();
      await requireDiskBudget(host.store.root, host.diskBudget);
    }
    const parallelReadOnly = writer && policy.sandbox === 'read-only';
    if ((parallelReadOnly || comparison || entry.analysisOnly || (defaults?.permission === 'read-only' && policy.sandbox === 'read-only'))
      && executionPolicy(record.settings).mcp === 'auto' && host.mcp?.index.servers.some(server => server.enabled)) {
      throw Object.assign(new Error('当前工具允许自动执行。请等占用目录的任务结束，或在独立工作区运行。'), {
        code: 'WORKSPACE_BUSY', threadId,
      });
    }
    const context = host.knowledgeService.taskContext(workspacePath, projectId, entry);
    if (host.loadedContexts.get(threadId) !== context.digest) {
      try {
        if (background) {
          if (host.loadedContexts.has(threadId)) throw new Error('项目上下文已更新，请先在前台重新打开此会话。');
          const epoch = host.connectionEpoch;
          const result = await rpc.resumeThread({ threadId, ...host.threadOptions(record, threadId), cwd: workspacePath, approvalPolicy: 'never', sandbox: policy.sandbox });
          host.assertConnection(epoch, record, rpc);
          if (result.thread.id !== threadId || (result.thread.modelProvider && !ACCEPTED_MODEL_PROVIDERS.has(result.thread.modelProvider))) throw new Error('恢复的会话归属与当前中转不一致。');
          host.hydrate(result.thread);
          host.loadedContexts.set(threadId, context.digest);
        } else await host.resumeThread({ threadId });
      }
      catch (error) {
        if (error.code === 'STALE_CONNECTION') throw error;
        throw Object.assign(new Error(`无法恢复会话：${error.message}`), { code: 'CONVERSATION_RESUME', threadId });
      }
      ({ rpc, record } = host.requireThreadConnection(threadId));
      if (host.runningTurns.has(threadId)) throw new Error('恢复的会话还有任务在运行，请先停止或等待完成。');
    }
    const unresolvedWrites = host.intentLedger.review(threadId).filter(item => item.actionId !== 'turn-dispatch');
    if (unresolvedWrites.length && (background != null || !hadWriteNoticeBeforeSend)) {
      if (background == null && host.recoveryNotices?.get(threadId)?.code !== 'interrupted_write_reconciled') {
        await this.reconcileInterruptedThread(record, threadId, {
          source: 'send',
          expectedEpoch: host.connectionEpoch,
        });
      }
      host.publish();
      throw Object.assign(
        new Error(
          background != null
            ? '此会话存在上次中断后尚未确认的写入操作，后台任务已暂停派发，请先在前台核对后再继续。'
            : '此会话存在上次中断后尚未确认的写入操作，请先核对恢复提示后再继续发送。',
        ),
        { code: 'UNCONFIRMED_WRITE_REVIEW_REQUIRED', threadId },
      );
    }
    if (target) {
      // A cold resume may have revealed history that was not in the local cache.
      host.relaySelection.forSend(record, entry, model, target.choice, shareHistoryWith);
      const engine = host.conversationEngines.get(threadId);
      if (engine?.rpc !== rpc || engine.relayId !== target.choice.relayId) throw staleConnection();
      engine.model = model;
      engine.info = info;
    }
    const previousEntry = Object.entries(record.submissions).findLast(([, submission]) => !submission.kind && submission.threadId === threadId);
    const previousId = previousEntry?.[0] ?? null;
    const previous = previousEntry?.[1] ?? null;
    const retryBypass = Boolean(internal?.allowRetryOfSubmissionId && internal.allowRetryOfSubmissionId === previousId);
    if (previous?.digest === digest && !previous.retriedAt && !retryBypass && (needsSubmissionReview(previous) || previous.foundInHistory === true)) {
      throw new Error('这是上次出错时发送的同一条消息。可以发新消息，让我先检查上次任务。');
    }
    const epoch = host.connectionEpoch;
    host.projectSnapshotBusy = true;
    host.publish();
    let checkpoint;
    this.sendTiming(trace, 'snapshot_started');
    try {
      // A shared directory may already be changing. Only the first overlapping
      // task captures a project-wide restore point, respecting the user's snapshot policy.
      const snapshotPolicy = host.store.index.conversationDefaults?.autoSnapshot ?? 'always';
      const managed = host.store.index.projects[projectId]?.worktree;
      if (managed) {
        const project = host.projectService.worktreeList().find(item => item.id === projectId);
        await host.projectService.worktrees.repositories(project);
      }
      const shouldSnapshot = !managed && !writer && (snapshotPolicy === 'always' || (snapshotPolicy === 'writable' && writable));
      if (shouldSnapshot) {
        checkpoint = await host.projectSnapshots.create({
          projectId,
          root: workspacePath,
          task: { requestId, threadId, profileId: record.id, label: redact(text.trim(), host.secrets()).replace(/\s+/g, ' ').slice(0, 120) },
        });
      }
      host.assertConnection(epoch, record, rpc);
      this.sendTiming(trace, 'snapshot_ready');
    } catch (error) {
      this.sendTiming(trace, 'snapshot_failed');
      throw error;
    } finally {
      host.projectSnapshotBusy = false;
      host.publish();
    }
    const hasAttachments = attached.inputs.some(input => input.type !== 'text') || attached.names.length > 0;
    const redactedFull = redact(text.trim(), host.secrets());
    const promptTruncated = redactedFull.length > 2000;
    const promptPreview = redactedFull.slice(0, 2000);
    if (redactedFull || hasAttachments) {
      host.lastPrompts?.set(threadId, {
        full: redactedFull,
        preview: promptPreview,
        truncated: promptTruncated,
        hasAttachments,
      });
    }
    const submission = {
      threadId,
      digest,
      ...(promptPreview ? { promptPreview } : {}),
      ...(promptTruncated ? { promptTruncated: true } : {}),
      ...(hasAttachments ? { hasAttachments: true } : {}),
      ...(target && { relayId: target.choice.relayId, model }),
      status: 'starting',
      turnId: null,
      ...(checkpoint ? { projectSnapshotId: checkpoint.id } : {}),
      context: { digest: context.digest, revision: context.revision, memoryIds: context.memoryIds },
    };
    host.autoMemoryMarks.set(threadId, new Set((host.items.get(threadId) ?? []).map(executionItemKey)));
    record.submissions[requestId] = submission;
    const pending = { rpc, record, epoch, threadId, submission, observedTurnId: null, trace };
    host.pendingSubmission = pending;
    host.tracedSubmission = pending;
    try {
      await host.persistSubmissions(); // Persist intent before handing work to the engine.
      host.assertConnection(epoch, record, rpc);
      if (background) {
        await background.beforeDispatch({ permission: execution.executionMode, model, reasoningEffort: effort });
        host.assertConnection(epoch, record, rpc);
      }
      host.runningExecution.set(threadId, execution);
      host.setRunningTurn(threadId, 'starting');
      const items = host.items.get(threadId) ?? [];
      const preview = messageImages(attached.inputs);
      items.push({
        id: `local-${requestId}`,
        clientId: requestId,
        type: 'userMessage',
        role: 'user',
        text: attached.names.length ? `${text}\n\n附件：${attached.names.join('、')}` : text,
        ...(preview.length ? { images: preview } : {}),
      });
      host.items.set(threadId, items.slice(-EXECUTION_LIMITS.items));
      host.localConversations.observe(record, threadId, host.items.get(threadId), host.secrets());
      if (isDefaultThreadTitle(entry.title) && !entry.titleLockedByUser) {
        const scrubbedFull = scrubTitleSecrets(text.trim(), host.secrets()).replace(/\s+/g, ' ').trim();
        const provisional = buildProvisionalTitle(scrubbedFull, host.secrets(), 42);
        if (provisional) {
          entry.title = provisional;
          if (!background && !remote && shouldAutoTitle(entry, scrubbedFull)) {
            entry.autoTitleAttempted = true;
            host.scheduleAutoTitle?.(record, threadId, scrubbedFull, model);
          }
        }
      }
      host.requestOutcomes.set(`${record.id}/${threadId}`, 'submitted');
      if (!background) host.clearIssue();
      host.publish();
      if (effort) host.engineReasoning.add(threadId);
      this.sendTiming(trace, 'turn_dispatched');
      const input = text.trim() ? [{ type: 'text', text, text_elements: [] }, ...attached.inputs] : attached.inputs;
      const fence = { threadId, turnId: requestId, actionId: 'turn-dispatch', kind: 'command' };
      if (writable) {
        await host.intentLedger.record({ ...fence, state: 'dispatched' });
        host.assertConnection(epoch, record, rpc);
      }
      if (background) {
        await background.beforeDispatch({ permission: execution.executionMode, model, reasoningEffort: effort });
        host.assertConnection(epoch, record, rpc);
      }
      const result = await rpc.startTurn({
        threadId,
        model,
        ...(background ? { cwd: workspacePath } : {}),
        clientUserMessageId: requestId,
        input,
        ...(effort ? { effort } : {}),
        summary: 'none',
        approvalPolicy: parallelReadOnly ? 'never' : policy.approval,
        sandboxPolicy: policy.sandboxPolicy,
      });
      host.assertConnection(epoch, record, rpc);
      if (!result?.turn?.id) throw new Error('引擎没有返回任务 ID，请恢复会话核对，勿直接重复发送。');
      if (pending.observedTurnId && pending.observedTurnId !== result.turn.id) throw new Error('任务回执与运行回合不一致，请恢复会话核对。');
      submission.turnId = result.turn.id;
      this.sendTiming(trace, 'turn_acknowledged');
      const turnStatus = this.rememberTurn(threadId, result.turn) ?? result.turn.status;
      if (writable && TERMINAL_TURNS.has(turnStatus)) {
        await host.intentLedger.record({ ...fence, state: ['completed', 'interrupted'].includes(turnStatus) ? turnStatus : 'failed' });
      }
      submission.status = turnStatus === 'inProgress' ? 'accepted' : turnStatus;
      if (target) entry.contextRelayId = target.choice.relayId;
      if (!paired && (submission.status === 'accepted' || submission.status === 'completed')) record.lastUsedModel = model;
      // A very short turn can complete before the response arrives.
      if (host.runningTurns.get(threadId) === 'starting') host.setRunningTurn(threadId, turnStatus === 'inProgress' ? result.turn.id : null);
      if (turnStatus === 'inProgress') this.flushPendingCancel(rpc, threadId, result.turn.id);
      else host.pendingCancels.delete(threadId);
      await host.persistSubmissions();
      host.assertConnection(epoch, record, rpc);
      // Only after the new turn is accepted and persisted, clear any prior recovery
      // notice and acknowledge stale `needs_review` locks (never touching the active
      // turn's fresh `dispatched` fence).
      host.recoveryNotices?.delete(threadId);
      if (host.intentLedger.review(threadId).length) {
        await host.intentLedger.acknowledge(threadId);
      }
      host.publish();
      return { ...submission };
    } catch (error) {
      host.pendingCancels.delete(threadId);
      submission.status = 'uncertain';
      submission.reviewRequired = true;
      const ownedEngine = !background && host.isConnection(epoch, record, rpc)
        ? host.conversationEngines?.detach(threadId, rpc)
        : null;
      const disconnecting = ownedEngine ? ownedEngine.rpc.disconnect().catch(() => {}) : null;
      if (ownedEngine) {
        host.setRunningTurn(threadId, null);
      } else if (host.isConnection(epoch, record, rpc)) {
        // Isolate immediately before awaiting persistence so late approvals/events cannot slip through.
        host.setRunningTurn(threadId, null);
        this.retireSharedThread(rpc, threadId);
      }
      try {
        await host.persistSubmissions();
      } finally {
        await disconnecting;
      }
      // Do not retry ambiguous work automatically. Reconnect/resume is the recovery path.
      const failure = new Error(`${error.message} 上次任务出现错误，可以发送新消息继续。`);
      if (ownedEngine) {
        if (host.isConnection(epoch, record)) host.publish();
      } else if (!background && host.isConnection(epoch, record, rpc) && !this.hasOtherRunningTurns(threadId)) {
        const stopping = host.disconnect(), retiredEpoch = host.connectionEpoch;
        await stopping;
        if (host.isConnection(retiredEpoch, record) && !host.rpc) host.error(failure);
      } else if (host.isConnection(epoch, record, rpc)) {
        host.publish();
      }
      throw failure;
    } finally {
      if (host.pendingSubmission === pending) host.pendingSubmission = null;
    }
  }

  flushPendingCancel(rpc, threadId, turnId) {
    const host = this.host;
    if (!turnId || turnId === 'starting' || !host.pendingCancels.delete(threadId)) return false;
    const interruptKey = JSON.stringify([threadId, turnId]);
    if (host.interruptingTurns.has(interruptKey)) return true;
    host.interruptingTurns.add(interruptKey);
    if (host.interruptingTurns.size > EXECUTION_LIMITS.items * 2) host.interruptingTurns.delete(host.interruptingTurns.values().next().value);
    for (const [token, approval] of host.approvals) {
      if (approval.threadId === threadId && (!approval.turnId || approval.turnId === turnId)) host.approvals.delete(token);
    }
    void rpc.interruptTurn({ threadId, turnId }).catch(() => { host.interruptingTurns.delete(interruptKey); });
    return true;
  }

  async interrupt({ threadId: expectedThreadId, expectedTurnId } = {}) {
    const host = this.host;
    const activeTarget = expectedThreadId ?? host.activeThread;
    if (host.isDaemonThread?.(activeTarget) || (host.useDaemonExecution?.() && !host.rpc)) {
      return host.interruptDaemonTurn({ threadId: activeTarget });
    }
    const { rpc, record } = host.requireThreadConnection(host.activeThread);
    const epoch = host.connectionEpoch, threadId = host.activeThread, turnId = host.activeTurn;
    if (expectedTurnId === 'starting' && expectedThreadId === threadId && turnId === 'starting') {
      host.pendingCancels.add(threadId);
      void host.followups.holdThread({ profileId: record.id, threadId }).catch(() => {});
      host.publish();
      return host.state();
    }
    if ((expectedThreadId !== undefined || expectedTurnId !== undefined)
        && (expectedThreadId !== threadId || expectedTurnId !== turnId || !turnId || turnId === 'starting')) {
      throw new Error('目标任务已结束或改变，请查看当前会话。');
    }
    host.store.thread(record, threadId);
    if (!turnId && host.pendingSubmission?.rpc !== rpc) throw new Error('当前没有可停止的任务。');
    if (!turnId || turnId === 'starting') {
      if (this.hasOtherRunningTurns(threadId)) throw new Error('此任务还没有收到运行回执，请稍后再停止。');
      // The protocol requires an actual turn ID. Retire this transport rather
      // than wait for start's response or guess which turn should be stopped.
      await host.disconnect();
      return host.state();
    }
    const interruptKey = JSON.stringify([threadId, turnId]);
    if (host.interruptingTurns.has(interruptKey)) return host.state();
    host.interruptingTurns.add(interruptKey);
    if (host.interruptingTurns.size > EXECUTION_LIMITS.items * 2) host.interruptingTurns.delete(host.interruptingTurns.values().next().value);
    for (const [token, approval] of host.approvals) {
      if (approval.threadId === threadId && (!approval.turnId || approval.turnId === turnId)) host.approvals.delete(token);
    }
    void host.followups.holdThread({ profileId: record.id, threadId }).catch(() => {});
    const interrupted = rpc.interruptTurn({ threadId, turnId });
    host.publish();
    try {
      await interrupted;
    } catch (error) {
      host.interruptingTurns.delete(interruptKey);
      throw error;
    }
    host.assertConnection(epoch, record, rpc);
    return host.state();
  }

  projectItem(item, options) {
    return projectExecutionItem(item, options);
  }

  upsert(threadId, item) {
    const host = this.host;
    host.items.set(threadId, upsertExecutionItem(host.items.get(threadId) ?? [], item));
    host.localConversations.observe(host.store.selected, threadId, host.items.get(threadId), host.secrets());
  }

  notification(record, { method, params: p = {} }, rpc = this.host.rpc, epoch = this.host.connectionEpoch) {
    const host = this.host;
    if (!rpc || !host.isConnection(epoch, record, rpc) || !record.threads.some(t => t.id === p.threadId)) return;
    if (this.isSharedThreadRetired(rpc, p.threadId)) return;
    if (method === 'serverRequest/resolved') {
      host.userQuestions?.resolved(p, rpc);
      return;
    }
    const traced = host.tracedSubmission;
    if (traced?.rpc === rpc && traced.threadId === p.threadId && p.turnId
        && p.turnId === (traced.submission.turnId ?? traced.observedTurnId) && !traced.trace.firstResponse
        && (method === 'item/agentMessage/delta' && p.delta || method === 'item/completed' && p.item?.type === 'agentMessage')) {
      traced.trace.firstResponse = true;
      this.sendTiming(traced.trace, 'first_response');
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage = projectTokenUsage(p.tokenUsage, p.turnId);
      if (usage) { host.recordTokenUsage(record.id, p.threadId, usage); host.publish(); }
      return;
    }
    if (TERMINAL_TURNS.has(this.rememberedTurn(p.threadId, p.turnId)) && (method === 'item/started' || method.endsWith('/delta') || method.endsWith('Delta'))) return;
    const intentKind = p.item?.type === 'commandExecution' ? 'command' : p.item?.type === 'fileChange' ? 'fileChange' : null;
    if (intentKind && p.turnId && p.item.id && ['item/started', 'item/completed'].includes(method)) {
      const state = method === 'item/started' ? 'dispatched' : p.item.status === 'completed' ? 'completed' : 'failed';
      void host.intentLedger.record({ threadId: p.threadId, turnId: p.turnId, actionId: p.item.id, kind: intentKind, state })
        .catch(error => { if (host.isConnection(epoch, record, rpc)) host.error(error); });
    }
    const compaction = host.threadCompactions.get(p.threadId);
    if (p.item?.type === 'contextCompaction') {
      if (method === 'item/started' && compaction?.status !== 'running') {
        host.compaction = { ...emptyCompaction(), status: 'running', threadId: p.threadId, turnId: p.turnId, source: 'automatic' };
      }
      if (method === 'item/completed' && compaction?.source === 'automatic' && compaction.turnId === p.turnId) {
        compaction.status = 'completed';
      }
    }
    const executionItems = reduceExecutionNotification(host.items.get(p.threadId) ?? [], method, p);
    if (executionItems !== null) {
      host.items.set(p.threadId, executionItems);
      if (!TERMINAL_TURNS.has(this.rememberedTurn(p.threadId, p.turnId)) && ['item/agentMessage/delta', 'item/started', 'item/completed'].includes(method) && (p.item?.type !== 'userMessage')) {
        host.requestOutcomes.set(`${record.id}/${p.threadId}`, 'responseReceived');
      }
    } else if (method === 'turn/started') {
      const status = this.rememberTurn(p.threadId, { ...p.turn, status: p.turn?.status ?? 'inProgress' });
      const runningTurn = host.runningTurns.get(p.threadId);
      if (!TERMINAL_TURNS.has(status) && (!runningTurn || runningTurn === 'starting' || runningTurn === p.turn?.id)) {
        if (p.turn?.id) {
          host.setRunningTurn(p.threadId, p.turn.id);
          this.flushPendingCancel(rpc, p.threadId, p.turn.id);
        }
        const pending = host.pendingSubmission;
        if (pending?.rpc === rpc && pending.threadId === p.threadId) {
          pending.observedTurnId = p.turn?.id ?? null;
          if (pending.trace && !pending.trace.started) {
            pending.trace.started = true;
            this.sendTiming(pending.trace, 'turn_started');
          }
        }
        if (compaction?.status === 'running' && !compaction.turnId) {
          compaction.turnId = p.turn?.id ?? null;
          const submission = record.submissions?.[compaction.requestId];
          if (submission?.kind === 'compact') {
            submission.turnId = compaction.turnId;
            void host.persistSubmissions().catch(error => { if (host.isConnection(epoch, record, rpc)) host.error(error); });
          }
        }
      }
    } else if (method === 'turn/completed') {
      this.rememberTurn(p.threadId, { ...p.turn, status: p.turn?.status ?? 'completed' });
      let changed = false;
      for (const [requestId, submission] of Object.entries(record.submissions ?? {})) {
        if (!submission.kind && submission.threadId === p.threadId && submission.turnId === p.turn?.id) {
          const state = ['completed', 'interrupted'].includes(p.turn?.status) ? p.turn.status : 'failed';
          void host.intentLedger.record({ threadId: p.threadId, turnId: requestId, actionId: 'turn-dispatch', kind: 'command', state })
            .catch(error => { if (host.isConnection(epoch, record, rpc)) host.error(error); });
        }
        if (submission.threadId === p.threadId && submission.turnId === p.turn?.id && !TERMINAL_TURNS.has(submission.status)) {
          if (submission.kind === 'steer' && submission.receiptStatus !== 'accepted') continue;
          submission.status = this.rememberedTurn(p.threadId, p.turn.id);
          changed = true;
        }
      }
      if (changed) void host.persistSubmissions().catch(error => { if (host.isConnection(epoch, record, rpc)) host.error(error); });
      if (compaction && compaction.turnId === p.turn?.id) {
        compaction.status = p.turn?.status === 'completed' && !p.turn?.error ? 'completed' : 'failed';
        compaction.error = p.turn?.error?.message ? redact(p.turn.error.message, host.secrets()) : null;
      }
      host.items.set(p.threadId, finishExecutionTurn(host.items.get(p.threadId) ?? [], p.turn));
      if (host.runningTurns.get(p.threadId) === p.turn?.id) host.setRunningTurn(p.threadId, null);
      for (const [token, a] of host.approvals) {
        if (a.threadId === p.threadId && (!a.turnId || a.turnId === p.turn?.id)) host.approvals.delete(token);
      }
      host.requestOutcomes.set(`${record.id}/${p.threadId}`, p.turn?.status === 'completed' && !p.turn?.error ? 'completed' : p.turn?.status === 'interrupted' ? 'interrupted' : 'failed');
      if (p.turn?.status === 'interrupted') {
        void host.followups.holdThread({ profileId: record.id, threadId: p.threadId }).catch(() => {});
      }
      if (p.turn?.error?.message && p.threadId === host.activeThread) host.setIssue(p.turn.error, { source: 'engine', threadId: p.threadId, turnId: p.turn.id });
      else if (p.threadId === host.activeThread && host.lastIssue?.turnId === p.turn?.id && p.turn?.status === 'completed') host.clearIssue();
      const engine = host.conversationEngines?.get(p.threadId);
      if (p.turn?.status === 'completed' && !p.turn?.error && (!engine || engine.baseUrl === record.settings.baseUrl)) {
        host.enqueueAutoMemory(record, p.threadId, p.turn?.id);
      }
    } else if (method === 'error') {
      if (p.threadId === host.activeThread) host.setIssue(p.error ?? new Error('引擎返回错误。'), { source: 'engine', threadId: p.threadId, turnId: p.turnId, willRetry: p.willRetry });
    } else return;
    host.localConversations.observe(record, p.threadId, host.items.get(p.threadId), host.secrets());
    if (method === 'turn/completed') {
      void host.localConversations.flush();
      void this.recoverRelayTurn(record, rpc, epoch, p, compaction).catch(error => {
        if (host.isConnection(epoch, record, rpc) && host.activeThread === p.threadId) host.error(error);
      });
    }
    if (STREAMING_DELTA_METHODS.has(method)) {
      const meta = DELTA_METHOD_META.get(method);
      host.emitDelta({
        kind: 'item.delta',
        profileId: record.id,
        threadId: p.threadId,
        turnId: p.turnId ?? null,
        itemId: p.itemId ?? null,
        field: meta?.field ?? 'text',
        delta: typeof p.delta === 'string' ? p.delta : '',
        ...(meta ? { itemType: meta.itemType, role: meta.role } : {}),
        ...(Number.isInteger(p.summaryIndex) ? { summaryIndex: p.summaryIndex } : {}),
        method,
      });
      host.publishDelta();
      return;
    }
    if (executionItems !== null) {
      const itemId = p.item?.id ?? p.itemId ?? (method === 'turn/diff/updated' ? `turn:${p.turnId}:diff` : method === 'turn/plan/updated' ? `turn:${p.turnId}:plan` : null);
      const upserted = itemId
        ? executionItems.findLast(item => item.id === itemId && (!p.turnId || !item.turnId || item.turnId === p.turnId))
        : null;
      host.emitDelta({
        kind: 'item.upsert',
        profileId: record.id,
        threadId: p.threadId,
        turnId: p.turnId ?? null,
        itemId,
        field: null,
        delta: null,
        ...(upserted ? { item: structuredClone(upserted) } : {}),
      });
    } else if (method === 'turn/started' || method === 'turn/completed') {
      host.emitDelta({
        kind: 'turn.status',
        profileId: record.id,
        threadId: p.threadId,
        turnId: p.turn?.id ?? null,
        itemId: null,
        field: 'status',
        delta: p.turn?.status ?? (method === 'turn/started' ? 'inProgress' : 'completed'),
      });
    }
    host.publish();
  }

  async recoverRelayTurn(record, rpc, epoch, { threadId, turn }, compaction) {
    const host = this.host;
    const matched = compaction?.turnId === turn?.id && Boolean(compaction);
    const succeeded = turn?.status === 'completed' && !turn?.error;
    const key = `${record.id}/${threadId}`;
    if (!matched && typeof host.recordRelayHealthOutcome === 'function') {
      const targetRelay = host.conversationEngines?.get?.(threadId)?.relayId ?? null;
      if (succeeded) {
        host.recordRelayHealthOutcome(targetRelay, { ok: true });
      } else if (turn?.status === 'failed' && turn?.error) {
        const errObj = turn.error && typeof turn.error === 'object' ? turn.error : null;
        const msg = String(errObj?.message ?? turn.error ?? '');
        const structuredStatus = [errObj?.httpStatus, errObj?.status, errObj?.statusCode, errObj?.data?.status]
          .map(v => Number(v))
          .find(n => Number.isInteger(n) && n >= 100 && n <= 599) ?? null;
        const httpCtxMatch = structuredStatus === null
          ? msg.match(/(?:HTTP\s*\/?\s*(?:\d\.\d\s+)?|status(?:\s+code)?[\s:=]+)([45]\d\d)\b/i)
          : null;
        const parsedHttp = structuredStatus ?? (httpCtxMatch ? Number(httpCtxMatch[1]) : null);
        const errCode = String(errObj?.code ?? '').toUpperCase();
        const isNetworkCode = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(errCode);
        const status = parsedHttp !== null
          ? parsedHttp
          : (gatewayTimeout(turn.error)
            ? 504
            : (isNetworkCode ? 'network' : (/(?:request\s+)?timed?\s*out|连接超时|请求超时/i.test(msg) ? 'timeout' : null)));
        if (status !== null) {
          host.recordRelayHealthOutcome(targetRelay, { ok: false, status });
        }
      }
    }
    if (matched && succeeded) await this.rememberCompaction(record, threadId, 'supported');
    if (matched && turn?.status === 'failed') {
      if (unsupportedCompaction(turn.error)) {
        await this.rememberCompaction(record, threadId, 'unsupported').catch(error => host.error(error));
      }
      await this.continueLocally(record, rpc, epoch, threadId, compaction);
    }
    if (!matched && gatewayTimeout(turn?.error)) {
      const previous = this.gatewayFailures.get(key);
      if (previous?.turnId === turn?.id) return;
      const count = (previous?.count ?? 0) + 1;
      this.gatewayFailures.set(key, { turnId: turn?.id, count });
      const usage = host.tokenUsage.get(key);
      const items = host.items.get(threadId) ?? [];
      const long = usage?.last?.inputTokens >= Math.min(16000, (usage?.modelContextWindow ?? 64000) / 4)
        || items.reduce((size, item) => size + (item.type === 'userMessage' || item.type === 'agentMessage' ? item.text?.length ?? 0 : 0), 0) >= 24000;
      const cached = usage?.last?.cachedInputTokens;
      const cold = cached == null || cached < usage.last.inputTokens / 4;
      const exhausted = /retry limit|exceeded retries|too many failed/i.test(turn.error?.message ?? '');
      if (long && cold && (count >= 2 || exhausted)) await this.continueLocally(record, rpc, epoch, threadId);
    } else if (!matched) this.gatewayFailures.delete(key);
    if (this.gatewayFailures.size > 256) this.gatewayFailures.delete(this.gatewayFailures.keys().next().value);
  }

  serverRequest(record, message, rpc = this.host.rpc, epoch = this.host.connectionEpoch) {
    const host = this.host;
    if (!rpc || !host.isConnection(epoch, record, rpc)) return;
    // JSON-RPC replies carry only an ID. Never reply twice or reuse a question
    // ID as an approval, even if the repeated request names a different method.
    if (host.userQuestions?.ownsRequest(rpc, message.id)) return;
    const p = message.params ?? {};
    if (this.isSharedThreadRetired(rpc, p.threadId)) {
      if (message.method === 'mcpServer/elicitation/request') rpc.respondApproval(message.id, { action: 'decline', content: null, _meta: null });
      else if (APPROVAL_METHODS.has(message.method)) rpc.respondApproval(message.id, { decision: 'decline' });
      else rpc.reject(message.id);
      return;
    }
    const mcpApproval = message.method === 'mcpServer/elicitation/request' && p.mode === 'form'
      && p._meta?.codex_approval_kind === 'mcp_tool_call'
      && p.requestedSchema?.type === 'object' && Object.keys(p.requestedSchema.properties ?? {}).length === 0
      && !(p.requestedSchema.required?.length) && host.mcp?.index.servers.some(s => s.id === p.serverName && s.enabled);
    // MCP elicitation is intentionally bound to the currently running turn. The
    // older file/command approval protocol can arrive just after the engine has
    // published completion (and the host test/real app may not have an active
    // turn at the instant the request is delivered), so preserve its existing
    // correlation fields without applying the stricter MCP-only guard.
    const runningTurn = host.runningTurns.get(p.threadId);
    const background = host.backgroundSessions?.get(p.threadId);
    if (background) return this.backgroundApproval(record, message, rpc, epoch, runningTurn, background);
    if (host.userQuestions && message.method === USER_INPUT_METHOD) {
      return host.userQuestions.receive(record, rpc, epoch, message);
    }
    const staleMcpTurn = mcpApproval && (!p.turnId || p.turnId !== runningTurn);
    if ((!APPROVAL_METHODS.has(message.method) && !mcpApproval) || !record.threads.some(t => t.id === p.threadId)
        || p.threadId !== host.activeThread && !runningTurn || staleMcpTurn
        || runningTurn && runningTurn !== 'starting' && p.turnId && p.turnId !== runningTurn
        || host.interruptingTurns.has(JSON.stringify([p.threadId, p.turnId]))
        || host.pendingCancels.has(p.threadId)) {
      rpc.reject(message.id);
      return;
    }
    if (host.sessionApprovals.has(p.threadId)) {
      rpc.respondApproval(message.id, message.method === 'mcpServer/elicitation/request' ? { action: 'accept', content: null, _meta: null } : { decision: 'accept' });
      return;
    }
    const token = randomUUID();
    host.approvals.set(token, {
      token,
      rpc,
      epoch,
      serverId: message.id,
      method: message.method,
      threadId: p.threadId,
      turnId: p.turnId ?? null,
      itemId: p.itemId ?? null,
      command: mcpApproval ? `${p.serverName} / ${p._meta.tool_name ?? p._meta.tool_title ?? '工具调用'}\n${JSON.stringify(p._meta.tool_params ?? {}, null, 2).slice(0, 16000)}` : p.command ?? null,
      cwd: p.cwd ?? null,
      reason: mcpApproval ? p.message : p.reason ?? (p.grantRoot ? `请求写入 ${p.grantRoot}` : null),
      grantRoot: p.grantRoot ?? null,
      networkApprovalContext: p.networkApprovalContext ?? null,
      additionalPermissions: p.additionalPermissions ?? null,
    });
    host.publish();
  }

  async backgroundApproval(record, { method, id, params }, rpc, epoch, runningTurn, background) {
    const host = this.host;
    const valid = () => host.isConnection(epoch, record, rpc)
      && host.backgroundSessions.get(params.threadId) === background
      && Boolean(host.runningTurns.get(params.threadId))
      && (host.runningTurns.get(params.threadId) === 'starting' || host.runningTurns.get(params.threadId) === params.turnId)
      && !host.pendingCancels.has(params.threadId)
      && !host.interruptingTurns.has(JSON.stringify([params.threadId, params.turnId]));
    let allowed = false;
    if ((background.permission === 'project' || background.permission === 'read-only') && runningTurn && params.turnId && params.itemId && valid() && APPROVAL_METHODS.has(method)) {
      try {
        const { project } = await host.background.lookup(params.threadId);
        const item = (host.items.get(params.threadId) ?? []).findLast(row => row.id === params.itemId
          && row.turnId === params.turnId && row.type === 'fileChange');
        if (path.relative(project.path, background.projectPath) === ''
            && await projectApprovalAllowed({ method, params, item, root: project.path, runtime: host.store.root, readOnly: background.permission === 'read-only' })
            && valid()) {
          await host.intentLedger.record({
            threadId: params.threadId, turnId: params.turnId, actionId: params.itemId,
            kind: method.startsWith('item/commandExecution') ? 'command' : 'fileChange', state: 'dispatched',
          });
          allowed = valid();
        }
      } catch (error) {
        if (host.isConnection(epoch, record, rpc)) host.error(error);
      }
    }
    if (!host.isConnection(epoch, record, rpc)) return;
    if (!allowed) {
      background.blocked = true;
      background.blockReason = '后台审批未通过项目安全核验，已自动拒绝该操作。';
    }
    if (method === 'mcpServer/elicitation/request') rpc.respondApproval(id, { action: 'decline', content: null, _meta: null });
    else if (APPROVAL_METHODS.has(method)) rpc.respondApproval(id, { decision: allowed ? 'accept' : 'decline' });
    else rpc.reject(id);
  }

  async approve({ token, decision }) {
    const host = this.host;
    const existingApproval = host.approvals.get(token);
    if (existingApproval?.daemonApprovalId && host.daemon) {
      return host.approveDaemonRequest({ token, decision });
    }
    const { rpc } = host.requireThreadConnection(host.activeThread);
    const approval = host.approvals.get(token);
    if (!approval || approval.threadId !== host.activeThread || approval.rpc !== rpc || approval.epoch !== host.connectionEpoch || !['accept', 'decline', 'acceptForSession'].includes(decision)) {
      throw new Error('审批已经失效或选择无效。');
    }
    if (decision === 'acceptForSession') host.sessionApprovals.add(approval.threadId);
    rpc.respondApproval(approval.serverId, approval.method === 'mcpServer/elicitation/request'
      ? { action: decision === 'decline' ? 'decline' : 'accept', content: null, _meta: null }
      : { decision: decision === 'acceptForSession' ? 'accept' : decision });
    host.approvals.delete(token);
    host.publish();
    return host.state();
  }
}
