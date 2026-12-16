import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { assertNoLinks, optionalJson, writeJson } from './profile-store.mjs';
import { redact, validateKey, validateProviderEndpoint } from './v3/provider-policy.mjs';
import { MODEL_ID } from './relay-models.mjs';
import { BridgeClients } from './host/bridge-clients.mjs';
import { MAX_TRUSTED_WORKSPACE_ROOTS, validateGrantCandidatePath } from './host/directory-grants.mjs';

export const LOCAL_BRIDGE_FILE = 'local-bridge.json';
export const STABLE_MCP_SCRIPT_REL = path.join('bridge', 'local-bridge-mcp.mjs');
export const LAUNCHER_DESCRIPTOR_REL = path.join('bridge', 'launcher.json');
export const DEFAULT_BRIDGE_PORT = 47891;
export const DEFAULT_BRIDGE_MODEL = 'gpt-6.2-sol';
export const DEFAULT_BRIDGE_EFFORT = 'medium';
export const DEFAULT_DAILY_LIMIT = 50;
export const DEFAULT_MAX_REQUEST_BYTES = 262_144; // 256 KiB
export const MAX_REQUEST_BYTES_LIMIT = 1_048_576; // 1 MiB
export const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
export const MAX_TIMEOUT_MS = 1_800_000; // 30 minutes hard ceiling
export const DEFAULT_SYNC_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_COMPLETED_DRAIN_TIMEOUT_MS = 2_000;
export const DEFAULT_MAX_L1_RETRIES = 2;
export const DEFAULT_L1_RETRY_DELAYS_MS = Object.freeze([400, 1200]);
export const DEFAULT_MAX_L2_CONTINUATIONS = 2;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000;
export const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000;
export const MAX_OUTPUT_TOKENS = 16_384;
export const MAX_CONCURRENT_REQUESTS = 4;
export const MODELS_CACHE_TTL_MS = 60_000;
export const MODELS_RATE_LIMIT_PER_MIN = 20;
export const MAX_LOGS = 100;
export const MAX_TOKENS = 64;
export const MAX_READONLY_JOBS_HISTORY = 64;
export const READONLY_JOB_TTL_MS = 30 * 60_000; // 30 minutes
export const MAX_READONLY_JOB_TEXT_BYTES = 1_048_576; // 1 MiB

const CHECKPOINT_INTERVAL_MS = 400;
const CHECKPOINT_DELTA_BYTES = 4096;
const RETRY_AFTER_MIN_MS = 200;
const RETRY_AFTER_MAX_MS = 5000;

export const LOCAL_BRIDGE_METHODS = new Set([
  'localBridgeGetState',
  'localBridgeSetEnabled',
  'localBridgeCreateToken',
  'localBridgeUpdateToken',
  'localBridgeRevokeToken',
  'localBridgeClearLogs',
  'localBridgeListClients',
  'localBridgeConnectClient',
  'localBridgeDisconnectClient',
  'localBridgeSetTrustedRoots',
]);

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const ALLOWED_EFFORTS = new Set(EFFORTS);
const ALLOWED_BODY_KEYS = new Set([
  'model', 'reasoningEffort', 'reasoning_effort', 'prompt', 'messages', 'system',
  'maxOutputTokens', 'max_output_tokens', 'stream', 'keepalive',
  'syncWaitMs', 'sync_wait_ms', 'autoContinue', 'auto_continue',
  'promptCacheKey', 'prompt_cache_key',
]);
const FORBIDDEN_HEADERS = [
  'origin',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'access-control-request-method',
  'access-control-request-headers',
];
const READONLY_GUARD_INSTRUCTION = '你正在通过 The Code 受限本地只读接口提供回复。本通道仅允许只读分析、审查与文字回答，严禁尝试调用工具、读写文件、修改目录或执行命令。';

const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422]);
const NON_RETRYABLE_ERROR_MARKERS = [
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'model_not_found',
  'context_length_exceeded',
  'insufficient_quota',
  'content_filter',
  'policy_violation',
  'unsupported_parameter',
];
const HARD_NON_BACKGROUND_MARKERS = [
  'context_length_exceeded',
  'model_not_found',
  'insufficient_quota',
  'content_filter',
  'policy_violation',
  'authentication_error',
  'permission_error',
];
const DISCONNECT_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ECONNABORTED',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Canonical single source of truth for all MCP tools exposed by LocalBridge.
 * Thin stdio proxy (`tools/local-bridge-mcp.mjs`) fetches this live from `GET /v1/mcp/tools`.
 */
export const BRIDGE_MCP_TOOLS = Object.freeze([
  {
    name: 'list_models',
    description: '获取 The Code 当前中转站可用只读模型列表、默认模型与支持的推理强度。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_readonly',
    description: '通过 The Code 本地只读接口向模型发起纯文本提问或方案咨询（无写文件与命令权限；超安全窗自动返回 still_running 与 jobId）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '提问内容或待分析材料' },
        system: { type: 'string', description: '可选只读系统提示' },
        model: { type: 'string', description: '可选模型 ID（默认令牌允许自由选模）' },
        reasoning_effort: { type: 'string', enum: EFFORTS },
        syncWaitMs: { type: 'number', description: '可选同步等待窗口（毫秒），超窗返回 still_running 与 jobId' },
        autoContinue: { type: 'boolean', description: '是否在已吐正文断流时自动续写（默认 true）' },
        promptCacheKey: { type: 'string', description: '可选提示词缓存路由键（≤128安全字符，透传 prompt_cache_key 且保持 store: false）' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'review_readonly',
    description: '通过 The Code 本地只读接口对代码、方案或文档做独立只读审查与红队挑刺（超安全窗自动返回 still_running 与 jobId）。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '待审查的代码、diff 或设计文档内容' },
        focus: { type: 'string', description: '审查侧重点（如安全边界、并发竞态、逻辑漏洞）' },
        system: { type: 'string', description: '可选只读系统提示' },
        model: { type: 'string', description: '可选模型 ID（默认令牌允许自由选模）' },
        reasoning_effort: { type: 'string', enum: EFFORTS },
        syncWaitMs: { type: 'number', description: '可选同步等待窗口（毫秒），超窗返回 still_running 与 jobId' },
        autoContinue: { type: 'boolean', description: '是否在已吐正文断流时自动续写（默认 true）' },
        promptCacheKey: { type: 'string', description: '可选提示词缓存路由键（≤128安全字符，透传 prompt_cache_key 且保持 store: false）' },
      },
      required: ['content'],
    },
  },
  {
    name: 'dispatch_session',
    description: '在已登记项目内启动工作会话。需要派单作用域，默认项目内自动。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        prompt: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: EFFORTS },
        permission: { type: 'string', enum: ['project', 'full', 'read-only'] },
      },
      required: ['projectPath', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_session_status',
    description: '读取已登记项目会话的状态和最近回复。',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' } },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_session_message',
    description: '向空闲的项目会话续发指令。',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' }, prompt: { type: 'string' } },
      required: ['threadId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_readonly_job',
    description: '异步启动只读长推理或独立审查任务，立即返回 jobId，不受同步调用超时限制（支持最高 1 MiB 输出并附 truncated/textBytes 完整标记）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '提问内容或待分析材料（ask 模式）' },
        system: { type: 'string', description: '可选只读系统提示' },
        content: { type: 'string', description: '待审查的代码、diff 或设计文档内容（review 模式）' },
        focus: { type: 'string', description: '审查侧重点（review 模式）' },
        mode: { type: 'string', enum: ['ask', 'review'], description: '任务模式：ask（默认）或 review' },
        model: { type: 'string', description: '可选模型 ID' },
        reasoning_effort: { type: 'string', enum: EFFORTS },
        autoContinue: { type: 'boolean', description: '是否在已吐正文断流时自动续写（默认 true）' },
        promptCacheKey: { type: 'string', description: '可选提示词缓存路由键（≤128安全字符，透传 prompt_cache_key 且保持 store: false）' },
      },
    },
  },
  {
    name: 'get_readonly_job',
    description: '按 jobId 轮询异步只读任务状态与结果（支持最高 1 MiB 输出并附 truncated/textBytes 完整标记）。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_readonly_job',
    description: '按 jobId 主动取消运行中的异步只读任务并释放并发槽。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'continue_readonly_job',
    description: '从已中断或半截保存的只读任务继续续写并自动去重拼接（支持跨重启 SQLite 恢复与最高 1 MiB 输出）。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '原只读任务 ID（rjob_...）' },
        continuationId: { type: 'string', description: '可选续写令牌，校验断点一致性' },
        extraInstruction: { type: 'string', description: '可选补充续写指令' },
        syncWaitMs: { type: 'number', description: '可选同步等待窗口（毫秒）' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
]);

/**
 * Compute deterministic 16-hex-char version digest for the MCP tools catalog.
 * @param {readonly object[]} tools
 * @returns {string}
 */
export function computeToolsVersion(tools) {
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 16);
}

/**
 * Extract a trailing anchor up to `maxChars` UTF-16 code units without splitting surrogate pairs.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function extractSafeTailAnchor(text, maxChars = 120) {
  if (typeof text !== 'string' || !text || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xDC00 && code <= 0xDFFF) start += 1;
  return text.slice(start);
}

const MIN_OVERLAP_CODE_POINTS = 4;

/**
 * Deduplicate and merge continuation text `incoming` onto `existing` by finding the longest exact
 * suffix-of-existing === prefix-of-incoming overlap without splitting UTF-16 surrogate pairs.
 * Requires at least `MIN_OVERLAP_CODE_POINTS` non-whitespace Unicode code points to avoid
 * deleting coincidental natural-language or single-emoji overlaps.
 * @param {string} existing
 * @param {string} incoming
 * @param {number} [maxWindow]
 * @returns {{ text: string, added: string, overlapChars: number }}
 */
export function mergeContinuationText(existing, incoming, maxWindow = 512) {
  const base = typeof existing === 'string' ? existing : '';
  const next = typeof incoming === 'string' ? incoming : '';
  if (!base) return { text: next, added: next, overlapChars: 0 };
  if (!next) return { text: base, added: '', overlapChars: 0 };
  const windowSize = Number.isSafeInteger(maxWindow) && maxWindow >= 0
    ? Math.min(maxWindow, 4096)
    : 512;
  if (windowSize === 0) return { text: base + next, added: next, overlapChars: 0 };
  const limit = Math.min(base.length, next.length, windowSize);
  let overlap = 0;
  for (let len = limit; len >= MIN_OVERLAP_CODE_POINTS; len--) {
    const baseCut = base.length - len;
    if (baseCut > 0) {
      const c = base.charCodeAt(baseCut);
      if (c >= 0xDC00 && c <= 0xDFFF) continue;
    }
    if (len < next.length) {
      const c = next.charCodeAt(len);
      if (c >= 0xDC00 && c <= 0xDFFF) continue;
    }
    const candidate = next.slice(0, len);
    if (!base.endsWith(candidate)) continue;
    if (!candidate.trim()) continue;
    if ([...candidate].length < MIN_OVERLAP_CODE_POINTS) continue;
    overlap = len;
    break;
  }
  const added = next.slice(overlap);
  return { text: base + added, added, overlapChars: overlap };
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function nowHHMM(date = new Date()) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function hashToken(raw, salt) {
  return createHmac('sha256', salt).update(raw).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length % 2 !== 0) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function sanitizeTokenName(value) {
  const name = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  if (!name || name.length > 64) throw new Error('访问令牌名称需为 1 到 64 个字符。');
  return name;
}

function sanitizeAllowedModels(input, { allowEmpty = false } = {}) {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? [input] : (allowEmpty ? [] : [DEFAULT_BRIDGE_MODEL]);
  const models = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id) continue;
    if (!MODEL_ID.test(id)) throw new Error('允许模型 ID 格式无效。');
    if (!models.includes(id)) models.push(id);
  }
  if (!allowEmpty && !models.length) throw new Error('至少需要配置 1 个允许模型（最多 16 个）。');
  if (models.length > 16) throw new Error('允许模型数量最多 16 个。');
  return models;
}

function sanitizeDailyLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_DAILY_LIMIT;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1 || num > 1000) throw new Error('每日调用上限须为 1 到 1000 之间的整数。');
  return num;
}

function sanitizeEffort(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_BRIDGE_EFFORT;
  if (typeof value !== 'string' || !ALLOWED_EFFORTS.has(value)) throw new Error('推理强度选项无效。');
  return value;
}

function sanitizeMaxRequestBytes(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_REQUEST_BYTES;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1024 || num > MAX_REQUEST_BYTES_LIMIT) {
    throw new Error('单次请求大小上限无效。');
  }
  return num;
}

function sanitizeTimeoutMs(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 5_000 || num > MAX_TIMEOUT_MS) {
    throw new Error('单次请求超时上限无效。');
  }
  return num;
}

const DISPATCH_SCOPES = new Set(['readonly', 'project', 'full']);
const SESSION_PATH = /^\/v1\/sessions(?:\/([A-Za-z0-9_-]{1,128})(\/messages)?)?$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DISPATCH_KEYS = new Set(['projectPath', 'prompt', 'model', 'reasoningEffort', 'permission']);
const READONLY_JOB_ID_RE = /^rjob_[A-Za-z0-9_-]{8,64}$/;
const READONLY_JOB_PATH = /^\/v1\/readonly\/jobs(?:\/([^/]+)(\/cancel|\/continue)?)?$/;

function sanitizeScope(value) {
  if (!DISPATCH_SCOPES.has(value)) throw new Error('访问令牌作用域无效。');
  return value;
}

function sessionError(message, httpStatus = 403) {
  return Object.assign(new Error(message), { httpStatus });
}

function normalizeStoredToken(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.id !== 'string' || typeof entry.name !== 'string' || typeof entry.prefix !== 'string') return null;
  if (typeof entry.salt !== 'string' || typeof entry.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.tokenHash)) return null;
  const allowAllModels = entry.allowAllModels === true;
  const allowDynamicEffort = entry.allowDynamicEffort !== false;
  const allowedModels = Array.isArray(entry.allowedModels)
    ? entry.allowedModels.filter(m => typeof m === 'string' && MODEL_ID.test(m))
    : [];
  if (!allowAllModels && !allowedModels.length) return null;
  return {
    id: entry.id,
    name: entry.name.slice(0, 64),
    prefix: entry.prefix.slice(0, 32),
    salt: entry.salt,
    tokenHash: entry.tokenHash,
    allowAllModels,
    allowDynamicEffort,
    allowedModels,
    reasoningEffort: ALLOWED_EFFORTS.has(entry.reasoningEffort) ? entry.reasoningEffort : DEFAULT_BRIDGE_EFFORT,
    scope: DISPATCH_SCOPES.has(entry.scope) ? entry.scope : 'readonly',
    dailyLimit: Number.isSafeInteger(entry.dailyLimit) && entry.dailyLimit >= 1 && entry.dailyLimit <= 1000 ? entry.dailyLimit : DEFAULT_DAILY_LIMIT,
    maxRequestBytes: Number.isSafeInteger(entry.maxRequestBytes) && entry.maxRequestBytes >= 1024 && entry.maxRequestBytes <= MAX_REQUEST_BYTES_LIMIT ? entry.maxRequestBytes : DEFAULT_MAX_REQUEST_BYTES,
    timeoutMs: Number.isSafeInteger(entry.timeoutMs) && entry.timeoutMs >= 5_000 && entry.timeoutMs <= MAX_TIMEOUT_MS ? entry.timeoutMs : DEFAULT_TIMEOUT_MS,
    usageDate: typeof entry.usageDate === 'string' ? entry.usageDate : localDateKey(),
    usedToday: Number.isSafeInteger(entry.usedToday) && entry.usedToday >= 0 ? entry.usedToday : 0,
    lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
    revokedAt: typeof entry.revokedAt === 'string' ? entry.revokedAt : null,
    ...(typeof entry.managedClientId === 'string' && /^[a-z0-9_-]{1,32}$/.test(entry.managedClientId)
      ? { managedClientId: entry.managedClientId }
      : {}),
  };
}

function normalizeStoredLog(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    id: typeof entry.id === 'string' ? entry.id : randomUUID(),
    at: typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
    time: typeof entry.time === 'string' ? entry.time : nowHHMM(),
    ok: Boolean(entry.ok),
    status: Number.isInteger(entry.status) ? entry.status : 0,
    caller: typeof entry.caller === 'string' ? entry.caller.slice(0, 64) : '未知来源',
    model: typeof entry.model === 'string' ? entry.model.slice(0, 128) : '—',
    reasoningEffort: typeof entry.reasoningEffort === 'string' && ALLOWED_EFFORTS.has(entry.reasoningEffort) ? entry.reasoningEffort : null,
    durationMs: Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? Math.round(entry.durationMs) : 0,
    inputTokens: Number.isSafeInteger(entry.inputTokens) && entry.inputTokens >= 0 ? entry.inputTokens : null,
    outputTokens: Number.isSafeInteger(entry.outputTokens) && entry.outputTokens >= 0 ? entry.outputTokens : null,
    totalTokens: Number.isSafeInteger(entry.totalTokens) && entry.totalTokens >= 0 ? entry.totalTokens : null,
    cachedInputTokens: Number.isSafeInteger(entry.cachedInputTokens) && entry.cachedInputTokens >= 0 ? entry.cachedInputTokens : null,
    cacheWriteInputTokens: Number.isSafeInteger(entry.cacheWriteInputTokens) && entry.cacheWriteInputTokens >= 0 ? entry.cacheWriteInputTokens : null,
    reasoningOutputTokens: Number.isSafeInteger(entry.reasoningOutputTokens) && entry.reasoningOutputTokens >= 0 ? entry.reasoningOutputTokens : null,
    detail: typeof entry.detail === 'string' ? entry.detail.slice(0, 80) : '',
  };
}

function normalizeStoredTrustedRoots(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_TRUSTED_WORKSPACE_ROOTS) break;
  }
  return out;
}

function extractTextFromResponseObject(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;
  if (Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'reasoning' || item.type === 'thinking') continue;
      if (typeof item.text === 'string' && (!item.type || item.type === 'output_text' || item.type === 'text' || item.type === 'message')) {
        parts.push(item.text);
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (!c || typeof c !== 'object') continue;
          if (c.type === 'reasoning' || c.type === 'summary_text' || c.type === 'thinking') continue;
          if ((c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') parts.push(c.text);
        }
      }
    }
    if (parts.length) return parts.join('');
  }
  const chatContent = data.choices?.[0]?.message?.content;
  if (typeof chatContent === 'string') return chatContent;
  return '';
}

function emptyUsage() {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    reasoningOutputTokens: null,
  };
}

/**
 * Extract normalized token usage including cache hit/write and reasoning output breakdowns.
 * @param {any} data
 * @returns {{ inputTokens: number | null, outputTokens: number | null, totalTokens: number | null, cachedInputTokens: number | null, cacheWriteInputTokens: number | null, reasoningOutputTokens: number | null }}
 */
export function extractUsageFromResponseObject(data) {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return emptyUsage();
  const pickNonNegInt = (...vals) => {
    for (const v of vals) {
      if (Number.isSafeInteger(v) && v >= 0) return v;
    }
    return null;
  };
  const inputTokens = pickNonNegInt(u.input_tokens, u.prompt_tokens);
  const outputTokens = pickNonNegInt(u.output_tokens, u.completion_tokens);
  const computedTotal = inputTokens !== null && outputTokens !== null
    ? pickNonNegInt(inputTokens + outputTokens)
    : null;
  const totalTokens = pickNonNegInt(u.total_tokens) ?? computedTotal;
  const cachedInputTokens = pickNonNegInt(
    u.input_tokens_details?.cached_tokens,
    u.prompt_tokens_details?.cached_tokens,
    u.cached_tokens,
    u.cache_read_input_tokens,
  );
  const cacheWriteInputTokens = pickNonNegInt(
    u.cache_write_input_tokens,
    u.cache_creation_input_tokens,
    u.input_tokens_details?.cache_write_tokens,
    u.input_tokens_details?.cache_creation_tokens,
  );
  const reasoningOutputTokens = pickNonNegInt(
    u.output_tokens_details?.reasoning_tokens,
    u.completion_tokens_details?.reasoning_tokens,
    u.reasoning_tokens,
  );
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
  };
}

/**
 * Format a compact single-line token breakdown for MCP tool receipts.
 * @param {any} usage
 * @param {{ model?: string | null, reasoningEffort?: string | null }} [meta]
 * @returns {string}
 */
export function formatUsageLine(usage, { model = null, reasoningEffort = null } = {}) {
  if (!usage || typeof usage !== 'object') return '';
  const isNonNegSafe = v => Number.isSafeInteger(v) && v >= 0;
  const hasAny = [
    usage.inputTokens,
    usage.outputTokens,
    usage.totalTokens,
    usage.cachedInputTokens,
    usage.cacheWriteInputTokens,
    usage.reasoningOutputTokens,
  ].some(isNonNegSafe);
  if (!hasAny) return '';
  const parts = [];
  if (model) parts.push(reasoningEffort ? `${model}/${reasoningEffort}` : model);
  if (isNonNegSafe(usage.inputTokens)) parts.push(`输入 ${usage.inputTokens}`);
  if (isNonNegSafe(usage.cachedInputTokens)) parts.push(`缓存命中 ${usage.cachedInputTokens}`);
  if (isNonNegSafe(usage.cacheWriteInputTokens)) parts.push(`缓存写入 ${usage.cacheWriteInputTokens}`);
  if (isNonNegSafe(usage.outputTokens)) parts.push(`输出 ${usage.outputTokens}`);
  if (isNonNegSafe(usage.reasoningOutputTokens)) parts.push(`推理 ${usage.reasoningOutputTokens}`);
  if (isNonNegSafe(usage.totalTokens)) parts.push(`总计 ${usage.totalTokens}`);
  return `[tokens: ${parts.join(' | ')}]`;
}

/**
 * Combine two normalized usage snapshots while preserving `null` for unreported fields
 * and preventing unsafe integer overflow.
 * @param {any} a
 * @param {any} b
 * @returns {{ inputTokens: number | null, outputTokens: number | null, totalTokens: number | null, cachedInputTokens: number | null, cacheWriteInputTokens: number | null, reasoningOutputTokens: number | null }}
 */
export function sumUsage(a, b) {
  const safeNonNeg = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const add = (x, y) => {
    const vx = safeNonNeg(x);
    const vy = safeNonNeg(y);
    if (vx === null && vy === null) return null;
    return safeNonNeg((vx ?? 0) + (vy ?? 0));
  };
  const inputTokens = add(a?.inputTokens, b?.inputTokens);
  const outputTokens = add(a?.outputTokens, b?.outputTokens);
  const computedTotal = inputTokens !== null && outputTokens !== null
    ? safeNonNeg(inputTokens + outputTokens)
    : null;
  const totalTokens = add(a?.totalTokens, b?.totalTokens) ?? computedTotal;
  const cachedInputTokens = add(a?.cachedInputTokens, b?.cachedInputTokens);
  const cacheWriteInputTokens = add(a?.cacheWriteInputTokens, b?.cacheWriteInputTokens);
  const reasoningOutputTokens = add(a?.reasoningOutputTokens, b?.reasoningOutputTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
  };
}

function createSseParser({ onDelta = null, skipUpToSeq = null } = {}) {
  let deltaText = '';
  let finalResponse = null;
  let finalResponseLocked = false;
  let finalUsage = null;
  let streamError = null;
  let sawTerminal = false;
  let sawDoneMarker = false;
  let completedLatched = false;
  let sawAnyData = false;
  let sawValidFrame = false;
  let sawMalformedJson = false;
  let upstreamResponseId = null;
  let lastSequenceNumber = Number.isSafeInteger(skipUpToSeq) ? skipUpToSeq : null;
  let incompleteReason = null;
  let eventDataLines = [];

  const captureError = (rawError, fallbackCode = '', reason = null) => {
    const errObj = rawError && typeof rawError === 'object' ? rawError : null;
    streamError = {
      code: String(errObj?.code || (typeof rawError === 'string' ? rawError : '') || fallbackCode || ''),
      type: String(errObj?.type || ''),
      incompleteReason: reason || incompleteReason || null,
    };
    sawTerminal = true;
  };

  const getPartialState = () => ({
    partialText: extractTextFromResponseObject(finalResponse) || deltaText,
    deltaText,
    upstreamResponseId,
    lastSequenceNumber,
    incompleteReason,
    completedLatched,
    usage: extractUsageFromResponseObject(finalResponse?.usage ? finalResponse : (finalUsage ? { usage: finalUsage } : finalResponse)),
  });

  const buildCompletedResult = () => {
    const finalText = extractTextFromResponseObject(finalResponse);
    const text = finalText || deltaText;
    const usageSource = finalResponse?.usage ? finalResponse : (finalUsage ? { usage: finalUsage } : finalResponse);
    const usage = extractUsageFromResponseObject(usageSource);
    return {
      text,
      finalResponseText: finalText,
      deltaText,
      usage,
      upstreamResponseId,
      lastSequenceNumber,
      completedLatched,
    };
  };

  const processPayload = payload => {
    if (!payload) return;
    sawAnyData = true;
    if (payload === '[DONE]') {
      sawTerminal = true;
      sawDoneMarker = true;
      return;
    }
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      sawMalformedJson = true;
      return;
    }
    if (!evt || typeof evt !== 'object') {
      sawMalformedJson = true;
      return;
    }
    sawValidFrame = true;

    const respId = typeof evt.response?.id === 'string' && evt.response.id
      ? evt.response.id
      : (typeof evt.response_id === 'string' && evt.response_id ? evt.response_id : null);
    if (respId && !upstreamResponseId) upstreamResponseId = respId;

    const seq = Number.isSafeInteger(evt.sequence_number) ? evt.sequence_number : null;
    if (seq !== null) {
      if (Number.isSafeInteger(skipUpToSeq) && seq <= skipUpToSeq) {
        if (lastSequenceNumber === null || seq > lastSequenceNumber) lastSequenceNumber = seq;
        return;
      }
      if (lastSequenceNumber === null || seq > lastSequenceNumber) lastSequenceNumber = seq;
    }

    const incReason = evt.response?.incomplete_details?.reason ?? evt.incomplete_details?.reason ?? null;
    if (typeof incReason === 'string' && incReason) incompleteReason = incReason;

    if (
      evt.type === 'error'
      || evt.type === 'response.failed'
      || evt.type === 'response.incomplete'
      || (evt.error != null && evt.error !== false)
    ) {
      captureError(evt.error ?? evt.response?.error, evt.type, incompleteReason);
      return;
    }
    if (evt.usage && typeof evt.usage === 'object') {
      finalUsage = evt.usage;
    }
    if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      deltaText += evt.delta;
      if (evt.delta && typeof onDelta === 'function') onDelta(evt.delta);
    } else if (evt.type === 'response.output_text.done' && typeof evt.text === 'string' && !deltaText) {
      deltaText = evt.text;
      if (evt.text && typeof onDelta === 'function') onDelta(evt.text);
    } else if (typeof evt.choices?.[0]?.delta?.content === 'string') {
      const piece = evt.choices[0].delta.content;
      deltaText += piece;
      if (piece && typeof onDelta === 'function') onDelta(piece);
      if (evt.choices[0]?.finish_reason) sawTerminal = true;
    } else if (evt.choices?.[0]?.finish_reason) {
      sawTerminal = true;
      if (!finalResponseLocked && evt.choices?.[0]?.message?.content) {
        finalResponse = evt;
      }
    } else if (evt.type === 'response.completed' || evt.type === 'response.done') {
      sawTerminal = true;
      if (evt.response && typeof evt.response === 'object') {
        finalResponse = evt.response;
        finalResponseLocked = true;
        if (evt.response.usage && typeof evt.response.usage === 'object') finalUsage = evt.response.usage;
        const st = evt.response.status;
        if (st === 'failed' || st === 'incomplete') {
          captureError(evt.response.error, st, evt.response.incomplete_details?.reason ?? incompleteReason);
        } else {
          completedLatched = true;
        }
      } else {
        completedLatched = true;
      }
    } else if (!finalResponseLocked && (evt.output || evt.output_text || (Array.isArray(evt.choices) && evt.choices.length > 0))) {
      finalResponse = evt;
      if (evt.status === 'completed') {
        sawTerminal = true;
        completedLatched = true;
      } else if (evt.choices?.[0]?.finish_reason) {
        sawTerminal = true;
      }
    }
  };

  const flushEvent = () => {
    if (!eventDataLines.length) return;
    const combined = eventDataLines.join('\n').trim();
    eventDataLines = [];
    processPayload(combined);
  };

  const feedLine = rawLine => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (!line.startsWith('data:')) return;
    const chunk = line.slice(5).trimStart();
    if (eventDataLines.length > 0) {
      const prev = eventDataLines.join('\n').trim();
      if (prev === '[DONE]' || (prev.startsWith('{') && prev.endsWith('}'))) {
        flushEvent();
      }
    }
    eventDataLines.push(chunk);
  };

  const finish = () => {
    flushEvent();
    if (!streamError && (finalResponse?.status === 'failed' || finalResponse?.status === 'incomplete')) {
      captureError(finalResponse.error, finalResponse.status, finalResponse.incomplete_details?.reason ?? incompleteReason);
    }
    if (streamError) {
      throw Object.assign(new Error('upstream-stream-error'), {
        code: 'UPSTREAM_STREAM_ERROR',
        upstreamCode: streamError.code,
        upstreamType: streamError.type,
        incompleteReason: streamError.incompleteReason,
        partialState: getPartialState(),
      });
    }
    if (!sawAnyData || !sawTerminal) {
      throw Object.assign(new Error('upstream-stream-truncated'), {
        code: 'UPSTREAM_STREAM_TRUNCATED',
        partialState: getPartialState(),
      });
    }
    if (!sawValidFrame && sawMalformedJson) {
      throw Object.assign(new Error('upstream-invalid-sse'), {
        code: 'UPSTREAM_INVALID_RESPONSE',
        partialState: getPartialState(),
      });
    }
    return buildCompletedResult();
  };

  return {
    feedLine,
    flushEvent,
    finish,
    getPartialState,
    getLatchedResult: buildCompletedResult,
    isCompletedLatched: () => completedLatched && !streamError,
    hasDoneMarker: () => sawDoneMarker,
  };
}

export function parseResponsesPayload(raw, contentType = '') {
  const isSse = contentType.toLowerCase().includes('text/event-stream') || raw.trimStart().startsWith('event:') || raw.trimStart().startsWith('data:');
  if (!isSse) {
    const data = JSON.parse(raw);
    if (data?.error || data?.status === 'failed' || data?.status === 'incomplete') {
      const errObj = data.error ?? data.response?.error ?? {};
      throw Object.assign(new Error('upstream-stream-error'), {
        code: 'UPSTREAM_STREAM_ERROR',
        upstreamCode: String(errObj.code || data.status || ''),
        upstreamType: String(errObj.type || ''),
        incompleteReason: data.incomplete_details?.reason ?? null,
        partialState: { partialText: extractTextFromResponseObject(data) },
      });
    }
    return { text: extractTextFromResponseObject(data), usage: extractUsageFromResponseObject(data) };
  }
  const parser = createSseParser();
  for (const line of raw.split('\n')) parser.feedLine(line);
  return parser.finish();
}

function toAbortError(signal, fallback = 'timeout') {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const message = typeof reason === 'string' && reason ? reason : fallback;
  return Object.assign(new Error(message), { name: 'AbortError' });
}

function classifyAbortError(err, signal) {
  const reason = signal?.reason;
  const reasonMsg = typeof reason === 'string' ? reason : (typeof reason?.message === 'string' ? reason.message : '');
  const errMsg = typeof err === 'string' ? err : (typeof err?.message === 'string' ? err.message : '');

  if (signal?.aborted) {
    if (reasonMsg === 'client-aborted' || reasonMsg === 'bridge-closed') {
      return { isClientAbort: true, isTimeout: false, isUpstreamAbort: false };
    }
    if (reasonMsg === 'timeout') {
      return { isClientAbort: false, isTimeout: true, isUpstreamAbort: false };
    }
    if (errMsg === 'client-aborted' || errMsg === 'bridge-closed') {
      return { isClientAbort: true, isTimeout: false, isUpstreamAbort: false };
    }
    return { isClientAbort: false, isTimeout: false, isUpstreamAbort: true };
  }

  if (errMsg === 'client-aborted' || errMsg === 'bridge-closed') {
    return { isClientAbort: true, isTimeout: false, isUpstreamAbort: false };
  }
  if (errMsg === 'timeout' || err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError') {
    return { isClientAbort: false, isTimeout: true, isUpstreamAbort: false };
  }
  const isUpstreamAbort = err?.name === 'AbortError'
    || err?.code === 'ABORT_ERR'
    || err?.cause?.name === 'AbortError'
    || err?.cause?.code === 'ABORT_ERR';
  return { isClientAbort: false, isTimeout: false, isUpstreamAbort };
}

function isStreamSocketDisconnectError(err) {
  if (!err || typeof err !== 'object') return false;
  const codes = [err.code, err.cause?.code, err.cause?.cause?.code].filter(Boolean);
  if (codes.some(code => DISCONNECT_ERROR_CODES.has(String(code)))) return true;
  const msg = `${err.message || ''} ${err.cause?.message || ''}`.toLowerCase();
  return /terminated|other side closed|socket hang up|premature close|econnreset|epipe|und_err_socket|aborted/.test(msg);
}

function parseRetryAfterMs(headerVal) {
  if (typeof headerVal !== 'string' || !headerVal.trim()) return null;
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(secs * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.max(0, dateMs - Date.now());
    return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, delta));
  }
  return null;
}

function extractUpstreamErrorMeta(rawText) {
  let code = '';
  let type = '';
  let param = '';
  let message = '';
  try {
    const parsed = JSON.parse(rawText);
    const err = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
    code = String(err?.code || (typeof parsed?.error === 'string' ? parsed.error : '') || '').toLowerCase();
    type = String(err?.type || '').toLowerCase();
    param = String(err?.param || '').toLowerCase();
    message = String(err?.message || '').toLowerCase();
  } catch { /* non-JSON body */ }
  return { code, type, param, message };
}

function isBackgroundUnsupportedResponse(httpStatus, rawText) {
  if (httpStatus !== 400 && httpStatus !== 422) return false;
  const meta = extractUpstreamErrorMeta(rawText);
  const tag = `${meta.code} ${meta.type} ${meta.message}`.toLowerCase();
  if (HARD_NON_BACKGROUND_MARKERS.some(m => tag.includes(m))) return false;
  const combined = `${meta.param} ${meta.code} ${meta.message} ${String(rawText || '').slice(0, 512)}`.toLowerCase();
  return /\b(?:background|store)\b/.test(combined);
}

/**
 * Classify upstream HTTP / SSE / network / abort failures with strict non-retryable blacklist.
 * Never misclassifies mid-stream socket disconnects as `UPSTREAM_INVALID_RESPONSE`.
 * @param {{
 *   error?: any,
 *   signal?: AbortSignal | null,
 *   httpStatus?: number | null,
 *   rawBody?: string,
 *   retryAfterHeader?: string | null,
 *   receivedOutput?: boolean,
 * }} input
 */
export function classifyUpstreamFailure({
  error = null,
  signal = null,
  httpStatus = null,
  rawBody = '',
  retryAfterHeader = null,
  receivedOutput = false,
} = {}) {
  // 1. Explicit abort / timeout / client-abort classification
  if (error) {
    if (error.code === 'UPSTREAM_TOO_LARGE' || error.code === 'UPSTREAM_RESPONSE_TOO_LARGE') {
      return {
        status: 502,
        code: 'UPSTREAM_RESPONSE_TOO_LARGE',
        retryable: false,
        canL2Continue: false,
        refundQuota: false,
        retryAfterMs: null,
        message: '上游模型返回内容超出安全上限。',
        detail: '502 响应过大',
        partialState: error.partialState ?? null,
      };
    }
    if (error.code === 'READONLY_VIOLATION') {
      return {
        status: 403,
        code: 'READONLY_VIOLATION',
        retryable: false,
        canL2Continue: false,
        refundQuota: true,
        retryAfterMs: null,
        message: '本地接口仅允许只读对话。',
        detail: '403 越权参数',
        partialState: null,
      };
    }

    const abortInfo = classifyAbortError(error, signal);
    if (abortInfo.isClientAbort) {
      const reasonMsg = String(signal?.reason?.message ?? signal?.reason ?? error.message ?? '');
      const isClosed = reasonMsg === 'bridge-closed';
      return {
        status: 499,
        code: 'CLIENT_ABORTED',
        retryable: false,
        canL2Continue: false,
        refundQuota: !receivedOutput,
        retryAfterMs: null,
        message: isClosed ? '本地接口已关闭，任务已停止。' : '调用方已断开连接。',
        detail: isClosed ? '499 接口关闭' : '499 调用方取消',
        partialState: error.partialState ?? null,
      };
    }
    if (abortInfo.isTimeout) {
      return {
        status: 504,
        code: 'UPSTREAM_TIMEOUT',
        retryable: false,
        canL2Continue: false,
        refundQuota: true,
        retryAfterMs: null,
        message: '上游模型响应超时。',
        detail: '504 超时',
        partialState: error.partialState ?? null,
      };
    }
    if (abortInfo.isUpstreamAbort) {
      return {
        status: 502,
        code: 'UPSTREAM_ABORTED',
        retryable: true,
        canL2Continue: true,
        refundQuota: !receivedOutput,
        retryAfterMs: null,
        message: '上游模型连接意外中断。',
        detail: '502 上游中断',
        partialState: error.partialState ?? null,
      };
    }
    if (error.code === 'UPSTREAM_STREAM_DISCONNECTED') {
      return {
        status: 502,
        code: 'UPSTREAM_STREAM_DISCONNECTED',
        retryable: true,
        canL2Continue: true,
        refundQuota: true,
        retryAfterMs: null,
        message: '上游流式连接中途断开。',
        detail: '502 流式断连',
        partialState: error.partialState ?? null,
      };
    }
    if (error.code === 'UPSTREAM_STREAM_TRUNCATED') {
      return {
        status: 502,
        code: 'UPSTREAM_STREAM_TRUNCATED',
        retryable: true,
        canL2Continue: true,
        refundQuota: true,
        retryAfterMs: null,
        message: '上游流式响应中途中断，未收到完整结束信号。',
        detail: '502 流式中断',
        partialState: error.partialState ?? null,
      };
    }
    if (error.code === 'UPSTREAM_STREAM_ERROR') {
      const code = String(error.upstreamCode || '').toLowerCase();
      const type = String(error.upstreamType || '').toLowerCase();
      const tag = `${code} ${type}`;
      const incompleteReason = error.incompleteReason ?? null;
      const syntheticJson = JSON.stringify({ error: { code: error.upstreamCode, type: error.upstreamType } });
      if (tag.includes('insufficient_quota')) {
        return {
          status: 402,
          code: 'UPSTREAM_QUOTA_EXCEEDED',
          retryable: false,
          canL2Continue: false,
          refundQuota: true,
          retryAfterMs: null,
          message: '上游模型服务额度不足，请检查账号余额。',
          detail: classifySafeUpstreamError(402, syntheticJson),
          partialState: error.partialState ?? null,
        };
      }
      if (incompleteReason === 'max_output_tokens') {
        return {
          status: 502,
          code: 'UPSTREAM_STREAM_TRUNCATED',
          retryable: false,
          canL2Continue: true,
          incompleteReason,
          refundQuota: true,
          retryAfterMs: null,
          message: '上游模型输出达到单次长度上限，可续写剩余内容。',
          detail: '502 输出截断',
          partialState: error.partialState ?? null,
        };
      }
      if (NON_RETRYABLE_ERROR_MARKERS.some(m => tag.includes(m))) {
        return {
          status: 502,
          code: 'UPSTREAM_ERROR',
          retryable: false,
          canL2Continue: false,
          refundQuota: true,
          retryAfterMs: null,
          message: '上游模型请求被拒绝，请检查模型、参数或上下文长度。',
          detail: classifySafeUpstreamError(400, syntheticJson),
          partialState: error.partialState ?? null,
        };
      }
      if (tag.includes('rate_limit')) {
        return {
          status: 429,
          code: 'UPSTREAM_RATE_LIMITED',
          retryable: true,
          canL2Continue: false,
          refundQuota: true,
          retryAfterMs: null,
          message: '上游模型服务繁忙，请稍后重试。',
          detail: classifySafeUpstreamError(429, syntheticJson),
          partialState: error.partialState ?? null,
        };
      }
      return {
        status: 502,
        code: 'UPSTREAM_ERROR',
        retryable: true,
        canL2Continue: false,
        refundQuota: true,
        retryAfterMs: null,
        message: '上游模型生成失败，请稍后重试。',
        detail: classifySafeUpstreamError(502, syntheticJson),
        partialState: error.partialState ?? null,
      };
    }
    if (error.code === 'UPSTREAM_INVALID_RESPONSE' || error instanceof SyntaxError) {
      return {
        status: 502,
        code: 'UPSTREAM_INVALID_RESPONSE',
        retryable: false,
        canL2Continue: false,
        refundQuota: true,
        retryAfterMs: null,
        message: '上游模型返回了无法解析的响应。',
        detail: '502 响应无效',
        partialState: error.partialState ?? null,
      };
    }
    return {
      status: 502,
      code: 'UPSTREAM_NETWORK_ERROR',
      retryable: true,
      canL2Continue: true,
      refundQuota: !receivedOutput,
      retryAfterMs: null,
      message: '连接上游模型服务失败。',
      detail: '502 连接失败',
      partialState: error.partialState ?? null,
    };
  }

  // 2. HTTP non-2xx status classification
  const status = Number(httpStatus || 502);
  const meta = extractUpstreamErrorMeta(rawBody);
  const tag = `${meta.code} ${meta.type} ${meta.message}`;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);

  if (status === 402 || tag.includes('insufficient_quota')) {
    return {
      status: 402,
      upstreamHttpStatus: status,
      code: 'UPSTREAM_QUOTA_EXCEEDED',
      retryable: false,
      canL2Continue: false,
      refundQuota: false,
      retryAfterMs: null,
      message: '上游模型服务额度不足，请检查账号余额。',
      detail: classifySafeUpstreamError(status, rawBody),
      partialState: null,
    };
  }
  if (NON_RETRYABLE_HTTP_STATUSES.has(status) || NON_RETRYABLE_ERROR_MARKERS.some(m => tag.includes(m))) {
    return {
      status: 502,
      upstreamHttpStatus: status,
      code: 'UPSTREAM_ERROR',
      retryable: false,
      canL2Continue: false,
      refundQuota: false,
      retryAfterMs: null,
      message: `上游模型服务暂时不可用（HTTP ${status}）。`,
      detail: classifySafeUpstreamError(status, rawBody),
      partialState: null,
    };
  }
  if (status === 429 || tag.includes('rate_limit')) {
    return {
      status: 429,
      upstreamHttpStatus: status,
      code: 'UPSTREAM_RATE_LIMITED',
      retryable: true,
      canL2Continue: false,
      refundQuota: false,
      retryAfterMs,
      message: '上游模型服务繁忙，请稍后重试。',
      detail: classifySafeUpstreamError(status, rawBody),
      partialState: null,
    };
  }
  const isTransient = status === 408 || status >= 500;
  return {
    status: 502,
    upstreamHttpStatus: status,
    code: 'UPSTREAM_ERROR',
    retryable: isTransient,
    canL2Continue: false,
    refundQuota: false,
    retryAfterMs,
    message: `上游模型服务暂时不可用（HTTP ${status}）。`,
    detail: classifySafeUpstreamError(status, rawBody),
    partialState: null,
  };
}

/**
 * Truncate a string to at most maxBytes UTF-8 bytes without splitting UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean, textBytes: number }}
 */
function truncateUtf8Safe(text, maxBytes) {
  if (typeof text !== 'string' || !text) return { text: '', truncated: false, textBytes: 0 };
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes <= maxBytes) return { text, truncated: false, textBytes };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    let candidate = mid;
    if (candidate > 0 && candidate < text.length) {
      const code = text.charCodeAt(candidate - 1);
      if (code >= 0xD800 && code <= 0xDBFF) candidate -= 1;
    }
    if (Buffer.byteLength(text.slice(0, candidate), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  }
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end -= 1;
    if (end > 0) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
    }
  }
  return { text: text.slice(0, end), truncated: true, textBytes };
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(toAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

const DEFAULT_READER_CANCEL_TIMEOUT_MS = 300;

function cancelStreamBounded(target, reason, timeoutMs = DEFAULT_READER_CANCEL_TIMEOUT_MS) {
  if (!target || typeof target.cancel !== 'function') return Promise.resolve();
  const boundedMs = Math.max(1, Math.min(DEFAULT_READER_CANCEL_TIMEOUT_MS, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_READER_CANCEL_TIMEOUT_MS));
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, boundedMs);
    timer.unref?.();
    Promise.resolve()
      .then(() => target.cancel(reason))
      .then(done, done);
  });
}

async function readAndParseUpstreamResponse(response, maxBytes = MAX_UPSTREAM_RESPONSE_BYTES, {
  onDelta = null,
  onActivity = null,
  signal = null,
  attemptController = null,
  completedDrainTimeoutMs = DEFAULT_COMPLETED_DRAIN_TIMEOUT_MS,
  skipUpToSeq = null,
} = {}) {
  const contentType = response.headers?.get?.('content-type') || '';
  const declared = Number(response.headers?.get?.('content-length'));
  const cancelBudgetMs = Math.min(
    DEFAULT_READER_CANCEL_TIMEOUT_MS,
    Math.max(50, Number.isFinite(completedDrainTimeoutMs) ? completedDrainTimeoutMs : DEFAULT_READER_CANCEL_TIMEOUT_MS),
  );
  const isExplicitClientAbort = () => Boolean(signal?.aborted && classifyAbortError(signal.reason, signal).isClientAbort);

  if (signal?.aborted) {
    try { attemptController?.abort?.(toAbortError(signal)); } catch { /* ignore */ }
    await cancelStreamBounded(response.body, signal?.reason, cancelBudgetMs);
    throw toAbortError(signal);
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { attemptController?.abort?.(new Error('upstream-too-large')); } catch { /* ignore */ }
    await cancelStreamBounded(response.body, 'upstream-too-large', cancelBudgetMs);
    throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (signal?.aborted) throw toAbortError(signal);
    if (typeof onActivity === 'function') onActivity();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
    }
    const parsed = parseResponsesPayload(text, contentType);
    if (parsed.text && typeof onDelta === 'function') onDelta(parsed.text);
    return parsed;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let mode = contentType.toLowerCase().includes('text/event-stream') ? 'sse' : null;
  const jsonChunks = [];
  let lineBuffer = '';
  const sseParser = createSseParser({ onDelta, skipUpToSeq });

  const pumpSseText = text => {
    lineBuffer += text;
    let nl;
    while ((nl = lineBuffer.indexOf('\n')) >= 0) {
      sseParser.feedLine(lineBuffer.slice(0, nl));
      lineBuffer = lineBuffer.slice(nl + 1);
    }
  };

  let drainTimer = null;
  let drainTimedOut = false;
  let drainWaiterResolve = null;
  let drainPromise = null;

  const stopTransportBounded = async reason => {
    try { attemptController?.abort?.(new Error(reason)); } catch { /* ignore */ }
    await cancelStreamBounded(reader, reason, cancelBudgetMs);
  };

  const startBoundedDrainIfLatched = () => {
    if (drainPromise || !sseParser.isCompletedLatched() || sseParser.hasDoneMarker()) return;
    drainPromise = new Promise(resolve => {
      drainWaiterResolve = resolve;
      drainTimer = setTimeout(() => {
        drainTimedOut = true;
        try { attemptController?.abort?.(new Error('completed-drain-timeout')); } catch { /* ignore */ }
        reader.cancel('completed-drain-timeout').catch(() => {});
        resolve({ drainTimeout: true });
      }, completedDrainTimeoutMs);
      drainTimer.unref?.();
    });
  };

  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  try {
    while (true) {
      if (isExplicitClientAbort()) {
        await stopTransportBounded('client-aborted');
        throw toAbortError(signal);
      }
      if (mode === 'sse' && sseParser.isCompletedLatched() && sseParser.hasDoneMarker()) {
        await stopTransportBounded('done-marker');
        return sseParser.getLatchedResult();
      }
      if (signal?.aborted) {
        if (sseParser.isCompletedLatched()) {
          await stopTransportBounded('completed-after-signal');
          return sseParser.getLatchedResult();
        }
        await stopTransportBounded('signal-aborted');
        throw toAbortError(signal);
      }
      if (mode === 'sse' && sseParser.isCompletedLatched()) {
        startBoundedDrainIfLatched();
      }

      let step;
      try {
        const readP = reader.read();
        step = drainPromise
          ? await Promise.race([
              readP.then(r => ({ read: r }), err => ({ readErr: err })),
              drainPromise,
            ])
          : { read: await readP };
      } catch (readErr) {
        step = { readErr };
      }

      if (isExplicitClientAbort()) {
        await stopTransportBounded('client-aborted');
        throw toAbortError(signal);
      }

      if (step.drainTimeout || drainTimedOut) {
        if (sseParser.isCompletedLatched()) {
          return sseParser.getLatchedResult();
        }
        break;
      }

      if (step.readErr) {
        const readErr = step.readErr;
        // Immune to tail TCP RST / UND_ERR_SOCKET once response.completed is latched (unless explicit client abort)!
        if (sseParser.isCompletedLatched()) {
          await stopTransportBounded('tail-rst-after-completed');
          return sseParser.getLatchedResult();
        }
        if (signal?.aborted) throw toAbortError(signal);
        const abortInfo = classifyAbortError(readErr, signal);
        if (abortInfo.isClientAbort || abortInfo.isTimeout || abortInfo.isUpstreamAbort) {
          if (readErr && typeof readErr === 'object') readErr.partialState = sseParser.getPartialState();
          throw readErr;
        }
        if (isStreamSocketDisconnectError(readErr) || mode === 'sse') {
          throw Object.assign(new Error('upstream-stream-disconnected'), {
            code: 'UPSTREAM_STREAM_DISCONNECTED',
            partialState: sseParser.getPartialState(),
            cause: readErr,
          });
        }
        throw readErr;
      }

      const { done, value } = step.read;
      if (signal?.aborted && !sseParser.isCompletedLatched()) {
        throw toAbortError(signal);
      }
      if (done) break;
      if (typeof onActivity === 'function') onActivity();
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      total += buf.byteLength;
      if (total > maxBytes) {
        await stopTransportBounded('upstream-too-large');
        throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
      }
      if (mode === null) {
        const chunkText = decoder.decode(buf, { stream: true });
        lineBuffer += chunkText;
        const trimmed = lineBuffer.trimStart();
        if (!trimmed) continue;
        if (trimmed.startsWith('event:') || trimmed.startsWith('data:') || trimmed.startsWith(':')) {
          mode = 'sse';
          const initial = lineBuffer;
          lineBuffer = '';
          pumpSseText(initial);
          startBoundedDrainIfLatched();
        } else if (trimmed.length >= 6 || trimmed[0] === '{' || trimmed[0] === '[') {
          mode = 'json';
          jsonChunks.push(lineBuffer);
          lineBuffer = '';
        }
      } else if (mode === 'sse') {
        pumpSseText(decoder.decode(buf, { stream: true }));
        startBoundedDrainIfLatched();
      } else {
        jsonChunks.push(decoder.decode(buf, { stream: true }));
      }
    }

    const tail = decoder.decode();
    if (mode === 'sse') {
      if (tail) pumpSseText(tail);
      if (lineBuffer) sseParser.feedLine(lineBuffer);
      return sseParser.finish();
    }
    const fullText = (mode === null ? lineBuffer : jsonChunks.join('')) + tail;
    const parsed = parseResponsesPayload(fullText, contentType);
    if (parsed.text && typeof onDelta === 'function') onDelta(parsed.text);
    return parsed;
  } finally {
    clearTimeout(drainTimer);
    drainWaiterResolve?.({ drainTimeout: false });
    signal?.removeEventListener?.('abort', onAbort);
    try { reader.releaseLock?.(); } catch { /* ignore */ }
  }
}

async function readBoundedUpstreamText(response, maxBytes = MAX_UPSTREAM_RESPONSE_BYTES, { signal = null } = {}) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (signal?.aborted) {
    await response.body?.cancel?.().catch(() => {});
    throw toAbortError(signal);
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (signal?.aborted) throw toAbortError(signal);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw toAbortError(signal);
      const { done, value } = await reader.read();
      if (signal?.aborted) throw toAbortError(signal);
      if (done) break;
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      total += buf.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('upstream-too-large'), { code: 'UPSTREAM_TOO_LARGE' });
      }
      chunks.push(buf);
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function classifySafeUpstreamError(status, rawText) {
  let code = '';
  let type = '';
  try {
    const parsed = JSON.parse(rawText);
    code = String(parsed?.error?.code || '').toLowerCase();
    type = String(parsed?.error?.type || '').toLowerCase();
  } catch { /* non-JSON upstream body */ }
  const tag = `${code} ${type}`;
  if (tag.includes('model_not_found')) return `上游 ${status}（模型不存在）`;
  if (tag.includes('context_length')) return `上游 ${status}（上下文超限）`;
  if (status === 402 || tag.includes('insufficient_quota')) return `上游 ${status}（额度不足）`;
  if (status === 429 || tag.includes('rate_limit')) return `上游 ${status}（频率受限）`;
  if (status === 401 || status === 403 || tag.includes('authentication')) return `上游 ${status}（鉴权失败）`;
  if (status === 400 || status === 422 || tag.includes('invalid_request')) return `上游 ${status}（请求参数不受支持）`;
  return `上游 ${status}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(ms || 0))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Parse an HTTP `Accept` header and return true only if `text/event-stream` is explicitly accepted with q > 0.
 * @param {string} rawHeader
 * @returns {boolean}
 */
export function acceptsEventStream(rawHeader) {
  const header = String(rawHeader ?? '').trim().toLowerCase();
  if (!header || !header.includes('text/event-stream')) return false;
  for (const part of header.split(',')) {
    const tokens = part.split(';').map(s => s.trim()).filter(Boolean);
    if (tokens[0] !== 'text/event-stream') continue;
    let q = 1;
    for (const param of tokens.slice(1)) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(param);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

/**
 * Sliding-window streaming secret redactor so secrets split across upstream chunks never leak in SSE deltas.
 * @param {string[]} secrets
 * @returns {{ push: (chunk: string) => string, flush: () => string }}
 */
function createBridgeStreamingRedactor(secrets = []) {
  const valid = Array.isArray(secrets) ? secrets.filter(s => typeof s === 'string' && s.length >= 4) : [];
  const maxSecretLen = valid.reduce((m, s) => Math.max(m, s.length), 0);
  const windowSize = Math.max(128, maxSecretLen + 32);
  let pending = '';
  const safeCut = (text, target) => {
    if (target <= 0) return 0;
    if (target >= text.length) return text.length;
    const code = text.charCodeAt(target - 1);
    return (code >= 0xD800 && code <= 0xDBFF) ? target - 1 : target;
  };
  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return '';
      pending = redact(pending + chunk, valid);
      if (pending.length <= windowSize) return '';
      const cut = safeCut(pending, pending.length - windowSize);
      const out = pending.slice(0, cut);
      pending = pending.slice(cut);
      return out;
    },
    flush() {
      if (!pending) return '';
      const out = redact(pending, valid);
      pending = '';
      return out;
    },
  };
}

const FIXED_REVIEW_SYSTEM = '你是独立只读审查员。请直接指出安全隐患、边界漏洞与改进建议，结论先行。';

function readOptionalStringArg(args, field) {
  const value = args?.[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw Object.assign(new Error(`${field} 参数须为字符串。`), {
      httpStatus: 400,
      code: `INVALID_${field.toUpperCase()}`,
    });
  }
  return value;
}

/**
 * Normalize MCP readonly tool arguments into a validated readonly request body.
 * Rejects non-string objects for text fields instead of coercing them into `[object Object]`.
 * @param {Record<string, any>} args
 * @param {boolean} isReview
 * @returns {Record<string, any>}
 */
export function buildReadonlyBodyFromMcpArgs(args, isReview) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const contentArg = readOptionalStringArg(safeArgs, 'content');
  const promptArg = readOptionalStringArg(safeArgs, 'prompt');
  const systemArg = readOptionalStringArg(safeArgs, 'system');
  const focusArg = readOptionalStringArg(safeArgs, 'focus');

  const rawContent = contentArg !== undefined && contentArg.trim()
    ? contentArg
    : (promptArg !== undefined && promptArg.trim() ? promptArg : (contentArg ?? promptArg ?? ''));
  const focus = focusArg && focusArg.trim() ? focusArg.trim() : '';
  const reviewPrompt = rawContent.trim()
    ? (focus ? `${rawContent}\n\n[审查侧重] ${focus}` : rawContent)
    : rawContent;
  const hasSystem = Boolean(systemArg && systemArg.trim());
  const body = isReview
    ? {
        system: hasSystem ? `${FIXED_REVIEW_SYSTEM}\n\n${systemArg}` : FIXED_REVIEW_SYSTEM,
        prompt: reviewPrompt,
      }
    : {
        prompt: promptArg ?? '',
        ...(hasSystem ? { system: systemArg } : {}),
      };

  const normalizeOpt = v => (v === undefined || v === null || v === '' ? undefined : v);
  if (safeArgs.model !== undefined && safeArgs.model !== null && safeArgs.model !== '') {
    if (typeof safeArgs.model !== 'string') {
      throw Object.assign(new Error('model 参数须为字符串。'), { httpStatus: 400, code: 'INVALID_MODEL' });
    }
    body.model = safeArgs.model;
  }
  const reasoningEffort = normalizeOpt(safeArgs.reasoningEffort) ?? normalizeOpt(safeArgs.reasoning_effort);
  if (reasoningEffort !== undefined) body.reasoningEffort = reasoningEffort;
  const syncWaitMs = safeArgs.syncWaitMs ?? safeArgs.sync_wait_ms;
  if (syncWaitMs !== undefined) body.syncWaitMs = syncWaitMs;
  const autoContinue = safeArgs.autoContinue ?? safeArgs.auto_continue;
  if (autoContinue !== undefined) body.autoContinue = autoContinue;
  const promptCacheKey = normalizeOpt(safeArgs.promptCacheKey) ?? normalizeOpt(safeArgs.prompt_cache_key);
  if (promptCacheKey !== undefined) body.promptCacheKey = promptCacheKey;
  return body;
}

function sanitizeLauncherEnvFlags(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const trimmed = k.trim();
    if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) continue;
    if (/(?:key|token|secret|pass|auth|cookie|credential)/i.test(trimmed)) continue;
    if (/[\x00-\x1f\x7f]/.test(v)) continue;
    out[trimmed] = v;
  }
  return out;
}

export class LocalBridge {
  constructor(runtimeRoot, {
    clientRoot = process.cwd(),
    port = DEFAULT_BRIDGE_PORT,
    resolveUpstream = () => null,
    resolveCachedModels = () => null,
    sessions = null,
    knownSecrets = () => [],
    fetchImpl = null,
    onChange = () => {},
    bridgeClientsOptions = null,
    autoSyncClients = false,
    idleTimeoutMs = null,
    hardTimeoutMs = null,
    syncWaitTimeoutMs = DEFAULT_SYNC_WAIT_TIMEOUT_MS,
    completedDrainTimeoutMs = DEFAULT_COMPLETED_DRAIN_TIMEOUT_MS,
    enableBackgroundResume = false,
    maxL1Retries = DEFAULT_MAX_L1_RETRIES,
    retryDelaysMs = DEFAULT_L1_RETRY_DELAYS_MS,
    maxL2Continuations = DEFAULT_MAX_L2_CONTINUATIONS,
    bodyReadTimeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS,
    keepaliveIntervalMs = DEFAULT_KEEPALIVE_INTERVAL_MS,
    readonlyJobTtlMs = READONLY_JOB_TTL_MS,
    maxReadonlyJobsHistory = MAX_READONLY_JOBS_HISTORY,
    sqliteStore = null,
    primaryDb = null,
    daemon = null,
    host = null,
    launcherSpec = null,
    getMcpTools = null,
  } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.clientRoot = path.resolve(clientRoot);
    this.file = path.join(this.runtimeRoot, LOCAL_BRIDGE_FILE);
    this.autoSyncClients = Boolean(autoSyncClients);
    this.defaultPort = port;
    this.daemon = daemon;
    this.primaryDb = primaryDb ?? daemon?.store ?? host?.primaryDb ?? null;
    this.sqliteStore = sqliteStore ?? this.primaryDb ?? null;
    this.launcherSpec = launcherSpec;
    this.getMcpTools = typeof getMcpTools === 'function' ? getMcpTools : () => BRIDGE_MCP_TOOLS;

    this.idleTimeoutMsOverride = Number.isSafeInteger(idleTimeoutMs) && idleTimeoutMs >= 100 && idleTimeoutMs <= MAX_TIMEOUT_MS
      ? idleTimeoutMs
      : null;
    this.hardTimeoutMsOverride = Number.isSafeInteger(hardTimeoutMs) && hardTimeoutMs >= 100 && hardTimeoutMs <= MAX_TIMEOUT_MS
      ? hardTimeoutMs
      : null;
    this.syncWaitTimeoutMs = Number.isSafeInteger(syncWaitTimeoutMs) && syncWaitTimeoutMs >= 20 && syncWaitTimeoutMs <= MAX_TIMEOUT_MS
      ? syncWaitTimeoutMs
      : DEFAULT_SYNC_WAIT_TIMEOUT_MS;
    this.completedDrainTimeoutMs = Number.isSafeInteger(completedDrainTimeoutMs) && completedDrainTimeoutMs >= 20 && completedDrainTimeoutMs <= 10_000
      ? completedDrainTimeoutMs
      : DEFAULT_COMPLETED_DRAIN_TIMEOUT_MS;
    this.enableBackgroundResume = (enableBackgroundResume === true || enableBackgroundResume === 'auto')
      ? enableBackgroundResume
      : false;
    this.maxL1Retries = Number.isSafeInteger(maxL1Retries) && maxL1Retries >= 0 && maxL1Retries <= 5
      ? maxL1Retries
      : DEFAULT_MAX_L1_RETRIES;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) && retryDelaysMs.every(n => Number.isFinite(n) && n >= 0 && n <= 10_000)
      ? [...retryDelaysMs]
      : [...DEFAULT_L1_RETRY_DELAYS_MS];
    this.maxL2Continuations = Number.isSafeInteger(maxL2Continuations) && maxL2Continuations >= 0 && maxL2Continuations <= 5
      ? maxL2Continuations
      : DEFAULT_MAX_L2_CONTINUATIONS;
    this.bodyReadTimeoutMs = Number.isSafeInteger(bodyReadTimeoutMs) && bodyReadTimeoutMs >= 100 && bodyReadTimeoutMs <= 60_000
      ? bodyReadTimeoutMs
      : DEFAULT_BODY_READ_TIMEOUT_MS;
    this.keepaliveIntervalMs = Number.isSafeInteger(keepaliveIntervalMs) && keepaliveIntervalMs >= 10 && keepaliveIntervalMs <= 60_000
      ? keepaliveIntervalMs
      : DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.readonlyJobTtlMs = Number.isSafeInteger(readonlyJobTtlMs) && readonlyJobTtlMs >= 50 && readonlyJobTtlMs <= READONLY_JOB_TTL_MS
      ? readonlyJobTtlMs
      : READONLY_JOB_TTL_MS;
    this.maxReadonlyJobsHistory = Number.isSafeInteger(maxReadonlyJobsHistory) && maxReadonlyJobsHistory >= 1 && maxReadonlyJobsHistory <= MAX_READONLY_JOBS_HISTORY
      ? maxReadonlyJobsHistory
      : MAX_READONLY_JOBS_HISTORY;

    this.resolveUpstream = resolveUpstream;
    this.resolveCachedModels = resolveCachedModels;
    this.sessions = sessions;
    this.knownSecrets = knownSecrets;
    this.fetchImpl = fetchImpl;
    this.onChange = onChange;
    this.clients = new BridgeClients(this, bridgeClientsOptions ?? {});

    this.config = {
      schema: 1,
      enabled: false,
      port: this.defaultPort,
      tokens: [],
      logs: [],
      trustedWorkspaceRoots: [],
    };
    this.server = null;
    this.actualPort = null;
    this.listening = false;
    this.lastError = null;
    this.scriptSyncError = null;
    this.inFlight = 0;
    this.closed = false;
    this.saveQueue = Promise.resolve();
    this.lifecycleQueue = Promise.resolve();
    this.scriptSyncQueue = Promise.resolve();
    this.modelsCache = new Map();
    this.modelsInFlight = new Map();
    this.modelsHits = new Map();
    this.backgroundSupportCache = new Map(); // baseUrl -> 'unsupported' | 'supported'
    this.readonlyJobs = new Map();
    this.runningReadonlyJobPromises = new Set();
    this.readonlyJobPruneTimer = null;
  }

  hasSqlite() {
    const db = this.sqliteStore ?? this.primaryDb ?? this.daemon?.store ?? null;
    return Boolean(db?.db && !db.closed);
  }

  getActiveSqlite() {
    const db = this.sqliteStore ?? this.primaryDb ?? this.daemon?.store ?? null;
    return (db?.db && !db.closed) ? db : null;
  }

  currentToolsCatalog() {
    const tools = this.getMcpTools();
    return Array.isArray(tools) ? tools : BRIDGE_MCP_TOOLS;
  }

  currentToolsVersion() {
    return computeToolsVersion(this.currentToolsCatalog());
  }

  recoverInterruptedBridgeJobs() {
    const db = this.getActiveSqlite();
    if (!db) return 0;
    try {
      return db.markRunningBridgeJobsInterrupted();
    } catch {
      return 0;
    }
  }

  async init({ background = false } = {}) {
    const loaded = await optionalJson(this.file, null).catch(() => null);
    if (loaded && typeof loaded === 'object' && loaded.schema === 1) {
      const configuredPort = Number.isSafeInteger(loaded.port) && loaded.port >= 1024 && loaded.port <= 65535
        ? loaded.port
        : this.defaultPort;
      this.config = {
        schema: 1,
        enabled: loaded.enabled === true,
        port: this.defaultPort === 0 ? 0 : configuredPort,
        tokens: Array.isArray(loaded.tokens) ? loaded.tokens.map(normalizeStoredToken).filter(Boolean).slice(0, MAX_TOKENS) : [],
        logs: Array.isArray(loaded.logs) ? loaded.logs.map(normalizeStoredLog).filter(Boolean).slice(0, MAX_LOGS) : [],
        trustedWorkspaceRoots: normalizeStoredTrustedRoots(loaded.trustedWorkspaceRoots),
      };
    }
    this.recoverInterruptedBridgeJobs();
    if (background) this.config = { ...this.config, enabled: true, port: this.defaultPort };
    if (this.config.enabled && !this.closed) {
      try {
        await this.startServer();
      } catch (error) {
        this.lastError = `本地接口启动失败：${error.message}`;
        this.listening = false;
        this.actualPort = null;
      }
    }
    if (!this.closed && await this.shouldSyncStableScriptOnInit()) {
      await this.ensureStableMcpScript().catch(error => {
        this.scriptSyncError = `稳定桥接脚本同步失败：${error.message}`;
      });
      if (this.autoSyncClients && this.config.enabled && !this.scriptSyncError && !this.closed) {
        await this.clients.autoSyncOutdatedClients().catch(() => {});
      }
    }
    return this;
  }

  async shouldSyncStableScriptOnInit() {
    if (this.config.enabled) return true;
    if ((this.config.tokens ?? []).some(tk => !tk.revokedAt)) return true;
    try {
      await fs.lstat(this.mcpScriptPath);
      return true;
    } catch {
      return false;
    }
  }

  persist() {
    const snapshot = structuredClone(this.config);
    const run = this.saveQueue.then(() => writeJson(this.file, snapshot));
    this.saveQueue = run.catch(() => {});
    return run;
  }

  allSecrets(extra = []) {
    const out = [];
    for (const s of [...(this.knownSecrets() ?? []), ...extra]) {
      if (typeof s === 'string' && s.length >= 4 && !out.includes(s)) out.push(s);
    }
    return out;
  }

  recordLog(entry, extraSecrets = []) {
    const secrets = this.allSecrets(extraSecrets);
    const scrub = value => redact(String(value ?? ''), secrets);
    const now = new Date();
    const record = {
      id: randomUUID(),
      at: now.toISOString(),
      time: nowHHMM(now),
      ok: Boolean(entry.ok),
      status: entry.status ?? 0,
      caller: scrub(entry.caller || '未知来源').slice(0, 64),
      model: scrub(entry.model || '—').slice(0, 128),
      reasoningEffort: typeof entry.reasoningEffort === 'string' && ALLOWED_EFFORTS.has(entry.reasoningEffort) ? entry.reasoningEffort : null,
      durationMs: Math.max(0, Math.round(entry.durationMs ?? 0)),
      inputTokens: Number.isSafeInteger(entry.inputTokens) && entry.inputTokens >= 0 ? entry.inputTokens : null,
      outputTokens: Number.isSafeInteger(entry.outputTokens) && entry.outputTokens >= 0 ? entry.outputTokens : null,
      totalTokens: Number.isSafeInteger(entry.totalTokens) && entry.totalTokens >= 0 ? entry.totalTokens : null,
      cachedInputTokens: Number.isSafeInteger(entry.cachedInputTokens) && entry.cachedInputTokens >= 0 ? entry.cachedInputTokens : null,
      cacheWriteInputTokens: Number.isSafeInteger(entry.cacheWriteInputTokens) && entry.cacheWriteInputTokens >= 0 ? entry.cacheWriteInputTokens : null,
      reasoningOutputTokens: Number.isSafeInteger(entry.reasoningOutputTokens) && entry.reasoningOutputTokens >= 0 ? entry.reasoningOutputTokens : null,
      detail: scrub(entry.detail || '').slice(0, 80),
    };
    this.config.logs.unshift(record);
    if (this.config.logs.length > MAX_LOGS) this.config.logs.length = MAX_LOGS;
    void this.persist().catch(error => this.handlePersistError(error));
    if (!this.closed) this.onChange();
  }

  handlePersistError(error) {
    const msg = error?.message || String(error);
    this.lastError = `本地接口状态保存失败：${msg}`;
    if (!this.closed) this.onChange();
  }

  get sourceMcpScriptPath() {
    const packed = path.join(this.clientRoot, 'tools', 'local-bridge-mcp.mjs');
    if (this.clientRoot.toLowerCase().endsWith(`${path.sep}app.asar`)) {
      const unpacked = path.join(`${this.clientRoot}.unpacked`, 'tools', 'local-bridge-mcp.mjs');
      if (existsSync(unpacked)) return unpacked;
    }
    return packed;
  }

  get mcpScriptPath() {
    return path.join(this.runtimeRoot, STABLE_MCP_SCRIPT_REL);
  }

  get launcherDescriptorPath() {
    return path.join(this.runtimeRoot, LAUNCHER_DESCRIPTOR_REL);
  }

  resolveLauncherDescriptorObject() {
    const raw = typeof this.launcherSpec === 'function' ? this.launcherSpec() : this.launcherSpec;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const execPath = typeof raw.execPath === 'string' ? raw.execPath.trim() : '';
    if (!execPath || !path.isAbsolute(execPath)) return null;
    const mode = raw.mode === 'node-daemon' ? 'node-daemon' : 'electron-background';
    const args = Array.isArray(raw.args) ? raw.args.map(String).filter(s => !s.includes('\0')) : [];
    const envFlags = sanitizeLauncherEnvFlags(raw.envFlags);
    const dataRoot = typeof raw.dataRoot === 'string' && path.isAbsolute(raw.dataRoot) ? path.resolve(raw.dataRoot) : this.runtimeRoot;
    const port = Number.isSafeInteger(raw.port) && raw.port >= 0 && raw.port <= 65535
      ? raw.port
      : (this.actualPort ?? this.config.port);
    const descriptor = {
      schema: 1,
      mode,
      execPath,
      args,
      envFlags,
      dataRoot,
      port,
      updatedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(descriptor, null, 2) + '\n';
    const secrets = this.allSecrets();
    if (secrets.some(s => s && serialized.includes(s))) {
      throw new Error('守护拉起描述符严禁包含任何凭据或密钥。');
    }
    return { descriptor, serialized };
  }

  async writeLauncherDescriptor() {
    if (this.closed) return null;
    const built = this.resolveLauncherDescriptorObject();
    if (!built) return null;
    const targetPath = this.launcherDescriptorPath;
    const targetDir = path.dirname(targetPath);
    await assertNoLinks(targetDir);
    await fs.mkdir(targetDir, { recursive: true });
    await assertNoLinks(targetDir);
    await assertNoLinks(targetPath);

    const tmpPath = path.join(targetDir, `.launcher-${randomUUID()}.tmp`);
    let handle = null;
    let createdTmp = false;
    try {
      handle = await fs.open(tmpPath, 'wx', 0o600);
      createdTmp = true;
      await handle.writeFile(built.serialized, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      for (const delay of [10, 30, 70, 0]) {
        await assertNoLinks(targetDir);
        await assertNoLinks(targetPath);
        try {
          await fs.rename(tmpPath, targetPath);
          createdTmp = false;
          return targetPath;
        } catch (error) {
          if (!delay || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (createdTmp) await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
    return targetPath;
  }

  ensureStableMcpScript() {
    const run = this.scriptSyncQueue.then(() => this.syncStableMcpScriptNow());
    this.scriptSyncQueue = run.catch(() => {});
    return run;
  }

  async verifyStableMcpScript() {
    try {
      const sourcePath = this.sourceMcpScriptPath;
      await assertNoLinks(sourcePath);
      const sourceStat = await fs.lstat(sourcePath);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        return { ok: false, securityError: '内置本地 MCP 桥接脚本路径无效。' };
      }
      const sourceRaw = await fs.readFile(sourcePath, 'utf8');

      const targetPath = this.mcpScriptPath;
      await assertNoLinks(path.dirname(targetPath));
      await assertNoLinks(targetPath);
      let targetStat;
      try {
        targetStat = await fs.lstat(targetPath);
      } catch (error) {
        if (error.code === 'ENOENT') return { ok: false, securityError: null };
        throw error;
      }
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
        return { ok: false, securityError: '稳定桥接脚本目标路径异常（非普通文件或含链接），已拒绝信任。' };
      }
      const existingRaw = await fs.readFile(targetPath, 'utf8');
      return { ok: existingRaw === sourceRaw, securityError: null };
    } catch (error) {
      return { ok: false, securityError: error?.message || '稳定桥接脚本校验失败。' };
    }
  }

  async syncStableMcpScriptNow() {
    if (this.closed) throw new Error('本地接口正在关闭，已取消脚本同步。');
    const sourcePath = this.sourceMcpScriptPath;
    await assertNoLinks(sourcePath);
    let sourceStat;
    try {
      sourceStat = await fs.lstat(sourcePath);
    } catch {
      throw new Error('找不到内置本地 MCP 桥接脚本。');
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      throw new Error('内置本地 MCP 桥接脚本路径无效。');
    }
    const sourceRaw = await fs.readFile(sourcePath, 'utf8');

    const targetPath = this.mcpScriptPath;
    const targetDir = path.dirname(targetPath);
    await assertNoLinks(targetDir);
    await fs.mkdir(targetDir, { recursive: true });
    await assertNoLinks(targetDir);
    await assertNoLinks(targetPath);

    let existingRaw = null;
    try {
      const targetStat = await fs.lstat(targetPath);
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
        throw new Error('稳定桥接脚本目标路径不是普通文件，已安全停止写入。');
      }
      existingRaw = await fs.readFile(targetPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    if (existingRaw === sourceRaw) {
      this.scriptSyncError = null;
      await this.writeLauncherDescriptor().catch(() => {});
      return targetPath;
    }

    const tmpPath = path.join(targetDir, `.local-bridge-mcp-${randomUUID()}.tmp`);
    let handle;
    let createdTmp = false;
    try {
      handle = await fs.open(tmpPath, 'wx', 0o600);
      createdTmp = true;
      await handle.writeFile(sourceRaw, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      for (const delay of [10, 30, 70, 0]) {
        await assertNoLinks(targetDir);
        await assertNoLinks(targetPath);
        try {
          await fs.rename(tmpPath, targetPath);
          createdTmp = false;
          this.scriptSyncError = null;
          await this.writeLauncherDescriptor().catch(() => {});
          return targetPath;
        } catch (error) {
          if (!delay || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (createdTmp) await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
    return targetPath;
  }

  view() {
    const today = localDateKey();
    const port = this.actualPort ?? this.config.port;
    return {
      enabled: Boolean(this.config.enabled),
      listening: Boolean(this.listening),
      host: '127.0.0.1',
      port,
      baseUrl: this.listening && this.actualPort ? `http://127.0.0.1:${this.actualPort}` : null,
      mcpScriptPath: this.mcpScriptPath,
      toolsVersion: this.currentToolsVersion(),
      trustedWorkspaceRoots: [...(this.config.trustedWorkspaceRoots ?? [])],
      lastError: this.lastError || this.scriptSyncError,
      tokens: this.config.tokens.map(t => ({
        id: t.id,
        name: t.name,
        prefix: t.prefix,
        allowAllModels: Boolean(t.allowAllModels),
        allowDynamicEffort: t.allowDynamicEffort !== false,
        allowedModels: [...t.allowedModels],
        reasoningEffort: t.reasoningEffort,
        scope: t.scope,
        dailyLimit: t.dailyLimit,
        usedToday: t.usageDate === today ? t.usedToday : 0,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
        revokedAt: t.revokedAt,
      })),
      logs: this.config.logs.slice(0, 50).map(l => ({
        id: l.id,
        at: l.at,
        time: l.time,
        ok: l.ok,
        status: l.status,
        caller: l.caller,
        model: l.model,
        reasoningEffort: l.reasoningEffort ?? null,
        durationMs: l.durationMs,
        durationLabel: formatDuration(l.durationMs),
        inputTokens: l.inputTokens,
        outputTokens: l.outputTokens,
        totalTokens: l.totalTokens,
        cachedInputTokens: l.cachedInputTokens ?? null,
        cacheWriteInputTokens: l.cacheWriteInputTokens ?? null,
        reasoningOutputTokens: l.reasoningOutputTokens ?? null,
        detail: l.detail,
      })),
    };
  }

  async invoke(method, params = {}) {
    if (this.closed) throw new Error('客户端已经关闭。');
    switch (method) {
      case 'localBridgeGetState':
        return this.view();
      case 'localBridgeSetEnabled':
        return this.setEnabled(params);
      case 'localBridgeCreateToken':
        return this.createToken(params);
      case 'localBridgeUpdateToken':
        return this.updateToken(params);
      case 'localBridgeRevokeToken':
        return this.revokeToken(params);
      case 'localBridgeClearLogs':
        return this.clearLogs();
      case 'localBridgeListClients':
        return this.clients.list();
      case 'localBridgeConnectClient':
        return this.clients.connect(params);
      case 'localBridgeDisconnectClient':
        return this.clients.disconnect(params);
      case 'localBridgeSetTrustedRoots':
        return this.setTrustedRoots(params);
      default:
        throw new Error('不支持的本地接口操作。');
    }
  }

  async setTrustedRoots({ roots, ...other } = {}) {
    if (Object.keys(other).length || !Array.isArray(roots)) {
      throw new Error('受信任工作区根目录参数无效。');
    }
    if (roots.length > MAX_TRUSTED_WORKSPACE_ROOTS) {
      throw new Error(`受信任工作区根目录最多允许 ${MAX_TRUSTED_WORKSPACE_ROOTS} 条。`);
    }
    const validated = [];
    const seen = new Set();
    for (const rawRoot of roots) {
      const realRoot = await validateGrantCandidatePath(rawRoot, this.runtimeRoot);
      const key = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
      if (!seen.has(key)) {
        seen.add(key);
        validated.push(realRoot);
      }
    }
    this.config.trustedWorkspaceRoots = validated;
    await this.persist();
    this.onChange();
    return this.view();
  }

  async setEnabled({ enabled, ...other } = {}) {
    if (Object.keys(other).length || typeof enabled !== 'boolean') {
      throw new Error('本地接口开关参数无效。');
    }
    const run = this.lifecycleQueue.then(async () => {
      if (this.closed) throw new Error('客户端已经关闭。');
      this.lastError = null;
      if (enabled) {
        try {
          await this.startServer();
        } catch (error) {
          this.config.enabled = false;
          this.listening = false;
          this.actualPort = null;
          this.lastError = error?.message || '本地接口启动失败。';
          this.onChange();
          throw error;
        }
        this.config.enabled = true;
        await this.ensureStableMcpScript().catch(error => {
          this.scriptSyncError = `稳定桥接脚本同步失败：${error.message}`;
        });
      } else {
        this.config.enabled = false;
        await this.stopServer({ purgeHistory: true });
      }
      await this.persist();
      this.onChange();
      return this.view();
    });
    this.lifecycleQueue = run.catch(() => {});
    return run;
  }

  async createToken(params = {}) {
    const allowed = new Set(['name', 'scope', 'allowAllModels', 'allowDynamicEffort', 'allowedModels', 'model', 'reasoningEffort', 'dailyLimit', 'maxRequestBytes', 'timeoutMs', 'managedClientId']);
    if (!params || typeof params !== 'object' || Object.keys(params).some(k => !allowed.has(k))) {
      throw new Error('创建访问令牌参数无效。');
    }
    if (this.config.tokens.length >= MAX_TOKENS) {
      throw new Error(`最多保留 ${MAX_TOKENS} 条访问令牌记录，请先清理或复用已有令牌。`);
    }
    if (params.allowAllModels !== undefined && typeof params.allowAllModels !== 'boolean') {
      throw new Error('允许全部模型参数无效。');
    }
    if (params.allowDynamicEffort !== undefined && typeof params.allowDynamicEffort !== 'boolean') {
      throw new Error('动态推理强度参数无效。');
    }
    const name = sanitizeTokenName(params.name);
    const hasExplicitModels = params.allowedModels !== undefined || params.model !== undefined;
    const allowAllModels = typeof params.allowAllModels === 'boolean'
      ? params.allowAllModels
      : !hasExplicitModels;
    const allowDynamicEffort = params.allowDynamicEffort !== undefined ? params.allowDynamicEffort : true;
    const allowedModels = allowAllModels
      ? (hasExplicitModels ? sanitizeAllowedModels(params.allowedModels ?? params.model, { allowEmpty: true }) : [])
      : sanitizeAllowedModels(params.allowedModels ?? params.model ?? [DEFAULT_BRIDGE_MODEL]);
    const reasoningEffort = sanitizeEffort(params.reasoningEffort);
    const dailyLimit = sanitizeDailyLimit(params.dailyLimit);
    const maxRequestBytes = sanitizeMaxRequestBytes(params.maxRequestBytes);
    const timeoutMs = sanitizeTimeoutMs(params.timeoutMs);

    await this.ensureStableMcpScript();

    const raw = `tc_loc_${randomBytes(24).toString('base64url')}`;
    const salt = randomBytes(16).toString('hex');
    const tokenHash = hashToken(raw, salt);
    const prefix = `tc_loc_••••${raw.slice(-4)}`;
    const now = new Date().toISOString();
    const record = {
      id: `tk-${randomUUID().slice(0, 8)}`,
      name,
      prefix,
      salt,
      tokenHash,
      allowAllModels,
      allowDynamicEffort,
      allowedModels,
      reasoningEffort,
      scope: sanitizeScope(params.scope === undefined ? 'project' : params.scope),
      dailyLimit,
      maxRequestBytes,
      timeoutMs,
      ...(typeof params.managedClientId === 'string' && /^[a-z0-9_-]{1,32}$/.test(params.managedClientId)
        ? { managedClientId: params.managedClientId }
        : {}),
      usageDate: localDateKey(),
      usedToday: 0,
      lastUsedAt: null,
      createdAt: now,
      revokedAt: null,
    };
    this.config.tokens.unshift(record);
    await this.persist();
    this.onChange();
    return {
      token: {
        id: record.id,
        name: record.name,
        prefix: record.prefix,
        allowAllModels: record.allowAllModels,
        allowDynamicEffort: record.allowDynamicEffort,
        allowedModels: [...record.allowedModels],
        reasoningEffort: record.reasoningEffort,
        scope: record.scope,
        dailyLimit: record.dailyLimit,
        usedToday: 0,
        lastUsedAt: null,
        createdAt: record.createdAt,
        revokedAt: null,
      },
      rawToken: raw,
      bridge: this.view(),
    };
  }

  async updateToken(params = {}) {
    const allowed = new Set(['tokenId', 'name', 'scope', 'allowAllModels', 'allowDynamicEffort', 'allowedModels', 'reasoningEffort', 'dailyLimit']);
    if (!params || typeof params !== 'object' || Object.keys(params).some(k => !allowed.has(k)) || typeof params.tokenId !== 'string' || !params.tokenId.trim()) {
      throw new Error('更新访问令牌参数无效。');
    }
    const token = this.config.tokens.find(t => t.id === params.tokenId);
    if (!token) throw new Error('找不到对应的访问令牌。');
    if (token.revokedAt) throw new Error('已吊销的访问令牌不能再修改。');
    const nextName = params.name !== undefined ? sanitizeTokenName(params.name) : token.name;
    if (params.allowAllModels !== undefined && typeof params.allowAllModels !== 'boolean') {
      throw new Error('允许全部模型参数无效。');
    }
    if (params.allowDynamicEffort !== undefined && typeof params.allowDynamicEffort !== 'boolean') {
      throw new Error('动态推理强度参数无效。');
    }
    const nextAllowAll = params.allowAllModels !== undefined ? params.allowAllModels : token.allowAllModels;
    const nextDynamicEffort = params.allowDynamicEffort !== undefined ? params.allowDynamicEffort : (token.allowDynamicEffort !== false);
    const nextModels = params.allowedModels !== undefined
      ? sanitizeAllowedModels(params.allowedModels, { allowEmpty: nextAllowAll })
      : (nextAllowAll ? token.allowedModels : sanitizeAllowedModels(token.allowedModels.length ? token.allowedModels : [DEFAULT_BRIDGE_MODEL]));
    const nextEffort = params.reasoningEffort !== undefined ? sanitizeEffort(params.reasoningEffort) : token.reasoningEffort;
    const nextLimit = params.dailyLimit !== undefined ? sanitizeDailyLimit(params.dailyLimit) : token.dailyLimit;
    const nextScope = params.scope === undefined ? token.scope : sanitizeScope(params.scope);
    const previousScope = token.scope;

    token.name = nextName;
    token.allowAllModels = nextAllowAll;
    token.allowDynamicEffort = nextDynamicEffort;
    token.allowedModels = nextModels;
    token.reasoningEffort = nextEffort;
    token.dailyLimit = nextLimit;
    token.scope = nextScope;
    try { await this.persist(); }
    catch (error) {
      if (token.scope === nextScope) token.scope = previousScope;
      throw error;
    }
    this.onChange();
    return this.view();
  }

  async revokeToken({ tokenId, ...other } = {}) {
    if (Object.keys(other).length || typeof tokenId !== 'string' || !tokenId.trim()) {
      throw new Error('吊销令牌参数无效。');
    }
    const token = this.config.tokens.find(t => t.id === tokenId);
    if (!token) throw new Error('找不到对应的访问令牌。');
    if (!token.revokedAt) {
      token.revokedAt = new Date().toISOString();
      this.abortReadonlyJobs({ reason: 'client-aborted', ownerTokenId: token.id });
      await this.persist();
      this.recordLog({
        ok: false,
        status: 401,
        caller: token.name,
        model: '—',
        durationMs: 0,
        detail: '令牌已吊销',
      });
    }
    return this.view();
  }

  async clearLogs() {
    this.config.logs = [];
    await this.persist();
    this.onChange();
    return this.view();
  }

  matchToken(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('tc_loc_') || raw.length < 20 || raw.length > 256) return null;
    let matched = null;
    for (const token of this.config.tokens) {
      const computed = hashToken(raw, token.salt);
      if (safeEqualHex(computed, token.tokenHash)) matched = token;
    }
    return matched;
  }

  async startServer() {
    if (this.server && this.listening) return;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 10_000;
    const listenOn = port => new Promise((resolve, reject) => {
      const onError = err => { server.off('listening', onListening); reject(err); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      // 严守红线：硬编码仅监听 127.0.0.1，绝不绑定 0.0.0.0
      server.listen(port, '127.0.0.1');
    });
    try {
      await listenOn(this.config.port);
    } catch (error) {
      try { server.close(); } catch { /* ignore */ }
      this.server = null;
      this.listening = false;
      this.actualPort = null;
      if (error?.code === 'EADDRINUSE' && this.config.port !== 0) {
        const busyError = Object.assign(
          new Error(`本地接口端口 ${this.config.port} 已被其他进程占用，已拒绝启动监听。`),
          { code: 'EADDRINUSE' }
        );
        this.lastError = busyError.message;
        throw busyError;
      }
      this.lastError = `本地接口启动失败：${error?.message || error}`;
      throw error;
    }
    const addr = server.address();
    this.server = server;
    this.actualPort = typeof addr === 'object' && addr ? addr.port : this.config.port;
    this.listening = true;
    this.lastError = null;
    await this.writeLauncherDescriptor().catch(() => {});
    this.pruneReadonlyJobs();
  }

  clearReadonlyJobPruneTimer() {
    clearTimeout(this.readonlyJobPruneTimer);
    this.readonlyJobPruneTimer = null;
  }

  scheduleReadonlyJobPrune() {
    this.clearReadonlyJobPruneTimer();
    if (this.closed || this.readonlyJobs.size === 0) return;
    let soonestExpiry = Infinity;
    for (const job of this.readonlyJobs.values()) {
      if (job.status !== 'running' && Number.isFinite(job.finishedAtMs)) {
        const exp = job.finishedAtMs + this.readonlyJobTtlMs;
        if (exp < soonestExpiry) soonestExpiry = exp;
      }
    }
    if (!Number.isFinite(soonestExpiry)) return;
    const delay = Math.max(10, soonestExpiry - Date.now() + 5);
    this.readonlyJobPruneTimer = setTimeout(() => {
      this.readonlyJobPruneTimer = null;
      this.pruneReadonlyJobs();
    }, delay);
    this.readonlyJobPruneTimer.unref?.();
  }

  pruneReadonlyJobs(now = Date.now()) {
    const finished = [];
    for (const [id, job] of this.readonlyJobs.entries()) {
      if (job.status === 'running') continue;
      if (Number.isFinite(job.finishedAtMs) && now - job.finishedAtMs >= this.readonlyJobTtlMs) {
        this.readonlyJobs.delete(id);
      } else {
        finished.push(job);
      }
    }
    if (finished.length > this.maxReadonlyJobsHistory) {
      finished.sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
      const excess = finished.length - this.maxReadonlyJobsHistory;
      for (let i = 0; i < excess; i++) {
        this.readonlyJobs.delete(finished[i].id);
      }
    }
    const db = this.getActiveSqlite();
    if (db) {
      try {
        db.pruneBridgeJobs({ ttlMs: this.readonlyJobTtlMs, maxHistory: this.maxReadonlyJobsHistory, now });
      } catch { /* non-fatal */ }
    }
    this.scheduleReadonlyJobPrune();
  }

  abortReadonlyJobs({ reason = 'bridge-closed', ownerTokenId = null, preserveForRestart = false } = {}) {
    for (const job of this.readonlyJobs.values()) {
      if (job.status !== 'running') continue;
      if (ownerTokenId && job.ownerTokenId !== ownerTokenId) continue;
      job.cancel(reason, { preserveForRestart });
    }
  }

  async drainRunningReadonlyJobs(timeoutMs = 500) {
    if (!this.runningReadonlyJobPromises.size) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.allSettled([...this.runningReadonlyJobPromises]),
        new Promise(resolve => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stopServer({ purgeHistory = false } = {}) {
    this.abortReadonlyJobs({ reason: 'bridge-closed', preserveForRestart: !purgeHistory });
    this.clearReadonlyJobPruneTimer();
    this.readonlyJobs.clear();
    const server = this.server;
    this.server = null;
    this.listening = false;
    this.actualPort = null;
    if (server) {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    }
    await this.drainRunningReadonlyJobs();
    const db = this.getActiveSqlite();
    if (db) {
      try {
        if (purgeHistory) db.purgeBridgeJobs();
        else db.markRunningBridgeJobsInterrupted();
      } catch { /* non-fatal */ }
    }
  }

  async close() {
    this.closed = true;
    this.abortReadonlyJobs({ reason: 'bridge-closed', preserveForRestart: true });
    this.clearReadonlyJobPruneTimer();
    this.readonlyJobs.clear();
    await this.lifecycleQueue.catch(() => {});
    await this.scriptSyncQueue.catch(() => {});
    await this.stopServer({ purgeHistory: false });
    await this.drainRunningReadonlyJobs();
    await this.saveQueue.catch(() => {});
  }

  baseResponseHeaders(extra = {}) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'X-TheCode-Tools-Version': this.currentToolsVersion(),
      ...extra,
    };
  }

  writeJsonResponse(res, status, payload) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, this.baseResponseHeaders({
      'Content-Type': 'application/json; charset=utf-8',
    }));
    res.end(JSON.stringify(payload));
  }

  async listModelsForToken(token, rawToken) {
    let upstream = null;
    try { upstream = this.resolveUpstream(); } catch { upstream = null; }
    const defaultModel = token.allowAllModels
      ? (typeof upstream?.defaultModel === 'string' && MODEL_ID.test(upstream.defaultModel) ? upstream.defaultModel : (token.allowedModels[0] || DEFAULT_BRIDGE_MODEL))
      : (token.allowedModels[0] || DEFAULT_BRIDGE_MODEL);

    const filterForToken = items => {
      const seen = new Set();
      const out = [];
      for (const item of items) {
        const id = typeof item === 'string' ? item : item?.id;
        if (typeof id !== 'string' || !MODEL_ID.test(id) || seen.has(id)) continue;
        if (!token.allowAllModels && !token.allowedModels.includes(id)) continue;
        seen.add(id);
        out.push({
          id,
          displayName: typeof item?.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : id,
          ...(Array.isArray(item?.supportedReasoningEfforts) && item.supportedReasoningEfforts.length
            ? { supportedReasoningEfforts: item.supportedReasoningEfforts.map(e => (typeof e === 'string' ? e : e?.reasoningEffort)).filter(e => ALLOWED_EFFORTS.has(e)) }
            : {}),
        });
      }
      if (!out.length && defaultModel && (token.allowAllModels || token.allowedModels.includes(defaultModel))) {
        out.push({ id: defaultModel, displayName: defaultModel });
      }
      return out;
    };

    let cached = null;
    try { cached = this.resolveCachedModels(); } catch { cached = null; }
    if (!this.fetchImpl && cached?.status === 'ready' && Array.isArray(cached.models) && cached.models.length > 0) {
      return {
        ok: true,
        defaultModel,
        allowAllModels: Boolean(token.allowAllModels),
        allowDynamicEffort: token.allowDynamicEffort !== false,
        allowedModels: [...token.allowedModels],
        efforts: [...ALLOWED_EFFORTS],
        models: filterForToken(cached.models),
        source: 'cache',
      };
    }

    if (upstream?.baseUrl) {
      try {
        const endpoint = validateProviderEndpoint(upstream.baseUrl);
        const safeBaseUrl = endpoint.baseUrl;
        const safeApiKey = upstream.apiKey ? validateKey(upstream.apiKey) : (endpoint.isLocal ? '' : validateKey(upstream.apiKey));
        const requestSecrets = this.allSecrets([
          rawToken,
          ...(safeApiKey ? [safeApiKey] : []),
          ...(endpoint.isLocal ? [] : [safeBaseUrl, endpoint.host]),
        ]);
        const cacheKey = hashToken(`${safeBaseUrl}\0${safeApiKey}`, 'models-cache');
        const now = Date.now();
        const cachedEntry = this.modelsCache.get(cacheKey);
        if (cachedEntry && cachedEntry.expiresAt > now) {
          return {
            ok: true,
            defaultModel,
            allowAllModels: Boolean(token.allowAllModels),
            allowDynamicEffort: token.allowDynamicEffort !== false,
            allowedModels: [...token.allowedModels],
            efforts: [...ALLOWED_EFFORTS],
            models: filterForToken(cachedEntry.models),
            source: 'cache',
          };
        }
        let pending = this.modelsInFlight.get(cacheKey);
        if (!pending) {
          pending = (async () => {
            const doFetch = this.fetchImpl ?? globalThis.fetch;
            const upstreamRes = await doFetch(`${safeBaseUrl}/models`, {
              method: 'GET',
              redirect: 'error',
              cache: 'no-store',
              signal: AbortSignal.timeout(10_000),
              headers: {
                accept: 'application/json',
                ...(safeApiKey ? { authorization: `Bearer ${safeApiKey}` } : {}),
              },
            });
            if (!upstreamRes.ok) {
              await upstreamRes.body?.cancel?.().catch(() => {});
              return null;
            }
            const text = await readBoundedUpstreamText(upstreamRes, MAX_REQUEST_BYTES_LIMIT);
            const payload = JSON.parse(text);
            const rawList = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
            const sanitized = rawList.slice(0, 500).map(entry => {
              const id = typeof entry === 'string' ? entry : entry?.id;
              if (typeof id !== 'string' || !MODEL_ID.test(id)) return null;
              if (requestSecrets.some(s => s && id.includes(s))) return null;
              const label = typeof entry?.display_name === 'string' ? entry.display_name : typeof entry?.displayName === 'string' ? entry.displayName : id;
              const safeLabel = requestSecrets.some(s => s && label.includes(s)) ? id : label.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120).trim() || id;
              return { id, displayName: safeLabel };
            }).filter(Boolean);
            if (sanitized.length) {
              this.modelsCache.set(cacheKey, { expiresAt: Date.now() + MODELS_CACHE_TTL_MS, models: sanitized });
              while (this.modelsCache.size > 8) {
                const oldest = this.modelsCache.keys().next().value;
                this.modelsCache.delete(oldest);
              }
              return sanitized;
            }
            return null;
          })().finally(() => {
            if (this.modelsInFlight.get(cacheKey) === pending) this.modelsInFlight.delete(cacheKey);
          });
          this.modelsInFlight.set(cacheKey, pending);
        }
        const fetched = await pending;
        if (fetched?.length) {
          return {
            ok: true,
            defaultModel,
            allowAllModels: Boolean(token.allowAllModels),
            allowDynamicEffort: token.allowDynamicEffort !== false,
            allowedModels: [...token.allowedModels],
            efforts: [...ALLOWED_EFFORTS],
            models: filterForToken(fetched),
            source: 'relay',
          };
        }
      } catch {
        // 优雅降级为当前配置默认模型，不暴露任何上游报错与凭据
      }
    }

    const fallbackList = token.allowAllModels
      ? [defaultModel]
      : (token.allowedModels.length ? token.allowedModels : [defaultModel]);
    return {
      ok: true,
      defaultModel,
      allowAllModels: Boolean(token.allowAllModels),
      allowDynamicEffort: token.allowDynamicEffort !== false,
      allowedModels: [...token.allowedModels],
      efforts: [...ALLOWED_EFFORTS],
      models: filterForToken(fallbackList),
      source: 'fallback',
    };
  }

  async executeSessionOperation({ threadId, messages, token, rawToken, today, res, startedAt, body = null }) {
    const operation = !threadId ? 'dispatch_session' : messages ? 'send_session_message' : 'get_session_status';
    const permission = !threadId ? body?.permission ?? 'project' : undefined;
    const logMeta = { caller: token.name, model: '—', detail: operation };
    const authorize = ({ permission: mode = permission, model, reasoningEffort } = {}) => {
      if (this.closed || !this.listening || res.destroyed) throw sessionError('本地接口连接已关闭。', 503);
      if (token.revokedAt) throw sessionError('该访问令牌已吊销。', 401);
      if (token.scope === 'readonly' || (mode === 'full' && token.scope !== 'full')) throw sessionError('访问令牌的作用域不允许此操作。');
      if (model !== undefined && (typeof model !== 'string' || !MODEL_ID.test(model) || (!token.allowAllModels && !token.allowedModels.includes(model)))) {
        throw sessionError('访问令牌不允许使用此模型。');
      }
      if (reasoningEffort != null && (!ALLOWED_EFFORTS.has(reasoningEffort) || (!token.allowDynamicEffort && token.reasoningEffort !== reasoningEffort))) {
        throw sessionError('访问令牌不允许使用此推理档位。');
      }
    };
    let reserved = false;
    let inFlight = false;
    try {
      authorize();
      if (!this.sessions) throw sessionError('会话派单服务当前不可用。', 503);
      if (body) {
        const keys = !threadId ? DISPATCH_KEYS : new Set(['prompt']);
        if (Object.keys(body).some(key => !keys.has(key)) || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 50_000
          || (!threadId && (typeof body.projectPath !== 'string' || !['project', 'full', 'read-only'].includes(permission)))) {
          throw sessionError('派单参数无效。', 400);
        }
        if (redact(body.prompt, this.allSecrets([rawToken])) !== body.prompt) throw sessionError('派单内容不能包含访问凭据。');
      }
      const pinDefaults = !threadId && body;
      const model = pinDefaults ? body.model ?? (!token.allowAllModels ? token.allowedModels[0] : undefined) : undefined;
      const reasoningEffort = pinDefaults ? body.reasoningEffort ?? (!token.allowDynamicEffort ? token.reasoningEffort : undefined) : undefined;
      authorize({ model, reasoningEffort });
      if (token.usedToday >= token.dailyLimit) throw sessionError('已达到该访问令牌的每日调用上限。', 429);
      if (this.inFlight >= MAX_CONCURRENT_REQUESTS) throw sessionError('本地接口当前并发请求过多，请稍后重试。', 429);
      this.inFlight++;
      inFlight = true;
      token.usedToday++;
      reserved = true;
      await this.persist();
      authorize({ model, reasoningEffort });
      let result;
      const guard = values => authorize({ model, reasoningEffort, ...values });
      if (!threadId) {
        result = await this.sessions.dispatch({ projectPath: body.projectPath, prompt: body.prompt, model, reasoningEffort, permission, caller: token.name }, guard);
      } else if (messages) {
        result = await this.sessions.message(threadId, body.prompt, guard);
      } else {
        result = await this.sessions.status(threadId, guard, { fullReply: true });
      }
      const { completion, ...payload } = result;
      token.lastUsedAt = new Date().toISOString();
      const status = !threadId ? 201 : messages ? 202 : 200;
      this.recordLog({
        ...logMeta, ok: true, status, durationMs: Date.now() - startedAt,
        model: result.model, reasoningEffort,
        detail: `${operation} · ${payload.projectName ?? '项目'} · ${payload.status}`,
      }, [rawToken]);
      return { ok: true, status, payload: redact(payload, this.allSecrets([rawToken])) };
    } catch (error) {
      if (reserved && !error.session && token.usageDate === today && token.usedToday > 0) token.usedToday--;
      const rawMsg = String(error?.message || '');
      if (error?.code === 'NEEDS_PROJECT_GRANT') {
        const status = error.httpStatus ?? 403;
        const extra = {
          projectPath: redact(String(error.projectPath || ''), this.allSecrets([rawToken])),
          notified: Boolean(error.notified),
          suggestedAction: String(error.suggestedAction || ''),
        };
        return {
          ok: false,
          status,
          code: 'NEEDS_PROJECT_GRANT',
          message: rawMsg || '未登记目录需要授权确认。',
          logMeta: { ...logMeta, detail: `${operation} · ${status} 待授权` },
          extra,
        };
      }
      const isWorkspaceBusy = error?.code === 'WORKSPACE_BUSY';
      const isSlotBusy = error?.code === 'HEAVY_SLOT_BUSY';
      const isParamIssue = /不支持所选推理档位|模型无效|推理档位|派单参数/.test(rawMsg);
      const status = error?.httpStatus ?? ((isWorkspaceBusy || isSlotBusy) ? 409 : isParamIssue ? 400 : 503);
      let message;
      if (error?.httpStatus) {
        message = rawMsg;
      } else if (isWorkspaceBusy) {
        message = '项目目录已有写入任务正在运行，请待其完成后重试。';
      } else if (isSlotBusy) {
        message = '写入任务槽已满或可用内存不足，请稍后重试。';
      } else if (isParamIssue) {
        message = '模型或推理档位不被当前中转支持，请调整参数后重试。';
      } else {
        message = '无法启动或读取会话，请检查 The Code 当前连接与会话状态。';
      }
      return {
        ok: false,
        status,
        code: 'SESSION_REQUEST_FAILED',
        message,
        logMeta: { ...logMeta, detail: `${operation} · ${status} 已拒绝` },
        extra: null,
      };
    } finally {
      if (inFlight) this.inFlight--;
    }
  }

  async handleSessionRoute({ route, token, rawToken, today, res, fail, startedAt, body = null }) {
    const [, threadId, messages] = route;
    const outcome = await this.executeSessionOperation({ threadId, messages, token, rawToken, today, res, startedAt, body });
    if (outcome.ok) {
      return this.writeJsonResponse(res, outcome.status, outcome.payload);
    }
    return fail(outcome.status, outcome.code, outcome.message, outcome.logMeta, [rawToken], outcome.extra);
  }

  async handleRequest(req, res) {
    const startedAt = Date.now();
    const fail = (status, code, message, logMeta = null, extraSecrets = [], extraErrorFields = null) => {
      if (logMeta) {
        this.recordLog({ ok: false, status, durationMs: Date.now() - startedAt, ...logMeta }, extraSecrets);
      }
      this.writeJsonResponse(res, status, {
        error: {
          code,
          message,
          ...(extraErrorFields && typeof extraErrorFields === 'object' ? extraErrorFields : {}),
        },
      });
    };

    // 1. 严格 Host 校验（防 DNS Rebinding）
    const port = this.actualPort;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!port || !allowedHosts.has(hostHeader)) {
      return fail(403, 'FORBIDDEN_HOST', '拒绝非法 Host 访问。', {
        caller: '非法主机（Host）',
        model: '—',
        detail: '403 已拒绝',
      });
    }

    // 2. 一律拒绝携带 Origin / Sec-Fetch-* 等浏览器跨域头以及预检 OPTIONS（防 CSRF / 网页偷连）
    const hasBrowserCrossOriginHeader = FORBIDDEN_HEADERS.some(name => req.headers[name] !== undefined);
    if (hasBrowserCrossOriginHeader || req.method === 'OPTIONS') {
      return fail(403, 'FORBIDDEN_ORIGIN', '本地接口拒绝浏览器跨域请求。', {
        caller: '跨站来源（Origin）',
        model: '—',
        detail: '403 已拒绝',
      });
    }

    // 3. 令牌认证（仅接受 Authorization: Bearer <token>，不接受 URL 参数）
    const rawUrl = req.url || '/';
    let pathname;
    try {
      const parsed = new URL(rawUrl, `http://127.0.0.1:${port}`);
      if (parsed.search) {
        return fail(400, 'QUERY_NOT_ALLOWED', '本地接口不接受 URL 查询参数。');
      }
      pathname = parsed.pathname;
    } catch {
      return fail(400, 'INVALID_URL', '请求路径无效。');
    }

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearerMatch = authHeader.match(/^Bearer\s+([^\s]+)$/i);
    const rawToken = bearerMatch ? bearerMatch[1] : '';
    const token = this.matchToken(rawToken);
    if (!token) {
      return fail(401, 'UNAUTHORIZED', '缺少或无效的访问令牌。', {
        caller: '无效令牌',
        model: '—',
        detail: '401 未授权',
      }, rawToken ? [rawToken] : []);
    }
    if (token.revokedAt) {
      return fail(401, 'TOKEN_REVOKED', '该访问令牌已吊销。', {
        caller: `${token.name}（已吊销）`,
        model: '—',
        detail: '401 已吊销',
      }, [rawToken]);
    }

    // 同步当日计数器
    const today = localDateKey();
    if (token.usageDate !== today) {
      token.usageDate = today;
      token.usedToday = 0;
    }

    // 4. GET 路由分发
    if (pathname === '/v1/health' && req.method === 'GET') {
      let upstreamMeta = null;
      try { upstreamMeta = this.resolveUpstream(); } catch { upstreamMeta = null; }
      const defaultModel = token.allowAllModels
        ? (upstreamMeta?.defaultModel || token.allowedModels[0] || DEFAULT_BRIDGE_MODEL)
        : (token.allowedModels[0] || DEFAULT_BRIDGE_MODEL);
      return this.writeJsonResponse(res, 200, {
        ok: true,
        scope: token.scope,
        tokenName: token.name,
        allowAllModels: Boolean(token.allowAllModels),
        allowDynamicEffort: token.allowDynamicEffort !== false,
        defaultModel,
        allowedModels: [...token.allowedModels],
        reasoningEffort: token.reasoningEffort,
        usedToday: token.usedToday,
        dailyLimit: token.dailyLimit,
        remainingToday: Math.max(0, token.dailyLimit - token.usedToday),
        toolsVersion: this.currentToolsVersion(),
      });
    }

    if (pathname === '/v1/mcp/tools') {
      if (req.method !== 'GET') {
        return fail(405, 'METHOD_NOT_ALLOWED', '请使用 GET 方法获取工具清单。');
      }
      const tools = this.currentToolsCatalog();
      return this.writeJsonResponse(res, 200, {
        ok: true,
        toolsVersion: computeToolsVersion(tools),
        tools,
      });
    }

    if (pathname === '/v1/models') {
      if (req.method !== 'GET') {
        return fail(405, 'METHOD_NOT_ALLOWED', '请使用 GET 方法获取模型列表。');
      }
      const nowMs = Date.now();
      const recentHits = (this.modelsHits.get(token.id) ?? []).filter(ts => nowMs - ts < 60_000);
      if (recentHits.length >= MODELS_RATE_LIMIT_PER_MIN) {
        return fail(429, 'RATE_LIMIT_EXCEEDED', '查询模型列表过于频繁，请稍后重试。', {
          caller: token.name,
          model: '—',
          detail: '429 查询受限',
        }, [rawToken]);
      }
      recentHits.push(nowMs);
      this.modelsHits.set(token.id, recentHits);
      const catalog = await this.listModelsForToken(token, rawToken);
      return this.writeJsonResponse(res, 200, catalog);
    }

    const route = SESSION_PATH.exec(pathname);
    if (route) {
      const [, sessionId, messages] = route;
      const expected = sessionId && !messages ? 'GET' : 'POST';
      if (token.scope === 'readonly') {
        return fail(403, 'FORBIDDEN_SCOPE', '仅只读令牌不能访问工作会话。', {
          caller: token.name, detail: `${!sessionId ? 'dispatch_session' : messages ? 'send_session_message' : 'get_session_status'} · 403 已拒绝`,
        }, [rawToken]);
      }
      if (req.method !== expected) return fail(405, 'METHOD_NOT_ALLOWED', `请使用 ${expected} 方法。`);
      if (expected === 'GET') return this.handleSessionRoute({ route, token, rawToken, today, res, fail, startedAt });
    }

    const jobRoute = READONLY_JOB_PATH.exec(pathname);
    if (jobRoute) {
      const [, jobId, actionSuffix] = jobRoute;
      const expected = jobId && !actionSuffix ? 'GET' : 'POST';
      if (req.method !== expected) return fail(405, 'METHOD_NOT_ALLOWED', `请使用 ${expected} 方法。`);
      if (jobId) {
        if (!READONLY_JOB_ID_RE.test(jobId)) {
          return fail(400, 'INVALID_JOB_ID', '只读任务 ID 格式无效。');
        }
        if (actionSuffix === '/cancel') {
          req.resume();
          return this.handleReadonlyJobCancel({ jobId, token, rawToken, res, fail });
        }
        if (!actionSuffix) {
          return this.handleReadonlyJobGet({ jobId, token, rawToken, res, fail });
        }
      }
    }

    const isMcpCall = pathname === '/v1/mcp/call';
    const isContinueRoute = Boolean(jobRoute && jobRoute[1] && jobRoute[2] === '/continue');
    if (!route && !jobRoute && !isMcpCall && pathname !== '/v1/readonly/chat' && pathname !== '/v1/review') {
      return fail(404, 'NOT_FOUND', '请求的接口不存在。');
    }
    if (req.method !== 'POST') {
      return fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST 方法调用该接口。');
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const allowEmptyContinueBody = isContinueRoute && !contentType;
    if (!allowEmptyContinueBody && !contentType.startsWith('application/json')) {
      return fail(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json 请求体。');
    }

    // 5. 流式读取并强限请求大小 + 独立请求体超时
    let body;
    let payloadTooLarge = false;
    let bodyTimedOut = false;
    const bodyTimer = setTimeout(() => {
      bodyTimedOut = true;
      res.setHeader('Connection', 'close');
      fail(408, 'REQUEST_TIMEOUT', '读取请求体超时。', {
        caller: token.name,
        model: '—',
        detail: '408 请求体超时',
      }, [rawToken]);
      req.destroy(new Error('body-read-timeout'));
    }, this.bodyReadTimeoutMs);
    bodyTimer.unref?.();
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > token.maxRequestBytes) {
          payloadTooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
      clearTimeout(bodyTimer);
      if (bodyTimedOut) return;
      if (payloadTooLarge) {
        res.setHeader('Connection', 'close');
        fail(413, 'PAYLOAD_TOO_LARGE', '请求内容超出单次大小上限。', {
          caller: token.name,
          model: '—',
          detail: '413 请求过大',
        }, [rawToken]);
        res.once('finish', () => req.destroy());
        return;
      }
      const rawBodyStr = Buffer.concat(chunks).toString('utf8').trim();
      if (!rawBodyStr && isContinueRoute) {
        body = {};
      } else {
        body = JSON.parse(rawBodyStr);
      }
    } catch {
      clearTimeout(bodyTimer);
      if (bodyTimedOut) return;
      return fail(400, 'INVALID_JSON', '请求 JSON 格式无效。', {
        caller: token.name,
        model: '—',
        detail: '400 格式无效',
      }, [rawToken]);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail(400, 'INVALID_BODY', '请求体须为 JSON 对象。');
    }

    if (token.revokedAt) {
      return fail(401, 'TOKEN_REVOKED', '该访问令牌已吊销。', {
        caller: `${token.name}（已吊销）`,
        model: '—',
        detail: '401 已吊销',
      }, [rawToken]);
    }

    if (route) return this.handleSessionRoute({ route, token, rawToken, today, res, fail, startedAt, body });
    if (isContinueRoute) return this.handleReadonlyJobContinue({ jobId: jobRoute[1], body, token, rawToken, today, req, res, fail, startedAt });
    if (jobRoute) return this.handleReadonlyJobCreate({ body, token, rawToken, today, req, res, fail, startedAt });
    if (isMcpCall) return this.handleMcpCall({ body, token, rawToken, today, req, res, fail, startedAt });

    return this.handleSyncReadonlyRoute({ body, token, rawToken, today, req, res, fail, startedAt });
  }

  async handleMcpCall({ body, token, rawToken, today, req, res, fail, startedAt }) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const args = body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {};
    const meta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {};
    if (!name) {
      return fail(400, 'INVALID_TOOL_NAME', '缺少有效的工具名称。');
    }

    if (name === 'list_models') {
      const nowMs = Date.now();
      const recentHits = (this.modelsHits.get(token.id) ?? []).filter(ts => nowMs - ts < 60_000);
      if (recentHits.length >= MODELS_RATE_LIMIT_PER_MIN) {
        return fail(429, 'RATE_LIMIT_EXCEEDED', '查询模型列表过于频繁，请稍后重试。', {
          caller: token.name, model: '—', detail: '429 查询受限',
        }, [rawToken]);
      }
      recentHits.push(nowMs);
      this.modelsHits.set(token.id, recentHits);
      const catalog = await this.listModelsForToken(token, rawToken);
      return this.writeJsonResponse(res, 200, { ok: true, text: JSON.stringify(catalog, null, 2), data: catalog });
    }

    if (['dispatch_session', 'get_session_status', 'send_session_message'].includes(name)) {
      if (token.scope === 'readonly') {
        return fail(403, 'FORBIDDEN_SCOPE', '仅只读令牌不能访问工作会话。', {
          caller: token.name, detail: `${name} · 403 已拒绝`,
        }, [rawToken]);
      }
      const { threadId, ...restArgs } = args;
      if (['get_session_status', 'send_session_message'].includes(name)
        && (typeof threadId !== 'string' || !SESSION_ID_RE.test(threadId))) {
        return fail(400, 'INVALID_SESSION_ID', '会话 ID 无效。');
      }
      const outcome = await this.executeSessionOperation({
        threadId: name === 'dispatch_session' ? undefined : threadId,
        messages: name === 'send_session_message' ? '/messages' : undefined,
        token,
        rawToken,
        today,
        res,
        startedAt,
        body: name === 'get_session_status' ? null : (name === 'dispatch_session' ? args : restArgs),
      });
      if (!outcome.ok) {
        return fail(outcome.status, outcome.code, outcome.message, outcome.logMeta, [rawToken], outcome.extra);
      }
      return this.writeJsonResponse(res, 200, {
        ok: true,
        text: JSON.stringify(outcome.payload, null, 2),
        data: outcome.payload,
      });
    }

    if (name === 'start_readonly_job') {
      if (args.mode !== undefined && args.mode !== 'ask' && args.mode !== 'review') {
        return fail(400, 'INVALID_MODE', 'mode 参数须为 ask 或 review。');
      }
      const isReview = args.mode === 'review' || (args.mode === undefined && !args.prompt && typeof args.content === 'string');
      let readonlyBody;
      try {
        readonlyBody = buildReadonlyBodyFromMcpArgs(args, isReview);
      } catch (err) {
        return fail(err?.httpStatus || 400, err?.code || 'INVALID_ARGUMENTS', err?.message || '参数格式无效。');
      }
      return this.handleReadonlyJobCreate({ body: readonlyBody, token, rawToken, today, req, res, fail, startedAt, mcpEnvelope: true });
    }

    if (name === 'get_readonly_job' || name === 'cancel_readonly_job') {
      const jobId = args.jobId;
      if (typeof jobId !== 'string' || !READONLY_JOB_ID_RE.test(jobId)) {
        return fail(400, 'INVALID_JOB_ID', '只读任务 ID 无效。');
      }
      if (name === 'get_readonly_job') {
        return this.handleReadonlyJobGet({ jobId, token, rawToken, res, fail, mcpEnvelope: true });
      }
      return this.handleReadonlyJobCancel({ jobId, token, rawToken, res, fail, mcpEnvelope: true });
    }

    if (name === 'continue_readonly_job') {
      const jobId = args.jobId;
      if (typeof jobId !== 'string' || !READONLY_JOB_ID_RE.test(jobId)) {
        return fail(400, 'INVALID_JOB_ID', '只读任务 ID 无效。');
      }
      const contBody = {
        ...(args.continuationId !== undefined ? { continuationId: args.continuationId } : {}),
        ...(args.extraInstruction !== undefined ? { extraInstruction: args.extraInstruction } : {}),
        ...(args.syncWaitMs !== undefined ? { syncWaitMs: args.syncWaitMs } : {}),
        ...(meta.keepalive ? { keepalive: true } : {}),
      };
      return this.handleReadonlyJobContinue({ jobId, body: contBody, token, rawToken, today, req, res, fail, startedAt, mcpEnvelope: true });
    }

    if (name === 'ask_readonly' || name === 'review_readonly') {
      let readonlyBody;
      try {
        readonlyBody = buildReadonlyBodyFromMcpArgs(args, name === 'review_readonly');
      } catch (err) {
        return fail(err?.httpStatus || 400, err?.code || 'INVALID_ARGUMENTS', err?.message || '参数格式无效。');
      }
      if (meta.keepalive && !acceptsEventStream(req.headers.accept)) {
        readonlyBody.keepalive = true;
      }
      return this.handleSyncReadonlyRoute({
        body: readonlyBody,
        token,
        rawToken,
        today,
        req,
        res,
        fail,
        startedAt,
        mcpEnvelope: true,
      });
    }

    return fail(404, 'UNKNOWN_TOOL', `未知工具：${name}`, null, [], { rpcCode: -32602 });
  }

  prepareReadonlyRequest({ body, token, rawToken, fail }) {
    const unknownKeys = Object.keys(body).filter(k => !ALLOWED_BODY_KEYS.has(k));
    if (unknownKeys.length > 0) {
      fail(403, 'READONLY_VIOLATION', '本地接口仅允许只读对话，禁止工具调用或非白名单字段。', {
        caller: token.name,
        model: typeof body.model === 'string' ? body.model : '—',
        detail: '403 越权参数',
      }, [rawToken]);
      return null;
    }
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      fail(400, 'INVALID_STREAM', 'stream 参数须为布尔值。');
      return null;
    }
    if (body.keepalive !== undefined && typeof body.keepalive !== 'boolean') {
      fail(400, 'INVALID_KEEPALIVE', 'keepalive 参数须为布尔值。');
      return null;
    }
    const rawAutoContinue = body.autoContinue ?? body.auto_continue;
    if (rawAutoContinue !== undefined && typeof rawAutoContinue !== 'boolean') {
      fail(400, 'INVALID_AUTO_CONTINUE', 'autoContinue 参数须为布尔值。');
      return null;
    }
    const rawSyncWaitMs = body.syncWaitMs ?? body.sync_wait_ms;
    let syncWaitMs = null;
    if (rawSyncWaitMs !== undefined && rawSyncWaitMs !== null) {
      const n = Number(rawSyncWaitMs);
      if (!Number.isFinite(n) || n < 20 || n > MAX_TIMEOUT_MS) {
        fail(400, 'INVALID_SYNC_WAIT_MS', 'syncWaitMs 参数须为有效毫秒数。');
        return null;
      }
      syncWaitMs = Math.round(n);
    }

    let upstreamHint = null;
    try { upstreamHint = this.resolveUpstream(); } catch { upstreamHint = null; }
    const defaultModel = token.allowAllModels
      ? (typeof upstreamHint?.defaultModel === 'string' && MODEL_ID.test(upstreamHint.defaultModel) ? upstreamHint.defaultModel : (token.allowedModels[0] || DEFAULT_BRIDGE_MODEL))
      : (token.allowedModels[0] || DEFAULT_BRIDGE_MODEL);
    const requestedModel = typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : defaultModel;
    if (!MODEL_ID.test(requestedModel)) {
      fail(400, 'INVALID_MODEL', '请求的模型 ID 格式无效。', {
        caller: token.name,
        model: requestedModel,
        detail: '400 模型无效',
      }, [rawToken]);
      return null;
    }
    if (!token.allowAllModels && !token.allowedModels.includes(requestedModel)) {
      fail(403, 'MODEL_NOT_ALLOWED', '该访问令牌无权调用所请求的模型。', {
        caller: token.name,
        model: requestedModel,
        detail: '403 模型越权',
      }, [rawToken]);
      return null;
    }

    const suppliedEffort = body.reasoningEffort ?? body.reasoning_effort;
    const requestedEffort = suppliedEffort ?? token.reasoningEffort;
    if (typeof requestedEffort !== 'string' || !ALLOWED_EFFORTS.has(requestedEffort)) {
      fail(400, 'INVALID_REASONING_EFFORT', '推理强度参数无效。');
      return null;
    }
    if (suppliedEffort != null && token.allowDynamicEffort === false && suppliedEffort !== token.reasoningEffort) {
      fail(403, 'EFFORT_NOT_ALLOWED', '该访问令牌已锁定默认推理强度。', {
        caller: token.name,
        model: requestedModel,
        reasoningEffort: requestedEffort,
        detail: '403 推理档受限',
      }, [rawToken]);
      return null;
    }

    const systemParts = [READONLY_GUARD_INSTRUCTION];
    if (typeof body.system === 'string' && body.system.trim()) {
      systemParts.push(body.system.trim());
    } else if (body.system !== undefined) {
      fail(400, 'INVALID_SYSTEM', 'system 参数须为字符串。');
      return null;
    }

    const inputItems = [];
    if (body.messages !== undefined) {
      if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 64) {
        fail(400, 'INVALID_MESSAGES', 'messages 须为非空数组（最多 64 条）。');
        return null;
      }
      for (const msg of body.messages) {
        if (!msg || typeof msg !== 'object' || typeof msg.role !== 'string' || typeof msg.content !== 'string') {
          fail(400, 'INVALID_MESSAGE_ITEM', '每条消息须包含纯文本 role 与 content。');
          return null;
        }
        if (msg.role === 'tool' || msg.role === 'function') {
          fail(403, 'READONLY_VIOLATION', '本地接口仅允许只读对话，禁止工具消息。', {
            caller: token.name,
            model: requestedModel,
            detail: '403 越权角色',
          }, [rawToken]);
          return null;
        }
        if (msg.role === 'system') {
          if (msg.content.trim()) systemParts.push(msg.content.trim());
          continue;
        }
        if (msg.role !== 'user' && msg.role !== 'assistant') {
          fail(400, 'INVALID_MESSAGE_ROLE', '消息角色仅支持 system / user / assistant。');
          return null;
        }
        inputItems.push({
          role: msg.role,
          content: [{ type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: msg.content }],
        });
      }
    } else if (typeof body.prompt === 'string' && body.prompt.trim()) {
      inputItems.push({
        role: 'user',
        content: [{ type: 'input_text', text: body.prompt }],
      });
    } else {
      fail(400, 'EMPTY_INPUT', '请提供 prompt 或 messages 内容。');
      return null;
    }

    if (!inputItems.length) {
      fail(400, 'EMPTY_INPUT', '至少需要一条 user 消息。');
      return null;
    }

    const rawMaxOutput = body.maxOutputTokens ?? body.max_output_tokens;
    let maxOutputTokens = null;
    if (rawMaxOutput !== undefined && rawMaxOutput !== null) {
      const n = Number(rawMaxOutput);
      if (!Number.isSafeInteger(n) || n < 1 || n > MAX_OUTPUT_TOKENS) {
        fail(400, 'INVALID_MAX_TOKENS', `maxOutputTokens 须为 1 到 ${MAX_OUTPUT_TOKENS} 的整数。`);
        return null;
      }
      maxOutputTokens = n;
    }

    const rawPromptCacheKey = body.promptCacheKey ?? body.prompt_cache_key;
    let promptCacheKey = null;
    if (rawPromptCacheKey !== undefined && rawPromptCacheKey !== null && rawPromptCacheKey !== '') {
      if (typeof rawPromptCacheKey !== 'string') {
        fail(400, 'INVALID_PROMPT_CACHE_KEY', 'promptCacheKey 参数须为字符串。');
        return null;
      }
      const trimmedKey = rawPromptCacheKey.trim();
      if (trimmedKey) {
        if (trimmedKey.length > 128 || !/^[A-Za-z0-9._:@/-]{1,128}$/.test(trimmedKey)) {
          fail(400, 'INVALID_PROMPT_CACHE_KEY', 'promptCacheKey 须为 1 到 128 个安全字符（字母/数字/._:@/-）。');
          return null;
        }
        if (redact(trimmedKey, this.allSecrets([rawToken])) !== trimmedKey) {
          fail(400, 'INVALID_PROMPT_CACHE_KEY', 'promptCacheKey 不能包含敏感凭据。');
          return null;
        }
        promptCacheKey = trimmedKey;
      }
    }

    const upstreamResolved = this.resolveValidatedUpstream({ token, rawToken, requestedModel, fail });
    if (!upstreamResolved) return null;

    const upstreamBody = {
      model: requestedModel,
      instructions: systemParts.join('\n\n'),
      input: inputItems,
      reasoning: { effort: requestedEffort },
      store: false,
      stream: true,
      ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
      ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    };
    return {
      requestedModel,
      requestedEffort,
      upstreamBody,
      maxOutputTokens,
      autoContinue: rawAutoContinue !== false,
      syncWaitMs,
      ...upstreamResolved,
    };
  }

  resolveValidatedUpstream({ token, rawToken, requestedModel, fail }) {
    if (token.usedToday >= token.dailyLimit) {
      fail(429, 'RATE_LIMIT_EXCEEDED', '已达到该访问令牌的每日调用上限。', {
        caller: token.name,
        model: requestedModel,
        detail: '429 超出上限',
      }, [rawToken]);
      return null;
    }
    if (this.inFlight >= MAX_CONCURRENT_REQUESTS) {
      fail(429, 'CONCURRENCY_LIMIT', '本地接口当前并发请求过多，请稍后重试。', {
        caller: token.name,
        model: requestedModel,
        detail: '429 并发受限',
      }, [rawToken]);
      return null;
    }

    let upstream;
    try {
      upstream = this.resolveUpstream();
    } catch {
      upstream = null;
    }
    if (!upstream || !upstream.baseUrl) {
      fail(503, 'UPSTREAM_NOT_CONFIGURED', 'The Code 尚未配置可用的服务连接。', {
        caller: token.name,
        model: requestedModel,
        detail: '503 未配置连接',
      }, [rawToken]);
      return null;
    }

    let endpoint;
    let safeApiKey = '';
    try {
      endpoint = validateProviderEndpoint(upstream.baseUrl);
      if (!endpoint.isLocal) {
        if (!upstream.apiKey) throw new Error('missing key');
        safeApiKey = validateKey(upstream.apiKey);
      } else if (upstream.apiKey) {
        safeApiKey = validateKey(upstream.apiKey);
      }
    } catch {
      fail(503, 'UPSTREAM_NOT_CONFIGURED', 'The Code 当前服务连接配置无效。', {
        caller: token.name,
        model: requestedModel,
        detail: '503 连接无效',
      }, [rawToken]);
      return null;
    }

    const requestSecrets = [
      rawToken,
      ...(safeApiKey ? [safeApiKey] : []),
      ...(endpoint.isLocal ? [] : [endpoint.baseUrl, endpoint.host]),
    ];
    return {
      safeBaseUrl: endpoint.baseUrl,
      safeApiKey,
      isLocalEndpoint: endpoint.isLocal,
      requestSecrets,
    };
  }

  async startReadonlyJobEngine({
    prepared,
    token,
    rawToken,
    today,
    req,
    res,
    fail,
    startedAt,
    kind = 'readonly',
    parentJobId = null,
    initialPartialText = '',
    extraInstruction = null,
    liveSubscriber = null,
  }) {
    const {
      requestedModel,
      requestedEffort,
      upstreamBody,
      autoContinue = true,
      requestSecrets,
      safeBaseUrl,
      safeApiKey,
    } = prepared;

    token.usedToday += 1;
    const nowIso = new Date().toISOString();
    token.lastUsedAt = nowIso;
    this.inFlight += 1;

    let quotaRefunded = false;
    const refundQuota = () => {
      if (quotaRefunded) return;
      quotaRefunded = true;
      if (token.usageDate === today && token.usedToday > 0) {
        token.usedToday -= 1;
      }
    };
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
    };

    try {
      await this.persist();
    } catch (persistErr) {
      refundQuota();
      releaseSlot();
      this.handlePersistError(persistErr);
      fail(503, 'BRIDGE_PERSIST_FAILED', '本地接口配额状态保存失败，请检查磁盘权限后重试。');
      return null;
    }
    if (token.revokedAt) {
      refundQuota();
      releaseSlot();
      await this.persist().catch(persistErr => this.handlePersistError(persistErr));
      fail(401, 'TOKEN_REVOKED', '该访问令牌已吊销。', {
        caller: `${token.name}（已吊销）`,
        model: requestedModel,
        detail: '401 已吊销',
      }, [rawToken]);
      return null;
    }
    if (this.closed || !this.listening || res.destroyed || res.writableEnded || req.socket?.destroyed || (!req.complete && req.destroyed)) {
      refundQuota();
      releaseSlot();
      await this.persist().catch(persistErr => this.handlePersistError(persistErr));
      return null;
    }

    const jobId = `rjob_${randomBytes(16).toString('hex')}`;
    const idleTimeoutMs = this.idleTimeoutMsOverride ?? token.timeoutMs;
    const hardTimeoutMs = this.hardTimeoutMsOverride ?? MAX_TIMEOUT_MS;
    const hardDeadlineMs = startedAt + hardTimeoutMs;
    const controller = new AbortController();
    let idleTimer = null;
    let hardTimer = null;
    let finalized = false;
    let receivedOutput = Boolean(initialPartialText);
    let lastActivityTouchMs = startedAt;
    let lastCheckpointMs = startedAt;
    let lastCheckpointBytes = Buffer.byteLength(initialPartialText || '', 'utf8');
    const scrubList = this.allSecrets(requestSecrets);

    const subscriberRef = { current: liveSubscriber };

    let resolveSettled;
    const settledPromise = new Promise(resolve => { resolveSettled = resolve; });

    const clearTimers = () => {
      clearTimeout(idleTimer);
      idleTimer = null;
      clearTimeout(hardTimer);
      hardTimer = null;
    };

    const resetIdleTimer = () => {
      if (finalized) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error('timeout')), idleTimeoutMs);
      idleTimer.unref?.();
      const nowMs = Date.now();
      if (nowMs - lastActivityTouchMs >= 1000) {
        lastActivityTouchMs = nowMs;
        job.updatedAt = new Date(nowMs).toISOString();
      }
    };

    const ensureContinuationId = () => {
      if (!job.continuationId) {
        job.continuationId = `cont_${randomBytes(12).toString('hex')}`;
      }
      return job.continuationId;
    };

    const persistedParams = {
      instructions: upstreamBody.instructions,
      input: upstreamBody.input,
      ...(upstreamBody.max_output_tokens ? { maxOutputTokens: upstreamBody.max_output_tokens } : {}),
      ...(upstreamBody.prompt_cache_key ? { promptCacheKey: upstreamBody.prompt_cache_key } : {}),
      autoContinue: Boolean(autoContinue),
    };

    const persistJobFullToSqlite = () => {
      const db = this.getActiveSqlite();
      if (!db) return;
      try {
        db.upsertBridgeJob({
          jobId: job.id,
          ownerTokenId: job.ownerTokenId,
          status: job.status,
          kind: job.kind,
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          params: persistedParams,
          partialText: job.partialText,
          partialBytes: job.partialBytes,
          finalText: job.text,
          finalBytes: job.textBytes,
          truncated: job.truncated,
          usage: job.usage,
          error: job.error,
          retryHistory: job.retryHistory,
          continuationId: job.continuationId,
          parentJobId: job.parentJobId,
          upstreamResponseId: job.upstreamResponseId,
          lastSequenceNumber: job.lastSequenceNumber,
          durationMs: job.durationMs,
          createdAt: job.startedAtMs,
          updatedAt: Date.now(),
          finishedAt: job.finishedAtMs,
        }, scrubList);
      } catch { /* non-fatal */ }
    };

    const checkpointPartialToSqlite = (force = false) => {
      const nowMs = Date.now();
      const curBytes = job.partialBytes;
      if (!force && (nowMs - lastCheckpointMs < CHECKPOINT_INTERVAL_MS) && (curBytes - lastCheckpointBytes < CHECKPOINT_DELTA_BYTES)) {
        return;
      }
      lastCheckpointMs = nowMs;
      lastCheckpointBytes = curBytes;
      job.updatedAt = new Date(nowMs).toISOString();
      const db = this.getActiveSqlite();
      if (!db) return;
      try {
        db.updateBridgeJobPartial(job.id, {
          partialText: job.partialText,
          partialBytes: job.partialBytes,
          upstreamResponseId: job.upstreamResponseId,
          lastSequenceNumber: job.lastSequenceNumber,
          retryHistory: job.retryHistory,
          continuationId: job.continuationId,
          durationMs: Math.max(0, nowMs - startedAt),
          updatedAt: nowMs,
        }, scrubList);
      } catch { /* non-fatal */ }
    };

    const finalizeJob = ({
      status,
      text = '',
      textBytes = 0,
      truncated = false,
      usage = null,
      error = null,
      logEntry = null,
      skipPrune = false,
    }) => {
      if (finalized) return false;
      finalized = true;
      clearTimers();
      const nowMs = Date.now();
      job.status = status;
      job.text = text;
      job.textBytes = Number.isSafeInteger(textBytes) && textBytes >= 0 ? textBytes : Buffer.byteLength(text, 'utf8');
      job.truncated = Boolean(truncated);
      if (usage) job.usage = usage;
      job.error = error;
      job.durationMs = Math.max(0, nowMs - startedAt);
      job.finishedAtMs = nowMs;
      job.updatedAt = new Date(nowMs).toISOString();
      job.controller = null;
      if ((status === 'interrupted' || status === 'failed') && job.partialText) {
        ensureContinuationId();
      }
      persistJobFullToSqlite();
      if (logEntry) {
        this.recordLog({
          durationMs: job.durationMs,
          caller: token.name,
          model: requestedModel,
          reasoningEffort: requestedEffort,
          ...logEntry,
        }, requestSecrets);
      }
      if (!skipPrune) this.pruneReadonlyJobs(nowMs);
      return true;
    };

    const initialCleanPartial = initialPartialText ? redact(initialPartialText, scrubList) : '';
    const job = {
      id: jobId,
      ownerTokenId: token.id,
      kind,
      status: 'running',
      model: requestedModel,
      reasoningEffort: requestedEffort,
      params: persistedParams,
      text: '',
      textBytes: 0,
      partialText: initialCleanPartial,
      partialBytes: Buffer.byteLength(initialCleanPartial, 'utf8'),
      truncated: false,
      usage: emptyUsage(),
      durationMs: 0,
      error: null,
      retryHistory: [],
      continuationId: null,
      parentJobId,
      upstreamResponseId: null,
      lastSequenceNumber: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAtMs: startedAt,
      finishedAtMs: null,
      controller,
      settledPromise,
      detachSubscriber: () => { subscriberRef.current = null; },
      flushCheckpoint: () => checkpointPartialToSqlite(true),
      cancel: (reason = 'client-aborted', { syncClientAbort = false, preserveForRestart = false } = {}) => {
        if (finalized) return false;
        if (!receivedOutput) refundQuota();
        const reasonText = typeof reason === 'string' ? reason : (typeof reason?.message === 'string' ? reason.message : 'client-aborted');
        const isClosed = reasonText === 'bridge-closed';
        const hasSqlite = this.hasSqlite();
        const finalStatus = (isClosed && preserveForRestart && hasSqlite) ? 'interrupted' : 'cancelled';
        if (finalStatus === 'interrupted') ensureContinuationId();
        const message = isClosed
          ? (finalStatus === 'interrupted' ? '守护进程重启，任务已中断，可使用续写继续完成。' : '本地接口已关闭，任务已停止。')
          : (syncClientAbort ? '调用方已断开连接。' : '调用方已取消任务。');
        const detail = isClosed ? '499 接口关闭' : (syncClientAbort ? '499 调用方取消' : '499 任务已取消');
        finalizeJob({
          status: finalStatus,
          error: {
            code: finalStatus === 'interrupted' ? 'BRIDGE_INTERRUPTED' : 'CLIENT_ABORTED',
            message,
            status: finalStatus === 'interrupted' ? 503 : 499,
          },
          logEntry: { ok: false, status: 499, detail },
          skipPrune: isClosed && preserveForRestart,
        });
        try {
          controller.abort(reason instanceof Error ? reason : new Error(reasonText));
        } catch { /* ignore */ }
        return true;
      },
    };

    this.readonlyJobs.set(jobId, job);
    persistJobFullToSqlite();
    resetIdleTimer();
    hardTimer = setTimeout(() => controller.abort(new Error('timeout')), hardTimeoutMs);
    hardTimer.unref?.();

    const buildContinuationInput = (baseText, extraInstr = null) => {
      const anchor = extractSafeTailAnchor(baseText, 120);
      const instr = extraInstr
        ? `上一段输出在以下尾部内容处意外中断：\n「${anchor}」\n请紧接上述结尾继续输出剩余内容，切勿重复已输出的前文。补充要求：${extraInstr}`
        : `上一段输出在以下尾部内容处意外中断：\n「${anchor}」\n请紧接上述结尾继续输出剩余内容，切勿重复已输出的前文。`;
      return [
        ...upstreamBody.input,
        { role: 'assistant', content: [{ type: 'output_text', text: baseText }] },
        { role: 'user', content: [{ type: 'input_text', text: instr }] },
      ];
    };

    const createAttemptController = () => {
      const ac = new AbortController();
      const onMasterAbort = () => ac.abort(controller.signal.reason);
      if (controller.signal.aborted) ac.abort(controller.signal.reason);
      else controller.signal.addEventListener('abort', onMasterAbort, { once: true });
      return {
        ac,
        cleanup: () => controller.signal.removeEventListener('abort', onMasterAbort),
      };
    };

    const doFetch = this.fetchImpl ?? globalThis.fetch;

    const runSingleUpstreamAttempt = async ({
      method = 'POST',
      url,
      requestBody = null,
      skipUpToSeq = null,
      streamDeltasLive = true,
      onAttemptDelta = null,
    }) => {
      const { ac, cleanup } = createAttemptController();
      try {
        const headers = {
          accept: 'application/json, text/event-stream',
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(safeApiKey ? { authorization: `Bearer ${safeApiKey}` } : {}),
        };
        const upstreamRes = await doFetch(url, {
          method,
          redirect: 'error',
          cache: 'no-store',
          signal: ac.signal,
          headers,
          ...(requestBody !== null ? { body: JSON.stringify(requestBody) } : {}),
        });
        resetIdleTimer();
        if (!upstreamRes.ok) {
          const rawText = await readBoundedUpstreamText(upstreamRes, 32 * 1024, { signal: controller.signal }).catch(() => '');
          return {
            ok: false,
            httpStatus: upstreamRes.status,
            rawBody: rawText,
            retryAfterHeader: upstreamRes.headers?.get?.('retry-after') ?? null,
          };
        }
        const parsed = await readAndParseUpstreamResponse(upstreamRes, MAX_UPSTREAM_RESPONSE_BYTES, {
          onActivity: resetIdleTimer,
          signal: controller.signal,
          attemptController: ac,
          completedDrainTimeoutMs: this.completedDrainTimeoutMs,
          skipUpToSeq,
          onDelta: piece => {
            if (!piece) return;
            receivedOutput = true;
            if (typeof onAttemptDelta === 'function') onAttemptDelta(piece);
            if (streamDeltasLive) {
              subscriberRef.current?.onDelta?.(piece);
            }
          },
        });
        return { ok: true, parsed };
      } finally {
        cleanup();
      }
    };

    const runJob = async () => {
      let accumulatedText = initialPartialText || '';
      let accumulatedUsage = emptyUsage();
      let l1Attempts = 0;
      let l2Attempts = 0;
      let l0ResumeAttemptedForResp = new Set();
      let mode = initialPartialText ? 'l2_continue' : 'initial';
      let currentExtraInstr = extraInstruction;

      const updatePartialState = (newFullRawText, { upstreamResponseId = null, lastSequenceNumber = null } = {}) => {
        if (upstreamResponseId) job.upstreamResponseId = upstreamResponseId;
        if (Number.isSafeInteger(lastSequenceNumber)) job.lastSequenceNumber = lastSequenceNumber;
        if (typeof newFullRawText === 'string' && newFullRawText.length >= accumulatedText.length) {
          accumulatedText = newFullRawText;
        }
        const cleanPartial = redact(accumulatedText, scrubList);
        job.partialText = cleanPartial;
        job.partialBytes = Buffer.byteLength(cleanPartial, 'utf8');
        checkpointPartialToSqlite(false);
      };

      const completeSuccess = (finalRawText, attemptUsage) => {
        accumulatedUsage = sumUsage(accumulatedUsage, attemptUsage);
        const redacted = redact(finalRawText || '', scrubList);
        const { text: cleanText, truncated, textBytes } = truncateUtf8Safe(redacted, MAX_READONLY_JOB_TEXT_BYTES);
        job.partialText = cleanText;
        job.partialBytes = Buffer.byteLength(cleanText, 'utf8');
        const {
          inputTokens,
          outputTokens,
          totalTokens,
          cachedInputTokens,
          cacheWriteInputTokens,
          reasoningOutputTokens,
        } = accumulatedUsage;
        const extraDetailParts = [];
        if (Number.isSafeInteger(cachedInputTokens) && cachedInputTokens > 0) extraDetailParts.push(`缓存 ${cachedInputTokens.toLocaleString('en-US')}`);
        if (Number.isSafeInteger(cacheWriteInputTokens) && cacheWriteInputTokens > 0) extraDetailParts.push(`写缓存 ${cacheWriteInputTokens.toLocaleString('en-US')}`);
        if (Number.isSafeInteger(reasoningOutputTokens) && reasoningOutputTokens > 0) extraDetailParts.push(`推理 ${reasoningOutputTokens.toLocaleString('en-US')}`);
        const tokenDetail = totalTokens !== null
          ? `${totalTokens.toLocaleString('en-US')} tokens${extraDetailParts.length ? ` (${extraDetailParts.join(' · ')})` : ''}`
          : '200 成功';
        finalizeJob({
          status: 'completed',
          text: cleanText,
          textBytes,
          truncated,
          usage: {
            inputTokens,
            outputTokens,
            totalTokens,
            cachedInputTokens,
            cacheWriteInputTokens,
            reasoningOutputTokens,
          },
          logEntry: {
            ok: true,
            status: 200,
            inputTokens,
            outputTokens,
            totalTokens,
            cachedInputTokens,
            cacheWriteInputTokens,
            reasoningOutputTokens,
            detail: tokenDetail,
          },
        });
      };

      const failTerminal = classified => {
        if (finalized) return;
        if (classified.refundQuota) refundQuota();
        checkpointPartialToSqlite(true);
        const isClientAbort = classified.code === 'CLIENT_ABORTED';
        finalizeJob({
          status: isClientAbort ? 'cancelled' : 'failed',
          error: {
            code: classified.code,
            message: classified.message,
            status: classified.status,
          },
          logEntry: {
            ok: false,
            status: classified.status,
            detail: classified.detail,
          },
        });
      };

      try {
        while (!finalized) {
          // T0 privacy rule: `enableBackgroundResume` is strictly opt-in (default `false`),
          // and requests with `prompt_cache_key` strictly lock `store: false`.
          const allowL0Bg = (this.enableBackgroundResume === true || this.enableBackgroundResume === 'auto')
            && !upstreamBody.prompt_cache_key
            && this.backgroundSupportCache.get(safeBaseUrl) !== 'unsupported'
            && mode === 'initial';

          const reqPayload = mode === 'l2_continue'
            ? {
                ...upstreamBody,
                input: buildContinuationInput(accumulatedText, currentExtraInstr),
                store: false,
                stream: true,
              }
            : (allowL0Bg
                ? { ...upstreamBody, store: true, background: true, stream: true }
                : { ...upstreamBody, store: false, stream: true });

          const isL2Hop = mode === 'l2_continue';
          const baseBeforeHop = accumulatedText;
          let hopLiveDelta = '';

          let outcome;
          try {
            outcome = await runSingleUpstreamAttempt({
              method: 'POST',
              url: `${safeBaseUrl}/responses`,
              requestBody: reqPayload,
              streamDeltasLive: !isL2Hop,
              onAttemptDelta: piece => {
                hopLiveDelta += piece;
                if (!isL2Hop) {
                  updatePartialState(baseBeforeHop + hopLiveDelta);
                }
              },
            });
          } catch (attemptErr) {
            outcome = { ok: false, error: attemptErr };
          }

          if (finalized) return;

          // L0 capability downgrade: relay rejected `background: true` with 400/422 -> cache & replay without burning L1/quota
          if (!outcome.ok && !outcome.error && allowL0Bg && isBackgroundUnsupportedResponse(outcome.httpStatus, outcome.rawBody)) {
            this.backgroundSupportCache.set(safeBaseUrl, 'unsupported');
            while (this.backgroundSupportCache.size > 32) {
              this.backgroundSupportCache.delete(this.backgroundSupportCache.keys().next().value);
            }
            job.retryHistory.push({
              layer: 'L0',
              action: 'downgrade_background',
              httpStatus: outcome.httpStatus,
              at: new Date().toISOString(),
            });
            checkpointPartialToSqlite(true);
            subscriberRef.current?.onProgress?.('中转不支持后台续传，已自动切换标准流式通道…');
            continue;
          }

          // Success!
          if (outcome.ok) {
            if (allowL0Bg) {
              this.backgroundSupportCache.set(safeBaseUrl, 'supported');
            }
            const parsed = outcome.parsed;
            if (parsed.upstreamResponseId) job.upstreamResponseId = parsed.upstreamResponseId;
            if (Number.isSafeInteger(parsed.lastSequenceNumber)) job.lastSequenceNumber = parsed.lastSequenceNumber;
            if (isL2Hop) {
              const incomingText = parsed.text || hopLiveDelta;
              const merged = mergeContinuationText(baseBeforeHop, incomingText);
              if (merged.added) subscriberRef.current?.onDelta?.(merged.added);
              if (l2Attempts > 0 || parentJobId) {
                job.retryHistory.push({
                  layer: 'L2',
                  attempt: Math.max(1, l2Attempts),
                  action: parentJobId && l2Attempts === 0 ? 'manual_continue' : 'auto_continue',
                  dedupOverlapChars: merged.overlapChars,
                  addedChars: merged.added.length,
                  at: new Date().toISOString(),
                });
              }
              accumulatedText = merged.text;
              completeSuccess(accumulatedText, parsed.usage);
            } else {
              const fullText = parsed.text || accumulatedText;
              completeSuccess(fullText, parsed.usage);
            }
            return;
          }

          // Failure path: capture partial state from stream disconnect/truncation
          const partialState = outcome.error?.partialState ?? null;
          if (partialState) {
            if (partialState.upstreamResponseId) job.upstreamResponseId = partialState.upstreamResponseId;
            if (Number.isSafeInteger(partialState.lastSequenceNumber)) job.lastSequenceNumber = partialState.lastSequenceNumber;
            if (isL2Hop) {
              const hopPartial = partialState.partialText || hopLiveDelta;
              if (hopPartial) {
                const merged = mergeContinuationText(baseBeforeHop, hopPartial);
                if (merged.added) subscriberRef.current?.onDelta?.(merged.added);
                updatePartialState(merged.text);
              }
            } else if (partialState.partialText) {
              updatePartialState(partialState.partialText);
            }
          } else if (!isL2Hop && hopLiveDelta) {
            updatePartialState(baseBeforeHop + hopLiveDelta);
          }

          const classified = classifyUpstreamFailure({
            error: outcome.error ?? null,
            signal: controller.signal,
            httpStatus: outcome.httpStatus ?? null,
            rawBody: outcome.rawBody ?? '',
            retryAfterHeader: outcome.retryAfterHeader ?? null,
            receivedOutput: receivedOutput || accumulatedText.length > 0,
          });

          // L0 zero-loss resume via `GET /responses/:id?stream=true&starting_after=:seq`
          if (
            !isL2Hop
            && allowL0Bg
            && job.upstreamResponseId
            && Number.isSafeInteger(job.lastSequenceNumber)
            && !l0ResumeAttemptedForResp.has(`${job.upstreamResponseId}:${job.lastSequenceNumber}`)
            && (classified.code === 'UPSTREAM_STREAM_DISCONNECTED' || classified.code === 'UPSTREAM_STREAM_TRUNCATED')
            && !controller.signal.aborted
          ) {
            const resumeKey = `${job.upstreamResponseId}:${job.lastSequenceNumber}`;
            l0ResumeAttemptedForResp.add(resumeKey);
            const resumeSeq = job.lastSequenceNumber;
            const resumeUrl = `${safeBaseUrl}/responses/${encodeURIComponent(job.upstreamResponseId)}?stream=true&starting_after=${resumeSeq}`;
            subscriberRef.current?.onProgress?.('检测到连接中断，正在按游标续拉流式响应…');
            let resumeLiveDelta = '';
            const baseBeforeResume = accumulatedText;
            let resumeOutcome;
            try {
              resumeOutcome = await runSingleUpstreamAttempt({
                method: 'GET',
                url: resumeUrl,
                requestBody: null,
                skipUpToSeq: resumeSeq,
                streamDeltasLive: true,
                onAttemptDelta: piece => {
                  resumeLiveDelta += piece;
                  updatePartialState(baseBeforeResume + resumeLiveDelta);
                },
              });
            } catch (resumeErr) {
              resumeOutcome = { ok: false, error: resumeErr };
            }
            if (finalized) return;
            if (resumeOutcome.ok) {
              const rParsed = resumeOutcome.parsed;
              if (Number.isSafeInteger(rParsed.lastSequenceNumber)) job.lastSequenceNumber = rParsed.lastSequenceNumber;
              job.retryHistory.push({
                layer: 'L0',
                action: 'resume_stream',
                responseId: job.upstreamResponseId,
                startingAfter: resumeSeq,
                at: new Date().toISOString(),
              });
              let fullText;
              if (rParsed.finalResponseText && rParsed.finalResponseText.startsWith(baseBeforeResume)) {
                fullText = rParsed.finalResponseText;
              } else if (rParsed.deltaText) {
                fullText = baseBeforeResume + rParsed.deltaText;
              } else if (rParsed.finalResponseText) {
                fullText = mergeContinuationText(baseBeforeResume, rParsed.finalResponseText).text;
              } else {
                fullText = accumulatedText;
              }
              completeSuccess(fullText, rParsed.usage);
              return;
            }
            if (!resumeOutcome.error && [404, 405, 501].includes(resumeOutcome.httpStatus)) {
              job.retryHistory.push({
                layer: 'L0',
                action: 'resume_unsupported',
                httpStatus: resumeOutcome.httpStatus,
                at: new Date().toISOString(),
              });
              checkpointPartialToSqlite(true);
            } else if (resumeOutcome.error?.partialState?.partialText) {
              updatePartialState(baseBeforeResume + resumeOutcome.error.partialState.partialText, {
                lastSequenceNumber: resumeOutcome.error.partialState.lastSequenceNumber,
              });
            }
          }

          // L1: zero-output transient retry (bounded, strictly excludes non-retryable codes, single quota charge)
          if (
            accumulatedText.length === 0
            && classified.retryable === true
            && l1Attempts < this.maxL1Retries
            && !controller.signal.aborted
          ) {
            const baseDelay = this.retryDelaysMs[l1Attempts] ?? this.retryDelaysMs.at(-1) ?? 1200;
            const delayMs = classified.retryAfterMs !== null ? classified.retryAfterMs : baseDelay;
            const remainingMs = hardDeadlineMs - Date.now();
            if (remainingMs > delayMs + 50) {
              l1Attempts += 1;
              job.retryHistory.push({
                layer: 'L1',
                attempt: l1Attempts,
                reason: classified.code,
                httpStatus: classified.upstreamHttpStatus ?? null,
                delayMs,
                at: new Date().toISOString(),
              });
              checkpointPartialToSqlite(true);
              subscriberRef.current?.onProgress?.(`上游瞬态故障，正在进行第 ${l1Attempts} 次退避重试…`);
              try {
                await sleepAbortable(delayMs, controller.signal);
              } catch (sleepErr) {
                failTerminal(classifyUpstreamFailure({ error: sleepErr, signal: controller.signal, receivedOutput: false }));
                return;
              }
              resetIdleTimer();
              continue;
            }
          }

          // L2: partial-output continuation with safe anchor & overlap dedup
          if (
            accumulatedText.length > 0
            && autoContinue !== false
            && classified.canL2Continue === true
            && l2Attempts < this.maxL2Continuations
            && !controller.signal.aborted
          ) {
            l2Attempts += 1;
            ensureContinuationId();
            checkpointPartialToSqlite(true);
            mode = 'l2_continue';
            currentExtraInstr = null;
            subscriberRef.current?.onProgress?.(`流式输出中断，已保留 ${accumulatedText.length} 字，正在第 ${l2Attempts} 次自动续写…`);
            resetIdleTimer();
            continue;
          }

          // Exhausted or non-retryable -> finalize terminal failure while preserving partialText + continuationId
          failTerminal(classified);
          return;
        }
      } catch (unexpected) {
        if (!finalized) {
          failTerminal(classifyUpstreamFailure({
            error: unexpected,
            signal: controller.signal,
            receivedOutput: receivedOutput || accumulatedText.length > 0,
          }));
        }
      } finally {
        clearTimers();
        releaseSlot();
        resolveSettled(job);
      }
    };

    const jobPromise = runJob().finally(() => {
      this.runningReadonlyJobPromises.delete(jobPromise);
    });
    this.runningReadonlyJobPromises.add(jobPromise);
    return job;
  }

  async handleSyncReadonlyRoute({
    body,
    token,
    rawToken,
    today,
    req,
    res,
    fail,
    startedAt,
    mcpEnvelope = false,
  }) {
    this.pruneReadonlyJobs();
    const prepared = this.prepareReadonlyRequest({ body, token, rawToken, fail });
    if (!prepared) return;

    const useSseStream = body.stream === true || acceptsEventStream(req.headers.accept);
    const useJsonKeepalive = !useSseStream && (body.keepalive === true || String(req.headers['x-thecode-keepalive'] || '').trim() === '1');
    const syncWaitMs = prepared.syncWaitMs ?? this.syncWaitTimeoutMs;
    req.socket?.setKeepAlive?.(true, this.keepaliveIntervalMs);

    let keepaliveTimer = null;
    let streamOpened = false;
    let detachedForSyncWindow = false;
    const stopKeepalive = () => {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    };

    let jobRef = null;
    const safeStreamWrite = chunk => {
      if (res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        stopKeepalive();
        if (!detachedForSyncWindow) jobRef?.cancel('client-aborted', { syncClientAbort: true });
        return false;
      }
    };

    const scrubList = this.allSecrets(prepared.requestSecrets);
    const streamRedactor = useSseStream ? createBridgeStreamingRedactor(scrubList) : null;

    const liveSubscriber = useSseStream
      ? {
          onDelta: piece => {
            if (detachedForSyncWindow || res.writableEnded || res.destroyed) return;
            const cleanPiece = streamRedactor.push(piece);
            if (cleanPiece) safeStreamWrite(`event: delta\ndata: ${JSON.stringify({ delta: cleanPiece })}\n\n`);
          },
          onProgress: message => {
            if (detachedForSyncWindow || res.writableEnded || res.destroyed) return;
            safeStreamWrite(`event: progress\ndata: ${JSON.stringify({ message })}\n\n`);
          },
        }
      : null;

    const job = await this.startReadonlyJobEngine({
      prepared,
      token,
      rawToken,
      today,
      req,
      res,
      fail,
      startedAt,
      kind: 'readonly',
      liveSubscriber,
    });
    if (!job) return;
    jobRef = job;

    if (useSseStream) {
      res.writeHead(200, this.baseResponseHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      }));
      res.flushHeaders?.();
      streamOpened = true;
      keepaliveTimer = setInterval(() => {
        safeStreamWrite(': keepalive\n\n');
      }, this.keepaliveIntervalMs);
      keepaliveTimer.unref?.();
    } else if (useJsonKeepalive) {
      res.writeHead(200, this.baseResponseHeaders({
        'Content-Type': 'application/json; charset=utf-8',
      }));
      res.flushHeaders?.();
      streamOpened = true;
      keepaliveTimer = setInterval(() => {
        safeStreamWrite(' ');
      }, this.keepaliveIntervalMs);
      keepaliveTimer.unref?.();
    }

    const onClientAbort = () => {
      if (!detachedForSyncWindow && !res.writableFinished) {
        job.cancel('client-aborted', { syncClientAbort: true });
      }
    };
    res.once('close', onClientAbort);
    if (res.destroyed || req.socket?.destroyed) {
      job.cancel('client-aborted', { syncClientAbort: true });
    }

    let syncTimer = null;
    const syncWindowPromise = new Promise(resolve => {
      syncTimer = setTimeout(() => resolve({ timedOutWindow: true }), syncWaitMs);
      syncTimer.unref?.();
    });

    try {
      const outcome = await Promise.race([
        job.settledPromise.then(() => ({ timedOutWindow: false })),
        syncWindowPromise,
      ]);
      clearTimeout(syncTimer);
      stopKeepalive();

      if (outcome.timedOutWindow && job.status === 'running') {
        detachedForSyncWindow = true;
        res.off('close', onClientAbort);
        job.detachSubscriber();
        job.flushCheckpoint();
        const stillRunningPayload = {
          ok: true,
          status: 'still_running',
          jobId: job.id,
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          partialText: job.partialText,
          partialBytes: job.partialBytes,
          durationMs: Math.max(0, Date.now() - job.startedAtMs),
          hint: `任务仍在后台运行，请调用 get_readonly_job(jobId="${job.id}") 轮询最终结果。`,
        };
        const outPayload = mcpEnvelope
          ? { ok: true, text: JSON.stringify(stillRunningPayload, null, 2), data: stillRunningPayload }
          : stillRunningPayload;
        if (useSseStream) {
          if (!res.writableEnded && !res.destroyed) {
            safeStreamWrite(`event: done\ndata: ${JSON.stringify(outPayload)}\n\n`);
            try { res.end(); } catch { /* ignore */ }
          }
        } else if (useJsonKeepalive) {
          if (!res.writableEnded && !res.destroyed) {
            try { res.end(JSON.stringify(outPayload)); } catch { /* ignore */ }
          }
        } else {
          this.writeJsonResponse(res, 200, outPayload);
        }
        return;
      }

      res.off('close', onClientAbort);
      if (job.status === 'completed') {
        if (useSseStream && streamRedactor) {
          const tailPiece = streamRedactor.flush();
          if (tailPiece) safeStreamWrite(`event: delta\ndata: ${JSON.stringify({ delta: tailPiece })}\n\n`);
        }
        const usageLine = mcpEnvelope
          ? formatUsageLine(job.usage, { model: job.model, reasoningEffort: job.reasoningEffort })
          : '';
        const responseText = usageLine ? `${job.text}\n\n${usageLine}` : job.text;
        const responsePayload = {
          ok: true,
          jobId: job.id,
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          text: responseText,
          ...(mcpEnvelope && usageLine ? { rawText: job.text } : {}),
          usage: job.usage,
          durationMs: job.durationMs,
          ...(job.retryHistory.length ? { retryHistory: job.retryHistory } : {}),
        };
        if (useSseStream) {
          if (!res.writableEnded && !res.destroyed) {
            safeStreamWrite(`event: done\ndata: ${JSON.stringify(responsePayload)}\n\n`);
            try { res.end(); } catch { /* ignore */ }
          }
        } else if (useJsonKeepalive) {
          if (!res.writableEnded && !res.destroyed) {
            try { res.end(JSON.stringify(responsePayload)); } catch { /* ignore */ }
          }
        } else {
          this.writeJsonResponse(res, 200, responsePayload);
        }
        return;
      }

      // Failed or cancelled (log was already recorded by finalizeJob!)
      const errStatus = job.error?.status ?? 502;
      const errCode = job.error?.code ?? 'UPSTREAM_ERROR';
      const errMsg = job.error?.message ?? '上游模型调用失败。';
      const errorExtra = {
        jobId: job.id,
        ...(job.partialText ? { partialText: job.partialText, partialBytes: job.partialBytes } : {}),
        ...(job.continuationId ? { continuationId: job.continuationId } : {}),
        ...(job.retryHistory.length ? { retryHistory: job.retryHistory } : {}),
      };
      if (!streamOpened) {
        this.writeJsonResponse(res, errStatus, { error: { code: errCode, message: errMsg, ...errorExtra } });
        return;
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          if (useSseStream) {
            res.write(`event: error\ndata: ${JSON.stringify({ status: errStatus, error: { code: errCode, message: errMsg, ...errorExtra } })}\n\n`);
            res.end();
          } else {
            res.end(JSON.stringify({ ok: false, status: errStatus, error: { code: errCode, message: errMsg, ...errorExtra } }));
          }
        } catch { /* socket already closed */ }
      }
    } finally {
      clearTimeout(syncTimer);
      stopKeepalive();
      res.off('close', onClientAbort);
    }
  }

  async handleReadonlyJobCreate({ body, token, rawToken, today, req, res, fail, startedAt, mcpEnvelope = false }) {
    this.pruneReadonlyJobs();
    const prepared = this.prepareReadonlyRequest({ body, token, rawToken, fail });
    if (!prepared) return;

    const job = await this.startReadonlyJobEngine({
      prepared,
      token,
      rawToken,
      today,
      req,
      res,
      fail,
      startedAt,
      kind: 'readonly_async',
    });
    if (!job) return;

    const payload = {
      ok: true,
      jobId: job.id,
      status: 'running',
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      createdAt: job.createdAt,
    };
    if (mcpEnvelope) {
      return this.writeJsonResponse(res, 202, { ok: true, text: JSON.stringify(payload, null, 2), data: payload });
    }
    return this.writeJsonResponse(res, 202, payload);
  }

  lookupReadonlyJob(jobId) {
    const live = this.readonlyJobs.get(jobId);
    if (live) {
      return {
        source: 'memory',
        jobId: live.id,
        ownerTokenId: live.ownerTokenId,
        status: live.status,
        model: live.model,
        reasoningEffort: live.reasoningEffort,
        params: live.params,
        text: live.text,
        textBytes: live.textBytes,
        partialText: live.partialText,
        partialBytes: live.partialBytes,
        truncated: live.truncated,
        durationMs: live.status === 'running' ? Math.max(0, Date.now() - live.startedAtMs) : live.durationMs,
        usage: live.usage,
        error: live.error,
        retryHistory: live.retryHistory,
        continuationId: live.continuationId,
        parentJobId: live.parentJobId,
        createdAt: live.createdAt,
        updatedAt: live.updatedAt,
        liveJob: live,
      };
    }
    const db = this.getActiveSqlite();
    if (!db) return null;
    try {
      const row = db.getBridgeJob(jobId, { hydrateBlobs: true });
      if (!row) return null;
      return {
        source: 'sqlite',
        jobId: row.jobId,
        ownerTokenId: row.ownerTokenId,
        status: row.status,
        model: row.model,
        reasoningEffort: row.reasoningEffort,
        params: row.params,
        text: row.finalText,
        textBytes: row.finalBytes,
        partialText: row.partialText,
        partialBytes: row.partialBytes,
        truncated: row.truncated,
        durationMs: row.durationMs,
        usage: row.usage,
        error: row.error,
        retryHistory: row.retryHistory,
        continuationId: row.continuationId,
        parentJobId: row.parentJobId,
        createdAt: new Date(row.createdAt).toISOString(),
        updatedAt: new Date(row.updatedAt).toISOString(),
        liveJob: null,
      };
    } catch {
      return null;
    }
  }

  handleReadonlyJobGet({ jobId, token, rawToken, res, fail, mcpEnvelope = false }) {
    this.pruneReadonlyJobs();
    const job = this.lookupReadonlyJob(jobId);
    if (!job) {
      return fail(404, 'JOB_NOT_FOUND', '找不到对应的只读任务。');
    }
    if (job.ownerTokenId !== token.id) {
      return fail(403, 'FORBIDDEN_JOB', '无权访问其他令牌创建的只读任务。', {
        caller: token.name,
        model: '—',
        detail: '403 跨令牌访问被拒',
      }, [rawToken]);
    }
    const payload = {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      text: job.text,
      textBytes: job.textBytes,
      partialText: job.partialText,
      partialBytes: job.partialBytes,
      truncated: job.truncated,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      durationMs: job.durationMs,
      usage: job.usage,
      usageSummary: formatUsageLine(job.usage, { model: job.model, reasoningEffort: job.reasoningEffort }) || null,
      error: job.error,
      retryHistory: job.retryHistory,
      continuationId: job.continuationId,
      parentJobId: job.parentJobId,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
    if (mcpEnvelope) {
      return this.writeJsonResponse(res, 200, { ok: true, text: JSON.stringify(payload, null, 2), data: payload });
    }
    return this.writeJsonResponse(res, 200, payload);
  }

  handleReadonlyJobCancel({ jobId, token, rawToken, res, fail, mcpEnvelope = false }) {
    this.pruneReadonlyJobs();
    const job = this.lookupReadonlyJob(jobId);
    if (!job) {
      return fail(404, 'JOB_NOT_FOUND', '找不到对应的只读任务。');
    }
    if (job.ownerTokenId !== token.id) {
      return fail(403, 'FORBIDDEN_JOB', '无权取消其他令牌创建的只读任务。', {
        caller: token.name,
        model: '—',
        detail: '403 跨令牌取消被拒',
      }, [rawToken]);
    }
    const cancelled = job.liveJob ? job.liveJob.cancel('client-aborted') : false;
    const payload = {
      ok: true,
      jobId: job.jobId,
      status: job.liveJob ? job.liveJob.status : job.status,
      cancelled,
      updatedAt: job.liveJob ? job.liveJob.updatedAt : job.updatedAt,
    };
    if (mcpEnvelope) {
      return this.writeJsonResponse(res, 200, { ok: true, text: JSON.stringify(payload, null, 2), data: payload });
    }
    return this.writeJsonResponse(res, 200, payload);
  }

  async handleReadonlyJobContinue({ jobId, body = {}, token, rawToken, today, req, res, fail, startedAt, mcpEnvelope = false }) {
    this.pruneReadonlyJobs();
    const parent = this.lookupReadonlyJob(jobId);
    if (!parent) {
      return fail(404, 'JOB_NOT_FOUND', '找不到对应的只读任务。');
    }
    if (parent.ownerTokenId !== token.id) {
      return fail(403, 'FORBIDDEN_JOB', '无权续写其他令牌创建的只读任务。', {
        caller: token.name,
        model: '—',
        detail: '403 跨令牌续写被拒',
      }, [rawToken]);
    }
    if (parent.status === 'running') {
      return fail(409, 'JOB_STILL_RUNNING', '该任务仍在运行中，请先等待完成或查询进度。');
    }
    if (parent.status === 'completed') {
      return fail(409, 'JOB_ALREADY_COMPLETED', '该任务已完成，无需续写。');
    }
    if (body.continuationId !== undefined && body.continuationId !== null && body.continuationId !== '') {
      if (typeof body.continuationId !== 'string' || (parent.continuationId && body.continuationId !== parent.continuationId)) {
        return fail(409, 'CONTINUATION_MISMATCH', 'continuationId 与任务断点不匹配。');
      }
    }
    const extraInstruction = typeof body.extraInstruction === 'string' && body.extraInstruction.trim()
      ? body.extraInstruction.trim().slice(0, 4000)
      : null;

    const requestedModel = parent.model;
    const requestedEffort = ALLOWED_EFFORTS.has(parent.reasoningEffort) ? parent.reasoningEffort : token.reasoningEffort;
    if (!token.allowAllModels && !token.allowedModels.includes(requestedModel)) {
      return fail(403, 'MODEL_NOT_ALLOWED', '该访问令牌无权调用原任务模型。');
    }
    const upstreamResolved = this.resolveValidatedUpstream({ token, rawToken, requestedModel, fail });
    if (!upstreamResolved) return;

    const parentParams = parent.params && typeof parent.params === 'object' ? parent.params : {};
    const parentInput = Array.isArray(parentParams.input) && parentParams.input.length > 0
      ? parentParams.input
      : [{ role: 'user', content: [{ type: 'input_text', text: '请继续完成上一段未完成的回答。' }] }];
    const upstreamBody = {
      model: requestedModel,
      instructions: typeof parentParams.instructions === 'string' && parentParams.instructions
        ? parentParams.instructions
        : READONLY_GUARD_INSTRUCTION,
      input: parentInput,
      reasoning: { effort: requestedEffort },
      store: false,
      stream: true,
      ...(Number.isSafeInteger(parentParams.maxOutputTokens) ? { max_output_tokens: parentParams.maxOutputTokens } : {}),
      ...(typeof parentParams.promptCacheKey === 'string' && parentParams.promptCacheKey ? { prompt_cache_key: parentParams.promptCacheKey } : {}),
    };

    const rawSyncWaitMs = body.syncWaitMs ?? body.sync_wait_ms;
    const syncWaitMs = Number.isFinite(Number(rawSyncWaitMs)) && Number(rawSyncWaitMs) >= 20 && Number(rawSyncWaitMs) <= MAX_TIMEOUT_MS
      ? Math.round(Number(rawSyncWaitMs))
      : this.syncWaitTimeoutMs;

    const prepared = {
      requestedModel,
      requestedEffort,
      upstreamBody,
      autoContinue: true,
      syncWaitMs,
      ...upstreamResolved,
    };

    const useSseStream = body.stream === true || acceptsEventStream(req.headers.accept);
    const useJsonKeepalive = !useSseStream && body.keepalive === true;
    const scrubList = this.allSecrets(prepared.requestSecrets);
    const streamRedactor = useSseStream ? createBridgeStreamingRedactor(scrubList) : null;

    let keepaliveTimer = null;
    let streamOpened = false;
    let detachedForSyncWindow = false;
    let jobRef = null;
    const stopKeepalive = () => { clearInterval(keepaliveTimer); keepaliveTimer = null; };
    const safeStreamWrite = chunk => {
      if (res.writableEnded || res.destroyed) return false;
      try { res.write(chunk); return true; } catch {
        stopKeepalive();
        if (!detachedForSyncWindow) jobRef?.cancel('client-aborted', { syncClientAbort: true });
        return false;
      }
    };

    const liveSubscriber = useSseStream
      ? {
          onDelta: piece => {
            if (detachedForSyncWindow || res.writableEnded || res.destroyed) return;
            const cleanPiece = streamRedactor.push(piece);
            if (cleanPiece) safeStreamWrite(`event: delta\ndata: ${JSON.stringify({ delta: cleanPiece })}\n\n`);
          },
          onProgress: message => {
            if (detachedForSyncWindow || res.writableEnded || res.destroyed) return;
            safeStreamWrite(`event: progress\ndata: ${JSON.stringify({ message })}\n\n`);
          },
        }
      : null;

    const job = await this.startReadonlyJobEngine({
      prepared,
      token,
      rawToken,
      today,
      req,
      res,
      fail,
      startedAt,
      kind: 'readonly_continue',
      parentJobId: parent.jobId,
      initialPartialText: parent.partialText || parent.text || '',
      extraInstruction,
      liveSubscriber,
    });
    if (!job) return;
    jobRef = job;

    if (useSseStream) {
      res.writeHead(200, this.baseResponseHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      }));
      res.flushHeaders?.();
      streamOpened = true;
      keepaliveTimer = setInterval(() => safeStreamWrite(': keepalive\n\n'), this.keepaliveIntervalMs);
      keepaliveTimer.unref?.();
    } else if (useJsonKeepalive) {
      res.writeHead(200, this.baseResponseHeaders({ 'Content-Type': 'application/json; charset=utf-8' }));
      res.flushHeaders?.();
      streamOpened = true;
      keepaliveTimer = setInterval(() => safeStreamWrite(' '), this.keepaliveIntervalMs);
      keepaliveTimer.unref?.();
    }

    const onClientAbort = () => {
      if (!detachedForSyncWindow && !res.writableFinished) {
        job.cancel('client-aborted', { syncClientAbort: true });
      }
    };
    res.once('close', onClientAbort);

    let syncTimer = null;
    const syncWindowPromise = new Promise(resolve => {
      syncTimer = setTimeout(() => resolve({ timedOutWindow: true }), syncWaitMs);
      syncTimer.unref?.();
    });

    try {
      const outcome = await Promise.race([
        job.settledPromise.then(() => ({ timedOutWindow: false })),
        syncWindowPromise,
      ]);
      clearTimeout(syncTimer);
      stopKeepalive();

      if (outcome.timedOutWindow && job.status === 'running') {
        detachedForSyncWindow = true;
        res.off('close', onClientAbort);
        job.detachSubscriber();
        job.flushCheckpoint();
        const stillRunning = {
          ok: true,
          status: 'still_running',
          jobId: job.id,
          parentJobId: parent.jobId,
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          partialText: job.partialText,
          partialBytes: job.partialBytes,
          durationMs: Math.max(0, Date.now() - job.startedAtMs),
          hint: `续写任务仍在后台运行，请调用 get_readonly_job(jobId="${job.id}") 轮询最终结果。`,
        };
        const outPayload = mcpEnvelope
          ? { ok: true, text: JSON.stringify(stillRunning, null, 2), data: stillRunning }
          : stillRunning;
        if (useSseStream) {
          safeStreamWrite(`event: done\ndata: ${JSON.stringify(outPayload)}\n\n`);
          try { res.end(); } catch { /* ignore */ }
        } else if (useJsonKeepalive) {
          try { res.end(JSON.stringify(outPayload)); } catch { /* ignore */ }
        } else {
          this.writeJsonResponse(res, 200, outPayload);
        }
        return;
      }

      res.off('close', onClientAbort);
      if (job.status === 'completed') {
        if (useSseStream && streamRedactor) {
          const tail = streamRedactor.flush();
          if (tail) safeStreamWrite(`event: delta\ndata: ${JSON.stringify({ delta: tail })}\n\n`);
        }
        const dataPayload = {
          ok: true,
          jobId: job.id,
          parentJobId: parent.jobId,
          status: 'completed',
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          text: job.text,
          textBytes: job.textBytes,
          truncated: job.truncated,
          usage: job.usage,
          usageSummary: formatUsageLine(job.usage, { model: job.model, reasoningEffort: job.reasoningEffort }) || null,
          durationMs: job.durationMs,
          retryHistory: job.retryHistory,
        };
        const outPayload = mcpEnvelope
          ? { ok: true, text: JSON.stringify(dataPayload, null, 2), data: dataPayload }
          : dataPayload;
        if (useSseStream) {
          safeStreamWrite(`event: done\ndata: ${JSON.stringify(outPayload)}\n\n`);
          try { res.end(); } catch { /* ignore */ }
        } else if (useJsonKeepalive) {
          try { res.end(JSON.stringify(outPayload)); } catch { /* ignore */ }
        } else {
          this.writeJsonResponse(res, 200, outPayload);
        }
        return;
      }

      const errStatus = job.error?.status ?? 502;
      const errCode = job.error?.code ?? 'UPSTREAM_ERROR';
      const errMsg = job.error?.message ?? '续写失败。';
      const extra = {
        jobId: job.id,
        parentJobId: parent.jobId,
        ...(job.partialText ? { partialText: job.partialText, partialBytes: job.partialBytes } : {}),
        ...(job.continuationId ? { continuationId: job.continuationId } : {}),
        retryHistory: job.retryHistory,
      };
      if (!streamOpened) {
        this.writeJsonResponse(res, errStatus, { error: { code: errCode, message: errMsg, ...extra } });
        return;
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          if (useSseStream) {
            res.write(`event: error\ndata: ${JSON.stringify({ status: errStatus, error: { code: errCode, message: errMsg, ...extra } })}\n\n`);
            res.end();
          } else {
            res.end(JSON.stringify({ ok: false, status: errStatus, error: { code: errCode, message: errMsg, ...extra } }));
          }
        } catch { /* ignore */ }
      }
    } finally {
      clearTimeout(syncTimer);
      stopKeepalive();
      res.off('close', onClientAbort);
    }
  }
}
