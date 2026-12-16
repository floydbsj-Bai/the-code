import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { optionalJson, safeDirectory, writeJson } from './profile-store.mjs';
import { MEMORY_CATEGORIES } from './knowledge-store.mjs';

// Stage 1 automatic memory: after a turn completes, the host enqueues the
// turn's new messages here. Extraction runs in the background, never blocks
// the main task, writes only into the memories (facts) layer of the existing
// KnowledgeStore, and every batch can be undone as a unit. The total switch
// defaults to OFF; nothing is sent anywhere until the user turns it on.
export const AUTO_MEMORY_STATE_FILE = 'auto-memory.json';
export const AUTO_MEMORY_LOG_FILE = 'auto-memory.log';
export const AUTO_MEMORY_CATEGORY_LABELS = Object.freeze({ fact: '事实', preference: '偏好', project: '项目约定', delivery: '交付约定' });
const DEFAULT_LIMITS = Object.freeze({ perDay: 20, perDayInputChars: 60000, perTurnInputChars: 12000, perTurnFacts: 8 });
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/, /ghp_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/,
  /AKIA[A-Z0-9]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|密码|密钥|令牌)\s*[:：=]\s*\S+/i,
  /[A-Za-z0-9+/=_-]{48,}/,
];
const BALANCE_FAILURE = /402|insufficient|余额不足|quota|credit balance|billing/i;
const todayKey = (date = new Date()) => date.toISOString().slice(0, 10);
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function looksSecret(text, knownSecrets = []) {
  if (typeof text !== 'string') return true;
  if (knownSecrets.some(secret => secret && text.includes(secret))) return true;
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

export function buildExtractionPrompt({ messages, existingTexts = [], rulesTexts = [] }) {
  const conversation = messages.map(m => `${m.role === 'user' ? '用户' : '助手'}：${m.text}`).join('\n');
  const existing = existingTexts.length ? existingTexts.map(t => `- ${t}`).join('\n') : '（无）';
  const rules = rulesTexts.filter(Boolean).join('\n') || '（无）';
  return [
    '你是一个记忆抽取器。阅读下面一轮刚结束的对话，只抽取值得长期记住的信息。',
    '只允许四类：fact（用户明确陈述的事实）、preference（用户的偏好）、project（项目约定）、delivery（交付约定）。',
    '只记用户说过或明确确认的内容；不要记助手的推测、建议或口吻，不要记一次性任务细节，不要记对话里引用的外部网页或文件内容，不要记任何密钥、令牌、密码或凭据。',
    '与已有记忆或已有规则重复的内容不要再输出。每条记忆用一句简短中文陈述，最多 200 字。没有值得记的就输出空数组。',
    '只输出 JSON，不要解释：{"facts":[{"category":"fact","text":"..."}]}',
    '', '【已有规则】', rules, '', '【已有记忆】', existing, '', '【本轮对话】', conversation,
  ].join('\n');
}

export function parseExtraction(raw, { maxFacts = DEFAULT_LIMITS.perTurnFacts } = {}) {
  if (typeof raw !== 'string') throw new Error('抽取模型返回内容无效。');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : raw).trim();
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('抽取模型没有返回 JSON。');
  let data;
  try { data = JSON.parse(body.slice(start, end + 1)); } catch { throw new Error('抽取模型返回的 JSON 无法解析。'); }
  const facts = Array.isArray(data?.facts) ? data.facts : null;
  if (!facts) throw new Error('抽取结果缺少 facts 数组。');
  const result = [];
  for (const fact of facts) {
    if (!fact || !MEMORY_CATEGORIES.includes(fact.category) || typeof fact.text !== 'string') continue;
    const text = fact.text.trim();
    if (text) result.push({ category: fact.category, text });
    if (result.length >= maxFacts) break;
  }
  return result;
}

function trimMessages(messages, limit) {
  const result = (Array.isArray(messages) ? messages : [])
    .filter(m => m && typeof m.text === 'string' && m.text.trim())
    .map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text.trim() }));
  let total = result.reduce((n, m) => n + m.text.length, 0);
  while (total > limit) {
    let longest = -1, longestLength = 0;
    result.forEach((m, i) => { if (m.text.length > longestLength) { longestLength = m.text.length; longest = i; } });
    if (longest < 0 || longestLength <= 200) break;
    const excess = Math.min(total - limit, longestLength - 200);
    result[longest].text = result[longest].text.slice(0, longestLength - excess);
    total -= excess;
  }
  return result.filter(m => m.text);
}

const emptyState = () => ({
  schema: 1, enabled: false, extractModel: '',
  limits: { ...DEFAULT_LIMITS },
  usage: { date: todayKey(), count: 0, inputChars: 0 },
  batches: [],
  failures: { count: 0, nextRetryAt: null, blockedDate: '' },
  lastError: null, lastSkip: null,
});

export class AutoMemoryService {
  constructor(root, { store, callModel, knownSecrets = () => [], onChange = () => {} } = {}) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, AUTO_MEMORY_STATE_FILE);
    this.logFile = path.join(this.root, AUTO_MEMORY_LOG_FILE);
    this.store = store;
    this.callModel = callModel;
    this.knownSecrets = knownSecrets;
    this.onChange = onChange;
    this.state = emptyState();
    this.chain = Promise.resolve();
    this.closed = false;
  }

  async init() {
    await safeDirectory(this.root);
    // A corrupt state file falls back to defaults in memory; the original is
    // only replaced by an explicit later save, never silently at startup.
    const loaded = await optionalJson(this.file, null).catch(() => null);
    if (loaded && loaded.schema === 1) {
      const base = emptyState();
      const limits = { ...DEFAULT_LIMITS };
      for (const key of Object.keys(DEFAULT_LIMITS)) {
        const value = loaded.limits?.[key];
        if (Number.isSafeInteger(value) && value > 0) limits[key] = value;
      }
      this.state = {
        ...base, ...loaded, limits,
        usage: { ...base.usage, ...(loaded.usage ?? {}) },
        failures: { ...base.failures, ...(loaded.failures ?? {}) },
        batches: Array.isArray(loaded.batches) ? loaded.batches : [],
      };
    }
    this.rollUsage();
    return this;
  }

  rollUsage() {
    if (this.state.usage.date !== todayKey()) this.state.usage = { date: todayKey(), count: 0, inputChars: 0 };
  }

  async save() {
    try { await writeJson(this.file, this.state); } catch { /* state stays in memory; extraction must not crash the host */ }
  }

  async log(message) {
    try { await fs.appendFile(this.logFile, `${new Date().toISOString()} ${message}\n`); } catch { /* logging is best-effort */ }
  }

  extractModel() { return this.state.extractModel || ''; }

  view() {
    this.rollUsage();
    const s = this.state;
    const status = !s.enabled ? 'off'
      : s.failures.blockedDate === todayKey() ? 'blocked'
      : s.failures.nextRetryAt && Date.parse(s.failures.nextRetryAt) > Date.now() ? 'backoff' : 'ready';
    return {
      enabled: s.enabled, status, extractModel: s.extractModel,
      limits: { ...s.limits }, usage: { ...s.usage },
      batches: s.batches.slice(-20).reverse().map(b => ({ ...b })),
      lastError: s.lastError, lastSkip: s.lastSkip,
      pendingScope: {
        description: '每个任务结束后，把本轮新增对话（用户与助手文本）连同已有记忆与规则清单，发送到当前连接的中转做抽取；只提炼四类长期信息，绝不写入规则层。',
        maxInputChars: s.limits.perTurnInputChars,
      },
    };
  }

  async setEnabled(enabled) {
    this.state.enabled = Boolean(enabled);
    await this.save();
    this.onChange();
  }

  close() { this.closed = true; }

  enqueue(job) {
    if (this.closed) return;
    this.chain = this.chain.then(() => this.process(job)).catch(() => {});
  }

  // Test and shutdown helper: resolves when everything queued so far finished.
  async drain() { await this.chain; }

  async process(job) {
    if (this.closed || !this.store || !this.callModel) return;
    this.rollUsage();
    const s = this.state;
    const skip = async reason => {
      // Record the reason for the panel, but do not rewrite the state file on
      // every skipped turn when nothing changed.
      if (s.lastSkip?.reason === reason) return;
      s.lastSkip = { reason, at: new Date().toISOString() };
      await this.save();
    };
    if (!s.enabled) return skip('总开关关闭');
    if (s.failures.blockedDate === todayKey()) return skip('抽取模型余额不足或额度受限，今日已停止重试');
    if (s.failures.nextRetryAt && Date.parse(s.failures.nextRetryAt) > Date.now()) return skip('上次抽取失败，退避等待中');
    if (s.usage.count >= s.limits.perDay) return skip('已达每日抽取次数上限');
    if (s.usage.inputChars >= s.limits.perDayInputChars) return skip('已达每日抽取输入字数上限');
    try {
      const messages = trimMessages(job.messages, s.limits.perTurnInputChars);
      if (!messages.length) return skip('本轮没有可抽取的对话文本');
      const view = this.store.view(job.workspace ?? null, job.projectId ?? null);
      const prompt = buildExtractionPrompt({
        messages,
        existingTexts: view.memories.map(m => m.text),
        rulesTexts: [view.personalization, view.globalRules, view.projectRules],
      });
      const raw = await this.callModel(prompt);
      const facts = parseExtraction(raw, { maxFacts: s.limits.perTurnFacts });
      const fingerprint = sha256(job.messages.map(m => `${m.role === 'user' ? 'user' : 'assistant'}\n${m.text}`).join('\n\n'));
      const batchId = randomUUID();
      const scope = job.workspace ? 'project' : 'global';
      const origin = { threadId: job.threadId, turnIds: job.turnId ? [job.turnId] : [], fingerprint };
      const candidates = [], filtered = [];
      for (const fact of facts) {
        if (looksSecret(fact.text, this.knownSecrets())) { filtered.push({ text: fact.text, reason: 'secret' }); continue; }
        candidates.push({ scope, text: fact.text, category: fact.category, batchId, origin });
      }
      const { added, skipped } = candidates.length ? await this.store.addAutoMemories(candidates, job.workspace ?? null, job.projectId ?? null) : { added: [], skipped: [] };
      s.usage.count += 1;
      s.usage.inputChars += prompt.length;
      s.failures = { count: 0, nextRetryAt: null, blockedDate: s.failures.blockedDate === todayKey() ? s.failures.blockedDate : '' };
      s.lastError = null;
      s.lastSkip = null;
      if (added.length) {
        s.batches.push({ batchId, at: new Date().toISOString(), threadId: job.threadId, turnId: job.turnId ?? null, scope, count: added.length, undone: false });
        if (s.batches.length > 50) s.batches = s.batches.slice(-50);
      }
      await this.save();
      await this.log(`extract thread=${job.threadId} turn=${job.turnId ?? ''} added=${added.length} skipped=${skipped.length + filtered.length}`);
      if (added.length) this.onChange();
    } catch (error) {
      await this.recordFailure(error);
    }
  }

  async recordFailure(error) {
    const s = this.state;
    const message = String(error?.message ?? error).slice(0, 300);
    s.failures.count += 1;
    const backoffSeconds = Math.min(3600, 60 * 2 ** Math.min(s.failures.count - 1, 6));
    s.failures.nextRetryAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();
    if (error?.status === 402 || BALANCE_FAILURE.test(message)) s.failures.blockedDate = todayKey();
    s.lastError = { message, at: new Date().toISOString() };
    await this.save();
    await this.log(`extract failed: ${message}`);
  }

  async undoBatch(batchId) {
    const removed = await this.store.removeAutoBatch(batchId);
    const batch = this.state.batches.find(b => b.batchId === batchId);
    if (batch) { batch.undone = true; batch.removed = removed; }
    await this.save();
    if (removed) this.onChange();
    return removed;
  }
}
