import { createHash } from 'node:crypto';
import { redact } from '../policy.mjs';
import { executionItemKey } from '../execution-items.mjs';
import { foundationInstructions } from '../foundation.mjs';
import { MEMORY_BUDGET } from '../knowledge-store.mjs';
import { CLIENT_ROOT } from './engine-verifier.mjs';

export class KnowledgeService {
  constructor(host) {
    this.host = host;
  }

  taskContext(workspace, projectId = null, thread = null, options = {}) {
    // Explicit tool-capability negotiation: false -> top-k fallback; true or unknown -> indexed (foundation tools).
    const toolCapable = options.toolCapable === false ? false : true;
    const mode = options.mode ?? (toolCapable ? 'indexed' : 'top-k');
    const requestedCap = Number.isSafeInteger(options.maxChars) ? options.maxChars : MEMORY_BUDGET.hardCapChars;
    const hardCap = Math.max(400, Math.min(MEMORY_BUDGET.hardCapChars, requestedCap));

    const extras = [];
    if (!this.host.transportFactory) extras.push(foundationInstructions(CLIENT_ROOT));
    if (thread?.lastDirSwitch?.toPath) {
      const sw = thread.lastDirSwitch;
      extras.push([
        '【系统锚点 · 工作目录已切换】',
        `本会话当前工作目录已变更为：${sw.toPath}（项目：${sw.toName || sw.toPath}，切换时间：${sw.switchedAt || ''}）。`,
        '后续所有文件读写、命令执行与 Git 检查均须基于此新目录，勿再操作切换前的旧目录。',
      ].join('\n'));
    }
    if (typeof thread?.forkSummary === 'string' && thread.forkSummary.trim()) {
      const forkBudget = Math.min(1200, Math.floor(hardCap * 0.2));
      const trimmedFork = thread.forkSummary.trim();
      const boundedFork = trimmedFork.length > forkBudget ? `${trimmedFork.slice(0, Math.max(0, forkBudget - 1))}…` : trimmedFork;
      extras.push([
        '【系统锚点 · 聊天分叉上下文】',
        '本会话由原对话分叉创建，以下为分叉前的核心上下文摘要，请基于此自然衔接：',
        boundedFork,
      ].join('\n'));
    }
    const checkpoint = thread?.id ? this.latestCheckpoint(thread.id) : null;
    if (checkpoint && (checkpoint.goal || checkpoint.constraints?.length || checkpoint.todo?.length)) {
      const lines = ['【系统锚点 · 压缩前自动 Checkpoint】'];
      if (checkpoint.goal) lines.push(`目标：${checkpoint.goal}`);
      if (checkpoint.latestRequest && checkpoint.latestRequest !== checkpoint.goal) lines.push(`最新要求：${checkpoint.latestRequest}`);
      if (checkpoint.constraints?.length) lines.push(`有效约束：${checkpoint.constraints.slice(0, 8).join('；')}`);
      if (checkpoint.files?.length) lines.push(`已改文件：${checkpoint.files.slice(0, 8).join('、')}`);
      if (checkpoint.todo?.length) lines.push(`剩余待办：${checkpoint.todo.slice(0, 5).join('；')}`);
      extras.push(lines.join('\n'));
    }

    const extrasText = extras.filter(Boolean).join('\n\n');
    const maxExtrasBudget = Math.floor(hardCap * 0.45);
    const boundedExtras = extrasText.length > maxExtrasBudget
      ? `${extrasText.slice(0, Math.max(0, maxExtrasBudget - 1))}…`
      : extrasText;
    const separatorChars = boundedExtras ? 2 : 0;
    const baseMaxChars = Math.max(400, hardCap - boundedExtras.length - separatorChars);

    const context = this.host.knowledge.context(workspace, projectId, {
      mode,
      ...(typeof options.query === 'string' ? { query: options.query } : {}),
      maxChars: baseMaxChars,
    });
    if (!boundedExtras) return context;
    let instructions = [context.instructions, boundedExtras].filter(Boolean).join('\n\n');
    if (instructions.length > hardCap) {
      instructions = instructions.slice(0, hardCap);
    }
    return {
      ...context,
      instructions,
      digest: createHash('sha256').update(instructions).digest('hex'),
      budget: {
        ...context.budget,
        hardCapChars: hardCap,
        totalChars: instructions.length,
        breakdown: {
          ...context.budget.breakdown,
          anchorsChars: boundedExtras.length,
        },
      },
    };
  }

  latestCheckpoint(threadId) {
    try {
      if (!threadId || !this.host.primaryDb || this.host.primaryDb.closed) return null;
      return this.host.primaryDb.getLatestThreadCheckpoint(threadId);
    } catch {
      return null;
    }
  }

  checkpointSummary(threadId = null) {
    const stats = this.host.turns?.checkpointStats ?? { saved: 0, failed: 0, lastErrorCode: null };
    try {
      if (!this.host.primaryDb || this.host.primaryDb.closed) {
        return { enabled: true, totalCount: 0, latest: null, stats };
      }
      return {
        enabled: true,
        totalCount: this.host.primaryDb.countThreadCheckpoints(),
        latest: threadId ? this.host.primaryDb.getLatestThreadCheckpoint(threadId) : null,
        stats,
      };
    } catch {
      return { enabled: true, totalCount: 0, latest: null, stats };
    }
  }

  async setExternalPreferenceFile(params) {
    const host = this.host;
    host.assertNoSavedKey(params);
    await host.knowledge.setExternalPreferenceFile(params);
    host.publish();
    return host.state();
  }

  searchMemories(params = {}) {
    const host = this.host;
    return host.knowledge.searchMemories({
      ...params,
      workspace: host.store.selected?.settings.workspacePath ?? null,
      projectId: host.store.selected?.projectId ?? null,
    });
  }

  readMemories(params = {}) {
    const host = this.host;
    return host.knowledge.readMemories({
      ...params,
      workspace: host.store.selected?.settings.workspacePath ?? null,
      projectId: host.store.selected?.projectId ?? null,
    });
  }

  async saveRules(params) {
    const host = this.host;
    host.assertNoSavedKey(params);
    await host.knowledge.saveRules(params, host.store.selected?.settings.workspacePath, host.store.selected?.projectId ?? null);
    host.publish();
    return host.state();
  }

  async saveComposerPreference({ scope, text, projectId, ...other }) {
    const host = this.host;
    if (Object.keys(other).length || !['global', 'project'].includes(scope)) throw new Error('偏好保存参数无效。');
    host.assertNoSavedKey({ text });
    let project = null;
    if (scope === 'project') {
      project = host.state().currentProject;
      if (!project || project.id !== projectId || !project.pathValid) {
        throw new Error('请确认当前项目后，再保存项目偏好。');
      }
    }
    const receipt = await host.knowledge.appendPreference(scope, text, project?.path, project?.id);
    if (!receipt.alreadySaved) host.publish();
    return receipt;
  }

  async saveMemory({ source, ...params }) {
    const host = this.host;
    host.assertNoSavedKey(params);
    let provenance = { type: 'manual' };
    if (source) {
      const record = host.store.selected;
      if (!record) throw new Error('没有可引用的项目会话。');
      if (source.profileId && source.profileId !== record.id) throw new Error('请先恢复记忆来源所属的连接，再保存这条记忆。');
      host.store.thread(record, source.threadId);
      const candidates = (host.items.get(source.threadId) ?? []).filter(m => m.id === source.itemId && (!source.turnId || m.turnId === source.turnId));
      const item = candidates.length === 1 ? candidates[0] : null;
      if (!item || !['user', 'assistant'].includes(item.role)) throw new Error('记忆来源消息不可用，请重新打开原会话。');
      // Preserve identifiers and a fingerprint, never a second copy of the message.
      provenance = {
        type: 'conversation',
        threadId: source.threadId,
        itemId: item.id,
        ...(item.turnId ? { turnId: item.turnId } : {}),
        role: item.role,
        digest: createHash('sha256').update(item.text).digest('hex'),
      };
    }
    await host.knowledge.saveMemory(params, host.store.selected?.settings.workspacePath, provenance, host.store.selected?.projectId ?? null);
    host.publish();
    return host.state();
  }

  async deleteMemory(params) {
    const host = this.host;
    await host.knowledge.deleteMemory(params, host.store.selected?.settings.workspacePath, host.store.selected?.projectId ?? null);
    host.publish();
    return host.state();
  }

  async setAutoMemoryEnabled({ enabled, ...other }) {
    const host = this.host;
    if (Object.keys(other).length || typeof enabled !== 'boolean') throw new Error('自动记忆开关参数无效。');
    if (!host.autoMemory) throw new Error('自动记忆尚未初始化。');
    await host.autoMemory.setEnabled(enabled);
    host.publish();
    return host.state();
  }

  async undoAutoMemoryBatch({ batchId, ...other }) {
    const host = this.host;
    if (Object.keys(other).length || typeof batchId !== 'string' || !batchId) throw new Error('自动记忆批次参数无效。');
    if (!host.autoMemory) throw new Error('自动记忆尚未初始化。');
    await host.autoMemory.undoBatch(batchId);
    host.publish();
    return host.state();
  }

  // Extraction model channel. Tests inject autoMemoryModel; production calls
  // the currently connected relay's Responses API directly (the engine is
  // never given an extra turn, and no official endpoint is ever contacted).
  async callExtractionModel(prompt) {
    const host = this.host;
    if (host.autoMemoryModel) return host.autoMemoryModel(prompt);
    const record = host.store.selected;
    if (!record || !host.apiKey || host.keyProfile !== record.id) throw new Error('自动记忆抽取需要当前连接的密钥。');
    const model = host.autoMemory?.extractModel() || record.settings.model;
    const response = await fetch(`${record.settings.baseUrl}/responses`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.apiKey}` },
      body: JSON.stringify({ model, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], max_output_tokens: 1500 }),
    });
    const raw = await response.text();
    if (!response.ok) {
      const error = new Error(`抽取模型请求失败（HTTP ${response.status}）：${redact(raw, [host.apiKey]).slice(0, 200)}`);
      error.status = response.status;
      throw error;
    }
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('抽取模型返回了无法解析的响应。'); }
    const text = typeof data.output_text === 'string' ? data.output_text
      : (data.output ?? []).flatMap(part => part?.content ?? []).filter(c => c && (c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string').map(c => c.text).join('');
    if (!text) throw new Error('抽取模型没有返回文本。');
    return text;
  }

  // Collect exactly the messages this turn added (diffed against the item
  // snapshot taken in send()) and hand them to the background extractor.
  // Any failure here must never disturb turn bookkeeping.
  enqueueAutoMemory(record, threadId, turnId) {
    const host = this.host;
    try {
      if (!host.autoMemory) return;
      const items = host.items.get(threadId) ?? [];
      const mark = host.autoMemoryMarks.get(threadId);
      host.autoMemoryMarks.set(threadId, new Set(items.map(executionItemKey)));
      // No baseline (or a hydration replaced every known item): only set the
      // baseline this time; never extract history wholesale. An empty baseline
      // is different: a fresh thread's first turn is entirely new.
      if (!mark || (mark.size > 0 && !items.some(item => mark.has(executionItemKey(item))))) return;
      const seen = new Set();
      const messages = [];
      for (const item of items) {
        if (mark.has(executionItemKey(item)) || !['userMessage', 'agentMessage'].includes(item.type)) continue;
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (!text) continue;
        const key = `${item.role}\n${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        messages.push({ role: item.role === 'user' ? 'user' : 'assistant', text });
      }
      if (!messages.length) return;
      const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
      host.autoMemory.enqueue({ threadId, turnId, workspace: workspacePath, projectId, messages });
    } catch { /* Automatic memory must never break turn bookkeeping. */ }
  }
}
