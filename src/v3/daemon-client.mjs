/**
 * Lightweight client SDK for connecting to The Code V3 Standalone Daemon over HTTP + SSE.
 * Supports monotonic `afterSeq` event replay so killing/reopening a window loses zero events.
 */
import http from 'node:http';
import { readDaemonDescriptor } from './daemon-lock.mjs';

export class DaemonClient {
  /**
   * @param {{ baseUrl: string, token: string, origin?: 'local' | 'remote' | 'cloud' }} options
   */
  constructor({ baseUrl, token, origin = 'local' }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.origin = origin;
  }

  /**
   * Discover and connect to an already-running daemon from its `dataRoot` descriptor.
   * @param {string} dataRoot
   * @param {{ origin?: 'local' | 'remote' | 'cloud' }} [options]
   * @returns {Promise<DaemonClient>}
   */
  static async fromDataRoot(dataRoot, options = {}) {
    const desc = await readDaemonDescriptor(dataRoot);
    if (!desc?.port || !desc?.token) {
      throw new Error('未找到运行中的后台主程序描述文件。');
    }
    return new DaemonClient({
      baseUrl: `http://127.0.0.1:${desc.port}`,
      token: desc.token,
      origin: options.origin ?? 'local',
    });
  }

  /**
   * Call a unified V3 daemon RPC method.
   * @param {string} method
   * @param {object} [params]
   * @returns {Promise<any>}
   */
  async rpc(method, params = {}) {
    const res = await fetch(`${this.baseUrl}/v3/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.token}`,
        'X-TheCode-Origin': this.origin,
      },
      body: JSON.stringify({ method, params, origin: this.origin }),
    });
    const payload = await res.json();
    if (!res.ok || !payload.ok) {
      throw Object.assign(new Error(payload?.error || `RPC 失败（HTTP ${res.status}）`), {
        status: res.status,
        code: payload?.code,
      });
    }
    return payload.result;
  }

  /**
   * Subscribe to the monotonic SSE event stream starting strictly after `afterSeq`.
   * Returns a handle with `close()` (which simulates window close / disconnect immediately).
   * @param {{ afterSeq?: number, sessionId?: string | null, onEvent: (event: object) => void, onError?: (err: Error) => void }} options
   */
  subscribeEvents({ afterSeq = 0, sessionId = null, onEvent, onError = () => {} }) {
    const url = new URL(`${this.baseUrl}/v3/events`);
    url.searchParams.set('afterSeq', String(afterSeq));
    if (sessionId) url.searchParams.set('sessionId', sessionId);

    let buffer = '';
    let closed = false;
    const req = http.request(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Accept': 'text/event-stream',
      },
    }, res => {
      if (res.statusCode !== 200) {
        onError(new Error(`SSE 订阅失败（HTTP ${res.statusCode}）`));
        res.resume();
        return;
      }
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (closed) return;
        buffer += chunk;
        let sep;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
          if (!dataLines.length) continue;
          try {
            const event = JSON.parse(dataLines.join('\n'));
            onEvent(event);
          } catch { /* ignore malformed heartbeat */ }
        }
      });
      res.on('error', err => { if (!closed) onError(err); });
    });
    req.on('error', err => { if (!closed) onError(err); });
    req.end();

    return {
      close() {
        if (closed) return;
        closed = true;
        try { req.destroy(); } catch {}
      },
    };
  }
}
