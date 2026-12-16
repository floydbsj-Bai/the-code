// Minimal zero-dependency RFC6455 WebSocket primitives (server & client) over Node built-in http/https/net/tls.
// Enforces strict frame size caps (1 MiB), masking rules, and clean ping/pong/close handling.

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB hard cap
const MAX_FRAGMENTS = 64;

export function wsAcceptKey(secWebSocketKey) {
  return createHash('sha1').update(`${String(secWebSocketKey).trim()}${WS_GUID}`).digest('base64');
}

function encodeFrame(opcode, payloadBuf, { masked = false } = {}) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8');
  if (payload.length > MAX_FRAME_BYTES) throw new Error('WebSocket payload exceeds 1 MiB limit.');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;
  const maskLen = masked ? 4 : 0;
  const out = Buffer.allocUnsafe(headerLen + maskLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 65535) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  if (masked) {
    const mask = randomBytes(4);
    mask.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) out[offset + i] = payload[i] ^ mask[i & 3];
  } else {
    payload.copy(out, offset);
  }
  return out;
}

export class LiteWebSocket extends EventEmitter {
  constructor(socket, { isClient = false, head = Buffer.alloc(0) } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;

    socket.on('data', chunk => this.onData(chunk));
    socket.on('error', err => {
      if (!this.closed) this.emit('error', err);
      this.cleanup();
    });
    socket.on('close', () => this.cleanup());
    if (head && head.length) this.onData(head);
  }

  sendJson(obj) {
    if (this.closed) return false;
    let payload;
    try {
      payload = Buffer.from(JSON.stringify(obj), 'utf8');
    } catch {
      return false;
    }
    // Never tear down an otherwise healthy WebSocket connection on an oversized single frame.
    if (payload.length > MAX_FRAME_BYTES) return false;
    let frame;
    try {
      frame = encodeFrame(0x1, payload, { masked: this.isClient });
    } catch {
      return false;
    }
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this.cleanup();
      return false;
    }
  }

  ping(data = '') {
    if (this.closed) return;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.from(String(data), 'utf8'), { masked: this.isClient }));
    } catch {
      this.cleanup();
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason).slice(0, 100), 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeFrame(0x8, payload, { masked: this.isClient }));
    } catch { /* ignore */ }
    this.cleanup();
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.emit('close');
  }

  onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > MAX_FRAME_BYTES + 1024) {
      this.close(1009, 'Frame too large');
      return;
    }
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0) { this.close(1002, 'Unsupported RSV bits'); return; }
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && !fin) { this.close(1002, 'Control frame must not be fragmented'); return; }
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { this.close(1009, 'Frame too large'); return; }
        payloadLen = Number(big);
        offset = 10;
      }
      if (isControl && payloadLen > 125) { this.close(1002, 'Control frame too large'); return; }
      if (payloadLen > MAX_FRAME_BYTES) { this.close(1009, 'Frame too large'); return; }
      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      // RFC6455: server rejects unmasked client frames; client rejects masked server frames.
      if (!this.isClient && !masked) { this.close(1002, 'Client frame must be masked'); return; }
      if (this.isClient && masked) { this.close(1002, 'Server frame must not be masked'); return; }

      let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      this.buffer = this.buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        this.close(1000, 'Normal closure');
        return;
      }
      if (opcode === 0x9) {
        try { this.socket.write(encodeFrame(0xa, payload, { masked: this.isClient })); } catch { /* ignore */ }
        continue;
      }
      if (opcode === 0xa) {
        this.emit('pong', payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) {
          if (this.fragmentOpcode !== null) { this.close(1002, 'Unexpected new frame mid-fragment'); return; }
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [payload];
          this.fragmentBytes = payload.length;
        } else {
          if (this.fragmentOpcode === null) { this.close(1002, 'Unexpected continuation frame'); return; }
          this.fragmentChunks.push(payload);
          this.fragmentBytes += payload.length;
        }
        if (this.fragmentChunks.length > MAX_FRAGMENTS || this.fragmentBytes > MAX_FRAME_BYTES) {
          this.close(1009, 'Message too large');
          return;
        }
        if (fin) {
          const full = Buffer.concat(this.fragmentChunks, this.fragmentBytes);
          this.fragmentChunks = [];
          this.fragmentBytes = 0;
          if (this.fragmentOpcode === 0x1) {
            this.emit('text', full.toString('utf8'));
          }
          this.fragmentOpcode = null;
        }
      } else {
        this.close(1002, 'Unsupported opcode');
        return;
      }
    }
  }
}

/**
 * Normalize a single incoming HTTP Origin header value (`http://` or `https://`, no path/query/hash/userinfo).
 * Returns an empty string for missing, opaque (`null`), or malformed Origin values.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeOriginHeader(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return '';
  if (!/^https?:\/\/[^/?#,\\\s\x00-\x1f\x7f]+$/i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null' || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return '';
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Parse and normalize an allowlist of origins into a lowercase Set, or `null` when not provided.
 * @param {Set<string> | string[] | string | null | undefined} allowedOrigins
 * @returns {Set<string> | null}
 */
export function normalizeAllowedOrigins(allowedOrigins) {
  if (allowedOrigins == null) return null;
  const rawItems = typeof allowedOrigins === 'string'
    ? allowedOrigins.split(',')
    : (allowedOrigins instanceof Set || Array.isArray(allowedOrigins) ? [...allowedOrigins] : []);
  const set = new Set();
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\/+$/, '');
    const normalized = normalizeOriginHeader(cleaned);
    if (normalized) set.add(normalized);
  }
  return set;
}

/**
 * Validate the WebSocket `Origin` header against `rejectOrigin` / `allowedOrigins` policy.
 * Requests without an `Origin` header (e.g. non-browser Node desktop clients) pass cleanly.
 * @param {{ headers?: Record<string, any> } | null | undefined} req
 * @param {{ allowedOrigins?: Set<string> | string[] | string | null, rejectOrigin?: boolean }} [options]
 * @returns {{ ok: true } | { ok: false, status: 403, reason: string }}
 */
export function validateWebSocketOrigin(req, { allowedOrigins = null, rejectOrigin = false } = {}) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  if (headers.origin === undefined) return { ok: true };
  const normalizedOrigin = normalizeOriginHeader(headers.origin);
  const allowedSet = normalizeAllowedOrigins(allowedOrigins);
  const matched = Boolean(normalizedOrigin && allowedSet && allowedSet.has(normalizedOrigin));
  if (rejectOrigin) {
    if (!matched) return { ok: false, status: 403, reason: 'Forbidden Origin' };
  } else if (allowedSet !== null) {
    if (!matched) return { ok: false, status: 403, reason: 'Forbidden Origin' };
  }
  return { ok: true };
}

/**
 * Strictly validate RFC6455 WebSocket upgrade request headers and optional `Origin` policy.
 * @param {{ method?: string, headers?: Record<string, any> } | null | undefined} req
 * @param {{ allowedOrigins?: Set<string> | string[] | string | null, rejectOrigin?: boolean }} [options]
 * @returns {{ ok: true, status: 101, key: string } | { ok: false, status: 400 | 403, reason: string }}
 */
export function validateWebSocketUpgradeHeaders(req, { allowedOrigins = null, rejectOrigin = false } = {}) {
  const originCheck = validateWebSocketOrigin(req, { allowedOrigins, rejectOrigin });
  if (!originCheck.ok) return originCheck;

  if (req?.method !== undefined && String(req.method).toUpperCase() !== 'GET') {
    return { ok: false, status: 400, reason: 'Invalid HTTP method for WebSocket upgrade' };
  }

  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};

  const upgradeHeader = headers.upgrade;
  if (typeof upgradeHeader !== 'string' || upgradeHeader.trim().toLowerCase() !== 'websocket') {
    return { ok: false, status: 400, reason: 'Invalid Upgrade header' };
  }

  const rawConnection = Array.isArray(headers.connection)
    ? headers.connection.join(',')
    : String(headers.connection ?? '');
  const connectionTokens = rawConnection
    .split(',')
    .map(token => token.trim().toLowerCase())
    .filter(Boolean);
  if (!connectionTokens.includes('upgrade')) {
    return { ok: false, status: 400, reason: 'Invalid Connection header' };
  }

  const versionHeader = headers['sec-websocket-version'];
  if (typeof versionHeader !== 'string' || versionHeader.trim() !== '13') {
    return { ok: false, status: 400, reason: 'Unsupported Sec-WebSocket-Version' };
  }

  const keyHeader = headers['sec-websocket-key'];
  if (typeof keyHeader !== 'string') {
    return { ok: false, status: 400, reason: 'Missing Sec-WebSocket-Key' };
  }
  const key = keyHeader.trim();
  if (!/^[A-Za-z0-9+/]{21}[AQgw]==$/.test(key) || Buffer.from(key, 'base64').length !== 16) {
    return { ok: false, status: 400, reason: 'Invalid Sec-WebSocket-Key' };
  }

  return { ok: true, status: 101, key };
}

/**
 * Gracefully reject an HTTP upgrade socket with a status line without triggering
 * a premature TCP RST that could truncate the response headers on Windows, while
 * guaranteeing socket teardown if the peer keeps the connection half-open.
 * @param {import('node:net').Socket} socket
 * @param {string} statusLine
 */
export function rejectUpgradeSocket(socket, statusLine) {
  try {
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    const guard = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    }, 250);
    guard.unref?.();
    socket.once('close', () => clearTimeout(guard));
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

export function upgradeToWebSocket(req, socket, head, options = {}) {
  const check = validateWebSocketUpgradeHeaders(req, options);
  if (!check.ok) {
    const statusLine = check.status === 403 ? '403 Forbidden' : '400 Bad Request';
    rejectUpgradeSocket(socket, statusLine);
    return null;
  }
  const accept = wsAcceptKey(check.key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new LiteWebSocket(socket, { isClient: false, head });
}

export function connectWebSocket(urlString, { headers = {}, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlString); } catch { reject(new Error('远程网关地址格式无效。')); return; }
    const isSecure = parsed.protocol === 'wss:';
    if (!isSecure && parsed.protocol !== 'ws:') {
      reject(new Error('远程网关地址必须以 wss:// 或 ws:// 开头。'));
      return;
    }
    const key = randomBytes(16).toString('base64');
    const mod = isSecure ? https : http;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(val);
    };
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(new Error('连接远程网关超时。'));
    }, timeoutMs);
    timer.unref?.();
    req.on('upgrade', (res, socket, head) => {
      const expected = wsAcceptKey(key);
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        finish(new Error('远程网关握手校验失败。'));
        return;
      }
      finish(null, new LiteWebSocket(socket, { isClient: true, head }));
    });
    req.on('response', res => {
      res.resume();
      finish(new Error(`远程网关拒绝连接（HTTP ${res.statusCode}）。`));
    });
    req.on('error', err => finish(err));
    req.end();
  });
}
