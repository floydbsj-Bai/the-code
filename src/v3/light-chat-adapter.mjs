/**
 * LightChatAdapter — Zero-Subprocess Direct HTTP Streaming Engine Adapter.
 *
 * Designed for fast conversational chat, lightweight Q&A, local Ollama models,
 * and direct Anthropic / Gemini / OpenAI API calls without launching any heavy
 * coding engine subprocess.
 *
 * Supported wire protocols (native `fetch` + bounded chunk-safe SSE parsing):
 * - `'responses'`   : OpenAI Responses API (`/v1/responses` SSE)
 * - `'openai-chat'` : OpenAI & Ollama Chat Completions (`/v1/chat/completions` SSE)
 * - `'anthropic'`   : Anthropic Messages API (`/v1/messages` SSE)
 * - `'gemini'`      : Google Gemini (`models/<model>:streamGenerateContent?alt=sse`)
 */
import { randomUUID } from 'node:crypto';
import { redact } from '../policy.mjs';
import { validateProviderEndpoint } from './provider-policy.mjs';
import { EngineAdapter, ENGINE_CAPABILITIES } from './engine-adapter.mjs';

/**
 * @typedef {'responses' | 'openai-chat' | 'anthropic' | 'gemini'} LightChatWireApi
 */

export const LIGHT_CHAT_WIRE_APIS = Object.freeze([
  'responses',
  'openai-chat',
  'anthropic',
  'gemini',
]);

const MAX_HISTORY_MESSAGES = 200;
const MAX_ERROR_BODY_BYTES = 4096;
const DEFAULT_MAX_SSE_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

function mapWireAlias(raw) {
  if (raw === 'responses' || raw === 'openai-responses') return 'responses';
  if (
    raw === 'openai-chat'
    || raw === 'chat'
    || raw === 'chat-completions'
    || raw === 'chat_completions'
    || raw === 'openai'
    || raw === 'ollama'
  ) {
    return 'openai-chat';
  }
  if (raw === 'anthropic' || raw === 'anthropic-messages' || raw === 'claude') {
    return 'anthropic';
  }
  if (raw === 'gemini' || raw === 'google-gemini' || raw === 'google') {
    return 'gemini';
  }
  return null;
}

/**
 * Normalize a provider wire API / kind into one of the 4 supported LightChat wire protocols.
 * Validates explicit `wireApi` FIRST so invalid explicit wire values never silently fall back.
 * @param {string | null | undefined} wireApi
 * @param {string | null | undefined} [providerKind]
 * @returns {LightChatWireApi}
 */
export function normalizeLightChatWireApi(wireApi, providerKind = '') {
  const explicitWire = typeof wireApi === 'string' ? wireApi.trim().toLowerCase() : '';
  if (explicitWire) {
    const mapped = mapWireAlias(explicitWire);
    if (mapped) return mapped;
    throw new Error(`轻聊天直连暂不支持该协议类型：${wireApi}`);
  }

  const kind = typeof providerKind === 'string' ? providerKind.trim().toLowerCase() : '';
  if (!kind || kind === 'light-chat') {
    return 'responses';
  }
  const mappedKind = mapWireAlias(kind);
  if (mappedKind) return mappedKind;
  throw new Error(`轻聊天直连暂不支持该协议类型：${providerKind}`);
}

/**
 * Read up to `maxBytes` UTF-8 bytes from a streaming response body and cancel any remainder.
 * @param {ReadableStream<Uint8Array> | null | undefined} body
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
async function readBoundedText(body, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (!body || typeof body.getReader !== 'function') return '';
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let reachedEof = false;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } catch {
    // Best-effort error snippet extraction
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

/**
 * Incrementally parse a UTF-8 Server-Sent Events (SSE) byte stream into `{ event, data }` frames.
 * - Chunk-boundary safe for multi-byte CJK characters, CRLF/LF endings, and multi-line `data:` blocks.
 * - Enforces `maxFrameBytes` buffer/frame cap and `idleTimeoutMs` first-byte / inter-chunk timeout.
 * - Supports returning `false` from `onEvent` to stop reading and cancel the underlying stream immediately.
 * @param {ReadableStream<Uint8Array>} body
 * @param {(frame: { event: string, data: string }) => boolean | void} onEvent
 * @param {AbortSignal | { signal?: AbortSignal, maxFrameBytes?: number, idleTimeoutMs?: number }} [signalOrOptions]
 * @returns {Promise<void>}
 */
export async function parseSseStream(body, onEvent, signalOrOptions) {
  if (!body || typeof body.getReader !== 'function') {
    throw new Error('模型服务返回了空的响应流。');
  }
  const opts = (signalOrOptions && typeof signalOrOptions === 'object' && 'aborted' in signalOrOptions)
    ? { signal: /** @type {AbortSignal} */ (signalOrOptions) }
    : (signalOrOptions ?? {});
  const signal = opts.signal;
  const maxFrameBytes = Number.isFinite(opts.maxFrameBytes) && opts.maxFrameBytes > 0
    ? opts.maxFrameBytes
    : DEFAULT_MAX_SSE_FRAME_BYTES;
  const idleTimeoutMs = Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0
    ? opts.idleTimeoutMs
    : DEFAULT_STREAM_IDLE_TIMEOUT_MS;

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let eventName = '';
  let dataLines = [];
  let frameDataBytes = 0;
  let stoppedByCallback = false;
  let reachedEof = false;

  const dispatch = () => {
    if (!dataLines.length && !eventName) return;
    const data = dataLines.join('\n');
    const event = eventName || 'message';
    eventName = '';
    dataLines = [];
    frameDataBytes = 0;
    if (data !== '' || event !== 'message') {
      const keepGoing = onEvent({ event, data });
      if (keepGoing === false) {
        stoppedByCallback = true;
      }
    }
  };

  const processLine = rawLine => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return; // SSE comment / heartbeat
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      frameDataBytes += Buffer.byteLength(value, 'utf8') + 1;
      if (frameDataBytes > maxFrameBytes) {
        throw new Error('SSE 单帧数据超过安全大小上限。');
      }
      dataLines.push(value);
    }
  };

  const onAbort = () => {
    try { void reader.cancel().catch(() => {}); } catch {}
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const readWithTimeout = () => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void reader.cancel().catch(() => {});
      reject(new Error(`响应流读取超时（超过 ${idleTimeoutMs}ms 未收到数据）。`));
    }, idleTimeoutMs);
    timer.unref?.();

    reader.read().then(
      chunk => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(chunk);
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });

  try {
    while (true) {
      if (signal?.aborted || stoppedByCallback) break;
      const { value, done } = await readWithTimeout();
      if (done) {
        reachedEof = true;
        break;
      }
      if (signal?.aborted || stoppedByCallback) break;
      buffer += decoder.decode(value, { stream: true });
      if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
        throw new Error('SSE 缓冲区超过安全大小上限。');
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        if (signal?.aborted || stoppedByCallback) break;
      }
    }
    if (!signal?.aborted && !stoppedByCallback) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        processLine(buffer);
      }
      if (!stoppedByCallback) {
        dispatch();
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
  }
}

/**
 * Build the wire-specific URL, headers, and JSON body for one of the 4 LightChat protocols.
 * @param {{
 *   wireApi: LightChatWireApi,
 *   baseUrl: string,
 *   apiKey: string,
 *   model: string,
 *   history: Array<{ role: 'user' | 'assistant', content: string }>,
 *   systemPrompt?: string,
 *   reasoningEffort?: string | null,
 *   maxTokens?: number,
 * }} spec
 * @returns {{ url: string, headers: Record<string, string>, body: object }}
 */
export function buildWireRequest({
  wireApi,
  baseUrl,
  apiKey,
  model,
  history,
  systemPrompt = '',
  reasoningEffort = null,
  maxTokens = 8192,
}) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const baseHeaders = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };

  if (wireApi === 'responses') {
    const url = cleanBase.endsWith('/responses') ? cleanBase : `${cleanBase}/responses`;
    const headers = {
      ...baseHeaders,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const input = history.map(msg => ({
      role: msg.role,
      content: msg.content,
    }));
    const body = {
      model,
      input,
      stream: true,
      ...(systemPrompt ? { instructions: systemPrompt } : {}),
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    };
    return { url, headers, body };
  }

  if (wireApi === 'openai-chat') {
    const url = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : `${cleanBase}/chat/completions`;
    const headers = {
      ...baseHeaders,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const messages = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...history.map(msg => ({ role: msg.role, content: msg.content })),
    ];
    const body = {
      model,
      messages,
      stream: true,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    };
    return { url, headers, body };
  }

  if (wireApi === 'anthropic') {
    let url;
    if (cleanBase.endsWith('/messages')) {
      url = cleanBase;
    } else if (cleanBase.endsWith('/v1')) {
      url = `${cleanBase}/messages`;
    } else {
      url = `${cleanBase}/v1/messages`;
    }
    const headers = {
      ...baseHeaders,
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    };
    const messages = history.map(msg => ({ role: msg.role, content: msg.content }));
    const body = {
      model,
      max_tokens: maxTokens,
      messages,
      stream: true,
      ...(systemPrompt ? { system: systemPrompt } : {}),
    };
    return { url, headers, body };
  }

  // 'gemini'
  let url;
  if (cleanBase.includes(':streamGenerateContent')) {
    const parsed = new URL(cleanBase);
    if (!parsed.searchParams.has('alt')) parsed.searchParams.set('alt', 'sse');
    url = parsed.href;
  } else {
    const encodedModel = encodeURIComponent(model);
    const prefix = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
    url = `${prefix}/${encodedModel}:streamGenerateContent?alt=sse`;
  }
  const headers = {
    ...baseHeaders,
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
  };
  const contents = history.map(msg => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: msg.content }],
  }));
  const body = {
    contents,
    ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
  };
  return { url, headers, body };
}

/**
 * Extract structured text/reasoning deltas, clean finish reasons, or stream errors from a single SSE frame.
 * @param {LightChatWireApi} wireApi
 * @param {{ event: string, data: string }} frame
 * @returns {{
 *   done?: boolean,
 *   finishReason?: string | null,
 *   deltas?: Array<{ role: 'assistant' | 'activity', kind: 'agentMessage' | 'reasoning', text: string }>,
 *   error?: string | null,
 * }}
 */
export function interpretWireSseFrame(wireApi, frame) {
  const raw = frame.data.trim();
  if (!raw) return {};
  if (raw === '[DONE]') return { done: true };

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return {};
  }

  if (wireApi === 'responses') {
    const type = typeof json?.type === 'string' ? json.type : frame.event;
    if (type === 'response.output_text.delta' && typeof json.delta === 'string' && json.delta) {
      return { deltas: [{ role: 'assistant', kind: 'agentMessage', text: json.delta }] };
    }
    if (
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta')
      && typeof json.delta === 'string' && json.delta
    ) {
      return { deltas: [{ role: 'activity', kind: 'reasoning', text: json.delta }] };
    }
    if (type === 'response.completed') {
      return { done: true, finishReason: 'completed' };
    }
    if (type === 'response.incomplete') {
      const reason = json.response?.incomplete_details?.reason || json.incomplete_details?.reason || 'incomplete';
      return { error: `模型响应未完整结束（${reason}）。` };
    }
    if (type === 'response.failed' || type === 'error') {
      const msg = json.error?.message || json.response?.error?.message || '模型返回了错误响应。';
      return { error: String(msg) };
    }
    return {};
  }

  if (wireApi === 'openai-chat') {
    if (json?.error) {
      return { error: String(json.error?.message || json.error) };
    }
    const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
    const delta = choice?.delta;
    const out = [];
    const reasoning = typeof delta?.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta?.reasoning === 'string' ? delta.reasoning : '');
    if (reasoning) {
      out.push({ role: 'activity', kind: 'reasoning', text: reasoning });
    }
    if (typeof delta?.content === 'string' && delta.content) {
      out.push({ role: 'assistant', kind: 'agentMessage', text: delta.content });
    }
    const finish = typeof choice?.finish_reason === 'string' && choice.finish_reason
      ? choice.finish_reason
      : null;
    if (finish) {
      if (finish === 'stop' || finish === 'tool_calls') {
        return { ...(out.length ? { deltas: out } : {}), finishReason: finish };
      }
      return {
        ...(out.length ? { deltas: out } : {}),
        error: `模型响应因 ${finish} 未完整结束。`,
      };
    }
    return out.length ? { deltas: out } : {};
  }

  if (wireApi === 'anthropic') {
    const type = typeof json?.type === 'string' ? json.type : frame.event;
    if (type === 'error' || json?.error) {
      return { error: String(json?.error?.message || 'Anthropic 服务返回了错误。') };
    }
    if (type === 'message_stop') {
      return { done: true };
    }
    if (type === 'message_delta' && typeof json?.delta?.stop_reason === 'string' && json.delta.stop_reason) {
      const reason = json.delta.stop_reason;
      if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'tool_use') {
        return { finishReason: reason };
      }
      return { error: `Anthropic 响应因 ${reason} 未完整结束。` };
    }
    if (type === 'content_block_delta' && json?.delta) {
      if (json.delta.type === 'text_delta' && typeof json.delta.text === 'string' && json.delta.text) {
        return { deltas: [{ role: 'assistant', kind: 'agentMessage', text: json.delta.text }] };
      }
      if (json.delta.type === 'thinking_delta' && typeof json.delta.thinking === 'string' && json.delta.thinking) {
        return { deltas: [{ role: 'activity', kind: 'reasoning', text: json.delta.thinking }] };
      }
    }
    return {};
  }

  // 'gemini'
  if (json?.error) {
    return { error: String(json.error?.message || 'Gemini 服务返回了错误。') };
  }
  if (json?.promptFeedback?.blockReason) {
    return { error: `Gemini 请求被安全策略拦截（${json.promptFeedback.blockReason}）。` };
  }
  const candidate = Array.isArray(json?.candidates) ? json.candidates[0] : null;
  const parts = candidate?.content?.parts;
  const out = [];
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part?.text !== 'string' || !part.text) continue;
      if (part.thought === true) {
        out.push({ role: 'activity', kind: 'reasoning', text: part.text });
      } else {
        out.push({ role: 'assistant', kind: 'agentMessage', text: part.text });
      }
    }
  }
  const finish = typeof candidate?.finishReason === 'string' && candidate.finishReason
    ? candidate.finishReason
    : null;
  if (finish) {
    if (finish === 'STOP') {
      return { ...(out.length ? { deltas: out } : {}), finishReason: finish, done: true };
    }
    return {
      ...(out.length ? { deltas: out } : {}),
      error: `Gemini 响应因 ${finish} 未完整结束。`,
    };
  }
  return out.length ? { deltas: out } : {};
}

export class LightChatAdapter extends EngineAdapter {
  /**
   * @param {{
   *   id: string,
   *   provider: {
   *     baseUrl: string,
   *     kind?: string,
   *     wireApi?: string,
   *     defaultModel?: string,
   *     config?: object,
   *   },
   *   apiKey?: string,
   *   secrets?: string[],
   *   fetchImpl?: typeof globalThis.fetch,
   *   maxFrameBytes?: number,
   *   streamIdleTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    super({
      id: options.id,
      kind: 'light-chat',
      capabilities: ENGINE_CAPABILITIES['light-chat'],
    });
    this.provider = options.provider;
    this.apiKey = options.apiKey ?? '';
    this.secrets = options.secrets ?? [];
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_SSE_FRAME_BYTES;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

    this.endpoint = null;
    /** @type {LightChatWireApi} */
    this.wireApi = normalizeLightChatWireApi(options.provider?.wireApi, options.provider?.kind);
    /** @type {Map<string, { instructions: string, messages: Array<{ role: 'user' | 'assistant', content: string }> }>} */
    this.threads = new Map();
    /** @type {Map<string, { engineTurnId: string, threadId: string, controller: AbortController, aborted: boolean, settled: boolean }>} */
    this.activeTurns = new Map();
    /** @type {Map<string, { engineTurnId: string, threadId: string, controller: AbortController, aborted: boolean, settled: boolean }>} */
    this.activeTurnByThread = new Map();
  }

  /**
   * Validate endpoint & wire protocol; zero subprocesses spawned.
   * @returns {Promise<this>}
   */
  async start() {
    this.endpoint = validateProviderEndpoint(this.provider?.baseUrl);
    this.wireApi = normalizeLightChatWireApi(this.provider?.wireApi, this.provider?.kind);
    this.closed = false;
    return this;
  }

  /**
   * Ensure an in-memory conversation thread exists for multi-turn direct HTTP chat.
   * @param {import('./engine-adapter.mjs').EnsureSessionParams} [params]
   * @returns {Promise<{ externalThreadId: string }>}
   */
  async ensureSession({ externalThreadId = null, developerInstructions = '' } = {}) {
    if (this.closed) throw new Error('轻聊天直连适配器已关闭。');
    const tid = externalThreadId || `lc-th-${randomUUID().slice(0, 12)}`;
    if (!this.threads.has(tid)) {
      this.threads.set(tid, {
        instructions: typeof developerInstructions === 'string' ? developerInstructions : '',
        messages: [],
      });
    } else if (developerInstructions) {
      this.threads.get(tid).instructions = developerInstructions;
    }
    return { externalThreadId: tid };
  }

  /**
   * Start a direct HTTP streaming turn and return `{ engineTurnId }` immediately.
   * Rejects concurrent turns on the same `externalThreadId` (`LIGHT_CHAT_THREAD_BUSY`) and
   * commits history transactionally only after clean completion.
   * @param {import('./engine-adapter.mjs').StartTurnParams} params
   * @returns {Promise<{ engineTurnId: string }>}
   */
  async startTurn({
    externalThreadId,
    text,
    attachments = [],
    model = null,
    reasoningEffort = null,
    messages = null,
  }) {
    if (this.closed) throw new Error('轻聊天直连适配器已关闭。');
    if (Array.isArray(attachments) && attachments.length > 0) {
      throw new Error('轻聊天直连暂不支持附件输入，请移除附件或切换编码引擎。');
    }
    const existingActive = this.activeTurnByThread.get(externalThreadId);
    if (existingActive && !existingActive.settled) {
      throw Object.assign(
        new Error('当前轻聊天会话已有运行中的任务，请等待完成或先停止。'),
        { code: 'LIGHT_CHAT_THREAD_BUSY' },
      );
    }
    if (!this.endpoint) {
      this.endpoint = validateProviderEndpoint(this.provider?.baseUrl);
    }

    const thread = this.threads.get(externalThreadId) ?? { instructions: '', messages: [] };
    this.threads.set(externalThreadId, thread);

    const effectiveModel = model || this.provider?.defaultModel || 'gpt-4o-mini';
    const engineTurnId = `lc-turn-${randomUUID().slice(0, 12)}`;
    const controller = new AbortController();

    const useExternalMessages = Array.isArray(messages) && messages.length > 0;
    const userContent = typeof text === 'string' ? text : '';
    /** @type {Array<{ role: 'user' | 'assistant', content: string }>} */
    const requestHistory = useExternalMessages
      ? messages
        .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: m.content }))
      : [...thread.messages.map(m => ({ ...m })), { role: 'user', content: userContent }];

    const turnState = {
      engineTurnId,
      threadId: externalThreadId,
      controller,
      aborted: false,
      settled: false,
    };
    this.activeTurns.set(engineTurnId, turnState);
    this.activeTurnByThread.set(externalThreadId, turnState);

    this.emit('turnStarted', {
      threadId: externalThreadId,
      engineTurnId,
    });

    void this.#streamTurn(turnState, thread, {
      model: effectiveModel,
      history: requestHistory,
      userContent,
      commitHistory: !useExternalMessages,
      reasoningEffort,
    });

    return { engineTurnId };
  }

  /**
   * Instantly abort an active HTTP stream via `AbortController`.
   * @param {import('./engine-adapter.mjs').InterruptTurnParams} [params]
   */
  async interruptTurn({ externalThreadId = null, engineTurnId = null } = {}) {
    let target = engineTurnId ? this.activeTurns.get(engineTurnId) : null;
    if (!target && externalThreadId) {
      target = this.activeTurnByThread.get(externalThreadId) ?? null;
    }
    if (!target || target.settled) return;
    target.aborted = true;
    try { target.controller.abort(); } catch {}
    this.#settleTurn(target, 'interrupted', null);
  }

  /**
   * Abort all in-flight HTTP streams and close the adapter.
   * @returns {Promise<void>}
   */
  async stop() {
    if (this.closed) return;
    this.closed = true;
    for (const state of [...this.activeTurns.values()]) {
      state.aborted = true;
      state.settled = true;
      try { state.controller.abort(); } catch {}
      this.activeTurns.delete(state.engineTurnId);
    }
    this.activeTurnByThread.clear();
    this.threads.clear();
    this.emit('closed', 'stopped');
  }

  #allSecrets() {
    return [...this.secrets, this.apiKey].filter(Boolean);
  }

  #settleTurn(turnState, status, error) {
    if (turnState.settled) return;
    turnState.settled = true;
    this.activeTurns.delete(turnState.engineTurnId);
    if (this.activeTurnByThread.get(turnState.threadId) === turnState) {
      this.activeTurnByThread.delete(turnState.threadId);
    }
    if (this.closed) return;
    const cleanError = error ? redact(String(error), this.#allSecrets()) : null;
    this.emit('turnCompleted', {
      threadId: turnState.threadId,
      engineTurnId: turnState.engineTurnId,
      status,
      error: cleanError,
    });
  }

  async #streamTurn(turnState, thread, { model, history, userContent, commitHistory, reasoningEffort }) {
    // Yield one microtask so `startTurn()` returns `{ engineTurnId }` before emitting deltas/completion.
    await Promise.resolve();
    if (turnState.aborted || turnState.settled || this.closed) return;

    let assistantText = '';
    let streamError = null;
    let streamTerminatedCleanly = false;
    let ttfbTimedOut = false;
    const assistantItemId = `${turnState.engineTurnId}-assistant`;
    const reasoningItemId = `${turnState.engineTurnId}-reasoning`;

    try {
      const req = buildWireRequest({
        wireApi: this.wireApi,
        baseUrl: this.endpoint.baseUrl,
        apiKey: this.apiKey,
        model,
        history,
        systemPrompt: thread.instructions,
        reasoningEffort,
      });

      let ttfbTimer = null;
      if (Number.isFinite(this.streamIdleTimeoutMs) && this.streamIdleTimeoutMs > 0) {
        ttfbTimer = setTimeout(() => {
          ttfbTimedOut = true;
          turnState.controller.abort(new Error('等待模型响应头超时'));
        }, this.streamIdleTimeoutMs);
        ttfbTimer.unref?.();
      }
      let response;
      try {
        response = await this.fetchImpl(req.url, {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(req.body),
          signal: turnState.controller.signal,
          redirect: 'manual',
        });
      } finally {
        if (ttfbTimer) {
          clearTimeout(ttfbTimer);
          ttfbTimer = null;
        }
      }

      if (turnState.aborted || turnState.settled || this.closed) {
        try { await response?.body?.cancel?.(); } catch {}
        return;
      }

      if (response.status >= 300 && response.status < 400) {
        try { await response.body?.cancel?.(); } catch {}
        this.#settleTurn(turnState, 'failed', `轻聊天直连拒绝重定向响应（HTTP ${response.status}），请填写最终 API 地址。`);
        return;
      }

      if (!response.ok) {
        const rawErr = await readBoundedText(response.body, MAX_ERROR_BODY_BYTES);
        let detail = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(rawErr);
          const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
          if (typeof msg === 'string' && msg.trim()) detail = `${detail}: ${msg.trim()}`;
        } catch {
          if (rawErr.trim()) detail = `${detail}: ${rawErr.trim().slice(0, 300)}`;
        }
        this.#settleTurn(turnState, 'failed', detail);
        return;
      }

      if (!response.body || typeof response.body.getReader !== 'function') {
        this.#settleTurn(turnState, 'failed', '模型服务返回了空的响应流。');
        return;
      }

      await parseSseStream(
        response.body,
        frame => {
          if (turnState.aborted || turnState.settled || this.closed) return false;
          const interpreted = interpretWireSseFrame(this.wireApi, frame);
          if (Array.isArray(interpreted.deltas)) {
            for (const item of interpreted.deltas) {
              if (turnState.aborted || turnState.settled || this.closed) return false;
              if (item.kind === 'agentMessage') {
                assistantText += item.text;
              }
              this.emit('delta', {
                threadId: turnState.threadId,
                engineTurnId: turnState.engineTurnId,
                itemId: item.kind === 'reasoning' ? reasoningItemId : assistantItemId,
                role: item.role,
                kind: item.kind,
                field: 'text',
                delta: item.text,
              });
            }
          }
          if (interpreted.error) {
            streamError = interpreted.error;
            return false;
          }
          if (interpreted.finishReason) {
            streamTerminatedCleanly = true;
          }
          if (interpreted.done) {
            streamTerminatedCleanly = true;
            return false;
          }
          return true;
        },
        {
          signal: turnState.controller.signal,
          maxFrameBytes: this.maxFrameBytes,
          idleTimeoutMs: this.streamIdleTimeoutMs,
        },
      );

      if (turnState.aborted || turnState.settled || this.closed) {
        this.#settleTurn(turnState, 'interrupted', null);
        return;
      }

      if (streamError) {
        this.#settleTurn(turnState, 'failed', streamError);
        return;
      }

      if (!streamTerminatedCleanly) {
        this.#settleTurn(turnState, 'failed', '模型响应流在结束标记前意外中断。');
        return;
      }

      // Transactionally commit user + assistant turns ONLY after clean completion!
      if (commitHistory) {
        thread.messages.push({ role: 'user', content: userContent });
        if (assistantText) {
          thread.messages.push({ role: 'assistant', content: assistantText });
        }
        if (thread.messages.length > MAX_HISTORY_MESSAGES) {
          thread.messages.splice(0, thread.messages.length - MAX_HISTORY_MESSAGES);
        }
      }
      if (assistantText) {
        this.emit('item', {
          threadId: turnState.threadId,
          engineTurnId: turnState.engineTurnId,
          phase: 'completed',
          item: {
            id: assistantItemId,
            type: 'agentMessage',
            text: assistantText,
            status: 'completed',
          },
        });
      }
      this.#settleTurn(turnState, 'completed', null);
    } catch (err) {
      if (ttfbTimedOut && !turnState.aborted) {
        this.#settleTurn(turnState, 'failed', '轻聊天直连请求超时：等待模型响应头超时。');
        return;
      }
      if (turnState.aborted || err?.name === 'AbortError' || turnState.controller.signal.aborted) {
        this.#settleTurn(turnState, 'interrupted', null);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.#settleTurn(turnState, 'failed', `轻聊天直连请求失败：${msg}`);
    }
  }
}
