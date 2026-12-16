import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { assertNoLinks } from '../profile-store.mjs';

const SERVER_KEY = 'thecode-local';
const VALID_SCOPES = new Set(['readonly', 'project', 'full']);

function normalizeScriptPath(p) {
  return String(p ?? '').replace(/\\/g, '/').trim().toLowerCase();
}

async function pathExists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function isPlainDirectory(target) {
  try {
    const st = await fs.lstat(target);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function defaultClientSpecs({ homeDir = os.homedir(), appDataDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), platform = process.platform } = {}) {
  const claudeDir = platform === 'win32'
    ? path.join(appDataDir, 'Claude')
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'Claude')
      : path.join(homeDir, '.config', 'Claude');
  return [
    {
      id: 'antigravity',
      name: 'Antigravity',
      detectDirs: [path.join(homeDir, '.gemini', 'antigravity'), path.join(homeDir, '.gemini', 'config')],
      configCandidates: [
        path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
        path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      ],
      restartHint: '请在 Antigravity 的 MCP 面板刷新或重启服务生效。',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      detectDirs: [path.join(homeDir, '.cursor')],
      configCandidates: [path.join(homeDir, '.cursor', 'mcp.json')],
      restartHint: '请在 Cursor 设置中刷新 MCP 服务或重启 Cursor 生效。',
    },
    {
      id: 'claude_desktop',
      name: 'Claude Desktop',
      detectDirs: [claudeDir],
      configCandidates: [path.join(claudeDir, 'claude_desktop_config.json')],
      restartHint: '请重启 Claude Desktop 使新接入生效。',
    },
  ];
}

async function resolveConfigTarget(spec) {
  for (const candidate of spec.configCandidates) {
    if (await pathExists(candidate)) {
      return { installed: true, configPath: candidate, exists: true };
    }
  }
  for (let i = 0; i < spec.detectDirs.length; i++) {
    if (await isPlainDirectory(spec.detectDirs[i])) {
      return { installed: true, configPath: spec.configCandidates[i] ?? spec.configCandidates[0], exists: false };
    }
  }
  return { installed: false, configPath: spec.configCandidates[0], exists: false };
}

async function atomicWriteFileExclusive(filePath, content, { beforeRename = null } = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await assertNoLinks(dir);
  if (await pathExists(filePath)) {
    await assertNoLinks(filePath);
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(tmp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    if (beforeRename) await beforeRename();
    await fs.rename(tmp, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function atomicWriteJsonWithBackup(filePath, data, { expectedRaw = null } = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await assertNoLinks(dir);
  const verifyUnchanged = async () => {
    const exists = await pathExists(filePath);
    if (expectedRaw === null) {
      if (exists) throw new Error('目标配置文件刚刚被外部创建，已停止覆盖以防丢失配置，请重试。');
      return null;
    }
    if (!exists) throw new Error('目标配置文件已被外部移除，已停止写入。');
    await assertNoLinks(filePath);
    const currentRaw = await fs.readFile(filePath, 'utf8');
    if (currentRaw !== expectedRaw) {
      throw new Error('目标配置文件在写入前已被外部修改，已安全取消覆盖，请刷新后重试。');
    }
    return currentRaw;
  };
  const currentRaw = await verifyUnchanged();
  if (currentRaw !== null) {
    const bakPath = `${filePath}.bak`;
    if (await pathExists(bakPath)) await assertNoLinks(bakPath);
    await atomicWriteFileExclusive(bakPath, currentRaw);
  }
  const text = JSON.stringify(data, null, 2) + '\n';
  await atomicWriteFileExclusive(filePath, text, { beforeRename: verifyUnchanged });
}

export class BridgeClients {
  constructor(bridge, options = {}) {
    this.bridge = bridge;
    this.specs = options.clients ?? defaultClientSpecs(options);
    this.pathQueues = new Map();
  }

  serializePath(configPath, action) {
    const key = path.resolve(configPath).toLowerCase();
    const prev = this.pathQueues.get(key) ?? Promise.resolve();
    const next = prev.then(action, action);
    const tracked = next.catch(() => {}).finally(() => {
      if (this.pathQueues.get(key) === tracked) this.pathQueues.delete(key);
    });
    this.pathQueues.set(key, tracked);
    return next;
  }

  specFor(clientId) {
    const spec = this.specs.find(item => item.id === clientId);
    if (!spec) throw new Error('不支持的目标客户端。');
    return spec;
  }

  async inspectOne(spec) {
    const target = await resolveConfigTarget(spec);
    const expectedUrl = `http://127.0.0.1:${this.bridge.actualPort || this.bridge.config.port || 47891}`;
    const expectedScript = normalizeScriptPath(this.bridge.mcpScriptPath);
    const result = {
      id: spec.id,
      name: spec.name,
      installed: target.installed,
      configPath: target.configPath,
      connected: false,
      needsSync: false,
      configError: null,
      restartHint: spec.restartHint,
    };
    if (!target.exists) return result;
    try {
      await assertNoLinks(target.configPath);
      const raw = await fs.readFile(target.configPath, 'utf8');
      if (!raw.trim()) {
        result.configError = '配置文件为空白内容，已停止自动解析，请手动检查。';
        return result;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        result.configError = '配置文件顶层不是 JSON 对象，请手动检查。';
        return result;
      }
      const entry = parsed.mcpServers?.[SERVER_KEY];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        result.connected = true;
        const entryUrl = String(entry.env?.THECODE_LOCAL_URL ?? '').replace(/\/+$/, '');
        const entryScript = normalizeScriptPath(Array.isArray(entry.args) ? entry.args[0] : '');
        const hasToken = typeof entry.env?.THECODE_LOCAL_TOKEN === 'string' && entry.env.THECODE_LOCAL_TOKEN.trim().length > 0;
        const urlOk = entryUrl === expectedUrl;
        let scriptOk = Boolean(expectedScript) && entryScript === expectedScript;
        if (scriptOk && typeof this.bridge.verifyStableMcpScript === 'function') {
          const check = await this.bridge.verifyStableMcpScript();
          if (!check.ok) {
            scriptOk = false;
            if (check.securityError) result.configError = check.securityError;
          }
        }
        result.needsSync = !(hasToken && urlOk && scriptOk);
      }
    } catch {
      result.configError = '配置文件无法安全解析或存在符号链接，已拒绝自动读写。';
    }
    return result;
  }

  async list() {
    const items = [];
    for (const spec of this.specs) {
      items.push(await this.inspectOne(spec));
    }
    return { clients: items };
  }

  async autoSyncOutdatedClients() {
    const synced = [];
    const expectedUrl = `http://127.0.0.1:${this.bridge.actualPort || this.bridge.config.port || 47891}`;
    const scriptPath = String(this.bridge.mcpScriptPath || '').replace(/\\/g, '/');
    if (!scriptPath) return synced;
    if (typeof this.bridge.verifyStableMcpScript === 'function') {
      const check = await this.bridge.verifyStableMcpScript();
      if (!check.ok) return synced;
    }
    for (const spec of this.specs) {
      const info = await this.inspectOne(spec);
      if (!info.connected || !info.needsSync || info.configError) continue;
      await this.serializePath(info.configPath, async () => {
        const liveTarget = await resolveConfigTarget(spec);
        if (!liveTarget.exists) return;
        await assertNoLinks(liveTarget.configPath);
        const raw = await fs.readFile(liveTarget.configPath, 'utf8');
        if (!raw.trim()) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const entry = parsed.mcpServers?.[SERVER_KEY];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
        const existingToken = typeof entry.env?.THECODE_LOCAL_TOKEN === 'string' ? entry.env.THECODE_LOCAL_TOKEN.trim() : '';
        if (!existingToken) return;
        const existingArgs = Array.isArray(entry.args) ? entry.args.slice(1) : [];
        const nextConfig = {
          ...parsed,
          mcpServers: {
            ...parsed.mcpServers,
            [SERVER_KEY]: {
              ...entry,
              command: entry.command || 'node',
              args: [scriptPath, ...existingArgs],
              env: {
                ...(entry.env ?? {}),
                THECODE_LOCAL_URL: expectedUrl,
                THECODE_LOCAL_TOKEN: entry.env.THECODE_LOCAL_TOKEN,
              },
            },
          },
        };
        await atomicWriteJsonWithBackup(liveTarget.configPath, nextConfig, { expectedRaw: raw });
        synced.push(spec.id);
      }).catch(() => {});
    }
    return synced;
  }

  async connect({ clientId, scope = 'project', dailyLimit = 500 } = {}) {
    const spec = this.specFor(clientId);
    if (!VALID_SCOPES.has(scope)) throw new Error('令牌作用域无效。');
    const limit = Number(dailyLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('每日调用上限须为 1 到 1000 之间的整数。');
    }
    const target = await resolveConfigTarget(spec);
    return this.serializePath(target.configPath, async () => {
      const liveTarget = await resolveConfigTarget(spec);
      if (liveTarget.exists) {
        await assertNoLinks(liveTarget.configPath);
      }
      const parentDir = path.dirname(liveTarget.configPath);
      if (await pathExists(parentDir)) {
        await assertNoLinks(parentDir);
      }

      let parsed = {};
      let expectedRaw = null;
      if (liveTarget.exists) {
        let raw;
        try {
          raw = await fs.readFile(liveTarget.configPath, 'utf8');
        } catch {
          throw new Error('无法读取目标客户端配置文件，已取消一键接入。');
        }
        if (!raw.trim()) {
          throw new Error('目标客户端配置文件为空白内容，已安全停止，请先手工确认或补全为有效 JSON。');
        }
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error('目标客户端配置文件 JSON 格式损坏，已安全停止，请先手工修复。');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('目标客户端配置文件顶层不是 JSON 对象，已安全停止。');
        }
        if (parsed.mcpServers !== undefined && (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))) {
          throw new Error('目标客户端配置文件中 mcpServers 字段格式异常，已安全停止。');
        }
        expectedRaw = raw;
      }

      // Ensure stable versionless MCP bridge script exists before minting tokens or writing client config.
      const ensuredScript = typeof this.bridge.ensureStableMcpScript === 'function'
        ? await this.bridge.ensureStableMcpScript()
        : this.bridge.mcpScriptPath;
      const scriptPath = String(ensuredScript || '').replace(/\\/g, '/');
      if (!scriptPath) throw new Error('缺少本地 MCP 脚本路径，无法自动接入。');

      // Ensure local bridge is enabled and listening.
      if (!this.bridge.config.enabled || !this.bridge.listening) {
        await this.bridge.setEnabled({ enabled: true });
      }
      const baseUrl = `http://127.0.0.1:${this.bridge.actualPort || this.bridge.config.port || 47891}`;

      const previousManagedIds = (this.bridge.config.tokens ?? [])
        .filter(tk => !tk.revokedAt && tk.managedClientId === spec.id)
        .map(tk => tk.id);

      const created = await this.bridge.createToken({
        name: spec.name,
        scope,
        allowAllModels: true,
        allowDynamicEffort: true,
        dailyLimit: limit,
        managedClientId: spec.id,
      });

      const nextConfig = {
        ...parsed,
        mcpServers: {
          ...(parsed.mcpServers ?? {}),
          [SERVER_KEY]: {
            command: 'node',
            args: [scriptPath],
            env: {
              THECODE_LOCAL_URL: baseUrl,
              THECODE_LOCAL_TOKEN: created.rawToken,
            },
          },
        },
      };

      try {
        await atomicWriteJsonWithBackup(liveTarget.configPath, nextConfig, { expectedRaw });
      } catch (error) {
        await this.bridge.revokeToken({ tokenId: created.token.id }).catch(() => {});
        throw new Error(`写入 ${spec.name} 配置失败：${error.message}`);
      }

      for (const oldId of previousManagedIds) {
        if (oldId !== created.token.id) {
          await this.bridge.revokeToken({ tokenId: oldId });
        }
      }

      const updated = await this.inspectOne(spec);
      return {
        ok: true,
        client: updated,
        token: created.token,
        restartHint: spec.restartHint,
      };
    });
  }

  async disconnect({ clientId } = {}) {
    const spec = this.specFor(clientId);
    const target = await resolveConfigTarget(spec);
    return this.serializePath(target.configPath, async () => {
      const liveTarget = await resolveConfigTarget(spec);
      if (liveTarget.exists) {
        await assertNoLinks(liveTarget.configPath);
        const raw = await fs.readFile(liveTarget.configPath, 'utf8');
        if (!raw.trim()) {
          throw new Error('目标客户端配置文件为空白内容，无法自动断开，请手动清理。');
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error('目标客户端配置文件 JSON 格式损坏，无法自动断开，请手动清理。');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('目标客户端配置文件格式异常，无法自动断开。');
        }
        if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && Object.hasOwn(parsed.mcpServers, SERVER_KEY)) {
          const nextServers = { ...parsed.mcpServers };
          delete nextServers[SERVER_KEY];
          await atomicWriteJsonWithBackup(liveTarget.configPath, { ...parsed, mcpServers: nextServers }, { expectedRaw: raw });
        }
      }
      const managedIds = (this.bridge.config.tokens ?? [])
        .filter(tk => !tk.revokedAt && tk.managedClientId === spec.id)
        .map(tk => tk.id);
      for (const id of managedIds) {
        await this.bridge.revokeToken({ tokenId: id });
      }
      return { ok: true, client: await this.inspectOne(spec) };
    });
  }
}
