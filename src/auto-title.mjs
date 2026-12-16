import { redact, validateProviderEndpoint, validateKey } from './v3/provider-policy.mjs';

export const AUTO_TITLE_MIN_INPUT_LENGTH = 13;
export const AUTO_TITLE_MAX_OUTPUT_CHARS = 16;
export const AUTO_TITLE_MAX_OUTPUT_TOKENS = 48;
export const AUTO_TITLE_MAX_RESPONSE_BYTES = 256 * 1024;
export const AUTO_TITLE_TIMEOUT_MS = 15_000;

const DEFAULT_THREAD_TITLES = new Set(['新的会话', '新聊天', '新对话']);

const AUTO_TITLE_INSTRUCTIONS = '为下面这条用户消息生成一个 6 到 12 个字的简洁中文对话标题。只输出标题本身，不要引号、书名号、序号、前缀、解释或句号。';

export function scrubTitleSecrets(value, secrets = []) {
  return redact(String(value ?? ''), secrets)
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s"'\\,;]+/gi, '$1[已隐藏密钥]')
    .replace(/\b(?:sk-|rk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}/g, '[已隐藏密钥]');
}

export function buildProvisionalTitle(text, secrets = [], maxChars = 42) {
  const clean = scrubTitleSecrets(String(text ?? '').trim(), secrets).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return Array.from(clean).slice(0, maxChars).join('');
}

function extractTextFromResponseObject(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;
  if (Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'reasoning') continue;
      if (typeof item.text === 'string') parts.push(item.text);
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c && (c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') parts.push(c.text);
        }
      }
    }
    if (parts.length) return parts.join('');
  }
  const chatContent = data.choices?.[0]?.message?.content;
  if (typeof chatContent === 'string') return chatContent;
  return '';
}

export function parseRelayTitleResponse(raw, contentType = '') {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trimStart();
  const isSse = String(contentType).toLowerCase().includes('text/event-stream')
    || trimmed.startsWith('event:')
    || trimmed.startsWith('data:');
  if (!isSse) {
    const data = JSON.parse(raw);
    return extractTextFromResponseObject(data);
  }
  let deltaText = '';
  let finalResponse = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let evt;
    try { evt = JSON.parse(payload); } catch { continue; }
    if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      deltaText += evt.delta;
    } else if (typeof evt.choices?.[0]?.delta?.content === 'string') {
      deltaText += evt.choices[0].delta.content;
    } else if (evt.type === 'response.output_text.done' && typeof evt.text === 'string' && !deltaText) {
      deltaText = evt.text;
    } else if ((evt.type === 'response.completed' || evt.type === 'response.done') && evt.response) {
      finalResponse = evt.response;
    } else if (evt.output || evt.output_text || evt.choices) {
      finalResponse = evt;
    }
  }
  return deltaText || extractTextFromResponseObject(finalResponse);
}

async function readBoundedText(response, maxBytes = AUTO_TITLE_MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      total += buf.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function cleanGeneratedTitle(raw, secrets = []) {
  if (typeof raw !== 'string') return null;
  const scrubbed = scrubTitleSecrets(raw, secrets).replace(/\[已隐藏密钥\]/g, '');

  const firstLine = scrubbed
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  let text = firstLine
    .replace(/^(?:#+\s*|[-*•·]\s*|\d+[.、)）]\s*)+/, '')
    .replace(/^(?:对话标题|会话标题|短标题|精炼标题|标题|主题|summary|title)\s*[:：\-—]\s*/i, '')
    .trim();

  const pairs = [
    ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'],
    ['「', '」'], ['『', '』'], ['《', '》'], ['【', '】'],
    ['[', ']'], ['(', ')'], ['（', '）'], ['`', '`'], ['*', '*'],
  ];
  let peeled = true;
  while (peeled && text.length >= 2) {
    peeled = false;
    for (const [open, close] of pairs) {
      if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
        text = text.slice(open.length, text.length - close.length).trim();
        peeled = true;
      }
    }
  }

  text = text
    .replace(/["""'''「」『』《》【】`*_]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[。！？!?，,；;：:、….~～]+$/g, '')
    .trim();

  if (!text) return null;
  const chars = Array.from(text);
  if (chars.length < 2) return null;
  if (chars.length > AUTO_TITLE_MAX_OUTPUT_CHARS) {
    text = chars.slice(0, AUTO_TITLE_MAX_OUTPUT_CHARS).join('').replace(/[，,、；;：:\s]+$/g, '').trim();
  }
  return Array.from(text).length >= 2 ? text : null;
}

export function isDefaultThreadTitle(title) {
  return typeof title !== 'string' || !title.trim() || DEFAULT_THREAD_TITLES.has(title.trim());
}

export function shouldAutoTitle(thread, rawText) {
  if (!thread || thread.titleLockedByUser === true || thread.autoTitleAttempted === true) return false;
  if (typeof rawText !== 'string') return false;
  const compact = rawText.replace(/\s+/g, ' ').trim();
  return Array.from(compact).length >= AUTO_TITLE_MIN_INPUT_LENGTH;
}

export class AutoTitleService {
  constructor({
    resolveUpstream = () => null,
    resolveEffort = () => 'low',
    knownSecrets = () => [],
    fetchImpl = null,
    callModel = null,
    applyTitle = async () => {},
    timeoutMs = AUTO_TITLE_TIMEOUT_MS,
  } = {}) {
    this.resolveUpstream = resolveUpstream;
    this.resolveEffort = resolveEffort;
    this.knownSecrets = knownSecrets;
    this.fetchImpl = fetchImpl;
    this.callModel = callModel;
    this.applyTitle = applyTitle;
    this.timeoutMs = timeoutMs;
    this.inFlight = new Set();
    this.controllers = new Map();
    this.closed = false;
  }

  schedule({ profileId, threadId, text, model = null }) {
    if (this.closed || !profileId || !threadId || typeof text !== 'string') return null;
    const key = `${profileId}/${threadId}`;
    if (this.inFlight.has(key)) return null;
    const compact = scrubTitleSecrets(text, this.knownSecrets()).replace(/\s+/g, ' ').trim();
    if (Array.from(compact).length < AUTO_TITLE_MIN_INPUT_LENGTH) return null;

    this.inFlight.add(key);
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    timer.unref?.();

    const task = (async () => {
      try {
        const rawTitle = await this.requestTitle({
          profileId,
          text: Array.from(compact).slice(0, 600).join(''),
          model,
          signal: controller.signal,
        });
        if (this.closed || controller.signal.aborted || this.controllers.get(key) !== controller) return null;
        const cleaned = cleanGeneratedTitle(rawTitle, this.knownSecrets());
        if (!cleaned) return null;
        if (this.closed || controller.signal.aborted || this.controllers.get(key) !== controller) return null;
        await this.applyTitle({ profileId, threadId, title: cleaned });
        return cleaned;
      } catch {
        // Silent failure: preserve provisional title, never surface UI error.
        return null;
      } finally {
        clearTimeout(timer);
        if (this.controllers.get(key) === controller) {
          this.controllers.delete(key);
          this.inFlight.delete(key);
        }
      }
    })();

    return task;
  }

  async requestTitle({ profileId, text, model, signal }) {
    if (typeof this.callModel === 'function') {
      return this.callModel({ profileId, text, model, instructions: AUTO_TITLE_INSTRUCTIONS, signal });
    }
    const upstream = this.resolveUpstream(profileId);
    if (!upstream?.baseUrl) return null;
    const wireApi = typeof upstream.wireApi === 'string' && upstream.wireApi.trim()
      ? upstream.wireApi.trim().toLowerCase()
      : 'responses';
    if (wireApi !== 'responses') return null;

    let endpoint;
    try {
      endpoint = validateProviderEndpoint(upstream.baseUrl);
    } catch {
      return null;
    }

    let safeApiKey = '';
    if (typeof upstream.apiKey === 'string' && upstream.apiKey.trim()) {
      try {
        safeApiKey = validateKey(upstream.apiKey.trim());
      } catch {
        return null;
      }
    } else if (!endpoint.isLocal) {
      return null;
    }

    const chosenModel = model || upstream.defaultModel;
    if (!chosenModel) return null;
    const effort = this.resolveEffort(chosenModel, profileId);

    const body = {
      model: chosenModel,
      instructions: AUTO_TITLE_INSTRUCTIONS,
      input: [{ role: 'user', content: [{ type: 'input_text', text }] }],
      ...(effort ? { reasoning: { effort } } : {}),
      max_output_tokens: AUTO_TITLE_MAX_OUTPUT_TOKENS,
      store: false,
      stream: true,
    };

    const doFetch = this.fetchImpl ?? globalThis.fetch;
    let res;
    try {
      res = await doFetch(`${endpoint.baseUrl}/responses`, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(safeApiKey ? { authorization: `Bearer ${safeApiKey}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch {
      return null;
    }
    if (!res?.ok) {
      await res?.body?.cancel?.().catch(() => {});
      return null;
    }
    const rawText = await readBoundedText(res, AUTO_TITLE_MAX_RESPONSE_BYTES);
    if (!rawText) return null;
    return parseRelayTitleResponse(rawText, res.headers?.get?.('content-type') || '');
  }

  abortThread(profileId, threadId) {
    if (!profileId || !threadId) return;
    const key = `${profileId}/${threadId}`;
    const controller = this.controllers.get(key);
    if (controller) {
      try { controller.abort(new Error('deleted')); } catch { /* ignore */ }
      this.controllers.delete(key);
    }
    this.inFlight.delete(key);
  }

  abortAll() {
    for (const controller of this.controllers.values()) {
      try { controller.abort(new Error('aborted')); } catch { /* ignore */ }
    }
    this.controllers.clear();
    this.inFlight.clear();
  }

  close() {
    this.closed = true;
    this.abortAll();
  }
}
