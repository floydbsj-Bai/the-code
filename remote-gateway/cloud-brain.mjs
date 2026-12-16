/**
 * Lightweight 24h Cloud Assistant Brain for The Code Remote Gateway (M3).
 *
 * Design guarantees:
 * - Zero external npm dependencies (uses Node 24 built-in `fetch`, `node:dns/promises`, `node:net`).
 * - OpenAI Responses API (`/responses`) and Chat Completions (`/chat/completions`) compatible,
 *   handling both SSE streaming (with terminal-frame verification) and plain JSON responses.
 * - Configured strictly via options or env (`THECODE_CLOUD_API_KEY`, `THECODE_CLOUD_BASE_URL`,
 *   `THECODE_CLOUD_MODEL`, `THECODE_CLOUD_DAILY_LIMIT`, `THECODE_CLOUD_WIRE_API`).
 *   NEVER hardcodes any secret key or personal domain.
 * - Enforces persistent daily call budget via `CloudStore` (survives VPS restarts); never refunds
 *   quota after partial text delivery or `UPSTREAM_TOO_LARGE`.
 * - Sliding-window streaming secret scrubber prevents cross-chunk credential leaks.
 * - Safe cloud mode ONLY: conversational Q&A, read-only public web fetch (complete IPv4/IPv6 +
 *   DNS lookup + redirect + bounded streaming SSRF protection), and scheduled reminders.
 *   Strictly FORBIDS arbitrary shell/command execution on the VPS.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { createStreamingScrubber, scrubCloudText } from './cloud-store.mjs';

export const DEFAULT_CLOUD_DAILY_LIMIT = 60;
export const DEFAULT_CLOUD_IDLE_TIMEOUT_MS = 120_000;
export const MAX_CLOUD_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_WEB_FETCH_BYTES = 256 * 1024; // 256 KiB

const SAFE_CLOUD_SYSTEM_PROMPT = [
  '你是 The Code 24h 云端轻助手（安全云端模式）。',
  '你可以进行对话问答、整理思路、资料摘要、公开网页只读检索与定时提醒。',
  '严禁在云端服务器上执行任何 Shell 命令、文件写入或系统管理操作；需要读写用户电脑代码库的任务请明确提示待电脑在线后在电脑会话中处理。',
].join('\n');

const FORBIDDEN_CLOUD_TOOL_RE = /\b(?:shell|bash|sh|cmd|powershell|exec|spawn|terminal|file_write|write_file|delete_file)\b/i;

/**
 * Validate an upstream base URL (allows `https://`, or `http://127.0.0.1`/`localhost` for local tests).
 * @param {string} raw
 * @returns {string}
 */
export function validateCloudBaseUrl(raw) {
  const text = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch { throw new Error('云端模型 Base URL 格式无效。'); }
  if (parsed.username || parsed.password) throw new Error('云端模型地址不能内嵌凭据。');
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const isLocal = host === '127.0.0.1' || host === 'localhost';
  if (parsed.protocol === 'https:') return parsed.toString().replace(/\/+$/, '');
  if (parsed.protocol === 'http:' && isLocal) return parsed.toString().replace(/\/+$/, '');
  throw new Error('云端模型 Base URL 必须使用 https://（仅本机测试允许 http://127.0.0.1）。');
}

/**
 * Check whether an IPv4 octet tuple `[a, b, c, d]` is globally routable public unicast.
 * @param {number[]} parts
 * @param {{ allowLoopback?: boolean }} [options]
 * @returns {boolean}
 */
function isPublicIpv4Parts(parts, { allowLoopback = false } = {}) {
  if (!Array.isArray(parts) || parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 127) return allowLoopback;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

/**
 * Parse a valid IPv6 literal (with `::` compression and optional embedded IPv4 tail) into 8 16-bit groups.
 * @param {string} raw
 * @returns {number[] | null}
 */
function parseIpv6Groups(raw) {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean || net.isIP(clean) !== 6) return null;
  let working = clean;
  // Convert embedded IPv4 tail (e.g. `::ffff:127.0.0.1`) to two 16-bit hex groups.
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4 = working.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').map(h => parseInt(h, 16)) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').map(h => parseInt(h, 16)) : [];
  if ([...left, ...right].some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
}

/**
 * Determine whether an IPv4 or IPv6 address is globally routable public unicast.
 * Blocks loopback, private/ULA, link-local (`fe80::/10`), multicast (`ff00::/8`),
 * IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), and reserved ranges.
 * @param {string} ip
 * @param {{ allowLoopback?: boolean }} [options]
 * @returns {boolean}
 */
export function isPublicIpAddress(ip, { allowLoopback = false } = {}) {
  const clean = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const kind = net.isIP(clean);
  if (kind === 4) {
    return isPublicIpv4Parts(clean.split('.').map(Number), { allowLoopback });
  }
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return false;
    const allZero = g.every(x => x === 0);
    if (allZero) return false; // ::/128 unspecified
    const isLoopback = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    if (isLoopback) return allowLoopback;
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPublicIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff], { allowLoopback });
    }
    // ::ffff:0:0:0/96 IPv4-translated & ::/96 deprecated IPv4-compatible
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && (g[4] === 0 || g[4] === 0xffff) && g[5] === 0) {
      return false;
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) {
      return false;
    }
    // 100::/64 discard prefix
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
    // 2001::/32 Teredo, 2001:db8::/32 documentation, 2001:10::/28 & 2001:20::/28 ORCHID/special
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8 || (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) {
      return false;
    }
    // 2002::/16 6to4 (block if embedded IPv4 is non-public, or conservatively treat 6to4 as non-public)
    if (g[0] === 0x2002) {
      return isPublicIpv4Parts([g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff], { allowLoopback: false });
    }
    if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 ALL link-local (fe80..febf)
    if ((g[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    // Only 2000::/3 is global unicast
    return (g[0] & 0xe000) === 0x2000;
  }
  return false;
}

/**
 * Validate a public web URL for the safe read-only web fetch helper (blocks SSRF to private/loopback/reserved IPs).
 * @param {string} rawUrl
 * @param {{ allowLoopback?: boolean }} [options]
 * @returns {URL}
 */
export function validatePublicWebUrl(rawUrl, { allowLoopback = false } = {}) {
  let parsed;
  try { parsed = new URL(String(rawUrl ?? '').trim()); } catch { throw Object.assign(new Error('网页链接格式无效。'), { status: 400 }); }
  if (parsed.username || parsed.password) throw Object.assign(new Error('网页链接不能包含账号或密码。'), { status: 400 });
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const host = rawHost.replace(/\.+$/, '');
  if (!host) throw Object.assign(new Error('网页主机名无效。'), { status: 400 });

  const isLoopbackHost = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:' && isLoopbackHost)) {
    throw Object.assign(new Error('云端只读网页检索仅支持公开 https:// 链接。'), { status: 403, code: 'SSRF_BLOCKED' });
  }
  if (!allowLoopback && (
    isLoopbackHost
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
    || host === 'metadata.google.internal'
  )) {
    throw Object.assign(new Error('禁止访问内网或本机地址。'), { status: 403, code: 'SSRF_BLOCKED' });
  }
  const ipKind = net.isIP(host);
  if (ipKind !== 0 && !isPublicIpAddress(host, { allowLoopback })) {
    throw Object.assign(new Error('禁止访问私网、回环、链路本地或保留网段地址。'), { status: 403, code: 'SSRF_BLOCKED' });
  }
  return parsed;
}

/**
 * Strip HTML tags to clean plain text for lightweight cloud web research summaries.
 * @param {string} html
 * @returns {string}
 */
function stripHtmlToText(html) {
  return String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read a bounded UTF-8 prefix from a Fetch Response using a streaming reader so oversized responses never OOM.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readBoundedStreamPrefix(response, maxBytes) {
  const decoder = new TextDecoder('utf-8');
  if (!response.body || typeof response.body.getReader !== 'function') {
    const raw = await response.text();
    const bytes = Buffer.from(raw, 'utf8');
    return bytes.length > maxBytes
      ? decoder.decode(bytes.subarray(0, maxBytes), { stream: true })
      : raw;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value);
      const remaining = maxBytes - total;
      if (buf.length >= remaining) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    reader.releaseLock?.();
  }
  return decoder.decode(Buffer.concat(chunks, total), { stream: true });
}

function extractTextFromJsonResponse(data) {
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
          if (c.type === 'reasoning' || c.type === 'thinking' || c.type === 'summary_text') continue;
          if ((c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') parts.push(c.text);
        }
      }
    }
    if (parts.length) return parts.join('');
  }
  const chatMsg = data.choices?.[0]?.message?.content;
  if (typeof chatMsg === 'string') return chatMsg;
  return '';
}

function extractUsageFromJson(data) {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return { inputTokens: 0, outputTokens: 0 };
  const inputTokens = Number.isSafeInteger(u.input_tokens) ? u.input_tokens
    : Number.isSafeInteger(u.prompt_tokens) ? u.prompt_tokens : 0;
  const outputTokens = Number.isSafeInteger(u.output_tokens) ? u.output_tokens
    : Number.isSafeInteger(u.completion_tokens) ? u.completion_tokens : 0;
  return { inputTokens, outputTokens };
}

/**
 * Read a bounded upstream stream (SSE or JSON) while resetting an idle timer on every received chunk.
 * Verifies SSE terminal completion frame (`[DONE]` / `response.completed` / `finish_reason`).
 * @param {Response} response
 * @param {{ onDelta?: (delta: string) => void, onActivity?: () => void, maxBytes?: number }} [options]
 * @returns {Promise<{ text: string, usage: { inputTokens: number, outputTokens: number } }>}
 */
async function consumeStreamingResponse(response, { onDelta = () => {}, onActivity = () => {}, maxBytes = MAX_CLOUD_RESPONSE_BYTES } = {}) {
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  const isSse = contentType.includes('text/event-stream');

  if (!response.body || typeof response.body.getReader !== 'function') {
    const raw = await response.text();
    onActivity();
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw Object.assign(new Error('云端模型返回内容超出安全上限。'), { status: 502, code: 'UPSTREAM_TOO_LARGE' });
    }
    if (!isSse && !raw.trimStart().startsWith('data:') && !raw.trimStart().startsWith('event:')) {
      const parsed = JSON.parse(raw);
      if (parsed?.error) throw Object.assign(new Error('云端模型调用失败。'), { status: 502, code: 'UPSTREAM_ERROR' });
      const text = extractTextFromJsonResponse(parsed);
      if (text) onDelta(text);
      return { text, usage: extractUsageFromJson(parsed) };
    }
    return parseBufferedSse(raw, onDelta);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let mode = isSse ? 'sse' : null;
  let buffer = '';
  const jsonParts = [];

  let deltaText = '';
  let finalResponse = null;
  let finalUsage = { inputTokens: 0, outputTokens: 0 };
  let streamError = null;
  let sawAnyData = false;
  let sawTerminal = false;
  let dataLines = [];

  const dispatchSsePayload = payload => {
    if (!payload) return;
    sawAnyData = true;
    if (payload === '[DONE]') {
      sawTerminal = true;
      return;
    }
    let evt;
    try { evt = JSON.parse(payload); } catch { return; }
    if (!evt || typeof evt !== 'object') return;
    if (evt.type === 'error' || evt.type === 'response.failed' || evt.type === 'response.incomplete' || evt.error) {
      streamError = new Error('云端模型生成失败。');
      sawTerminal = true;
      return;
    }
    if (evt.usage) finalUsage = extractUsageFromJson(evt);
    if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string' && evt.delta) {
      deltaText += evt.delta;
      onDelta(evt.delta);
    } else if (typeof evt.choices?.[0]?.delta?.content === 'string') {
      const piece = evt.choices[0].delta.content;
      if (piece) {
        deltaText += piece;
        onDelta(piece);
      }
      if (evt.choices[0]?.finish_reason) sawTerminal = true;
    } else if (evt.choices?.[0]?.finish_reason) {
      sawTerminal = true;
      if (evt.choices?.[0]?.message?.content) finalResponse = evt;
    } else if (evt.type === 'response.completed' || evt.type === 'response.done') {
      sawTerminal = true;
      if (evt.response && typeof evt.response === 'object') {
        finalResponse = evt.response;
        if (evt.response.usage) finalUsage = extractUsageFromJson(evt.response);
      }
    } else if (evt.output || evt.output_text || evt.choices?.[0]?.message?.content) {
      finalResponse = evt;
      if (evt.status === 'completed' || evt.choices?.[0]?.finish_reason) sawTerminal = true;
    }
  };

  const feedLine = rawLine => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (dataLines.length) {
        const joined = dataLines.join('\n').trim();
        dataLines = [];
        dispatchSsePayload(joined);
      }
      return;
    }
    if (!line.startsWith('data:')) return;
    dataLines.push(line.slice(5).trimStart());
  };

  const pumpSse = text => {
    buffer += text;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      feedLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity();
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('云端模型返回内容超出安全上限。'), { status: 502, code: 'UPSTREAM_TOO_LARGE' });
      }
      const chunk = decoder.decode(buf, { stream: true });
      if (mode === null) {
        buffer += chunk;
        const trimmed = buffer.trimStart();
        if (!trimmed) continue;
        if (trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':')) {
          mode = 'sse';
          const initial = buffer;
          buffer = '';
          pumpSse(initial);
        } else {
          mode = 'json';
          jsonParts.push(buffer);
          buffer = '';
        }
      } else if (mode === 'sse') {
        pumpSse(chunk);
      } else {
        jsonParts.push(chunk);
      }
    }
    const tail = decoder.decode();
    if (mode === 'sse') {
      if (tail) pumpSse(tail);
      if (buffer) feedLine(buffer);
      feedLine('');
      if (streamError) throw Object.assign(streamError, { status: 502, code: 'UPSTREAM_STREAM_ERROR' });
      if (!sawAnyData || !sawTerminal) {
        throw Object.assign(new Error('云端流式响应中途中断，未收到完整结束信号。'), { status: 502, code: 'UPSTREAM_STREAM_TRUNCATED' });
      }
      const finalText = extractTextFromJsonResponse(finalResponse);
      if (finalText && !deltaText) onDelta(finalText);
      return { text: finalText || deltaText, usage: finalUsage };
    }
    const fullRaw = (mode === null ? buffer : jsonParts.join('')) + tail;
    const parsed = JSON.parse(fullRaw);
    if (parsed?.error) throw Object.assign(new Error('云端模型调用失败。'), { status: 502, code: 'UPSTREAM_ERROR' });
    const text = extractTextFromJsonResponse(parsed);
    if (text) onDelta(text);
    return { text, usage: extractUsageFromJson(parsed) };
  } finally {
    reader.releaseLock?.();
  }
}

function parseBufferedSse(raw, onDelta) {
  let deltaText = '';
  let finalResponse = null;
  let finalUsage = { inputTokens: 0, outputTokens: 0 };
  let sawAnyData = false;
  let sawTerminal = false;
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    sawAnyData = true;
    if (payload === '[DONE]') {
      sawTerminal = true;
      continue;
    }
    let evt;
    try { evt = JSON.parse(payload); } catch { continue; }
    if (evt?.type === 'error' || evt?.type === 'response.failed' || evt?.type === 'response.incomplete' || evt?.error) {
      throw Object.assign(new Error('云端模型生成失败。'), { status: 502, code: 'UPSTREAM_STREAM_ERROR' });
    }
    if (evt?.usage) finalUsage = extractUsageFromJson(evt);
    if (evt?.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      deltaText += evt.delta;
      onDelta(evt.delta);
    } else if (typeof evt?.choices?.[0]?.delta?.content === 'string') {
      const piece = evt.choices[0].delta.content;
      if (piece) {
        deltaText += piece;
        onDelta(piece);
      }
      if (evt.choices[0]?.finish_reason) sawTerminal = true;
    } else if (evt?.choices?.[0]?.finish_reason) {
      sawTerminal = true;
      if (evt.choices?.[0]?.message?.content) finalResponse = evt;
    } else if (evt?.type === 'response.completed' || evt?.type === 'response.done') {
      sawTerminal = true;
      if (evt.response && typeof evt.response === 'object') {
        finalResponse = evt.response;
        if (evt.response.usage) finalUsage = extractUsageFromJson(evt.response);
      }
    }
  }
  if (!sawAnyData || !sawTerminal) {
    throw Object.assign(new Error('云端流式响应中途中断，未收到完整结束信号。'), { status: 502, code: 'UPSTREAM_STREAM_TRUNCATED' });
  }
  const finalText = extractTextFromJsonResponse(finalResponse);
  if (finalText && !deltaText) onDelta(finalText);
  return { text: finalText || deltaText, usage: finalUsage };
}

export class CloudBrain {
  /**
   * @param {{
   *   store: import('./cloud-store.mjs').CloudStore,
   *   apiKey?: string,
   *   baseUrl?: string,
   *   model?: string,
   *   wireApi?: 'responses' | 'chat',
   *   dailyLimit?: number,
   *   idleTimeoutMs?: number,
   *   fetchImpl?: typeof fetch | null,
   *   dnsLookup?: ((hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family?: number }>>) | null,
   *   allowLoopbackWebFetch?: boolean
   * }} options
   */
  constructor({
    store,
    apiKey = process.env.THECODE_CLOUD_API_KEY || '',
    baseUrl = process.env.THECODE_CLOUD_BASE_URL || '',
    model = process.env.THECODE_CLOUD_MODEL || 'gpt-4o-mini',
    wireApi = process.env.THECODE_CLOUD_WIRE_API === 'chat' ? 'chat' : 'responses',
    dailyLimit = Number(process.env.THECODE_CLOUD_DAILY_LIMIT || DEFAULT_CLOUD_DAILY_LIMIT),
    idleTimeoutMs = Number(process.env.THECODE_CLOUD_TIMEOUT_MS || DEFAULT_CLOUD_IDLE_TIMEOUT_MS),
    fetchImpl = null,
    dnsLookup = null,
    allowLoopbackWebFetch = false,
  }) {
    if (!store) throw new Error('CloudBrain 需要 CloudStore 实例。');
    this.store = store;
    this.apiKey = String(apiKey ?? '').trim();
    this.baseUrl = baseUrl ? validateCloudBaseUrl(baseUrl) : '';
    this.model = String(model ?? '').trim() || 'gpt-4o-mini';
    this.wireApi = wireApi === 'chat' ? 'chat' : 'responses';
    this.dailyLimit = Number.isSafeInteger(Number(dailyLimit)) && Number(dailyLimit) >= 1
      ? Number(dailyLimit)
      : DEFAULT_CLOUD_DAILY_LIMIT;
    this.idleTimeoutMs = Number.isSafeInteger(Number(idleTimeoutMs)) && Number(idleTimeoutMs) >= 1_000
      ? Number(idleTimeoutMs)
      : DEFAULT_CLOUD_IDLE_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
    this.dnsLookup = typeof dnsLookup === 'function' ? dnsLookup : ((host, opts) => dns.lookup(host, opts));
    this.allowLoopbackWebFetch = Boolean(allowLoopbackWebFetch);
  }

  /**
   * Return non-secret status metadata about the cloud brain & daily budget.
   */
  status() {
    const usage = this.store.getDailyUsage();
    return {
      configured: this.isConfigured(),
      model: this.model,
      wireApi: this.wireApi,
      mode: 'safe_cloud',
      shellExecutionAllowed: false,
      dailyLimit: this.dailyLimit,
      usedToday: usage.callCount,
      remainingToday: Math.max(0, this.dailyLimit - usage.callCount),
      inputTokensToday: usage.inputTokens,
      outputTokensToday: usage.outputTokens,
      dateKey: usage.dateKey,
    };
  }

  isConfigured() {
    return Boolean(this.apiKey && this.baseUrl);
  }

  secrets() {
    const out = [];
    if (this.apiKey) out.push(this.apiKey);
    if (this.baseUrl) {
      out.push(this.baseUrl);
      try { out.push(new URL(this.baseUrl).host); } catch { /* ignore */ }
    }
    return out;
  }

  /**
   * Perform a safe, DNS-verified, redirect-blocked, bounded-stream read-only web fetch.
   * @param {string} urlString
   * @returns {Promise<{ url: string, status: number, text: string }>}
   */
  async fetchPublicWeb(urlString) {
    const safeUrl = validatePublicWebUrl(urlString, { allowLoopback: this.allowLoopbackWebFetch });
    const cleanHost = safeUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (net.isIP(cleanHost) === 0) {
      let resolved;
      try {
        resolved = await this.dnsLookup(cleanHost, { all: true });
      } catch {
        throw Object.assign(new Error('无法解析网页域名地址。'), { status: 502, code: 'DNS_LOOKUP_FAILED' });
      }
      const list = Array.isArray(resolved) ? resolved : (resolved?.address ? [resolved] : []);
      if (!list.length) {
        throw Object.assign(new Error('网页域名未返回有效解析地址。'), { status: 502, code: 'DNS_LOOKUP_FAILED' });
      }
      for (const entry of list) {
        if (!isPublicIpAddress(entry?.address, { allowLoopback: this.allowLoopbackWebFetch })) {
          throw Object.assign(
            new Error('安全红线拦截：网页域名解析到私网或保留地址，已拒绝访问。'),
            { status: 403, code: 'SSRF_DNS_BLOCKED' },
          );
        }
      }
    }

    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const res = await doFetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'text/plain, text/html, application/json;q=0.8' },
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error('云端只读网页检索禁止跟随重定向。'), { status: 403, code: 'SSRF_REDIRECT_BLOCKED' });
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`网页读取失败（HTTP ${res.status}）。`), { status: 502 });
    }
    const bounded = await readBoundedStreamPrefix(res, MAX_WEB_FETCH_BYTES);
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const text = ct.includes('html') ? stripHtmlToText(bounded) : bounded.trim();
    return {
      url: safeUrl.toString(),
      status: res.status,
      text: scrubCloudText(text.slice(0, 12_000), this.secrets()),
    };
  }

  /**
   * Stream a completion for a cloud session with persistent daily call budget enforcement.
   * Strictly rejects arbitrary shell execution tool requests.
   * @param {{
   *   messages: Array<{ role: string, content: string }>,
   *   model?: string | null,
   *   systemPrompt?: string,
   *   tools?: any[],
   *   webUrl?: string | null,
   *   extraSecrets?: string[],
   *   onDelta?: (delta: string) => void
   * }} request
   */
  async complete({ messages, model = null, systemPrompt = '', tools = null, webUrl = null, extraSecrets = [], onDelta = () => {} }) {
    if (Array.isArray(tools) && tools.length > 0) {
      for (const tool of tools) {
        const label = typeof tool === 'string' ? tool : `${tool?.type ?? ''} ${tool?.name ?? ''} ${tool?.function?.name ?? ''}`;
        if (FORBIDDEN_CLOUD_TOOL_RE.test(label)) {
          throw Object.assign(
            new Error('安全红线拦截：云端助手禁止执行 Shell 或文件系统写入工具。'),
            { status: 403, code: 'CLOUD_SHELL_FORBIDDEN' },
          );
        }
      }
      throw Object.assign(
        new Error('云端安全模式不接受调用方自定义工具定义。'),
        { status: 403, code: 'CLOUD_CUSTOM_TOOLS_FORBIDDEN' },
      );
    }

    if (!this.isConfigured()) {
      throw Object.assign(
        new Error('云端助手尚未配置模型密钥或接口地址（请设置 THECODE_CLOUD_API_KEY 与 THECODE_CLOUD_BASE_URL）。'),
        { status: 503, code: 'CLOUD_NOT_CONFIGURED' },
      );
    }

    const reservation = this.store.reserveDailyCall(this.dailyLimit);
    if (!reservation.allowed) {
      throw Object.assign(
        new Error(`已达到云端助手每日调用上限（${reservation.callCount}/${reservation.dailyLimit}）。`),
        { status: 429, code: 'CLOUD_DAILY_LIMIT_EXCEEDED' },
      );
    }

    let quotaRefunded = false;
    let receivedOutput = false;
    const refundOnce = () => {
      if (quotaRefunded) return;
      quotaRefunded = true;
      this.store.refundDailyCall(reservation.dateKey);
    };

    let researchContext = '';
    if (typeof webUrl === 'string' && webUrl.trim()) {
      try {
        const fetched = await this.fetchPublicWeb(webUrl.trim());
        researchContext = `\n\n[已只读抓取公开网页 ${fetched.url} 摘要]\n${fetched.text.slice(0, 6000)}`;
      } catch (err) {
        refundOnce();
        throw err;
      }
    }

    const allSecrets = [...this.secrets(), ...(Array.isArray(extraSecrets) ? extraSecrets : [])];
    const streamScrubber = createStreamingScrubber(allSecrets);

    const chosenModel = (typeof model === 'string' && model.trim()) ? model.trim() : this.model;
    const systemText = [SAFE_CLOUD_SYSTEM_PROMPT, systemPrompt.trim(), researchContext].filter(Boolean).join('\n\n');
    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-40);

    const controller = new AbortController();
    let idleTimer = null;
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error('cloud-idle-timeout')), this.idleTimeoutMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const endpoint = this.wireApi === 'chat' ? `${this.baseUrl}/chat/completions` : `${this.baseUrl}/responses`;
    const payload = this.wireApi === 'chat'
      ? {
          model: chosenModel,
          stream: true,
          messages: [
            { role: 'system', content: systemText },
            ...cleanMessages.map(m => ({ role: m.role, content: m.content })),
          ],
        }
      : {
          model: chosenModel,
          instructions: systemText,
          input: cleanMessages.map(m => ({
            role: m.role,
            content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }],
          })),
          store: false,
          stream: true,
        };

    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        refundOnce();
        const safeStatus = response.status === 429 ? 429 : 502;
        throw Object.assign(
          new Error(safeStatus === 429 ? '云端上游模型频率受限，请稍后再试。' : `云端上游模型服务异常（HTTP ${response.status}）。`),
          { status: safeStatus, code: safeStatus === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR' },
        );
      }

      const result = await consumeStreamingResponse(response, {
        onActivity: resetIdleTimer,
        onDelta: piece => {
          if (!piece) return;
          receivedOutput = true;
          const safeChunk = streamScrubber.push(piece);
          if (safeChunk) onDelta(safeChunk);
        },
      });
      const tailChunk = streamScrubber.flush();
      if (tailChunk) onDelta(tailChunk);

      const safeText = scrubCloudText(result.text || '', allSecrets);
      if (safeText) receivedOutput = true;
      this.store.recordTokenUsage(result.usage, reservation.dateKey);
      return {
        model: chosenModel,
        text: safeText,
        usage: result.usage,
        dailyUsage: {
          usedToday: reservation.callCount,
          dailyLimit: reservation.dailyLimit,
          remainingToday: reservation.remaining,
        },
      };
    } catch (err) {
      // Never refund daily quota after partial text output has been delivered or after hitting UPSTREAM_TOO_LARGE.
      if (!receivedOutput && err?.code !== 'UPSTREAM_TOO_LARGE') {
        refundOnce();
      }
      if (err?.status) throw err;
      const isTimeout = err?.name === 'AbortError' || controller.signal.reason?.message === 'cloud-idle-timeout';
      throw Object.assign(
        new Error(isTimeout ? '云端模型响应超时。' : '云端模型网络连接失败。'),
        { status: isTimeout ? 504 : 502, code: isTimeout ? 'CLOUD_TIMEOUT' : 'CLOUD_NETWORK_ERROR' },
      );
    } finally {
      clearTimeout(idleTimer);
    }
  }
}
