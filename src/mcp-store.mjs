import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { assertNoLinks, optionalJson, writeJson } from './profile-store.mjs';

const ID = /^mc-[a-f0-9]{16}$/;
const PLUGIN_REF = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const FIELDS = new Set(['id', 'name', 'transport', 'command', 'args', 'url', 'auth', 'enabled', 'tokenPresent', 'pluginId']);
const BLOCKED_CONSUMER_SESSION_HOSTS = ['chatgpt.com', 'auth.openai.com', 'auth0.openai.com'];
export const mcpTokenEnv = id => { if (!ID.test(id)) throw new Error('MCP 标识无效。'); return `BAI_MCP_${createHash('sha256').update(id).digest('hex').slice(0, 16).toUpperCase()}_TOKEN`; };

export function validateMcpServer(input, { newId = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !FIELDS.has(k))) throw new Error('MCP 配置含不支持的字段。');
  const id = input.id || (newId ? `mc-${randomBytes(8).toString('hex')}` : '');
  if (!ID.test(id)) throw new Error('MCP 标识无效。');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 100 || /[\x00-\x1f]/.test(name)) throw new Error('请填写不超过 100 字的 MCP 名称。');
  if (typeof input.enabled !== 'boolean') throw new Error('MCP 启用状态无效。');
  let pluginId = null;
  if (input.pluginId !== undefined && input.pluginId !== null && input.pluginId !== '') {
    if (typeof input.pluginId !== 'string' || !PLUGIN_REF.test(input.pluginId.trim())) {
      throw new Error('MCP 关联插件标识无效。');
    }
    pluginId = input.pluginId.trim();
  }
  const common = {
    id,
    name,
    transport: input.transport,
    enabled: input.enabled,
    ...(pluginId ? { pluginId } : {}),
  };
  if (input.transport === 'stdio') {
    if (input.url || !['none', undefined].includes(input.auth)) throw new Error('本地 MCP 不接受 HTTP 地址或凭据。');
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!path.isAbsolute(command) || /[\x00-\x1f]/.test(command) || command.length > 2048 || /\.(?:cmd|bat|ps1)$/i.test(command)) throw new Error('请选择本地可执行程序的绝对路径；脚本请通过解释器参数传入。');
    const args = input.args ?? [];
    if (!Array.isArray(args) || args.length > 100 || args.some(a => typeof a !== 'string' || a.length > 4096 || /[\x00-\x1f]/.test(a)) || JSON.stringify(args).length > 32000) throw new Error('MCP 参数应为有限的字符串列表。');
    if (args.some(a => /(?:api[-_]?key|token|secret|password|authorization)(?:=|:)|(?:sk-[a-z0-9]{12,})|\$\{|%[a-z_][a-z0-9_]*%/i.test(a)) || args.some(a => /^--?(?:api[-_]?key|token|secret|password|authorization)$/i.test(a))) throw new Error('本地 MCP 参数不能包含凭据或环境变量引用。');
    return { ...common, command: path.normalize(command), args: [...args], url: '', auth: 'none' };
  }
  if (input.transport !== 'http' || input.command || (input.args?.length)) throw new Error('请选择本地 stdio 或 HTTP MCP。');
  let url;
  try { url = new URL(input.url); } catch { throw new Error('MCP HTTP 地址无效。'); }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password || url.hash || url.search || url.href.length > 2048) throw new Error('MCP 需使用 HTTPS（本机可用 HTTP），地址中不能包含凭据、查询或片段。');
  // Allow modern official API/MCP endpoints (e.g. api.openai.com, mcp.openai.com),
  // while still blocking consumer web-session/auth domains to avoid credential hijacking.
  if (BLOCKED_CONSUMER_SESSION_HOSTS.some(d => host === d || host.endsWith('.' + d))) throw new Error('此客户端不接入消费端账号会话 MCP 地址。');
  if (!['none', 'bearer'].includes(input.auth)) throw new Error('当前支持公开 MCP 或仅在内存保存的 Bearer Token。');
  return { ...common, command: '', args: [], url: url.href, auth: input.auth };
}

export class McpStore {
  constructor(profileRoot) { this.profileRoot = profileRoot; this.file = path.join(profileRoot, 'bai-mcp.json'); this.index = { schema: 1, revision: 0, servers: [] }; }
  async init() {
    const value = await optionalJson(this.file, this.index);
    if (value.schema !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.servers) || value.servers.length > 32) throw new Error('MCP 状态无效，已保留现场。');
    const servers = value.servers.map(s => validateMcpServer(s, { newId: false }));
    if (new Set(servers.map(s => s.id)).size !== servers.length) throw new Error('MCP 标识重复。');
    this.index = { schema: 1, revision: value.revision, servers }; return this;
  }
  view(tokens = new Map()) { return { revision: this.index.revision, servers: this.index.servers.map(s => ({ ...structuredClone(s), tokenPresent: s.auth === 'bearer' && tokens.has(s.id) })) }; }
  config() { return this.index.servers.map(s => ({ ...structuredClone(s), tokenEnv: s.auth === 'bearer' ? mcpTokenEnv(s.id) : null })); }

  /**
   * Non-fatally inspect every enabled MCP server for executable existence, symlink/hardlink safety,
   * and optional bearer credential completeness. Never throws on a broken third-party MCP server so
   * callers can isolate faulted entries without blocking the main engine.
   *
   * @param {{ secretLookup?: ((server: object) => unknown) | Map<string, unknown> | Record<string, unknown> | null }} [options]
   * @returns {Promise<{ healthy: object[], faulted: Array<{ id: string, name: string, reason: string, code: string }> }>}
   */
  async inspectExecutables({ secretLookup = null } = {}) {
    const healthy = [];
    const faulted = [];
    const hasSecret = server => {
      if (!secretLookup) return true;
      if (typeof secretLookup === 'function') return Boolean(secretLookup(server));
      if (secretLookup instanceof Map) return Boolean(secretLookup.get(server.id));
      if (typeof secretLookup === 'object') return Boolean(secretLookup[server.id]);
      return true;
    };

    for (const server of this.index.servers.filter(s => s.enabled)) {
      if (server.transport === 'stdio') {
        try {
          await assertNoLinks(server.command);
        } catch (error) {
          faulted.push({
            id: server.id,
            name: server.name,
            reason: error instanceof Error ? error.message : String(error),
            code: 'ERR_SYMLINK_UNSAFE',
          });
          continue;
        }
        let info;
        try {
          info = await fs.lstat(server.command);
        } catch {
          faulted.push({
            id: server.id,
            name: server.name,
            reason: `MCP「${server.name}」可执行程序不存在。`,
            code: 'ERR_EXECUTABLE_MISSING',
          });
          continue;
        }
        if (!info.isFile() || info.nlink > 1) {
          faulted.push({
            id: server.id,
            name: server.name,
            reason: `MCP「${server.name}」程序必须为普通独立文件。`,
            code: 'ERR_EXECUTABLE_INVALID',
          });
          continue;
        }
        healthy.push(structuredClone(server));
        continue;
      }

      if (server.transport === 'http') {
        if (server.auth === 'bearer' && secretLookup && !hasSecret(server)) {
          faulted.push({
            id: server.id,
            name: server.name,
            reason: `MCP「${server.name}」缺少 Bearer 凭据。`,
            code: 'ERR_CREDENTIAL_MISSING',
          });
          continue;
        }
        healthy.push(structuredClone(server));
      }
    }

    return { healthy, faulted };
  }

  async assertExecutables() {
    const { faulted } = await this.inspectExecutables();
    const first = faulted.find(item => item.code !== 'ERR_CREDENTIAL_MISSING');
    if (first) throw new Error(first.reason);
  }
  async assertRevision(revision) {
    await this.init();
    if (revision !== this.index.revision) throw new Error('MCP 配置已变化，请重新载入后再保存。');
  }
  async save({ server, revision }) {
    await this.assertRevision(revision);
    const normalized = validateMcpServer(server);
    const position = this.index.servers.findIndex(s => s.id === normalized.id);
    if (server.id && position < 0) throw new Error('待更新的 MCP 已不存在。');
    if (position < 0 && normalized.enabled) throw new Error('新 MCP 请先停用保存，核对配置后再启用。');
    if (position < 0 && this.index.servers.length >= 32) throw new Error('当前连接最多保存 32 个 MCP。');
    const next = structuredClone(this.index);
    if (position < 0) next.servers.push(normalized); else next.servers[position] = normalized;
    next.revision++;
    await writeJson(this.file, next); this.index = next; return this.view();
  }
  async remove({ id, revision }) {
    await this.assertRevision(revision);
    if (!this.index.servers.some(s => s.id === id)) throw new Error('MCP 已不存在。');
    const next = { ...this.index, revision: this.index.revision + 1, servers: this.index.servers.filter(s => s.id !== id) };
    await writeJson(this.file, next); this.index = next; return this.view();
  }
}
