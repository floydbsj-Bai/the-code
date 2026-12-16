import fs from 'node:fs/promises';
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redact, validateKey } from '../policy.mjs';
import { assertNoLinks, writeJson } from '../profile-store.mjs';
import { SkillPackages } from '../skill-packages.mjs';
import { McpStore } from '../mcp-store.mjs';
import { ensureFoundation } from '../foundation.mjs';
import {
  PLUGIN_ISOLATION_TIERS,
  TRUSTED_PROCESS_NOTICE,
  detectPluginSandbox,
  buildTrustedPluginEnv,
  inspectPluginStaticRisk,
  resolveContainedScriptEntry,
  resolveOsSandboxSpawn,
} from '../plugin-probe.mjs';
import {
  ChildProcessReaper,
  killProcessTreeNative,
  isProcessAlive,
} from '../v3/daemon-lock.mjs';
import { CLIENT_ROOT, isDirectoryPath } from './engine-verifier.mjs';

export const EXTENSION_CREDENTIAL_FILE = 'extension-credentials.json';
const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024;
const MAX_CREDENTIAL_ENTRIES = 2000;
const PLUGIN_CRASH_CIRCUIT_THRESHOLD = 2;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let pluginStoreModule = null;
let pluginProbeModule = null;
let pluginSourcesModule = null;
let pluginManifestModule = null;

const loadPluginStore = () => (pluginStoreModule ??= import('../plugin-store.mjs'));
const loadPluginProbe = () => (pluginProbeModule ??= import('../plugin-probe.mjs'));
const loadPluginSources = () => (pluginSourcesModule ??= import('../plugin-sources.mjs'));
const loadPluginManifest = () => (pluginManifestModule ??= import('../plugin-manifest.mjs'));

function normalizeWorkspaceKey(workspacePath) {
  const resolved = path.resolve(workspacePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function validateScopeAndKey(scope, key) {
  if (typeof scope !== 'string' || scope.length > 200 || /[\x00-\x1f]/.test(scope)) {
    throw new Error('扩展凭据作用域无效。');
  }
  const trimmedScope = scope.trim();
  if (!trimmedScope || FORBIDDEN_KEYS.has(trimmedScope)) {
    throw new Error('扩展凭据作用域无效。');
  }
  if (typeof key !== 'string' || key.length > 200 || /[\x00-\x1f]/.test(key)) {
    throw new Error('扩展凭据键名无效。');
  }
  const trimmedKey = key.trim();
  if (!trimmedKey || FORBIDDEN_KEYS.has(trimmedKey)) {
    throw new Error('扩展凭据键名无效。');
  }
  return { scope: trimmedScope, key: trimmedKey };
}

function isNormalizedPathInside(rootReal, targetReal) {
  const rootCmp = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const targetCmp = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  if (process.platform === 'win32') {
    const rDrive = path.win32.parse(rootCmp).root;
    const tDrive = path.win32.parse(targetCmp).root;
    if (rDrive && tDrive && rDrive !== tDrive) return false;
  }
  const rel = path.relative(rootCmp, targetCmp);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../'));
}

/**
 * Synchronously assert that `targetPath` resolves strictly inside `workspacePath`,
 * with zero symlink/junction traversal in the path chain and normalized Windows drive casing.
 * @param {string} workspacePath
 * @param {string} targetPath
 * @returns {string}
 */
function assertPathStrictlyInWorkspaceSync(workspacePath, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || /[\x00-\x1f]/.test(targetPath)) {
    throw new Error(`内置工具越界拦截：路径「${String(targetPath ?? '')}」无效。`);
  }
  const rootResolved = path.resolve(workspacePath);
  let realRoot;
  try {
    realRoot = realpathSync(rootResolved);
  } catch {
    throw new Error('内置工具越界拦截：当前工作区目录不存在或无法访问。');
  }

  const candidate = path.resolve(realRoot, targetPath);
  if (!isNormalizedPathInside(realRoot, candidate)) {
    throw new Error(`内置工具越界拦截：路径「${targetPath}」不在当前工作区内。`);
  }

  // Walk every component from realRoot down to candidate, rejecting any symlink/junction along the chain.
  const relFromRoot = path.relative(realRoot, candidate);
  const segments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];
  let cursor = realRoot;
  let deepestExisting = realRoot;
  let targetExists = segments.length === 0;

  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        targetExists = false;
        break;
      }
      throw new Error(`内置工具越界拦截：无法校验路径「${targetPath}」。`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`内置工具越界拦截：路径「${targetPath}」包含符号链接，已拒绝访问。`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`内置工具越界拦截：路径「${targetPath}」的父级并非目录。`);
    }
    deepestExisting = cursor;
    if (i === segments.length - 1) targetExists = true;
  }

  let realDeepest;
  try {
    realDeepest = realpathSync(deepestExisting);
  } catch {
    throw new Error(`内置工具越界拦截：无法解析路径「${targetPath}」的真实父目录。`);
  }
  if (!isNormalizedPathInside(realRoot, realDeepest)) {
    throw new Error(`内置工具越界拦截：路径「${targetPath}」解析后越出当前工作区。`);
  }

  if (targetExists) {
    let realTarget;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      throw new Error(`内置工具越界拦截：无法解析目标路径「${targetPath}」。`);
    }
    if (!isNormalizedPathInside(realRoot, realTarget)) {
      throw new Error(`内置工具越界拦截：路径「${targetPath}」解析后越出当前工作区。`);
    }
    return realTarget;
  }

  const remaining = path.relative(deepestExisting, candidate);
  return path.resolve(realDeepest, remaining);
}

async function isExecutableFile(filePath) {
  const isFile = await fs.stat(filePath).then(s => s.isFile(), () => false);
  if (!isFile) return false;
  if (process.platform === 'win32') return true;
  return fs.access(filePath, fsConstants.X_OK).then(() => true, () => false);
}

async function resolveExecutableInPath(commandName, env = process.env) {
  const rawName = String(commandName || '').trim();
  if (!rawName) return null;
  if (path.isAbsolute(rawName)) {
    return (await isExecutableFile(rawName)) ? rawName : null;
  }
  const base = rawName.replace(/\.(?:exe|cmd|bat)$/i, '');
  const candidates = process.platform === 'win32'
    ? [`${base}.exe`, rawName]
    : [rawName];
  const pathEnv = env.PATH ?? env.Path ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const candidate of candidates) {
      if (/\.(?:cmd|bat|ps1)$/i.test(candidate)) continue;
      const full = path.join(dir, candidate);
      if (await isExecutableFile(full)) return full;
    }
  }
  return null;
}

/**
 * OS-encrypted credential vault for plugin & MCP secrets (`<dataRoot>/extension-credentials.json`).
 *
 * Mirrors `RelayCredentials` security guarantees:
 * - Encrypted strictly through Electron `safeStorage` / injected `credentialCodec`.
 * - NEVER falls back to plaintext JSON on disk when `credentialCodec` is unavailable.
 * - Survives app/daemon restarts cleanly when `credentialCodec` is available.
 */
export class ExtensionCredentials {
  /**
   * @param {string} dataRoot
   * @param {{ available: () => boolean, encrypt: (value: string) => Buffer, decrypt: (buf: Buffer) => string } | null} [codec]
   */
  constructor(dataRoot, codec = null) {
    this.dataRoot = path.resolve(dataRoot);
    this.file = path.join(this.dataRoot, EXTENSION_CREDENTIAL_FILE);
    this.codec = codec;
    /** @type {Map<string, Map<string, string>>} scope -> (key -> secret) */
    this.entries = new Map();
    this.writable = false;
    this.initialized = false;
    this.initPromise = null;
    this.issue = null;
    this.queue = Promise.resolve();
  }

  /**
   * Initialize and decrypt persisted plugin/MCP secrets if `credentialCodec` is available.
   * Deduplicates concurrent calls via a shared `initPromise` and only flips `writable = true`
   * after file inspection & decryption succeed.
   * @returns {Promise<this>}
   */
  init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.writable = false;
      try {
        const available = Boolean(this.codec?.available?.());
        if (!available) {
          this.initialized = true;
          return this;
        }
        await assertNoLinks(this.file);
        const stat = await fs.lstat(this.file).catch(err => {
          if (err.code === 'ENOENT') return null;
          throw err;
        });
        if (!stat) {
          this.writable = true;
          this.issue = null;
          this.initialized = true;
          return this;
        }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CREDENTIAL_FILE_BYTES) {
          throw new Error('扩展凭据文件异常。');
        }
        const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
        if (raw?.schema !== 1 || typeof raw?.encrypted !== 'string') {
          throw new Error('扩展凭据文件格式无效。');
        }
        const decrypted = JSON.parse(this.codec.decrypt(Buffer.from(raw.encrypted, 'base64')));
        if (!Array.isArray(decrypted) || decrypted.length > MAX_CREDENTIAL_ENTRIES) {
          throw new Error('扩展凭据条目无效。');
        }
        const loaded = new Map();
        for (const item of decrypted) {
          if (!Array.isArray(item) || item.length !== 3) throw new Error('扩展凭据条目格式错误。');
          const { scope, key } = validateScopeAndKey(item[0], item[1]);
          const value = validateKey(item[2]);
          let bucket = loaded.get(scope);
          if (!bucket) loaded.set(scope, bucket = new Map());
          bucket.set(key, value);
        }
        this.entries = loaded;
        this.writable = true;
        this.issue = null;
      } catch {
        this.writable = false;
        this.issue = '本机已保存的插件凭据暂时无法解密，原文件已保留；仍可临时填写使用。';
        this.initPromise = null;
      }
      this.initialized = true;
      return this;
    })();
    return this.initPromise;
  }

  /**
   * @param {string} scope
   * @param {string} key
   * @returns {string}
   */
  get(scope, key) {
    return this.entries.get(scope)?.get(key) ?? '';
  }

  /**
   * @param {string} scope
   * @param {string} key
   * @returns {boolean}
   */
  has(scope, key) {
    return Boolean(this.entries.get(scope)?.has(key));
  }

  /**
   * Return a plain object of all decrypted key-value secrets for a given scope.
   * @param {string} scope
   * @returns {Record<string, string>}
   */
  entriesForScope(scope) {
    const bucket = this.entries.get(scope);
    if (!bucket) return {};
    return Object.fromEntries(bucket.entries());
  }

  /**
   * Return sorted secret key names stored for a given scope (never exposes values).
   * @param {string} scope
   * @returns {string[]}
   */
  keysForScope(scope) {
    const bucket = this.entries.get(scope);
    return bucket ? [...bucket.keys()].sort() : [];
  }

  /**
   * Return all secret values currently loaded in memory (for log/error redaction).
   * @returns {string[]}
   */
  allValues() {
    const out = [];
    for (const bucket of this.entries.values()) {
      for (const value of bucket.values()) {
        if (value) out.push(value);
      }
    }
    return out;
  }

  view() {
    let count = 0;
    for (const bucket of this.entries.values()) count += bucket.size;
    return { available: this.writable, count, issue: this.issue };
  }

  /**
   * Persist or remove a single encrypted secret under `(scope, key)`.
   * @param {string} scope
   * @param {string} key
   * @param {string} value Empty string removes the entry.
   * @returns {Promise<void>}
   */
  set(scope, key, value) {
    const run = this.queue.then(() => this.#write(scope, key, value));
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Delete a single encrypted secret under `(scope, key)`.
   * @param {string} scope
   * @param {string} key
   * @returns {Promise<void>}
   */
  delete(scope, key) {
    return this.set(scope, key, '');
  }

  /**
   * Delete every secret belonging to `scope`.
   * @param {string} scope
   * @returns {Promise<void>}
   */
  deleteScope(scope) {
    const run = this.queue.then(() => this.#deleteScopeInternal(scope));
    this.queue = run.catch(() => {});
    return run;
  }

  clearMemory() {
    this.entries.clear();
  }

  async #persistMap(nextMap) {
    if (!this.writable) {
      throw new Error('本机加密存储不可用，插件凭据不会以明文落盘。');
    }
    const flat = [];
    for (const [scope, bucket] of nextMap.entries()) {
      for (const [key, value] of bucket.entries()) {
        flat.push([scope, key, value]);
      }
    }
    if (flat.length > MAX_CREDENTIAL_ENTRIES) {
      throw new Error('插件凭据数量超出上限。');
    }
    const encrypted = this.codec.encrypt(JSON.stringify(flat)).toString('base64');
    const payload = { schema: 1, encrypted };
    const serializedBytes = Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    if (serializedBytes > MAX_CREDENTIAL_FILE_BYTES) {
      throw new Error('插件凭据文件体积超出 1 MiB 安全上限。');
    }
    await writeJson(this.file, payload, { backup: false });
    this.entries = nextMap;
  }

  async #write(rawScope, rawKey, rawValue) {
    const { scope, key } = validateScopeAndKey(rawScope, rawKey);
    const next = new Map();
    for (const [s, bucket] of this.entries.entries()) {
      next.set(s, new Map(bucket));
    }
    if (rawValue === '' || rawValue == null) {
      const bucket = next.get(scope);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) next.delete(scope);
      }
    } else {
      const validated = validateKey(rawValue);
      let bucket = next.get(scope);
      if (!bucket) next.set(scope, bucket = new Map());
      bucket.set(key, validated);
    }
    await this.#persistMap(next);
  }

  async #deleteScopeInternal(scope) {
    if (!this.writable || !this.entries.has(scope)) return;
    const next = new Map();
    for (const [s, bucket] of this.entries.entries()) {
      if (s !== scope) next.set(s, new Map(bucket));
    }
    await this.#persistMap(next);
  }
}

/**
 * Honest 3-Tier Plugin Runtime Manager:
 * - Tier 1 (`builtin`): main-process built-in tools enforcing strict workspace boundary.
 * - Tier 2 (`trusted-process`): static risk inspection -> user-confirmed lazy per-workspace child
 *   process with scrubbed minimal env (`PATH`, `SYSTEMROOT`, `TEMP`, explicit allowed env ONLY)
 *   and zero-orphan process-tree teardown via `ChildProcessReaper`.
 * - Tier 3 (`sandboxed`): optional OS sandbox cage (Seatbelt / bwrap / WSL2) when genuinely
 *   available; NEVER falsely claims sandboxed when absent.
 */
export class PluginRuntimeManager {
  /**
   * @param {{
   *   credentials?: ExtensionCredentials | null,
   *   reaper?: ChildProcessReaper | null,
   *   tempBaseDir?: string,
   * }} [options]
   */
  constructor(options = {}) {
    this.credentials = options.credentials ?? null;
    this.reaper = options.reaper ?? new ChildProcessReaper();
    this.tempBaseDir = options.tempBaseDir ?? path.join(tmpdir(), 'thecode-plugin-runtime');
    /** @type {Map<string, object>} pluginId -> registered spec (lazy: never spawned on register) */
    this.registry = new Map();
    /** @type {Map<string, object>} `${normWorkspace}::${pluginId}` -> live runtime handle */
    this.running = new Map();
    /** @type {Map<string, Promise<object>>} `${normWorkspace}::${pluginId}` -> in-flight startup promise */
    this.starting = new Map();
    /** @type {Map<string, number>} `${normWorkspace}::${pluginId}` -> monotonic cancellation generation */
    this.stoppingGeneration = new Map();
    /** @type {Map<string, { pluginId: string, workspacePath: string, error: string, failedAt: string, crashes: number, isolated: boolean }>} `${normWorkspace}::${pluginId}` -> fault isolation state */
    this.faultedPlugins = new Map();
    this.closed = false;
  }

  #recordFault(runKey, { pluginId, workspacePath, error, forceIsolate = false }) {
    const prev = this.faultedPlugins.get(runKey);
    const crashes = (prev?.crashes ?? 0) + 1;
    const isolated = Boolean(forceIsolate || crashes >= PLUGIN_CRASH_CIRCUIT_THRESHOLD);
    const entry = {
      pluginId,
      workspacePath,
      error: typeof error === 'string' && error.trim() ? error.trim() : '插件运行异常。',
      failedAt: new Date().toISOString(),
      crashes,
      isolated,
    };
    this.faultedPlugins.set(runKey, entry);
    return entry;
  }

  /**
   * Clear isolated/fault state for a plugin (in one workspace or across all workspaces).
   * @param {string} pluginId
   * @param {string | null} [workspacePath]
   * @returns {boolean}
   */
  clearFault(pluginId, workspacePath = null) {
    if (typeof pluginId !== 'string' || !pluginId.trim()) return false;
    const targetId = pluginId.trim();
    if (workspacePath && typeof workspacePath === 'string') {
      const runKey = `${normalizeWorkspaceKey(workspacePath)}::${targetId}`;
      return this.faultedPlugins.delete(runKey);
    }
    const suffix = `::${targetId}`;
    let removed = false;
    for (const key of [...this.faultedPlugins.keys()]) {
      if (key.endsWith(suffix)) {
        this.faultedPlugins.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  /**
   * Unregister a plugin (and any derived sub-server specs `${pluginId}:*`) and clear its faults.
   * @param {string} pluginId
   * @returns {void}
   */
  unregisterPlugin(pluginId) {
    if (typeof pluginId !== 'string' || !pluginId.trim()) return;
    const id = pluginId.trim();
    const prefix = `${id}:`;
    for (const key of [...this.registry.keys()]) {
      if (key === id || key.startsWith(prefix)) {
        this.registry.delete(key);
      }
    }
    for (const key of [...this.faultedPlugins.keys()]) {
      if (key.endsWith(`::${id}`) || key.includes(`::${prefix}`)) {
        this.faultedPlugins.delete(key);
      }
    }
  }

  /**
   * Return a JSON-safe snapshot of registered, running, and faulted plugins.
   * @returns {{ registered: object[], running: object[], faulted: object[] }}
   */
  statusSnapshot() {
    const registered = [...this.registry.values()].map(spec => ({
      pluginId: spec.pluginId,
      tier: spec.tier,
      command: spec.command,
      args: [...spec.args],
      secretScope: spec.secretScope,
      allowedEnvKeys: [...spec.allowedEnvKeys],
      mcpServerId: spec.mcpServerId ?? null,
      mcpServerName: spec.mcpServerName ?? null,
    }));
    const running = [...this.running.values()]
      .filter(handle => !handle.stopped && (handle.isolationLevel === 'builtin' || (handle.pid && isProcessAlive(handle.pid))))
      .map(handle => ({
        pluginId: handle.pluginId,
        workspacePath: handle.workspacePath,
        isolationLevel: handle.isolationLevel,
        sandboxAvailable: Boolean(handle.sandboxAvailable),
        sandboxMechanism: handle.sandboxMechanism ?? null,
        pid: handle.pid ?? null,
      }));
    const faulted = [...this.faultedPlugins.values()].map(entry => ({ ...entry }));
    return { registered, running, faulted };
  }

  #generationFor(runKey) {
    return this.stoppingGeneration.get(runKey) ?? 0;
  }

  #bumpGeneration(runKey) {
    const next = this.#generationFor(runKey) + 1;
    this.stoppingGeneration.set(runKey, next);
    return next;
  }

  #isStartCancelled(runKey, startGen) {
    return this.closed || this.#generationFor(runKey) !== startGen;
  }

  async #cleanupCancelledStart({ child = null, isolatedTemp = null } = {}) {
    if (child) {
      try { child.stdin?.end?.(); } catch {}
      const pid = child.pid;
      if (pid && isProcessAlive(pid)) {
        await killProcessTreeNative(pid).catch(() => {});
      }
      if (pid && !isProcessAlive(pid)) {
        this.reaper.untrack(pid);
      }
    }
    if (isolatedTemp) {
      await fs.rm(isolatedTemp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
    }
  }

  /**
   * Return honest isolation capability metadata for this host.
   * @param {{ forceRefresh?: boolean, sandboxInfo?: object | null }} [options]
   */
  getIsolationStatus({ forceRefresh = false, sandboxInfo = null } = {}) {
    const detected = sandboxInfo
      ? {
        sandboxAvailable: Boolean(sandboxInfo.sandboxAvailable),
        mechanism: sandboxInfo.mechanism ?? sandboxInfo.sandboxMechanism ?? null,
        isolationLevel: sandboxInfo.sandboxAvailable ? 'sandboxed' : 'trusted-process',
        notice: sandboxInfo.sandboxAvailable ? null : (sandboxInfo.notice ?? TRUSTED_PROCESS_NOTICE),
      }
      : detectPluginSandbox({ forceRefresh });
    return {
      tiers: PLUGIN_ISOLATION_TIERS,
      isolationLevel: detected.isolationLevel,
      sandboxAvailable: detected.sandboxAvailable,
      sandboxMechanism: detected.mechanism,
      notice: detected.notice,
    };
  }

  /**
   * Lazily register a plugin definition (zero child processes are spawned until `ensureStarted`).
   * @param {{
   *   pluginId: string,
   *   tier?: 'builtin' | 'trusted-process' | 'sandboxed',
   *   command?: string,
   *   args?: string[],
   *   manifest?: object | null,
   *   diagnosis?: object | null,
   *   files?: Map<string, Buffer> | null,
   *   packageJson?: object | null,
   *   allowedEnvKeys?: string[],
   *   secretScope?: string | null,
   *   handler?: Function | null,
   * }} spec
   */
  registerPlugin(spec) {
    if (!spec || typeof spec.pluginId !== 'string' || !spec.pluginId.trim()) {
      throw new Error('插件注册缺少有效的 pluginId。');
    }
    const tier = spec.tier ?? 'trusted-process';
    if (!PLUGIN_ISOLATION_TIERS.includes(tier)) {
      throw new Error(`不支持的插件隔离层级：${tier}`);
    }
    const normalized = {
      pluginId: spec.pluginId.trim(),
      tier,
      command: spec.command ?? '',
      args: Array.isArray(spec.args) ? spec.args.map(String) : [],
      packageRoot: spec.packageRoot ?? null,
      manifest: spec.manifest ?? null,
      diagnosis: spec.diagnosis ?? null,
      files: spec.files ?? null,
      packageJson: spec.packageJson ?? null,
      allowedEnvKeys: Array.isArray(spec.allowedEnvKeys) ? [...spec.allowedEnvKeys] : [],
      secretScope: spec.secretScope ?? `plugin:${spec.pluginId.trim()}`,
      handler: typeof spec.handler === 'function' ? spec.handler : null,
      mcpServerId: typeof spec.mcpServerId === 'string' && spec.mcpServerId ? spec.mcpServerId : null,
      mcpServerName: typeof spec.mcpServerName === 'string' && spec.mcpServerName ? spec.mcpServerName : null,
    };
    this.registry.set(normalized.pluginId, normalized);
    return normalized;
  }

  /**
   * Check whether a plugin process is currently running for a specific workspace.
   * @param {string} pluginId
   * @param {string} workspacePath
   * @returns {boolean}
   */
  isRunning(pluginId, workspacePath) {
    const key = `${normalizeWorkspaceKey(workspacePath)}::${pluginId}`;
    const entry = this.running.get(key);
    if (!entry || entry.stopped) return false;
    if (entry.isolationLevel === 'builtin') return true;
    return Boolean(entry.pid && isProcessAlive(entry.pid));
  }

  /**
   * On-demand lazy startup for a registered plugin, isolated strictly per `(workspacePath, pluginId)`.
   * Deduplicates concurrent starts via `this.starting` and enforces honest tier isolation:
   * - `builtin`: main-process tool with strict realpath + symlink-free workspace boundary.
   * - `trusted-process`: ALWAYS requires `userConfirmed === true` and reports `TRUSTED_PROCESS_NOTICE`
   *   (never silently skips confirmation when OS sandbox is present without actually wrapping the process!).
   * - `sandboxed`: MUST actually wrap the child process in Seatbelt / bwrap / unshare / WSL2-bwrap,
   *   or refuse launch if no OS sandbox can wrap it.
   * @param {{
   *   pluginId: string,
   *   workspacePath: string,
   *   userConfirmed?: boolean,
   *   allowedEnv?: Record<string, string>,
   *   sandboxInfo?: object | null,
   * }} options
   */
  async ensureStarted({
    pluginId,
    workspacePath,
    userConfirmed = false,
    allowedEnv = {},
    sandboxInfo = null,
  }) {
    if (this.closed) {
      throw new Error(`插件运行时已关闭，无法启动插件「${pluginId}」。`);
    }
    if (!workspacePath || !path.isAbsolute(workspacePath)) {
      throw new Error('启动插件必须指定绝对路径的 workspacePath。');
    }
    const spec = this.registry.get(pluginId);
    if (!spec) {
      throw new Error(`插件「${pluginId}」尚未注册。`);
    }

    const resolvedWorkspace = path.resolve(workspacePath);
    const runKey = `${normalizeWorkspaceKey(resolvedWorkspace)}::${pluginId}`;
    const existing = this.running.get(runKey);
    if (existing && !existing.stopped && (existing.isolationLevel === 'builtin' || (existing.pid && isProcessAlive(existing.pid)))) {
      return existing;
    }

    const activeFault = this.faultedPlugins.get(runKey);
    if (activeFault?.isolated) {
      throw Object.assign(
        new Error(`插件「${pluginId}」因故障已被自动隔离（${activeFault.error}），不会影响其他插件或主对话；修复后请先清除故障状态再重试。`),
        { code: 'ERR_PLUGIN_ISOLATED', fault: { ...activeFault } },
      );
    }

    const inFlight = this.starting.get(runKey);
    if (inFlight) {
      return inFlight;
    }

    const startGen = this.#generationFor(runKey);
    const startTask = (async () => {
      const assertNotCancelled = () => {
        if (this.#isStartCancelled(runKey, startGen)) {
          throw new Error(`插件「${pluginId}」的启动已在停止或关闭期间取消。`);
        }
      };

      assertNotCancelled();

      // Tier 1: Main-process built-in tool with strict symlink-free workspace boundary enforcement.
      if (spec.tier === 'builtin') {
        const handle = {
          pluginId,
          workspacePath: resolvedWorkspace,
          isolationLevel: 'builtin',
          sandboxAvailable: true,
          sandboxMechanism: 'builtin-boundary',
          notice: null,
          pid: null,
          child: null,
          stopped: false,
          expectedStop: false,
          assertPathInWorkspace(targetPath) {
            return assertPathStrictlyInWorkspaceSync(resolvedWorkspace, targetPath);
          },
          handler: spec.handler,
          stop: async () => {
            handle.expectedStop = true;
            handle.stopped = true;
            if (this.running.get(runKey) === handle) this.running.delete(runKey);
          },
        };
        assertNotCancelled();
        this.running.set(runKey, handle);
        return handle;
      }

      // Static risk inspection ALWAYS runs BEFORE executing any code!
      const staticRisk = inspectPluginStaticRisk({
        manifest: spec.manifest,
        files: spec.files,
        packageJson: spec.packageJson,
        diagnosis: spec.diagnosis,
      });
      if (!staticRisk.ok) {
        const reason = staticRisk.blockers.join('；') || '插件静态风险检查未通过，已拒绝启动。';
        this.#recordFault(runKey, { pluginId, workspacePath: resolvedWorkspace, error: reason, forceIsolate: true });
        throw new Error(reason);
      }
      if (!spec.command) {
        const reason = `插件「${pluginId}」缺少可执行启动命令。`;
        this.#recordFault(runKey, { pluginId, workspacePath: resolvedWorkspace, error: reason, forceIsolate: true });
        throw new Error(reason);
      }

      const isolation = this.getIsolationStatus({ sandboxInfo });
      let executable = spec.command;
      let executableArgs = spec.args;
      let spawnCwd = resolvedWorkspace;
      let actualIsolationLevel = 'trusted-process';
      let actualSandboxMechanism = null;
      let actualNotice = TRUSTED_PROCESS_NOTICE;

      if (spec.tier === 'sandboxed') {
        const normalizedSandboxInfo = sandboxInfo
          ? {
            sandboxAvailable: Boolean(sandboxInfo.sandboxAvailable),
            mechanism: sandboxInfo.mechanism ?? sandboxInfo.sandboxMechanism ?? null,
          }
          : null;
        const sandboxSpec = await resolveOsSandboxSpawn({
          command: spec.command,
          args: spec.args,
          cwd: resolvedWorkspace,
          packageRoot: spec.packageRoot ?? resolvedWorkspace,
          sandboxInfo: normalizedSandboxInfo,
        });
        if (!sandboxSpec) {
          const reason = `${TRUSTED_PROCESS_NOTICE}；插件「${pluginId}」要求 OS 禁网沙箱（sandboxed），但当前环境无法提供有效沙箱包装，已拒绝启动。`;
          this.#recordFault(runKey, { pluginId, workspacePath: resolvedWorkspace, error: reason, forceIsolate: true });
          throw new Error(reason);
        }
        executable = sandboxSpec.executable;
        executableArgs = sandboxSpec.args;
        spawnCwd = sandboxSpec.cwd;
        actualIsolationLevel = 'sandboxed';
        actualSandboxMechanism = sandboxSpec.mechanism;
        actualNotice = null;
      } else {
        // Tier 2 `trusted-process` runs WITHOUT OS cage wrapping — ALWAYS require explicit user confirmation
        // and ALWAYS surface the honest trusted-process notice, regardless of host sandbox availability!
        if (!userConfirmed) {
          throw new Error(`${TRUSTED_PROCESS_NOTICE}；启用外部插件「${pluginId}」前需要用户明确确认。`);
        }
      }

      assertNotCancelled();

      let isolatedTemp = null;
      let child = null;
      let registered = false;
      try {
        await fs.mkdir(this.tempBaseDir, { recursive: true });
        isolatedTemp = await fs.mkdtemp(path.join(this.tempBaseDir, `ws-`));
        assertNotCancelled();

        // Merge ONLY this plugin's own decrypted secrets + strictly allowlisted `allowedEnvKeys` (fail-closed!).
        const vaultedSecrets = this.credentials && spec.secretScope
          ? this.credentials.entriesForScope(spec.secretScope)
          : {};
        const explicitEnv = { ...vaultedSecrets };
        if (allowedEnv && typeof allowedEnv === 'object' && spec.allowedEnvKeys.length > 0) {
          const allowSet = new Set(spec.allowedEnvKeys);
          for (const [k, v] of Object.entries(allowedEnv)) {
            if (typeof v === 'string' && allowSet.has(k)) {
              explicitEnv[k] = v;
            }
          }
        }

        const childEnv = buildTrustedPluginEnv({
          cwd: resolvedWorkspace,
          tempDir: isolatedTemp,
          parentEnv: process.env,
          allowedEnv: explicitEnv,
        });

        assertNotCancelled();

        try {
          child = spawn(executable, executableArgs, {
            cwd: spawnCwd,
            env: childEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            shell: false,
            detached: process.platform !== 'win32',
          });

          await new Promise((resolve, reject) => {
            const onSpawn = () => {
              child.off('error', onError);
              resolve();
            };
            const onError = err => {
              child.off('spawn', onSpawn);
              reject(err);
            };
            child.once('spawn', onSpawn);
            child.once('error', onError);
          });
        } catch (err) {
          const reason = `启动插件「${pluginId}」失败：${err instanceof Error ? err.message : String(err)}`;
          this.#recordFault(runKey, { pluginId, workspacePath: resolvedWorkspace, error: reason, forceIsolate: true });
          throw new Error(reason);
        }

        child.on('error', () => {
          // Prevent uncaught EventEmitter 'error' after initial spawn.
        });
        child.stdin?.on('error', () => {});
        child.stdout?.on('error', () => {});
        child.stderr?.on('error', () => {});

        this.reaper.track(child, `plugin:${pluginId}`);
        assertNotCancelled();

        const handle = {
          pluginId,
          workspacePath: resolvedWorkspace,
          tempDir: isolatedTemp,
          isolationLevel: actualIsolationLevel,
          sandboxAvailable: actualIsolationLevel === 'sandboxed' ? true : isolation.sandboxAvailable,
          sandboxMechanism: actualSandboxMechanism,
          notice: actualNotice,
          staticRisk,
          pid: child.pid ?? null,
          child,
          stopped: false,
          expectedStop: false,
          stop: async () => this.stopHandle(runKey, handle),
        };

        const handleExit = (code, signal) => {
          try {
            const unexpected = !handle.expectedStop && !this.closed && (code !== 0 || signal !== null);
            handle.stopped = true;
            if (handle.pid) this.reaper.untrack(handle.pid);
            if (this.running.get(runKey) === handle) this.running.delete(runKey);
            if (unexpected) {
              this.#recordFault(runKey, {
                pluginId,
                workspacePath: resolvedWorkspace,
                error: `插件进程异常退出（退出码 ${code ?? '无'}，信号 ${signal ?? '无'}）`,
                forceIsolate: false,
              });
            }
            void fs.rm(isolatedTemp, { recursive: true, force: true }).catch(() => {});
          } catch {
            // Never allow plugin exit handling to throw uncaught errors into the host event loop.
          }
        };

        child.once('exit', handleExit);

        assertNotCancelled();
        if (child.exitCode !== null || child.signalCode !== null) {
          handleExit(child.exitCode, child.signalCode);
        } else {
          this.running.set(runKey, handle);
        }
        registered = true;
        return handle;
      } catch (err) {
        if (!registered) {
          await this.#cleanupCancelledStart({ child, isolatedTemp });
        }
        throw err;
      }
    })();

    this.starting.set(runKey, startTask);
    try {
      return await startTask;
    } finally {
      if (this.starting.get(runKey) === startTask) {
        this.starting.delete(runKey);
      }
    }
  }

  /**
   * Stop a specific handle only if it is still the registered instance at `runKey`.
   * @param {string} runKey
   * @param {object} handle
   */
  async stopHandle(runKey, handle) {
    if (!handle) return;
    handle.expectedStop = true;
    if (this.running.get(runKey) === handle) {
      this.running.delete(runKey);
    }
    handle.stopped = true;

    const child = handle.child;
    const pid = handle.pid;
    try { child?.stdin?.end?.(); } catch {}

    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 250);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (pid && isProcessAlive(pid)) {
      await killProcessTreeNative(pid).catch(() => {});
    }
    if (pid && !isProcessAlive(pid)) {
      this.reaper.untrack(pid);
    }
    if (handle.tempDir) {
      await fs.rm(handle.tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
    }
  }

  async #stopMatchingKeys(predicate) {
    const matchedKeys = new Set();
    for (const key of this.running.keys()) {
      if (predicate(key)) matchedKeys.add(key);
    }
    for (const key of this.starting.keys()) {
      if (predicate(key)) matchedKeys.add(key);
    }
    for (const key of matchedKeys) {
      this.#bumpGeneration(key);
    }
    const inFlightPromises = [];
    for (const [key, promise] of this.starting.entries()) {
      if (predicate(key)) inFlightPromises.push(promise);
    }
    if (inFlightPromises.length > 0) {
      await Promise.allSettled(inFlightPromises);
    }
    const targets = [...this.running.entries()]
      .filter(([key]) => predicate(key) || matchedKeys.has(key))
      .map(([runKey, handle]) => this.stopHandle(runKey, handle));
    await Promise.all(targets);
  }

  /**
   * Stop a single plugin instance cleanly (kills entire process tree — 0 orphan node processes).
   * Cancels any matching in-flight startup and sweeps its handle before returning.
   * @param {{ pluginId: string, workspacePath: string }} options
   */
  async stopPlugin({ pluginId, workspacePath }) {
    const runKey = `${normalizeWorkspaceKey(workspacePath)}::${pluginId}`;
    this.#bumpGeneration(runKey);
    await this.#stopMatchingKeys(key => key === runKey);
  }

  /**
   * Stop all running or starting instances of `pluginId` (and derived `${pluginId}:*` servers) across every workspace.
   * @param {string} pluginId
   */
  async stopPluginEverywhere(pluginId) {
    const exactSuffix = `::${pluginId}`;
    const subPrefix = `::${pluginId}:`;
    await this.#stopMatchingKeys(key => key.endsWith(exactSuffix) || key.includes(subPrefix));
  }

  /**
   * Stop all running or starting plugin instances bound to a specific workspace.
   * @param {string} workspacePath
   */
  async stopWorkspace(workspacePath) {
    const prefix = `${normalizeWorkspaceKey(workspacePath)}::`;
    await this.#stopMatchingKeys(key => key.startsWith(prefix));
  }

  /**
   * Stop and reap ALL managed plugin process trees (including in-flight startups, 0 orphan processes).
   */
  async closeAll() {
    this.closed = true;
    await this.#stopMatchingKeys(() => true);
    await this.reaper.reapAll({ graceMs: 300 }).catch(() => {});
    this.running.clear();
  }
}

export class ExtensionService {
  /**
   * @param {any} host
   * @param {{
   *   sandboxInfoOverride?: { sandboxAvailable: boolean, mechanism?: string | null, notice?: string | null } | null,
   *   extensionsRoot?: string | null,
   * }} [options]
   */
  constructor(host, { sandboxInfoOverride = null, extensionsRoot = null } = {}) {
    this.host = host;
    this.pluginCenterProfileId = null;
    this.extensionCredentials = null;
    this.sandboxInfoOverride = sandboxInfoOverride;
    this.extensionsRoot = typeof extensionsRoot === 'string' && extensionsRoot.trim()
      ? path.resolve(extensionsRoot)
      : null;
    /** @type {Array<{ kind: string, id: string, name: string, reason: string, code: string }>} */
    this.faultedExtensions = [];
    this.runtimeManager = new PluginRuntimeManager();
  }

  async #pathExists(targetPath) {
    if (!targetPath) return false;
    try {
      await fs.lstat(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  #legacyProfileRoot() {
    const record = this.host?.store?.selected;
    return record ? this.host.store.profileRoot(record.id) : null;
  }

  #credentialOwnerId() {
    const selectedId = this.host?.store?.selected?.id;
    if (selectedId) return selectedId;
    if (this.extensionsRoot) return 'shared';
    return null;
  }

  async #resolveReadRoot(primaryRoot, legacyRoot, relativeMarker) {
    if (!this.extensionsRoot || !legacyRoot || legacyRoot === primaryRoot) {
      return { root: primaryRoot, fromLegacy: false };
    }
    const primaryMarker = path.join(primaryRoot, relativeMarker);
    if (await this.#pathExists(primaryMarker)) {
      return { root: primaryRoot, fromLegacy: false };
    }
    const legacyMarker = path.join(legacyRoot, relativeMarker);
    if (await this.#pathExists(legacyMarker)) {
      return { root: legacyRoot, fromLegacy: true };
    }
    return { root: primaryRoot, fromLegacy: false };
  }

  async ensureCredentials() {
    const host = this.host;
    const root = host?.store?.root ?? this.extensionsRoot;
    const codec = host?.credentials?.codec ?? null;
    if (!root) return null;
    if (!this.extensionCredentials || this.extensionCredentials.dataRoot !== path.resolve(root)) {
      this.extensionCredentials = new ExtensionCredentials(root, codec);
      this.runtimeManager.credentials = this.extensionCredentials;
    }
    await this.extensionCredentials.init();
    return this.extensionCredentials;
  }

  #mcpCredentialScope(profileId) {
    return `mcp:${profileId}`;
  }

  #pluginCredentialScope(profileId, pluginId) {
    return `plugin:${profileId}:${pluginId}`;
  }

  async ensurePluginCenter({ forWrite = false } = {}) {
    const host = this.host;
    const record = host.store?.selected ?? null;
    const primaryRoot = this.extensionsRoot ?? (record ? host.store.profileRoot(record.id) : null);
    if (!primaryRoot) throw new Error('插件中心尚未装配。');
    const cacheKey = this.extensionsRoot
      ? `${forWrite ? 'write' : 'read'}:${this.extensionsRoot}:${record?.id ?? 'shared'}`
      : record.id;
    if (host.pluginCenter && (this.pluginCenterProfileId === null || this.pluginCenterProfileId === cacheKey)) {
      return host.pluginCenter;
    }
    const legacyRoot = this.#legacyProfileRoot();
    const { root } = forWrite
      ? { root: primaryRoot }
      : await this.#resolveReadRoot(primaryRoot, legacyRoot, path.join('plugin-center', 'store.json'));
    try {
      const { PluginStore } = await loadPluginStore();
      host.pluginCenter = await new PluginStore(root).load();
      this.pluginCenterProfileId = cacheKey;
    } catch {
      host.pluginCenter = null;
      this.pluginCenterProfileId = null;
      throw new Error('插件中心尚未装配。');
    }
    return host.pluginCenter;
  }

  /**
   * Lazily register installed plugins into `this.runtimeManager` (0 child processes spawned on cold boot).
   * Isolates any single corrupted plugin manifest so healthy plugins remain registered.
   * @param {{ primaryRoot: string, legacyRoot: string | null, scopeOwner: string }} options
   */
  async #registerLazyPlugins({ primaryRoot, legacyRoot, scopeOwner }) {
    const host = this.host;
    const registeredIds = new Set();
    const recordTierByPlugin = new Map();
    let pluginCenter = null;

    const { root: pluginRoot } = await this.#resolveReadRoot(
      primaryRoot,
      legacyRoot,
      path.join('plugin-center', 'store.json'),
    );

    if (await this.#pathExists(path.join(pluginRoot, 'plugin-center', 'store.json'))) {
      try {
        const { PluginStore } = await loadPluginStore();
        pluginCenter = await new PluginStore(pluginRoot).load();
        for (const rec of pluginCenter.view().records) {
          recordTierByPlugin.set(rec.id, rec.isolationTier === 'sandboxed' ? 'sandboxed' : 'trusted-process');
        }
      } catch (error) {
        this.faultedExtensions.push({
          kind: 'plugin',
          id: 'plugin-center',
          name: '插件中心',
          reason: error instanceof Error ? error.message : String(error),
          code: 'ERR_PLUGIN_STORE_LOAD_FAILED',
        });
      }
    }

    const stdioServers = (host.mcp?.index?.servers ?? []).filter(s => s.transport === 'stdio');
    for (const server of stdioServers) {
      if (!server.pluginId) continue;
      try {
        const regId = registeredIds.has(server.pluginId)
          ? `${server.pluginId}:${server.name}`
          : server.pluginId;
        this.runtimeManager.registerPlugin({
          pluginId: regId,
          tier: recordTierByPlugin.get(server.pluginId) ?? 'trusted-process',
          command: server.command,
          args: server.args,
          secretScope: this.#pluginCredentialScope(scopeOwner, server.pluginId),
          mcpServerId: server.id,
          mcpServerName: server.name,
        });
        registeredIds.add(regId);
      } catch (error) {
        this.faultedExtensions.push({
          kind: 'plugin',
          id: server.pluginId,
          name: server.name,
          reason: error instanceof Error ? error.message : String(error),
          code: 'ERR_PLUGIN_REGISTER_FAILED',
        });
      }
    }

    if (pluginCenter) {
      const installedRecords = pluginCenter.view().records.filter(rec => rec.state === 'installed');
      for (const rec of installedRecords) {
        if (registeredIds.has(rec.id)) continue;
        try {
          const manifest = await pluginCenter.getManifest(rec.id);
          const declaredStdio = (manifest?.declaredCapabilities?.mcpServers ?? [])
            .filter(s => s.transport === 'stdio');
          for (const declared of declaredStdio) {
            const matched = stdioServers.find(
              s => s.pluginId === rec.id || s.name === declared.name,
            );
            if (!matched) continue;
            const regId = registeredIds.has(rec.id)
              ? `${rec.id}:${declared.name}`
              : rec.id;
            this.runtimeManager.registerPlugin({
              pluginId: regId,
              tier: rec.isolationTier === 'sandboxed' ? 'sandboxed' : 'trusted-process',
              command: matched.command,
              args: matched.args,
              packageRoot: pluginCenter.sealedDir(rec),
              manifest,
              allowedEnvKeys: [...(declared.envKeys ?? []), ...(declared.credentialKeys ?? [])],
              secretScope: this.#pluginCredentialScope(scopeOwner, rec.id),
              mcpServerId: matched.id,
              mcpServerName: matched.name,
            });
            registeredIds.add(regId);
          }
        } catch (error) {
          this.faultedExtensions.push({
            kind: 'plugin',
            id: rec.id,
            name: rec.name ?? rec.id,
            reason: error instanceof Error ? error.message : String(error),
            code: 'ERR_PLUGIN_MANIFEST_FAILED',
          });
        }
      }
    }
  }

  async loadExtensions() {
    const host = this.host;
    const record = host.store?.selected ?? null;
    host.extensions = null;
    host.mcp = null;
    host.pluginCenter = null;
    this.pluginCenterProfileId = null;
    this.faultedExtensions = [];
    host.extensionsObserved = { skills: [], mcp: [], checkedAt: null, error: null };
    const creds = await this.ensureCredentials();

    if (!this.extensionsRoot && !record) return;

    const legacyRoot = this.#legacyProfileRoot();
    const primaryRoot = this.extensionsRoot ?? legacyRoot;
    const scopeOwner = this.#credentialOwnerId() ?? 'shared';

    if (this.extensionsRoot) {
      await fs.mkdir(this.extensionsRoot, { recursive: true }).catch(() => {});
    }

    let skillsOk = false;
    let effectiveSkillsRoot = primaryRoot;
    try {
      const { root: skillsRoot } = await this.#resolveReadRoot(
        primaryRoot,
        legacyRoot,
        path.join('skill-packages', 'index.json'),
      );
      effectiveSkillsRoot = skillsRoot;
      host.extensions = await new SkillPackages(skillsRoot).init();
      skillsOk = true;
      for (const pkg of host.extensions.view().packages) {
        try {
          if (pkg.snapshotPath && !(await this.#pathExists(pkg.snapshotPath))) {
            this.faultedExtensions.push({
              kind: 'skill',
              id: pkg.id,
              name: pkg.name ?? pkg.id,
              reason: `技能「${pkg.name ?? pkg.id}」快照目录缺失。`,
              code: 'ERR_SKILL_SNAPSHOT_MISSING',
            });
          }
        } catch (error) {
          this.faultedExtensions.push({
            kind: 'skill',
            id: pkg?.id ?? 'unknown-skill',
            name: pkg?.name ?? '未知技能',
            reason: error instanceof Error ? error.message : String(error),
            code: 'ERR_SKILL_INSPECT_FAILED',
          });
        }
      }
    } catch (error) {
      this.faultedExtensions.push({
        kind: 'skills',
        id: 'skill-packages',
        name: '技能包存储',
        reason: error instanceof Error ? error.message : String(error),
        code: 'ERR_SKILLS_LOAD_FAILED',
      });
      host.extensions = new SkillPackages(primaryRoot);
    }

    let mcpOk = false;
    let effectiveMcpRoot = primaryRoot;
    try {
      const { root: mcpRoot } = await this.#resolveReadRoot(primaryRoot, legacyRoot, 'bai-mcp.json');
      effectiveMcpRoot = mcpRoot;
      host.mcp = await new McpStore(mcpRoot).init();
      mcpOk = true;
    } catch (error) {
      this.faultedExtensions.push({
        kind: 'mcp',
        id: 'mcp-store',
        name: 'MCP 配置存储',
        reason: error instanceof Error ? error.message : String(error),
        code: 'ERR_MCP_LOAD_FAILED',
      });
      host.mcp = new McpStore(primaryRoot);
    }

    // Hydrate persisted encrypted MCP bearer tokens for this profile/scope (survives restart!).
    if (creds?.writable && host.mcp && host.mcpTokens) {
      const saved = creds.entriesForScope(this.#mcpCredentialScope(scopeOwner));
      for (const server of host.mcp.index.servers) {
        if (server.transport === 'http' && server.auth === 'bearer' && saved[server.id]) {
          host.mcpTokens.set(server.id, saved[server.id]);
        }
      }
    }

    const foundationProfileRoot = effectiveMcpRoot || effectiveSkillsRoot || primaryRoot;
    if (skillsOk && mcpOk && record && !host.transportFactory && isDirectoryPath(record.settings.workspacePath)) {
      // Q5 连带：已选项目目录已失效时跳过基础能力装配——builtinBrowserConfig
      // 需要真实存在的工作目录，硬跑会以裸 ENOENT 打死整个启动。重新指向后
      // loadExtensions 会被再次调用，届时目录存在、装配自然补上。
      let profileManagedOk = false;
      try {
        await host.store.assertProfile(record);
        profileManagedOk = true;
      } catch (error) {
        if (!this.extensionsRoot) throw error;
        // V3 共享 extensionsRoot 模式下，2.20 原位只读迁移目录可能缺少完整 config.toml 或旧标记：
        // 不因旧 profile 校验失败打断启动，也不改写旧 profile 目录，仅跳过对旧 config.toml 的同步。
      }
      if (profileManagedOk || this.extensionsRoot) {
        const revision = host.mcp.index.revision;
        try {
          await ensureFoundation({
            clientRoot: CLIENT_ROOT,
            profileRoot: foundationProfileRoot,
            workspaceRoot: record.settings.workspacePath,
            skills: host.extensions,
            mcp: host.mcp,
          });
        } finally {
          if (profileManagedOk && host.mcp.index.revision !== revision) {
            await host.store.writeManagedConfig(record);
          }
        }
      }
    }

    // Non-fatally inspect enabled MCP executables so broken third-party MCP entries are isolated.
    if (host.mcp) {
      try {
        const inspection = await host.mcp.inspectExecutables({ secretLookup: host.mcpTokens });
        for (const item of inspection.faulted) {
          this.faultedExtensions.push({
            kind: 'mcp',
            id: item.id,
            name: item.name,
            reason: item.reason,
            code: item.code,
          });
        }
      } catch (error) {
        this.faultedExtensions.push({
          kind: 'mcp',
          id: 'mcp-inspect',
          name: 'MCP 检查',
          reason: error instanceof Error ? error.message : String(error),
          code: 'ERR_MCP_INSPECT_FAILED',
        });
      }
    }

    // Pure lazy registration into PluginRuntimeManager (0 child processes spawned on cold start).
    await this.#registerLazyPlugins({ primaryRoot, legacyRoot, scopeOwner });
  }

  #requireExtensions(options = {}) {
    if (typeof this.host?.requireExtensions === 'function') {
      this.host.requireExtensions(options);
    } else {
      this.requireExtensions(options);
    }
  }

  requireExtensions({ mutate = false } = {}) {
    const host = this.host;
    if ((!this.extensionsRoot && !host?.store?.selected) || !host?.extensions || !host?.mcp) {
      throw new Error('请先保存并选择一个连接，再管理其私有扩展。');
    }
    if (mutate && (host.rpc || (host.phase && host.phase !== 'disconnected') || host.activeTurn)) {
      throw new Error('修改扩展前请先停止任务并断开引擎。');
    }
  }

  async extensionPreview(params) {
    this.#requireExtensions();
    return { ...await this.host.extensions.preview(params), revision: this.host.extensions.view().revision };
  }

  async mutateExtensions(method, params) {
    const host = this.host;
    this.#requireExtensions({ mutate: true });
    host.assertNoSavedKey?.(params);
    if (host.store?.selected) {
      await host.store.assertProfile(host.store.selected);
    }
    await host.extensions[method === 'extensionImport' ? 'import' : method === 'extensionSetEnabled' ? 'setEnabled' : 'remove'](params);
    host.extensionsObserved = { skills: [], mcp: [], checkedAt: null, error: null };
    host.clearIssue?.();
    host.publish?.();
    return typeof host.state === 'function' ? host.state() : { extensions: host.extensions.view() };
  }

  async mutateMcp(method, params) {
    const host = this.host;
    this.#requireExtensions({ mutate: true });
    host.assertNoSavedKey?.(params);
    if (host.store?.selected) {
      await host.store.assertProfile(host.store.selected);
    }
    const previous = host.mcp.index.servers.find(s => s.id === (params.id ?? params.server?.id));
    await host.mcp[method === 'mcpSave' ? 'save' : 'remove'](params);
    const current = host.mcp.index.servers.find(s => s.id === previous?.id);
    if (previous && (!current || previous.url !== current.url || previous.auth !== current.auth || previous.transport !== current.transport)) {
      host.mcpTokens?.delete(previous.id);
      const creds = await this.ensureCredentials();
      const scopeOwner = this.#credentialOwnerId();
      if (creds?.writable && scopeOwner) {
        await creds.delete(this.#mcpCredentialScope(scopeOwner), previous.id).catch(() => {});
      }
    }
    if (host.store?.selected) {
      await host.store.writeManagedConfig(host.store.selected);
    }
    host.extensionsObserved = { skills: [], mcp: [], checkedAt: null, error: null };
    host.clearIssue?.();
    host.publish?.();
    return typeof host.state === 'function' ? host.state() : { mcp: host.mcp.view(host.mcpTokens) };
  }

  async setMcpToken({ id, token, ...extra }) {
    const host = this.host;
    this.#requireExtensions({ mutate: true });
    if (Object.keys(extra).length) throw new Error('MCP 凭据操作无效。');
    const server = host.mcp.index.servers.find(s => s.id === id);
    if (!server || server.auth !== 'bearer' || server.transport !== 'http') throw new Error('此 MCP 不使用内存 Bearer Token。');
    const creds = await this.ensureCredentials();
    const scope = this.#mcpCredentialScope(this.#credentialOwnerId() ?? 'shared');

    if (token === '') {
      host.mcpTokens?.delete(id);
      if (creds?.writable) {
        await creds.delete(scope, id);
      }
    } else {
      const validated = validateKey(token);
      if (validated === host.apiKey) throw new Error('请使用 MCP 自己的凭据，不要复用中转推理密钥。');
      host.mcpTokens?.set(id, validated);
      if (creds?.writable) {
        await creds.set(scope, id, validated);
      }
    }
    host.clearIssue?.();
    host.publish?.();
    return typeof host.state === 'function' ? host.state() : { mcp: host.mcp.view(host.mcpTokens) };
  }

  /**
   * Persist or clear an encrypted plugin secret in the OS credential vault.
   * @param {{ pluginId: string, key: string, value: string }} params
   */
  async setPluginSecret({ pluginId, key, value }) {
    const host = this.host;
    this.#requireExtensions();
    const creds = await this.ensureCredentials();
    if (!creds?.writable) {
      throw new Error('本机系统凭据保险箱不可用，拒绝以明文方式保存插件密钥。');
    }
    if (typeof value === 'string' && value && value === host.apiKey) {
      throw new Error('请使用插件自己的凭据，不要复用模型推理密钥。');
    }
    const scope = this.#pluginCredentialScope(this.#credentialOwnerId() ?? 'shared', pluginId);
    await creds.set(scope, key, value ?? '');
    return {
      pluginId,
      keys: creds.keysForScope(scope),
      vault: creds.view(),
    };
  }

  /**
   * Read a decrypted plugin secret for runtime injection (never returned to untrusted logs/UI).
   * @param {{ pluginId: string, key: string }} params
   * @returns {Promise<string>}
   */
  async getPluginSecret({ pluginId, key }) {
    this.#requireExtensions();
    const creds = await this.ensureCredentials();
    if (!creds) return '';
    return creds.get(this.#pluginCredentialScope(this.#credentialOwnerId() ?? 'shared', pluginId), key);
  }

  /**
   * Remove an encrypted plugin secret from the OS credential vault.
   * @param {{ pluginId: string, key: string }} params
   */
  async deletePluginSecret({ pluginId, key }) {
    return this.setPluginSecret({ pluginId, key, value: '' });
  }

  /**
   * List stored secret key names for a plugin (values are never exposed).
   * Accepts either a plain `pluginId` string or `{ pluginId }`.
   * @param {string | { pluginId: string }} pluginIdOrParams
   * @returns {Promise<string[]>}
   */
  async listPluginSecretKeys(pluginIdOrParams) {
    this.#requireExtensions();
    const pluginId = typeof pluginIdOrParams === 'string'
      ? pluginIdOrParams
      : pluginIdOrParams?.pluginId;
    if (typeof pluginId !== 'string' || !pluginId.trim()) {
      throw new Error('插件标识无效。');
    }
    const creds = await this.ensureCredentials();
    if (!creds) return [];
    return creds.keysForScope(this.#pluginCredentialScope(this.#credentialOwnerId() ?? 'shared', pluginId.trim()));
  }

  /**
   * Return honest 3-tier isolation capability metadata for the current host.
   * @param {{ forceRefresh?: boolean }} [options]
   */
  pluginIsolationStatus(options = {}) {
    return this.runtimeManager.getIsolationStatus({
      forceRefresh: Boolean(options?.forceRefresh),
      sandboxInfo: this.sandboxInfoOverride ?? null,
    });
  }

  /**
   * Return a JSON-safe snapshot of registered, running, and faulted plugin runtimes,
   * host isolation capability metadata, and non-fatal extension startup faults.
   * @param {{ forceRefresh?: boolean }} [options]
   */
  pluginRuntimeStatus(options = {}) {
    const snapshot = this.runtimeManager.statusSnapshot();
    return {
      isolation: this.pluginIsolationStatus(options),
      registered: snapshot.registered,
      running: snapshot.running,
      faulted: snapshot.faulted,
      faultedExtensions: this.faultedExtensions.map(item => ({ ...item })),
      active: snapshot.running.length,
    };
  }

  /**
   * Lazily start a registered plugin runtime on demand for a workspace.
   * Never trusts external IPC params to spoof host OS sandbox availability.
   * @param {{
   *   pluginId: string,
   *   workspacePath?: string,
   *   userConfirmed?: boolean,
   *   allowedEnv?: Record<string, string>,
   *   resetFault?: boolean,
   * }} [params]
   */
  async startPluginRuntime({
    pluginId,
    workspacePath = '',
    userConfirmed = false,
    allowedEnv = {},
    resetFault = false,
  } = {}) {
    const host = this.host;
    this.#requireExtensions();
    await this.ensureCredentials();
    const resolvedWorkspace = (typeof workspacePath === 'string' && workspacePath.trim())
      ? path.resolve(workspacePath)
      : (host.store?.selected?.settings?.workspacePath
        ? path.resolve(host.store.selected.settings.workspacePath)
        : '');
    if (!resolvedWorkspace || !path.isAbsolute(resolvedWorkspace)) {
      throw new Error('启动插件运行时必须指定有效的工作区绝对路径。');
    }
    if (resetFault) {
      this.runtimeManager.clearFault(pluginId, resolvedWorkspace);
    }
    const handle = await this.runtimeManager.ensureStarted({
      pluginId,
      workspacePath: resolvedWorkspace,
      userConfirmed: Boolean(userConfirmed),
      allowedEnv,
      sandboxInfo: this.sandboxInfoOverride ?? null,
    });
    return {
      pluginId: handle.pluginId,
      workspacePath: handle.workspacePath,
      isolationLevel: handle.isolationLevel,
      sandboxAvailable: Boolean(handle.sandboxAvailable),
      sandboxMechanism: handle.sandboxMechanism ?? null,
      notice: handle.notice ?? null,
      pid: handle.pid ?? null,
      status: this.pluginRuntimeStatus(),
    };
  }

  /**
   * Stop a running plugin runtime instance (for one workspace, across all workspaces, or a whole workspace).
   * @param {{
   *   pluginId?: string,
   *   workspacePath?: string,
   *   clearFault?: boolean,
   * }} [params]
   */
  async stopPluginRuntime({
    pluginId = '',
    workspacePath = '',
    clearFault = false,
  } = {}) {
    const targetId = typeof pluginId === 'string' ? pluginId.trim() : '';
    const targetWs = typeof workspacePath === 'string' && workspacePath.trim()
      ? path.resolve(workspacePath)
      : '';

    if (targetId && targetWs) {
      await this.runtimeManager.stopPlugin({ pluginId: targetId, workspacePath: targetWs });
      if (clearFault) this.runtimeManager.clearFault(targetId, targetWs);
    } else if (targetId) {
      await this.runtimeManager.stopPluginEverywhere(targetId);
      if (clearFault) this.runtimeManager.clearFault(targetId);
    } else if (targetWs) {
      await this.runtimeManager.stopWorkspace(targetWs);
    } else {
      throw new Error('停止插件运行时请至少指定 pluginId 或 workspacePath。');
    }
    return this.pluginRuntimeStatus();
  }

  async extensionSkillBody(params) {
    this.#requireExtensions();
    if (params.id) return await this.host.extensions.skillBodyFromSnapshot(params);
    return await this.host.extensions.skillBodyFromSource(params);
  }

  async pluginCatalog() {
    this.#requireExtensions();
    const pluginCenter = await this.ensurePluginCenter();
    const { PLUGIN_SOURCES } = await loadPluginSources();
    const view = pluginCenter.view();
    return {
      revision: view.revision,
      records: view.records,
      sources: PLUGIN_SOURCES,
      isolation: this.pluginIsolationStatus(),
    };
  }

  async pluginSourcesList() {
    const { PLUGIN_SOURCES, listRegistryServers, searchGithubTopic } = await loadPluginSources();
    const entries = [];
    const errors = [];
    const registryEntries = [];
    const githubEntries = [];

    try {
      registryEntries.push(...await listRegistryServers({ limit: 20 }));
    } catch (error) {
      errors.push(error.message);
    }

    try {
      githubEntries.push(...await searchGithubTopic('claude-skills', { limit: 10 }));
    } catch (error) {
      errors.push(error.message);
    }

    try {
      githubEntries.push(...await searchGithubTopic('mcp-server', { limit: 10 }));
    } catch (error) {
      errors.push(error.message);
    }

    entries.push(...PLUGIN_SOURCES, ...registryEntries, ...githubEntries);
    return { entries, errors };
  }

  async pluginProbeRun(method, params) {
    const host = this.host;
    this.#requireExtensions({ mutate: true });
    host.assertNoSavedKey?.(params);
    const pluginCenter = await this.ensurePluginCenter({ forWrite: true });
    const { runPluginPipeline, prepareRemotePipeline } = await loadPluginProbe();

    const root = this.extensionsRoot ?? host.store.profileRoot(host.store.selected.id);
    const sandboxBase = path.join(tmpdir(), 'thecode-plugin-sandbox');
    const watchPaths = [
      path.join(root, 'skill-packages', 'index.json'),
      path.join(root, 'bai-mcp.json'),
    ];
    // Never trust external IPC params to spoof host sandbox availability!
    const probeIsolationOptions = {
      userConfirmed: Boolean(params?.userConfirmed),
      allowTrustedProcess: Boolean(params?.allowTrustedProcess),
      isolationMode: params?.isolationMode,
      sandboxInfo: this.sandboxInfoOverride ?? null,
    };

    let result;
    let sourceDir;
    let cleanup;

    if (method === 'pluginProbe') {
      result = await runPluginPipeline({
        sourcePath: params.sourcePath,
        sandboxBase,
        watchPaths,
        ...probeIsolationOptions,
      });
      sourceDir = result.sourceRoot;
      cleanup = null;
    } else if (method === 'pluginProbeRemote') {
      result = await prepareRemotePipeline(params.entry, {
        sandboxBase,
        watchPaths,
        ...probeIsolationOptions,
      });
      sourceDir = result.sourceDir;
      cleanup = result.cleanup;
    }

    try {
      await pluginCenter.addFromReport({
        manifest: result.manifest,
        report: result.report,
        sourceDir,
      });
    } finally {
      if (cleanup) {
        await cleanup().catch(() => {});
      }
    }

    return {
      manifest: result.manifest,
      report: result.report,
      isolation: {
        isolationLevel: result.report.isolationLevel ?? 'trusted-process',
        sandboxAvailable: Boolean(result.report.sandboxAvailable),
        sandboxMechanism: result.report.sandboxMechanism ?? null,
        notice: result.report.notice ?? null,
      },
      catalog: await this.pluginCatalog(),
    };
  }

  async pluginMutate(method, params) {
    const host = this.host;
    this.#requireExtensions({ mutate: true });
    host.assertNoSavedKey?.(params);
    const pluginCenter = await this.ensurePluginCenter({ forWrite: true });

    if (method === 'pluginRemove') {
      const catalogRevision = pluginCenter.view().revision;
      await this.runtimeManager.stopPluginEverywhere(params.id).catch(() => {});
      this.runtimeManager.unregisterPlugin(params.id);
      await pluginCenter.remove({ id: params.id, revision: catalogRevision });
      const creds = await this.ensureCredentials();
      const scopeOwner = this.#credentialOwnerId();
      if (creds?.writable && scopeOwner) {
        await creds.deleteScope(this.#pluginCredentialScope(scopeOwner, params.id)).catch(() => {});
      }
      host.publish?.();
      return { catalog: await this.pluginCatalog() };
    }

    const record = pluginCenter.view().records.find(r => r.id === params.id);
    if (!record) {
      throw new Error('插件记录不存在。');
    }
    if (!['probed-ok', 'probed-diff'].includes(record.state)) {
      throw new Error('该记录当前状态不允许安装（诊断未过、高风险扣押或已安装的记录不能从这里安装）。');
    }

    const manifest = await pluginCenter.getManifest(params.id);
    const report = await pluginCenter.getReport(record.reportId);
    if (manifest.digest !== record.manifestDigest || report.manifestDigest !== manifest.digest) {
      throw new Error('试装报告与插件清单不一致，请重新试装。');
    }

    const { evaluatePluginInstallPolicy } = await loadPluginStore();
    const policy = evaluatePluginInstallPolicy(manifest, report);
    if (policy.hardBlockReason) {
      throw new Error(policy.hardBlockReason);
    }

    let installedIsolation = {
      isolationLevel: report.networkEnforced === true ? 'sandboxed' : 'trusted-process',
      sandboxAvailable: Boolean(report.sandboxAvailable),
      notice: report.networkEnforced === true ? null : TRUSTED_PROCESS_NOTICE,
    };

    if (policy.isolationTier === 'sandboxed') {
      installedIsolation = {
        isolationLevel: 'sandboxed',
        sandboxAvailable: true,
        notice: null,
      };
    } else if (policy.requiresUserConfirmWithoutSandbox) {
      // Allow WSL-free Tier 2 `trusted-process` installation ONLY when every stdio server
      // passed static inspection / probe cleanly AND user explicitly confirmed trust!
      if (!params?.userConfirmed && !params?.allowTrustedProcess) {
        throw new Error(`${TRUSTED_PROCESS_NOTICE}；请确认信任该插件后再安装（userConfirmed: true）。`);
      }
      installedIsolation = {
        isolationLevel: 'trusted-process',
        sandboxAvailable: false,
        notice: TRUSTED_PROCESS_NOTICE,
      };
    } else if (policy.blockReason) {
      throw new Error(policy.blockReason);
    }

    const sealed = pluginCenter.sealedDir(record);
    const caps = manifest.declaredCapabilities;
    const scopeOwner = this.#credentialOwnerId() ?? 'shared';

    if (caps.skills.length) {
      const entry = ['SKILL.md', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json'].find(item => item === report.packageEntry);
      // 技能导入后默认停用，启用仍由用户在技能页手动操作。
      await host.extensions.import({
        sourcePath: entry ? path.join(sealed, entry) : sealed,
        digest: manifest.packageDigest,
        revision: host.extensions.view().revision,
      }, { sealed: true });
    }

    let registeredStdioCount = 0;
    for (const server of caps.mcpServers) {
      if (server.transport === 'http') {
        await host.mcp.save({
          server: {
            name: server.name,
            transport: 'http',
            command: '',
            args: [],
            url: server.url,
            auth: 'none',
            enabled: false,
            pluginId: record.id,
          },
          revision: host.mcp.index.revision,
        });
        if (host.store?.selected) {
          await host.store.writeManagedConfig(host.store.selected);
        }
      } else if (server.transport === 'stdio') {
        // 试装沙箱路径已销毁，安装时一律按封存副本或重新安装重算，绝不沿用报告里的沙箱路径。
        let resolved;
        const { parseNpxDeclaration, resolveNpmBin } = await loadPluginManifest();
        const npxDecl = parseNpxDeclaration(server);
        const cmdBase = server.command
          ? server.command.replace(/\\/g, '/').split('/').pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
          : '';

        if (server.install?.kind === 'npm' || npxDecl) {
          const { installNpmInto, resolvePluginNode } = await loadPluginSources();
          const pkgName = server.install?.name ?? npxDecl.name;
          const pkgVersion = server.install?.version ?? npxDecl.version;
          const restArgs = server.install?.kind === 'npm' ? (server.args ?? []) : (npxDecl.restArgs ?? []);
          const installDir = path.join(
            pluginCenter.root,
            'npm',
            record.id,
            server.name.replace(/[^A-Za-z0-9._-]/g, '_'),
          );
          const { packageDir, pkgJson } = await installNpmInto(installDir, {
            name: pkgName,
            version: pkgVersion,
          });
          const entry = resolveNpmBin(pkgJson, packageDir);
          resolved = {
            command: (await resolvePluginNode()).node,
            args: [entry, ...restArgs],
          };
        } else if (cmdBase === 'node') {
          const { entryPath, restArgs } = await resolveContainedScriptEntry(sealed, cmdBase, server.args ?? []);
          const { resolvePluginNode } = await loadPluginSources();
          resolved = {
            command: (await resolvePluginNode()).node,
            args: [entryPath, ...restArgs],
          };
        } else if (cmdBase === 'python' || cmdBase === 'python3') {
          const { entryPath, restArgs } = await resolveContainedScriptEntry(sealed, cmdBase, server.args ?? []);
          const executable = path.isAbsolute(server.command)
            ? (await isExecutableFile(server.command) ? server.command : null)
            : await resolveExecutableInPath(cmdBase);
          if (!executable) {
            throw new Error(`找不到本地运行环境「${cmdBase}」，请确认已安装并加入 PATH。`);
          }
          resolved = {
            command: executable,
            args: [entryPath, ...restArgs],
          };
        } else if (cmdBase === 'uvx') {
          const executable = path.isAbsolute(server.command)
            ? (await isExecutableFile(server.command) ? server.command : null)
            : await resolveExecutableInPath(cmdBase);
          if (!executable) {
            throw new Error(`找不到本地运行环境「${cmdBase}」，请确认已安装并加入 PATH。`);
          }
          resolved = {
            command: executable,
            args: Array.isArray(server.args) ? [...server.args] : [],
          };
        } else if (path.isAbsolute(server.command)) {
          resolved = {
            command: server.command,
            args: server.args ?? [],
          };
        } else {
          throw new Error(`MCP 服务「${server.name}」的启动方式暂不支持安装。`);
        }

        await host.mcp.save({
          server: {
            name: server.name,
            transport: 'stdio',
            command: resolved.command,
            args: resolved.args,
            url: '',
            auth: 'none',
            enabled: false,
            pluginId: record.id,
          },
          revision: host.mcp.index.revision,
        });
        if (host.store?.selected) {
          await host.store.writeManagedConfig(host.store.selected);
        }

        // Pure lazy registration into PluginRuntimeManager (0 child processes spawned at install time).
        const savedServer = [...host.mcp.index.servers]
          .reverse()
          .find(s => s.pluginId === record.id && s.name === server.name && s.transport === 'stdio') ?? null;
        const regId = registeredStdioCount === 0 ? record.id : `${record.id}:${server.name}`;
        registeredStdioCount++;
        this.runtimeManager.registerPlugin({
          pluginId: regId,
          tier: installedIsolation.isolationLevel === 'sandboxed' ? 'sandboxed' : 'trusted-process',
          command: resolved.command,
          args: resolved.args,
          packageRoot: sealed,
          manifest,
          allowedEnvKeys: [...(server.envKeys ?? []), ...(server.credentialKeys ?? [])],
          secretScope: this.#pluginCredentialScope(scopeOwner, record.id),
          mcpServerId: savedServer?.id ?? null,
          mcpServerName: server.name,
        });
      }
    }

    await pluginCenter.markInstalled({
      id: params.id,
      revision: pluginCenter.view().revision,
    });
    host.extensionsObserved = { skills: [], mcp: [], checkedAt: null, error: null };
    host.clearIssue?.();
    host.publish?.();
    return {
      catalog: await this.pluginCatalog(),
      isolation: installedIsolation,
    };
  }

  async pluginReport(params) {
    this.#requireExtensions();
    const pluginCenter = await this.ensurePluginCenter();
    return await pluginCenter.getReport(params.reportId);
  }

  async refreshExtensions() {
    const host = this.host;
    const { rpc, record } = host.requireConnection();
    const epoch = host.connectionEpoch;
    if (host.activeTurn) throw new Error('请在当前任务结束后刷新扩展诊断。');
    const result = { skills: [], mcp: [], checkedAt: new Date().toISOString(), error: null };
    const failures = [];
    try {
      const response = await rpc.request('skills/list', { cwds: [record.settings.workspacePath], forceReload: true });
      host.assertConnection(epoch, record, rpc);
      result.skills = (response.data ?? []).flatMap(entry => entry.skills ?? []);
      const errors = (response.data ?? []).flatMap(entry => entry.errors ?? []);
      if (errors.length) failures.push('技能扫描：' + JSON.stringify(errors).slice(0, 2000));
    } catch (error) { failures.push(error.message); }
    host.assertConnection(epoch, record, rpc);
    try {
      let cursor = null;
      for (let page = 0; page < 4; page++) {
        const response = await rpc.request('mcpServerStatus/list', { limit: 100, cursor, detail: 'full', ...(host.activeThread ? { threadId: host.activeThread } : {}) });
        host.assertConnection(epoch, record, rpc);
        result.mcp.push(...(response.data ?? []));
        cursor = response.nextCursor;
        if (!cursor) break;
        if (page === 3) throw new Error('MCP 清单超出本应用上限。');
      }
    } catch (error) { failures.push(error.message); }
    host.assertConnection(epoch, record, rpc);
    result.error = failures.length ? redact(failures.join('\n'), host.secrets()) : null;
    host.extensionsObserved = redact(result, host.secrets());
    host.publish();
    return host.state();
  }

  /**
   * Tear down all managed Tier 2 plugin subprocesses and scrub in-memory credentials.
   */
  async close() {
    await this.runtimeManager.closeAll();
    this.extensionCredentials?.clearMemory();
  }
}
