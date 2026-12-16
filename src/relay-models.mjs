import { validateProviderEndpoint, validateKey } from './v3/provider-policy.mjs';

const MAX_BYTES = 1024 * 1024;
const MAX_MODELS = 1000;
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
export const REASONING_EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
export const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const RELAY_ID = /^r-[a-f0-9]{24}$/;

export const ANTHROPIC_PRESET_MODELS = Object.freeze([
  Object.freeze({ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', supports_images: true, supports_tools: true }),
  Object.freeze({ id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', supports_images: true, supports_tools: true }),
  Object.freeze({ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', supports_images: true, supports_tools: true }),
]);

export function resolveReasoningEffort(info, requested, { allowUndeclared = false } = {}) {
  if (requested === undefined || requested === null) {
    return { allowed: true, effort: null, reason: 'default' };
  }
  if (typeof requested !== 'string' || !REASONING_EFFORT.test(requested)) {
    return { allowed: false, effort: null, reason: 'invalid' };
  }
  const supported = info?.supportedReasoningEfforts?.map(item => item.reasoningEffort) ?? [];
  if (supported.includes(requested)) {
    return { allowed: true, effort: requested, reason: 'declared' };
  }
  if (info?.reasoningDeclared === true) {
    return { allowed: false, effort: null, reason: 'unsupported' };
  }
  if (allowUndeclared) {
    return { allowed: true, effort: requested, reason: 'undeclared' };
  }
  return { allowed: false, effort: null, reason: 'undeclared_blocked' };
}

export function validateModelChoice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
    || !Object.hasOwn(value, 'relayId') || typeof value.relayId !== 'string' || !RELAY_ID.test(value.relayId)
    || !Object.hasOwn(value, 'model') || typeof value.model !== 'string' || !MODEL_ID.test(value.model)) {
    throw new Error('请选择带中转站的模型。');
  }
  return { relayId: value.relayId, model: value.model };
}

export function validateThreadChoice(thread) {
  if (thread?.modelChoice !== undefined) validateModelChoice(thread.modelChoice);
  if (thread?.contextRelayId !== undefined && (typeof thread.contextRelayId !== 'string' || !RELAY_ID.test(thread.contextRelayId))) {
    throw new Error('会话之前使用的中转站记录无效。');
  }
}

export function reasoningBands(efforts) {
  const declared = new Set(efforts);
  const supported = EFFORT_ORDER.filter(effort => declared.has(effort));
  if (!supported.length) return [];
  const highest = supported.at(-1);
  if (supported.length === 1) return [{ level: 'high', label: '高', effort: highest }];
  const bands = [{ level: 'low', label: '低', effort: supported[0] }];
  if (supported.length > 2) {
    const middle = supported.slice(1, -1);
    bands.push({ level: 'medium', label: '中', effort: middle.includes('medium') ? 'medium' : middle[Math.floor((middle.length - 1) / 2)] });
  }
  return [...bands, { level: 'high', label: '高', effort: highest }];
}

function normalizeModels(data, secrets) {
  const models = new Map();
  const containsSecret = value => secrets.some(secret => secret && value.includes(secret));
  for (const entry of data.slice(0, MAX_MODELS)) {
    const item = typeof entry === 'string' ? { id: entry } : entry;
    if (!item || typeof item.id !== 'string' || !MODEL_ID.test(item.id) || containsSecret(item.id) || models.has(item.id)) continue;
    const claimed = item.supported_reasoning_efforts ?? item.supportedReasoningEfforts ?? item.capabilities?.reasoning?.supported_efforts;
    const values = item.supports_reasoning === false || item.capabilities?.reasoning === false || !Array.isArray(claimed)
      ? [] : claimed.slice(0, 64).map(value => typeof value === 'string' ? value : value?.reasoningEffort ?? value?.reasoning_effort);
    const supported = [...new Set(values.filter(value => typeof value === 'string' && REASONING_EFFORT.test(value) && !containsSecret(value)))];
    const label = item.display_name ?? item.displayName;
    const displayName = typeof label === 'string' && label.trim() && !containsSecret(label)
      ? label.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120).trim() || item.id : item.id;
    const input = item.input_modalities ?? item.inputModalities;
    const image = item.supports_images ?? (Array.isArray(input) && input.length ? input.includes('image') : undefined);
    const tools = item.supports_tools ?? item.capabilities?.tools;
    models.set(item.id, { id: item.id, model: item.id, displayName,
      ...(typeof image === 'boolean' ? { image } : {}), ...(typeof tools === 'boolean' ? { tools } : {}),
      reasoningDeclared: item.supports_reasoning === false || item.capabilities?.reasoning === false || Array.isArray(claimed),
      supportedReasoningEfforts: supported.map(reasoningEffort => ({ reasoningEffort })), reasoningBands: reasoningBands(supported) });
  }
  return [...models.values()];
}

async function readDirectory(response) {
  if (!response.body) throw new Error('No directory body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_BYTES) throw new Error('Directory body too large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

function resolveProbeProtocol({ wireApi = '', kind = '', host = '' }) {
  const normWire = typeof wireApi === 'string' ? wireApi.trim().toLowerCase() : '';
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (normWire === 'anthropic' || normKind === 'anthropic' || (!normWire && host === 'api.anthropic.com')) {
    return 'anthropic';
  }
  if (normWire === 'gemini' || normKind === 'gemini' || (!normWire && host === 'generativelanguage.googleapis.com')) {
    return 'gemini';
  }
  return 'openai';
}

function makeAbortSignal(signal) {
  const timeout = AbortSignal.timeout(12000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseOllamaTags(directory, secrets) {
  if (!Array.isArray(directory?.models)) throw new Error('Invalid Ollama tags payload');
  const rawList = directory.models
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const id = typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : (typeof item.model === 'string' && item.model.trim() ? item.model.trim() : item.id);
      return { id, displayName: id };
    });
  return normalizeModels(rawList, secrets);
}

function parseGeminiModels(directory, secrets) {
  if (Array.isArray(directory?.models)) {
    const rawList = directory.models
      .filter(item => {
        if (!item || typeof item !== 'object') return false;
        const methods = item.supportedGenerationMethods;
        if (Array.isArray(methods) && methods.length > 0) {
          return methods.includes('generateContent') || methods.includes('streamGenerateContent');
        }
        return true;
      })
      .map(item => {
        const rawName = typeof item.name === 'string' ? item.name.trim() : (typeof item.id === 'string' ? item.id.trim() : '');
        const id = rawName.replace(/^models\//i, '');
        return { id, displayName: item.displayName || id };
      });
    return normalizeModels(rawList, secrets);
  }
  if (Array.isArray(directory?.data)) {
    return normalizeModels(directory.data, secrets);
  }
  throw new Error('Invalid Gemini model list');
}

export function emptyRelayCatalog(baseUrl = null) {
  return { status: 'idle', baseUrl, models: [], checkedAt: null, error: null, source: 'relay-models' };
}

/**
 * Probe available models for a V3 provider endpoint across OpenAI/Responses/Chat/Ollama,
 * Anthropic (`x-api-key` + `anthropic-version`), and Gemini (`x-goog-api-key`).
 * Allows empty API keys on local loopback endpoints and falls back to Ollama `/api/tags` on 404.
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   wireApi?: string,
 *   kind?: string,
 *   secrets?: string[],
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch | null,
 * }} options
 */
export async function fetchRelayModels({ baseUrl, apiKey = '', wireApi = '', kind = '', secrets = [], signal, fetchImpl = null }) {
  const endpoint = validateProviderEndpoint(baseUrl);
  baseUrl = endpoint.baseUrl;
  const key = (typeof apiKey === 'string' && apiKey)
    ? validateKey(apiKey)
    : (endpoint.isLocal ? '' : validateKey(apiKey));
  const allSecrets = [key, ...secrets].filter(Boolean);
  const protocol = resolveProbeProtocol({ wireApi, kind, host: endpoint.host });
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  const doFetch = fetchImpl ?? globalThis.fetch;

  const base = emptyRelayCatalog(baseUrl);
  const checked = (status, details = {}) => ({ ...base, status, checkedAt: new Date().toISOString(), ...details });

  // 1. Anthropic Messages provider: probe `/v1/models` with `x-api-key` + `anthropic-version: 2023-06-01`,
  //    falling back gracefully to curated presets without crashing on unsupported/failed probes.
  if (protocol === 'anthropic') {
    const modelsUrl = /\/v1$/i.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
    const headers = {
      accept: 'application/json',
      'anthropic-version': '2023-06-01',
      ...(key ? { 'x-api-key': key } : {}),
    };
    const presets = normalizeModels([...ANTHROPIC_PRESET_MODELS], allSecrets);
    let response;
    try {
      response = await doFetch(modelsUrl, {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        signal: makeAbortSignal(signal),
        headers,
      });
    } catch {
      return checked('error', {
        models: presets,
        source: 'anthropic-preset',
        fallback: true,
        error: '未能连接 Anthropic 模型列表接口，已回退推荐预设，也可手填模型 ID。',
      });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([404, 405, 501].includes(response.status)) {
        return checked('ready', { models: presets, source: 'anthropic-preset', fallback: true });
      }
      const message = [401, 403].includes(response.status)
        ? '当前密钥无权读取 Anthropic 模型列表，已提供推荐预设，请检查密钥或手填模型 ID。'
        : `Anthropic 模型列表返回 HTTP ${response.status}，已提供推荐预设，可重试或手填模型 ID。`;
      return checked('error', { models: presets, source: 'anthropic-preset', fallback: true, error: message });
    }
    try {
      const directory = await readDirectory(response);
      if (!Array.isArray(directory?.data)) throw new Error('Invalid Anthropic model list');
      const models = normalizeModels(directory.data, allSecrets);
      return checked('ready', { models, source: 'anthropic-models' });
    } catch {
      return checked('error', {
        models: presets,
        source: 'anthropic-preset',
        fallback: true,
        error: 'Anthropic 模型列表格式无效或读取中断，已提供推荐预设，也可手填模型 ID。',
      });
    }
  }

  // 2. Google Gemini provider: probe `${baseUrl}/models` using `x-goog-api-key` header (never URL query).
  if (protocol === 'gemini') {
    const headers = {
      accept: 'application/json',
      ...(key ? { 'x-goog-api-key': key } : {}),
    };
    let response;
    try {
      response = await doFetch(`${baseUrl}/models`, {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        signal: makeAbortSignal(signal),
        headers,
      });
    } catch {
      return checked('error', { error: '未能获取 Gemini 模型列表，请核对地址、网络与 HTTPS 证书后重试，也可手填模型 ID。' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([404, 405, 501].includes(response.status)) {
        return checked('unsupported', { error: '此 Gemini 地址没有提供可用的模型列表接口，可手填模型 ID。' });
      }
      const message = [401, 403].includes(response.status)
        ? '当前密钥无权读取 Gemini 模型列表，请检查密钥或手填模型 ID。'
        : `Gemini 模型列表返回 HTTP ${response.status}，可重试或手填模型 ID。`;
      return checked('error', { error: message });
    }
    try {
      const directory = await readDirectory(response);
      const models = parseGeminiModels(directory, allSecrets);
      return checked('ready', { models, source: 'gemini-models' });
    } catch {
      return checked('error', { error: 'Gemini 模型列表格式无效、过大或读取中断，可重试或手填模型 ID。' });
    }
  }

  // 3. OpenAI / Responses / OpenAI-Chat / Ollama: probe `${baseUrl}/models` with optional Ollama `/api/tags` fallback.
  const headers = {
    accept: 'application/json',
    ...(key ? { authorization: `Bearer ${key}` } : {}),
  };
  let response;
  try {
    response = await doFetch(`${baseUrl}/models`, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: makeAbortSignal(signal),
      headers,
    });
  } catch {
    // Transport errors and relay bodies can contain credentials. Keep only our
    // fixed, actionable messages and never follow a redirected directory URL.
    return checked('error', { error: '未能获取模型列表，请核对地址、网络与 HTTPS 证书后重试，也可手填模型 ID。' });
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if ([404, 405, 501].includes(response.status)) {
      // For local loopback servers or explicit Ollama providers, fall back to `${origin}/api/tags`.
      if (endpoint.isLocal || normKind === 'ollama') {
        try {
          const origin = new URL(baseUrl).origin;
          const tagsRes = await doFetch(`${origin}/api/tags`, {
            method: 'GET',
            redirect: 'error',
            cache: 'no-store',
            signal: makeAbortSignal(signal),
            headers,
          });
          if (tagsRes?.ok) {
            const tagsDir = await readDirectory(tagsRes);
            const ollamaModels = parseOllamaTags(tagsDir, allSecrets);
            return checked('ready', { models: ollamaModels, source: 'ollama-tags' });
          }
          void tagsRes?.body?.cancel?.().catch(() => {});
        } catch {
          // Fall through to standard unsupported result below.
        }
      }
      return checked('unsupported', { error: '此地址没有提供可用的模型列表接口，可手填服务商给出的模型 ID。' });
    }
    const message = [401, 403].includes(response.status)
      ? '当前密钥无权读取模型列表，请检查密钥或手填模型 ID。'
      : `模型列表返回 HTTP ${response.status}，可重试或手填模型 ID。`;
    return checked('error', { error: message });
  }
  try {
    const directory = await readDirectory(response);
    if (Array.isArray(directory?.data)) {
      const models = normalizeModels(directory.data, allSecrets);
      return checked('ready', { models });
    }
    if ((endpoint.isLocal || normKind === 'ollama') && Array.isArray(directory?.models)) {
      const models = parseOllamaTags(directory, allSecrets);
      return checked('ready', { models, source: 'ollama-tags' });
    }
    throw new Error('Invalid model list');
  } catch {
    return checked('error', { error: '模型列表格式无效、过大或读取中断，可重试或手填模型 ID。' });
  }
}
