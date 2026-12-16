import { randomUUID } from 'node:crypto';
import { readQuestions, encodeAnswers } from '../user-questions.mjs';
import { redact } from '../policy.mjs';

export const USER_INPUT_METHOD = 'item/tool/requestUserInput';
const validId = id => typeof id === 'string' && id.length <= 512 && !!id.trim();
const stale = () => new Error('这组问题已失效或会话已切换，请查看当前会话。');

// Codex 0.175 also sends some MCP approvals on this method. The model's
// request_user_input handler always supplies options and enables free text.
// Do not infer the request type from translated labels or Plan's blocking flag.
function isClarification({ id, options, allowOther }) {
  return allowOther && options.length > 0 && id !== 'skill_mcp_dependency_install'
    && !id.startsWith('mcp_tool_call_approval_') && !id.startsWith('codex-mcp-conversation-grant-');
}

// This service exists only when a foreground client explicitly supports replies.
// It never grants permissions, changes models, or treats time passing as a reply.
export class UserQuestions {
  // Different conversation engines can use the same JSON-RPC request ID.
  #requests = new Set();

  constructor(host) { this.host = host; }

  threadOptions() {
    return { config: { 'features.default_mode_request_user_input': true } };
  }

  #sameTurn(entry) {
    const host = this.host;
    const { epoch, rpc, record, threadId, turnId } = entry;
    return !rpc.closed && host.isConnection(epoch, record, rpc)
      && host.runningTurns.get(threadId) === turnId
      && !host.backgroundSessions.has(threadId);
  }

  #live(entry) {
    const { threadId, turnId } = entry;
    return this.#sameTurn(entry) && !this.host.pendingCancels.has(threadId)
      && !this.host.interruptingTurns.has(JSON.stringify([threadId, turnId]));
  }

  // Retire entries on turn changes, failed starts, interruption and transport loss.
  // A hidden conversation remains eligible until its own turn is actually retired.
  prune() {
    // An in-flight interrupt hides the controls. If the engine rejects the
    // interrupt, the same turn still needs its answer.
    for (const entry of this.#requests) if (!this.#sameTurn(entry)) this.#requests.delete(entry);
  }

  ownsRequest(rpc, id) {
    return [...this.#requests].some(entry => entry.rpc === rpc && entry.id === id && this.#sameTurn(entry));
  }

  state() {
    const threads = new Set(), userQuestions = [];
    for (const entry of this.#requests) {
      if (!entry.view || !this.#live(entry)) continue;
      threads.add(entry.threadId);
      if (entry.threadId === this.host.activeThread) userQuestions.push(entry.view);
    }
    return { userQuestions: structuredClone(userQuestions), questionThreads: [...threads] };
  }

  receive(record, rpc, epoch, { id, params }) {
    const host = this.host;
    const { threadId, turnId, itemId, isBlocking = true, questions } = params ?? {};
    const entry = { record, rpc, epoch, threadId, turnId, itemId, id };
    const thread = record.threads.find(t => t.id === threadId);
    if (!host.isConnection(epoch, record, rpc) || rpc.closed) return;
    if (!Number.isSafeInteger(id) && !validId(id)) return;
    this.prune();
    // The coordinator has already filtered replays of question requests.
    if ([...host.approvals.values()].some(a => a.rpc === rpc && a.serverId === id)) return;
    if (!thread || thread.archived || thread.backgroundPermission || !validId(threadId) ||
        !validId(turnId) || turnId === 'starting' || !validId(itemId) ||
        typeof isBlocking !== 'boolean' || !this.#live(entry)) {
      rpc.reject(id, '当前任务无法接收这个问题。');
      return;
    }
    for (const earlier of this.#requests) {
      if (earlier.threadId === threadId && earlier.turnId === turnId && earlier.itemId === itemId) {
        rpc.reject(id, '这个提问已接收，请勿重复提交。');
        return;
      }
    }
    let normalized;
    try {
      normalized = readQuestions('codex', questions);
    } catch {
      rpc.reject(id, '无法接收这组问题，请检查问题格式，不要收集私密信息。');
      return;
    }
    if (!normalized.every(isClarification)) {
      rpc.reject(id, '此请求不属于普通提问，不能在这里批准操作。');
      return;
    }
    entry.view = { token: randomUUID(), threadId, turnId, itemId, isBlocking, questions: normalized };
    this.#requests.add(entry);
    host.publish();
  }

  resolved({ threadId, requestId }, rpc) {
    const entry = [...this.#requests].find(item => item.rpc === rpc && item.id === requestId);
    if (!entry?.view || entry.threadId !== threadId) return;
    // Keep only a tombstone for this turn. A late duplicate cannot re-open the UI.
    entry.view = null;
    this.host.publish();
  }

  answer(payload) {
    if (!payload || typeof payload.token !== 'string' ||
        Object.keys(payload).some(k => !['token', 'threadId', 'answers'].includes(k))) throw stale();
    const host = this.host;
    const entry = [...this.#requests].find(r => r.view?.token === payload.token);
    if (!entry || entry.threadId !== payload.threadId || entry.threadId !== host.activeThread || !this.#live(entry)) throw stale();
    const result = encodeAnswers('codex', entry.view.questions, payload.answers);
    const serialized = JSON.stringify(result);
    if (redact(serialized, host.secrets()) !== serialized) throw new Error('请移除回答中的私密信息。');
    // Claim before the synchronous transport write, including re-entrant events.
    // If the connection breaks there is no way to know whether the write arrived.
    entry.view = null;
    try { entry.rpc.respond(entry.id, result); }
    catch { throw new Error('回答是否送达尚未确认，请核对当前会话。'); }
    finally { host.publish(); }
    return host.state();
  }
}
