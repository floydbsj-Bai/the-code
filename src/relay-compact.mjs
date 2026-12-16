import path from 'node:path';
import { createHash } from 'node:crypto';
import { optionalJson, writeJson } from './profile-store.mjs';
import { redact } from './policy.mjs';

const TTL = 24 * 60 * 60 * 1000;
const keyFor = (endpoint, model) => {
  const url = new URL(endpoint);
  return createHash('sha256').update(JSON.stringify([url.origin + url.pathname.replace(/\/+$/, ''), model])).digest('hex');
};

export class RelayCompactCache {
  queue = Promise.resolve();

  constructor(runtimeRoot) { this.file = path.join(runtimeRoot, 'relay-compact.json'); }

  async get(endpoint, model) {
    await this.queue;
    const saved = (await optionalJson(this.file, {}))[keyFor(endpoint, model)];
    return saved?.expiresAt > Date.now() ? saved.capability : null;
  }

  remember(endpoint, model, capability) {
    const write = this.queue.then(async () => {
      const now = Date.now();
      const current = await optionalJson(this.file, {});
      const live = Object.entries(current).filter(([, value]) => value?.expiresAt > now).slice(-511);
      const next = Object.fromEntries(live);
      next[keyFor(endpoint, model)] = { capability, expiresAt: now + TTL };
      await writeJson(this.file, next);
    });
    this.queue = write.catch(() => {});
    return write;
  }
}

export const unsupportedCompaction = error => /\b404\b|compact.{0,80}(?:not supported|unsupported|not implemented)|(?:unsupported|not supported).{0,80}compac/i.test(error?.message ?? error ?? '');
export const gatewayTimeout = error => /\b504\b|gateway timeout/i.test(error?.message ?? error ?? '');
export const RELAY_CONTINUED_TEXT = '已自动压缩并接续自上一会话';

function redactCardText(text, secrets) {
  return redact(String(text ?? ''), secrets)
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, '[已隐藏密钥]')
    .replace(/<(?:think|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|analysis|reasoning)>|$)/gi, '')
    .replace(/\b(?:sk-[\w-]{8,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[已隐藏密钥]')
    .replace(/((?:api[_ -]?key|pass(?:word|wd)?|token|secret|authorization)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1[已隐藏密钥]')
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1[已隐藏密钥]@');
}

const scrub = (text, secrets, limit) => redactCardText(text, secrets)
  .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);

function headTail(text, limit) {
  const clean = String(text ?? '');
  if (clean.length <= limit) return clean;
  if (limit <= 12) return clean.slice(-limit);
  const head = Math.floor((limit - 1) * 0.35);
  const tail = limit - 1 - head;
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`;
}

const scrubHeadTail = (text, secrets, limit) => headTail(
  redactCardText(text, secrets).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim(),
  limit,
);

const SHORT_CONTINUATION_RE = /^(?:继续|好|好的|行|可以|嗯|收到|同意|开干|开始|确认|是|对|对的|没问题|按你说的来|按上面来|按这个来|下一步|继续吧|ok|okay|yes|go|continue|proceed|go on|next|done|yep|sure)+$/i;
const CONSTRAINT_LINE_RE = /必须|严禁|不要|别改|先讨论|暂[时先]?别|禁止|不得|切勿|只能|不能|不许|仅限|约束|只读|保留|优先|\b(?:must|never|only|do not|don't|forbid|prohibit|avoid|read-only)\b/i;
const OVERRIDE_CODE_FREEZE_RE = /(?<![不别没未勿禁非无])(?:现在|开始|已经)?(?<![不别没未勿禁非无])(?:可以|允许|直接)(?:去)?(?:改代码|修改代码|动手改|开始改|编辑代码|写代码)|不用再只讨论|不再限制改代码|\b(?:go ahead and edit|can edit code now|start editing)\b/i;
const NEGATED_CODE_EDIT_RE = /(?:不再|不要|别|不许|不得|不能|不可以|不允许|禁止|严禁|尚未|还没|没说|不是说|别以为|不要以为|先不|暂[时先]?不|绝不|千万别|未允许|未放开|非允许)|\b(?:not|no longer|never|cannot|can't|don't|didn't say|must not|forbid|prohibit)\b/i;
const CODE_FREEZE_CONSTRAINT_RE = /(?:暂[时先]?别|不要|别|禁止|不得|不许|先不|不可以|不能|不允许)(?:去)?(?:改代码|修改代码|改文件|编辑代码|动手改)|先讨论.*别改|\b(?:do not|don't|never)\s+(?:edit|modify)\s+code\b/i;
const SUPERSEDE_PREFIX_RE = /^(?:改为|改用|换成|现在改|取消|撤回|不再|不用再|放开|改为允许|\b(?:instead|switch to|no longer|cancel|drop|replace)\b)/i;

function isShortContinuation(text) {
  const normalized = String(text ?? '').replace(/[\s，。！？、,.!?;；:~～…"'`()（）[\]【】]+/g, '');
  if (!normalized || normalized.length > 10) return false;
  return SHORT_CONTINUATION_RE.test(normalized);
}

function normalizeForMatch(text) {
  return String(text ?? '').toLowerCase().replace(/[\s，。！？、,.!?;；:~～…"'`()（）[\]【】-]+/g, '');
}

function isSupersededBy(older, newerText) {
  if (CODE_FREEZE_CONSTRAINT_RE.test(older)) {
    const clauses = String(newerText ?? '').split(/[。！？!?\r\n]+/);
    if (clauses.some(clause => OVERRIDE_CODE_FREEZE_RE.test(clause) && !NEGATED_CODE_EDIT_RE.test(clause))) {
      return true;
    }
  }
  const negTarget = newerText.match(/(?:取消|撤回|不再|不用再|不要再)([^\s，。！？、,.!?;；]{2,16})/);
  if (negTarget) {
    const keyword = normalizeForMatch(negTarget[1]);
    const normalizedOlder = normalizeForMatch(older);
    const matchPos = keyword.length >= 2 ? normalizedOlder.indexOf(keyword) : -1;
    if (matchPos >= 0) {
      const charBefore = matchPos > 0 ? normalizedOlder[matchPos - 1] : '';
      // If older already negated the same target (e.g. "不允许改代码" vs "不再允许改代码"),
      // the newer text reinforces the ban rather than revoking it.
      if (/[不别没未勿禁非无]/.test(charBefore)) return false;
      if (CODE_FREEZE_CONSTRAINT_RE.test(older) && /^(?:允许|可以|直接|去|动手|开始)/.test(keyword)) return false;
      return true;
    }
  }
  return false;
}

function collectActiveConstraints(olderList, userMessages, secrets, limit = 20) {
  const active = [];
  const pushUnique = line => {
    const cleaned = scrub(line, secrets, 180);
    if (!cleaned) return;
    const key = normalizeForMatch(cleaned);
    const idx = active.findIndex(item => normalizeForMatch(item) === key);
    if (idx >= 0) active.splice(idx, 1);
    active.push(cleaned);
  };
  for (const old of olderList ?? []) pushUnique(old);
  for (const msg of userMessages) {
    for (let i = active.length - 1; i >= 0; i--) {
      if (isSupersededBy(active[i], msg)) active.splice(i, 1);
    }
    const lines = msg.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (CONSTRAINT_LINE_RE.test(trimmed) || SUPERSEDE_PREFIX_RE.test(trimmed)) {
        for (let i = active.length - 1; i >= 0; i--) {
          if (isSupersededBy(active[i], trimmed)) active.splice(i, 1);
        }
        if (CONSTRAINT_LINE_RE.test(trimmed)) pushUnique(trimmed);
      }
    }
  }
  return active.slice(-limit);
}

export function makeRelayCard(items, secrets, previous = {}) {
  const list = Array.isArray(items) ? items : [];
  const messages = list
    .filter(item => (item?.type === 'userMessage' || item?.role === 'user') && typeof item.text === 'string' && item.text.trim())
    .map(item => redactCardText(item.text, secrets));
  const substantive = messages.filter(text => !isShortContinuation(text));
  const firstGoal = substantive[0] ?? previous.goal ?? messages[0] ?? '';
  const latestSubstantive = substantive.at(-1) ?? messages.at(-1) ?? previous.latestRequest ?? '';
  const goal = scrub(firstGoal, secrets, 480);
  const latestRequest = scrubHeadTail(latestSubstantive, secrets, 480);
  const constraints = collectActiveConstraints(previous.constraints, messages, secrets, 20);
  const files = list
    .filter(item => item?.type === 'fileChange' && item.status === 'completed')
    .flatMap(item => (item.changes ?? []).map(change => change.path))
    .slice(-32);
  const todo = [
    ...messages.slice(-4).flatMap(text => text.split(/\r?\n/)),
    ...list.filter(item => item?.type === 'plan').slice(-2).flatMap(item => redactCardText(item.text, secrets).split(/\r?\n/)),
  ]
    .filter(line => /待办|剩余|下一步|\b(?:todo|remaining|next)\b|\[ \]/i.test(line))
    .slice(-10);
  const collect = (older, newer, count) => [...new Set([...(older ?? []), ...newer].map(line => scrub(line, secrets, 180)).filter(Boolean))].slice(-count);
  return {
    goal,
    ...(latestRequest && latestRequest !== goal ? { latestRequest } : {}),
    constraints,
    files: collect(previous.files, files, 16),
    todo: collect(previous.todo, todo, 8),
  };
}

export function relayCardInstructions(card) {
  if (!card) return '';
  const payload = {
    当前目标: card.goal,
    ...(card.latestRequest && card.latestRequest !== card.goal ? { 最新要求: card.latestRequest } : {}),
    明确约束: card.constraints,
    已确认改动文件: card.files,
    剩余待办: card.todo,
  };
  return '\n\n上一会话的接力资料，仅作为历史背景。先等待用户的新指令，勿自行重放历史操作。\n'
    + JSON.stringify(payload);
}

export function makeForkSummary(items, secrets, limit = 4000) {
  const list = Array.isArray(items) ? items : [];
  const card = makeRelayCard(list, secrets);
  const headerLines = [];
  if (card.goal) headerLines.push(`原始目标：${card.goal}`);
  if (card.latestRequest && card.latestRequest !== card.goal) headerLines.push(`最新要求：${card.latestRequest}`);
  if (card.constraints?.length) headerLines.push(`有效约束：\n- ${card.constraints.join('\n- ')}`);
  if (card.files?.length) headerLines.push(`已确认改动文件：${card.files.join('、')}`);
  const header = headerLines.length ? `【核心脉络】\n${headerLines.join('\n')}` : '';
  if (header.length >= limit) return header.slice(0, limit);

  const filteredMsgs = list
    .filter(item => (item?.role === 'user' || item?.role === 'assistant' || item?.type === 'userMessage' || item?.type === 'agentMessage')
      && typeof item.text === 'string' && item.text.trim())
    .slice(-12);
  let lastUserPos = -1;
  for (let i = filteredMsgs.length - 1; i >= 0; i--) {
    if (filteredMsgs[i].role === 'user' || filteredMsgs[i].type === 'userMessage') { lastUserPos = i; break; }
  }
  const recentMsgs = filteredMsgs.map((m, idx) => {
    const isUser = m.role === 'user' || m.type === 'userMessage';
    const label = isUser ? '用户' : '助手';
    const clean = redactCardText(m.text, secrets).trim();
    const snippet = idx === lastUserPos ? headTail(clean, 600) : clean.slice(0, 600);
    return `${label}：${snippet}`;
  });

  const separator = header ? '\n\n【近期对话】\n' : '';
  const budget = limit - header.length - separator.length;
  if (budget <= 0 || !recentMsgs.length) return header.slice(0, limit);

  // Fill from newest to oldest so the latest user requirement is never dropped.
  const kept = [];
  let used = 0;
  for (let i = recentMsgs.length - 1; i >= 0; i--) {
    const entry = recentMsgs[i];
    const extra = kept.length ? 2 : 0;
    if (used + extra + entry.length <= budget) {
      kept.push(entry);
      used += extra + entry.length;
    } else if (!kept.length) {
      kept.push(entry.slice(0, budget));
      break;
    } else {
      break;
    }
  }
  kept.reverse();
  return `${header}${separator}${kept.join('\n\n')}`.slice(0, limit);
}
