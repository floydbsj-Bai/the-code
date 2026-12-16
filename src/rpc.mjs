import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { redact } from './policy.mjs';
import { spawnManaged, reapProcessTree } from './process-guard.mjs';
import { boundOutput } from './resource-guard.mjs';

export const CLIENT_METHODS = new Set(['initialize', 'thread/start', 'thread/resume', 'thread/read', 'thread/inject_items', 'turn/start', 'turn/interrupt', 'turn/steer', 'thread/compact/start', 'model/list', 'skills/list', 'mcpServerStatus/list']);
export const APPROVAL_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const STREAM_LIMIT = 200_000;
const STREAM_METHODS = new Set(['item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/agentMessage/delta', 'item/reasoning/summaryTextDelta']);

export const spawnAppServer = (file, options) => spawnManaged(file, [], options);

export class AppServerRpc extends EventEmitter {
  constructor(child, { timeoutMs = 30000, secrets = [] } = {}) {
    super();
    this.child = child;
    this.timeoutMs = timeoutMs;
    this.secrets = secrets;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    let buffer = '';
    let bufferedBytes = 0;
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', chunk => {
      for (const [index, part] of decoder.write(chunk).split('\n').entries()) {
        if (index > 0) {
          const line = buffer.trim();
          buffer = '';
          bufferedBytes = 0;
          if (line) {
            let message;
            try { message = JSON.parse(line); } catch { this.fail(new Error('引擎返回了无效协议数据。')); void this.stop().catch(() => {}); return; }
            this.receive(message);
          }
        }
        bufferedBytes += Buffer.byteLength(part);
        if (bufferedBytes > MAX_FRAME_BYTES) { this.fail(new Error('引擎输出超出单条消息上限。')); void this.stop().catch(() => {}); return; }
        buffer += part;
      }
    });
    child.stderr?.on('data', chunk => this.emit('diagnostic', redact(chunk.toString('utf8'), this.secrets).slice(-4000)));
    child.on('error', error => this.fail(new Error(redact(error.message, this.secrets))));
    child.on('exit', (code, signal) => this.fail(new Error(`引擎已退出（${signal || code}）。`)));
    child.stdin.on('error', error => this.fail(new Error(redact(error.message, this.secrets))));
  }

  receive(message) {
    if (this.closed) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) return this.fail(new Error('引擎消息无效。'));
    const clean = redact(message, this.secrets);
    if (STREAM_METHODS.has(clean.method) && typeof clean.params?.delta === 'string') {
      clean.params.delta = boundOutput(clean.params.delta, STREAM_LIMIT);
    }
    if (clean.method) {
      if (Object.hasOwn(clean, 'id')) this.emit('serverRequest', clean);
      else this.emit('notification', clean);
    } else if (Object.hasOwn(clean, 'id')) {
      const item = this.pending.get(clean.id);
      if (!item) return;
      clearTimeout(item.timer); this.pending.delete(clean.id);
      if (clean.error) item.reject(Object.assign(new Error(clean.error.message || '引擎请求失败。'), { rpcCode: clean.error.code }));
      else item.resolve(clean.result);
    }
  }

  send(message) {
    if (this.closed || !this.child.stdin.writable) throw new Error('引擎连接已经关闭。');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params = {}) {
    if (!CLIENT_METHODS.has(method)) return Promise.reject(new Error('此客户端不允许该引擎方法。'));
    if (this.closed) return Promise.reject(new Error('引擎连接已经关闭。'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`引擎请求超时：${method}。请断开后核对状态，避免重复执行。`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  initialized() { this.send({ method: 'initialized' }); }
  respond(id, result) { this.send({ id, result }); }
  reject(id, message = '此客户端暂不支持该请求。') { this.send({ id, error: { code: -32601, message } }); }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    this.emit('closed', error.message);
  }

  /**
   * Idempotently stop the RPC child process tree without orphaning descendants.
   * Concurrent calls share the same promise; if process-tree reaping cannot confirm exit,
   * emits a diagnostic, clears `_stopPromise` to allow retry, and rejects explicitly.
   * @returns {Promise<void>}
   */
  stop() {
    this.fail(new Error('引擎连接已断开。'));
    if (this._stopPromise) return this._stopPromise;
    const pending = (async () => {
      if (Number.isSafeInteger(this.child?.pid) && this.child.pid > 0) {
        const res = await reapProcessTree(this.child, {
          graceMs: process.platform === 'win32' ? 0 : 250,
          timeoutMs: 3500,
        });
        try { this.child.stdin?.end(); } catch {}
        if (!res?.exited) {
          const message = `引擎进程树（PID ${this.child.pid}）未能确认完全退出。`;
          this.emit('diagnostic', message);
          throw new Error(message);
        }
        return;
      }
      try { this.child.stdin?.end(); } catch {}
      if (this.child.exitCode != null || this.child.signalCode != null) return;
      await new Promise((resolve, reject) => {
        const onExit = () => {
          clearTimeout(timer);
          clearTimeout(deadline);
          resolve();
        };
        const timer = setTimeout(() => {
          try { this.child.kill?.(); } catch {}
        }, 1500);
        const deadline = setTimeout(() => {
          clearTimeout(timer);
          this.child.removeListener?.('exit', onExit);
          const message = '引擎进程未能确认退出。';
          this.emit('diagnostic', message);
          reject(new Error(message));
        }, 4000);
        timer.unref?.();
        deadline.unref?.();
        this.child.once?.('exit', onExit);
      });
    })().catch(error => {
      if (this._stopPromise === pending) this._stopPromise = null;
      throw error;
    });
    this._stopPromise = pending;
    return pending;
  }
}
