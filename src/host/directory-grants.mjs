import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { assertSafeAbsolutePath, isProtectedWorkspaceName } from '../workspace-files.mjs';
import { assertNoLinks } from '../profile-store.mjs';
import { containsDirectory } from './engine-verifier.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_PENDING_GRANTS = 4;
export const MAX_TRUSTED_WORKSPACE_ROOTS = 32;
const VALID_DECISIONS = new Set(['allow_and_add', 'allow_once', 'deny']);

function isFilesystemRoot(dirPath) {
  const normalized = path.resolve(dirPath);
  return path.parse(normalized).root === normalized;
}

function sameNormalizedPath(a, b) {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function hasProtectedSegment(absPath) {
  const rootPrefix = path.parse(absPath).root;
  const segments = absPath.slice(rootPrefix.length).split(/[\\/]+/).filter(Boolean);
  return segments.some(seg => isProtectedWorkspaceName(seg));
}

function sensitiveRoots(runtimeRoot, { homeDir = os.homedir(), appDataDir = process.env.APPDATA || '', localAppDataDir = process.env.LOCALAPPDATA || '', systemRoot = process.env.SystemRoot || 'C:\\Windows' } = {}) {
  const list = [
    runtimeRoot,
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.azure'),
    path.join(homeDir, '.kube'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.cursor'),
    path.join(homeDir, '.config'),
    systemRoot,
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
  ];
  if (appDataDir) {
    list.push(path.join(appDataDir, 'Claude'), path.join(appDataDir, 'Code'), path.join(appDataDir, 'Cursor'));
  }
  if (localAppDataDir) {
    list.push(path.join(localAppDataDir, 'OpenAI'), path.join(localAppDataDir, 'Google'));
  }
  return list.filter(Boolean).map(p => path.resolve(p));
}

export async function validateGrantCandidatePath(projectPath, runtimeRoot, envOptions = {}) {
  let safePath;
  try {
    safePath = assertSafeAbsolutePath(projectPath);
  } catch (error) {
    throw Object.assign(new Error(error?.message || '目标目录路径无效，拒绝动态授权。'), { httpStatus: 403 });
  }
  const resolved = path.resolve(safePath);
  if (isFilesystemRoot(resolved)) {
    throw Object.assign(new Error('不允许授权磁盘根目录。'), { httpStatus: 403 });
  }
  try {
    await assertNoLinks(resolved);
  } catch (error) {
    throw Object.assign(new Error(error?.message || '目标目录路径包含符号链接或重解析点，拒绝动态授权。'), { httpStatus: 403 });
  }
  const stat = await fs.lstat(resolved).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw Object.assign(new Error('目标目录不存在或不是普通文件夹。'), { httpStatus: 403 });
  }
  let realPath;
  try {
    realPath = await fs.realpath(resolved);
  } catch {
    throw Object.assign(new Error('无法解析目标目录真实路径，拒绝动态授权。'), { httpStatus: 403 });
  }
  if (!sameNormalizedPath(realPath, resolved)) {
    throw Object.assign(new Error('目标目录路径存在链接或重定向，拒绝动态授权。'), { httpStatus: 403 });
  }
  if (isFilesystemRoot(realPath)) {
    throw Object.assign(new Error('不允许授权磁盘根目录。'), { httpStatus: 403 });
  }
  if (hasProtectedSegment(realPath)) {
    throw Object.assign(new Error('目标目录包含受保护的系统或凭据路径段，拒绝动态授权。'), { httpStatus: 403 });
  }
  const blocked = sensitiveRoots(runtimeRoot, envOptions);
  for (const sensitive of blocked) {
    if (containsDirectory(sensitive, realPath) || containsDirectory(realPath, sensitive)) {
      throw Object.assign(new Error('目标目录属于系统或受保护凭据目录，拒绝动态授权。'), { httpStatus: 403 });
    }
  }
  return realPath;
}

export class DirectoryGrants {
  constructor(host, {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    envOptions = {},
    trustedWorkspaceRoots = null,
    getUiMode = () => 'interactive',
    onGrantNotification = null,
  } = {}) {
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.envOptions = envOptions;
    this.trustedWorkspaceRoots = trustedWorkspaceRoots;
    this.getUiMode = typeof getUiMode === 'function' ? getUiMode : () => 'interactive';
    this.onGrantNotification = typeof onGrantNotification === 'function' ? onGrantNotification : null;
    this.pending = new Map();
    this.onceThreads = new Map(); // threadId -> { projectId, path, name }
  }

  getTrustedWorkspaceRoots() {
    const explicit = typeof this.trustedWorkspaceRoots === 'function'
      ? this.trustedWorkspaceRoots()
      : (Array.isArray(this.trustedWorkspaceRoots) ? this.trustedWorkspaceRoots : null);
    const bridgeRoots = Array.isArray(this.host?.localBridge?.config?.trustedWorkspaceRoots)
      ? this.host.localBridge.config.trustedWorkspaceRoots
      : [];
    const list = explicit ?? bridgeRoots;
    return Array.isArray(list) ? list.filter(item => typeof item === 'string' && item.trim()).slice(0, MAX_TRUSTED_WORKSPACE_ROOTS) : [];
  }

  async matchTrustedWorkspaceRoot(realCandidatePath) {
    const roots = this.getTrustedWorkspaceRoots();
    if (!roots.length) return null;
    const runtimeRoot = this.host?.store?.root ?? '';
    for (const rawRoot of roots) {
      let realRoot;
      try {
        realRoot = await validateGrantCandidatePath(rawRoot, runtimeRoot, this.envOptions);
      } catch {
        continue;
      }
      if (containsDirectory(realRoot, realCandidatePath)) {
        return realRoot;
      }
    }
    return null;
  }

  view() {
    return [...this.pending.values()].map(item => ({
      id: item.id,
      caller: item.caller,
      projectPath: item.projectPath,
      projectName: item.projectName,
      permission: item.permission,
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
    }));
  }

  registerOnceThread(threadId, project) {
    if (!threadId || !project?.path) return;
    this.onceThreads.set(threadId, { id: project.id, path: project.path, name: project.name });
  }

  getOnceThread(threadId) {
    return this.onceThreads.get(threadId) ?? null;
  }

  clearOnceThread(threadId) {
    this.onceThreads.delete(threadId);
  }

  async request({ caller = '外部工具', projectPath, permission = 'project' }) {
    const host = this.host;
    if (host.closed) throw Object.assign(new Error('应用正在退出。'), { httpStatus: 503 });
    // Security validation ALWAYS runs first: hard blacklist, symlink, protected segments & sensitive roots.
    const actual = await validateGrantCandidatePath(projectPath, host.store.root, this.envOptions);
    if (host.closed) throw Object.assign(new Error('应用正在退出。'), { httpStatus: 503 });
    const projectName = path.basename(actual) || actual;

    // Trusted workspace root prefix whitelist (never auto-grants 'full' permission).
    if (permission !== 'full') {
      const matchedRoot = await this.matchTrustedWorkspaceRoot(actual);
      if (matchedRoot) {
        return {
          decision: 'allow_once',
          projectPath: actual,
          projectName,
          autoGranted: true,
          trustedRoot: matchedRoot,
        };
      }
    }

    // Fail-fast in headless/tray mode instead of blocking for 60s on an unseen modal.
    const rawUiMode = typeof this.getUiMode === 'function' ? this.getUiMode() : 'interactive';
    const uiMode = rawUiMode === 'tray' || rawUiMode === 'headless' ? rawUiMode : 'interactive';
    if (uiMode === 'headless' || uiMode === 'tray') {
      let notified = false;
      if (uiMode === 'tray' && typeof this.onGrantNotification === 'function') {
        try {
          const result = this.onGrantNotification({
            caller: String(caller || '外部工具').slice(0, 60),
            projectPath: actual,
            projectName,
            permission,
          });
          notified = result !== false;
        } catch {
          notified = false;
        }
      }
      const suggestedAction = permission === 'full'
        ? '完全访问权限仅限前台窗口手动确认，请在 The Code 前台窗口中打开并确认授权。'
        : '请在 The Code 本地接口设置中添加受信任工作区根目录白名单，或打开前台窗口确认目录授权后重试。';
      const message = uiMode === 'tray'
        ? 'The Code 当前在托盘后台运行，未登记目录需要前台确认授权。'
        : 'The Code 当前处于无界面守护模式，未在受信任根目录白名单内的目录拒绝自动授权。';
      throw Object.assign(new Error(message), {
        httpStatus: 403,
        code: 'NEEDS_PROJECT_GRANT',
        projectPath: actual,
        notified,
        suggestedAction,
      });
    }

    if (this.pending.size >= MAX_PENDING_GRANTS) {
      throw Object.assign(new Error('待确认的目录授权请求过多，请先处理当前弹窗。'), { httpStatus: 429 });
    }
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = now + this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        host.publish();
        reject(Object.assign(new Error('等待目录授权确认超时，已拒绝派单。'), { httpStatus: 403 }));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        id,
        caller: String(caller || '外部工具').slice(0, 60),
        projectPath: actual,
        projectName,
        permission,
        requestedAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        timer,
        resolve,
        reject,
      });
      host.publish();
    });
  }

  resolve({ grantId, decision } = {}) {
    if (typeof grantId !== 'string' || !VALID_DECISIONS.has(decision)) {
      throw new Error('目录授权决策参数无效。');
    }
    const entry = this.pending.get(grantId);
    if (!entry) throw new Error('该目录授权请求已过期或已处理。');
    clearTimeout(entry.timer);
    this.pending.delete(grantId);
    this.host.publish();
    if (decision === 'deny') {
      entry.reject(Object.assign(new Error('用户已拒绝授权访问该目录。'), { httpStatus: 403 }));
    } else {
      entry.resolve({ decision, projectPath: entry.projectPath, projectName: entry.projectName });
    }
    return this.host.state();
  }

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error('应用正在关闭，目录授权已取消。'), { httpStatus: 503 }));
    }
    this.pending.clear();
    this.onceThreads.clear();
  }
}
