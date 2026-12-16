import path from 'node:path';
import { optionalJson, writeJson } from './profile-store.mjs';

const LIMIT = 256;
const ID = /^[\w:-]{1,128}$/;
const STATES = new Set(['dispatched', 'completed', 'failed', 'interrupted', 'needs_review']);
const pending = entry => entry.state === 'dispatched' || entry.state === 'needs_review';
const summary = (kind, fence) => fence ? '一次可能包含命令或文件写入的任务'
  : kind === 'command' ? '一次命令执行' : '一次文件变更';

export class IntentLedger {
  constructor(root) {
    this.file = path.join(root, 'intent-ledger.json');
    this.entries = [];
    this.queue = Promise.resolve();
  }

  async init() {
    const stored = await optionalJson(this.file, []);
    if (!Array.isArray(stored) || stored.length > LIMIT || !stored.every(entry => entry
        && [entry.threadId, entry.turnId, entry.actionId].every(value => typeof value === 'string' && ID.test(value))
        && ['command', 'fileChange'].includes(entry.kind) && STATES.has(entry.state) && Number.isFinite(entry.at))) {
      throw new Error('操作账本无法核对，请保留现场检查。');
    }
    this.entries = stored.map(({ threadId, turnId, actionId, kind, state, at }) => ({
      threadId, turnId, actionId, kind, state, at, summary: summary(kind, actionId === 'turn-dispatch'),
    }));
    await this.recover();
  }

  review(threadId) {
    return this.entries.filter(entry => entry.threadId === threadId && entry.state === 'needs_review');
  }

  recover(threadId) {
    const abandoned = entry => entry.state === 'dispatched' && (threadId === undefined || entry.threadId === threadId);
    return this.update(entries => entries.some(abandoned)
      ? entries.map(entry => abandoned(entry) ? { ...entry, state: 'needs_review' } : entry) : entries);
  }

  update(transform, durableDispatch = false) {
    const write = this.queue.then(async () => {
      const entries = transform(this.entries);
      if (entries === this.entries) return;
      const unresolved = entries.filter(pending);
      if (unresolved.length > LIMIT) throw new Error('待核对操作已达上限，请先核对已有记录。');
      const terminalCapacity = LIMIT - unresolved.length;
      const terminal = terminalCapacity ? entries.filter(entry => !pending(entry)).slice(-terminalCapacity) : [];
      const next = [...terminal, ...unresolved];
      await writeJson(this.file, next);
      if (durableDispatch) await writeJson(this.file, next);
      this.entries = next;
    });
    this.queue = write.catch(() => {});
    return write;
  }

  record({ threadId, turnId, actionId, kind, state }) {
    if (![threadId, turnId, actionId].every(value => typeof value === 'string' && ID.test(value))
        || !['command', 'fileChange'].includes(kind) || !STATES.has(state)) {
      return Promise.reject(new Error('操作账本收到无效的动作标识。'));
    }
    return this.update(entries => {
      const index = entries.findIndex(entry => entry.threadId === threadId && entry.turnId === turnId && entry.actionId === actionId);
      if (index >= 0 && (!pending(entries[index]) || entries[index].state === state)) return entries;
      if (index < 0 && state !== 'dispatched') return entries;
      const row = { threadId, turnId, actionId, kind, state, at: Date.now(), summary: summary(kind, actionId === 'turn-dispatch') };
      return index < 0 ? [...entries, row] : entries.map((entry, position) => position === index ? row : entry);
    }, state === 'dispatched');
  }

  acknowledge(threadId) {
    return this.update(entries => entries.map(entry => entry.threadId === threadId && entry.state === 'needs_review'
      ? { ...entry, state: 'interrupted' } : entry));
  }
}
