import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNoLinks, writeJson } from './profile-store.mjs';
import { validateProviderEndpoint, validateKey } from './v3/provider-policy.mjs';

export const RELAY_CREDENTIAL_FILE = 'relay-credentials.json';

function parseEndpointSafe(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return null;
  try { return validateProviderEndpoint(endpoint); } catch { return null; }
}

// The desktop injects Electron safeStorage. CLI/preview never fall back to plaintext.
export class RelayCredentials {
  constructor(root, codec = null) {
    this.file = path.join(root, RELAY_CREDENTIAL_FILE);
    this.codec = codec;
    this.keys = new Map();
    this.issue = null;
    this.writable = false;
    this.queue = Promise.resolve();
  }
  async init() {
    try {
      this.writable = Boolean(this.codec?.available());
      if (!this.writable) return this;
      await assertNoLinks(this.file);
      const stat = await fs.lstat(this.file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (!stat) return this;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error();
      const value = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (value.schema !== 1 || typeof value.encrypted !== 'string') throw new Error();
      const entries = JSON.parse(this.codec.decrypt(Buffer.from(value.encrypted, 'base64')));
      if (!Array.isArray(entries) || entries.length > 1000) throw new Error();
      const loaded = new Map();
      for (const [endpoint, key] of entries) {
        const info = validateProviderEndpoint(endpoint);
        loaded.set(info.baseUrl, validateKey(key));
      }
      this.keys = loaded;
    } catch {
      this.writable = false;
      this.issue = '本机已保存的密钥暂时无法解密，原文件已保留；仍可输入密钥临时使用。';
    }
    return this;
  }
  get(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint) return '';
    if (this.keys.has(endpoint)) return this.keys.get(endpoint);
    const info = parseEndpointSafe(endpoint);
    if (!info) return '';
    if (this.keys.has(info.baseUrl)) return this.keys.get(info.baseUrl);
    return info.isLocal ? null : '';
  }
  has(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint) return false;
    if (this.keys.has(endpoint)) return true;
    const info = parseEndpointSafe(endpoint);
    return Boolean(info && this.keys.has(info.baseUrl));
  }
  view(endpoint) { return { available: this.writable, remembered: this.has(endpoint), issue: this.issue }; }
  set(endpoint, key) {
    const run = this.queue.then(() => this.write(endpoint, key));
    this.queue = run.catch(() => {});
    return run;
  }
  async write(endpoint, key) {
    if (!this.writable) throw new Error('本机加密存储不可用，请取消“记住密钥”后临时使用。');
    const info = validateProviderEndpoint(endpoint);
    const next = new Map(this.keys);
    if (key) next.set(info.baseUrl, validateKey(key)); else next.delete(info.baseUrl);
    const encrypted = this.codec.encrypt(JSON.stringify([...next])).toString('base64');
    await writeJson(this.file, { schema: 1, encrypted }, { backup: false });
    this.keys = next;
  }
  async forget(endpoint) { if (endpoint && this.writable) await this.set(endpoint, ''); }
  clearMemory() { this.keys.clear(); }
}
