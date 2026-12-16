import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { assertNoLinks, optionalJson, writeJson } from './profile-store.mjs';
import { WorkspaceFiles, assertSafeAbsolutePath, normalizeWorkspacePath, validateWorkspacePath } from './workspace-files.mjs';
import { WorkspaceGit } from './workspace-git.mjs';
import { WorkspaceTerminal } from './workspace-terminal.mjs';

export const WORKSPACE_METHODS = new Set([
  'workspaceOpen', 'workspaceList', 'workspaceRead', 'workspaceWrite', 'workspaceCreate', 'workspaceRename', 'workspaceDelete',
  'workspaceGitStatus', 'workspaceGitDiff', 'workspaceFilePreview',
  'terminalStart', 'terminalWrite', 'terminalResize', 'terminalStop',
]);

const MAX_DIRECT_CONCURRENCY = 4;
const MAX_PREVIEW_CONCURRENCY = 2;
const MAX_DIRECT_WAITERS = 32;

function samePath(a, b) {
  return process.platform === 'win32'
    ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase()
    : path.normalize(a) === path.normalize(b);
}

function isContained(root, target) {
  const cmpRoot = process.platform === 'win32' ? path.normalize(root).toLowerCase() : path.normalize(root);
  const cmpTarget = process.platform === 'win32' ? path.normalize(target).toLowerCase() : path.normalize(target);
  const rel = path.relative(cmpRoot, cmpTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

// A project can be browsed without credentials or a model connection.
// All root-level access converges through resolveAuthorizedRoot() so workspaceOpen,
// init() restoration, direct read-only queries, and terminal sessions share one
// path-boundary + allowedRoots authorization gate.
export class Workspace extends EventEmitter {
  constructor(runtimeRoot, { isTaskRunning = () => false, allowedRoots = null } = {}) {
    super();
    this.runtimeRoot = runtimeRoot;
    this.isTaskRunning = isTaskRunning;
    this.allowedRoots = allowedRoots;
    this.current = null;
    this.queue = Promise.resolve();
    this.closed = false;
    this.directInFlight = new Set();
    this.directActive = 0;
    this.directWaiters = [];
    this.previewActive = 0;
    this.previewWaiters = [];
  }

  async init() {
    const saved = await optionalJson(path.join(this.runtimeRoot, 'workspace-state.json'), null);
    if (saved?.schema === 1 && typeof saved.root === 'string') {
      try { await this.open({ workspacePath: saved.root }, { persist: false }); }
      catch { /* A disconnected or unauthorized project is skipped without mutating saved state. */ }
    }
    return this;
  }

  snapshot() {
    return this.current ? {
      id: this.current.id,
      root: this.current.root,
      name: path.basename(this.current.root),
      terminal: this.current.terminal.snapshot(),
    } : null;
  }

  invoke(method, params = {}) {
    if (!WORKSPACE_METHODS.has(method) || !params || typeof params !== 'object' || Array.isArray(params)) {
      return Promise.reject(new Error('工作区操作无效。'));
    }
    // Input and resize must not wait for filesystem/Git I/O to finish,
    // but still bind strictly to workspaceId + terminalSessionId and live authorization.
    if (method === 'terminalWrite' || method === 'terminalResize') {
      return this.runTerminalControl(method, params);
    }
    // Stateless read-only directory list, Git & file preview queries bypass the terminal/editor mutation queue,
    // bounded by concurrency caps and tracked for drain-on-close.
    if (['workspaceList', 'workspaceGitStatus', 'workspaceGitDiff', 'workspaceFilePreview'].includes(method) && typeof params.root === 'string' && !params.workspaceId) {
      return this.scheduleDirect(method, params);
    }
    const operation = this.queue.then(() => this.run(method, params));
    this.queue = operation.catch(() => {});
    return operation;
  }

  assertSafeProjectRoot(root) {
    const segments = root.split(/[\\/]/).filter(Boolean);
    if (root === path.parse(root).root
      || segments.some(p => /^(?:\.codex(?:-switcher)?|\.runtime|\.ssh|\.aws|\.azure)$/i.test(p))
      || samePath(path.resolve(root), path.resolve(process.env.USERPROFILE || process.env.HOME || path.parse(root).root))) {
      throw new Error('请选择具体业务项目，不要选择用户根目录或凭据/运行目录。');
    }
  }

  async isRootAuthorized(realRoot) {
    if (typeof this.allowedRoots !== 'function') return true;
    const candidates = [...(this.allowedRoots() ?? [])].filter(Boolean);
    for (const candidate of candidates) {
      try {
        assertSafeAbsolutePath(candidate);
      } catch {
        continue;
      }
      const realCandidate = await fs.realpath(candidate).catch(() => null);
      if (!realCandidate) continue;
      if (isContained(realCandidate, realRoot)) return true;
    }
    return false;
  }

  async assertRootAuthorized(realRoot) {
    if (!(await this.isRootAuthorized(realRoot))) {
      throw new Error('只能访问已登记项目目录。');
    }
  }

  // 唯一根目录合法性与授权入口：零 I/O 前拦截 UNC / 设备命名空间 / ADS / 控制字符，
  // 校验符号链接与受保护目录，并统一执行 allowedRoots 授权校验。
  async resolveAuthorizedRoot(rootInput) {
    assertSafeAbsolutePath(rootInput, '请选择已存在的项目绝对路径。');
    await assertNoLinks(rootInput);
    const root = await fs.realpath(rootInput);
    this.assertSafeProjectRoot(root);
    const stat = await fs.stat(root).catch(() => null);
    if (!stat?.isDirectory()) throw new Error('项目目录不存在。');
    await validateWorkspacePath(root, '', { allowEmpty: true });
    await this.assertRootAuthorized(root);
    return root;
  }

  // Backward-compatible alias for direct callers/tests.
  resolveDirectRoot(rootInput) {
    return this.resolveAuthorizedRoot(rootInput);
  }

  // 撤销已登记项目或重指向后主动使不再授权的旧 workspaceId 失效并关闭其终端。
  async revokeUnauthorizedRoot() {
    const operation = this.queue.then(async () => {
      const project = this.current;
      if (!project) return false;
      if (await this.isRootAuthorized(project.root)) return false;
      this.current = null;
      await project.terminal.close().catch(() => {});
      if (!this.closed) this.emit('change');
      return true;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  async ensureCurrentAuthorized(project) {
    if (!project) throw new Error('项目已改变，请重新载入工作区后再操作。');
    if (typeof this.allowedRoots !== 'function') return;
    if (await this.isRootAuthorized(project.root)) return;
    if (this.current === project) {
      this.current = null;
      await project.terminal.close().catch(() => {});
      if (!this.closed) this.emit('change');
    }
    throw new Error('工作区项目授权已撤销，请重新选择项目。');
  }

  extractTerminalSessionId(params) {
    const hasSession = params.terminalSessionId !== undefined;
    const hasId = params.id !== undefined;
    if (hasSession && hasId && params.terminalSessionId !== params.id) {
      throw new Error('终端会话标识不一致，请刷新后重试。');
    }
    const id = hasSession ? params.terminalSessionId : params.id;
    if (typeof id !== 'string' || !id) {
      throw new Error('终端操作缺少有效的会话标识。');
    }
    return id;
  }

  async runTerminalControl(method, params) {
    if (this.closed) throw new Error('工作区已经关闭。');
    const project = this.current;
    if (!project || typeof params.workspaceId !== 'string' || params.workspaceId !== project.id) {
      throw new Error('项目已改变，请重新载入工作区后再操作。');
    }
    if (typeof params.root === 'string' && params.root) {
      assertSafeAbsolutePath(params.root, '请选择已存在的项目绝对路径。');
      const realParamRoot = await fs.realpath(params.root).catch(() => null);
      if (!realParamRoot || !samePath(realParamRoot, project.root)) {
        throw new Error('项目已改变，请重新载入工作区后再操作。');
      }
    }
    await this.ensureCurrentAuthorized(project);
    if (this.closed || this.current !== project) {
      throw new Error('项目已改变，请重新载入工作区后再操作。');
    }
    const sessionId = this.extractTerminalSessionId(params);
    if (method === 'terminalWrite') {
      const { workspaceId: _w, terminalSessionId: _s, root: _r, ...rest } = params;
      project.terminal.write({ ...rest, id: sessionId });
      return {};
    }
    const { workspaceId: _w, terminalSessionId: _s, root: _r, ...rest } = params;
    project.terminal.resize({ ...rest, id: sessionId });
    return {};
  }

  translateFsError(error, fallback) {
    if (error?.code === 'ENOENT') return new Error(fallback || '目标路径不存在或已被移动。');
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return new Error('没有权限访问该路径，请检查系统权限。');
    if (error?.code === 'EBUSY') return new Error('文件正被其他程序占用，请稍后重试。');
    if (error?.code === 'EISDIR') return new Error('目标路径是目录，无法作为文件预览。');
    if (error?.code === 'ENOTDIR') return new Error('目标路径上级不是有效目录。');
    if (error?.code === 'ENAMETOOLONG') return new Error('文件路径过长，无法读取。');
    return error;
  }

  acquireSlot(kind) {
    const isPreview = kind === 'preview';
    const limit = isPreview ? MAX_PREVIEW_CONCURRENCY : MAX_DIRECT_CONCURRENCY;
    const activeProp = isPreview ? 'previewActive' : 'directActive';
    const waiters = isPreview ? this.previewWaiters : this.directWaiters;
    if (this.closed) return Promise.reject(new Error('工作区已经关闭。'));
    if (this[activeProp] < limit) {
      this[activeProp] += 1;
      return Promise.resolve();
    }
    if (waiters.length >= MAX_DIRECT_WAITERS) {
      return Promise.reject(new Error('工作区请求队列已满，请稍后重试。'));
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  releaseSlot(kind) {
    const isPreview = kind === 'preview';
    const activeProp = isPreview ? 'previewActive' : 'directActive';
    const waiters = isPreview ? this.previewWaiters : this.directWaiters;
    if (waiters.length > 0 && !this.closed) {
      const next = waiters.shift();
      next.resolve();
      return;
    }
    this[activeProp] = Math.max(0, this[activeProp] - 1);
  }

  scheduleDirect(method, params) {
    if (this.closed) return Promise.reject(new Error('工作区已经关闭。'));
    const isPreview = method === 'workspaceFilePreview';
    const task = (async () => {
      let acquiredDirect = false;
      let acquiredPreview = false;
      try {
        await this.acquireSlot('direct');
        acquiredDirect = true;
        if (isPreview) {
          await this.acquireSlot('preview');
          acquiredPreview = true;
        }
        if (this.closed) throw new Error('工作区已经关闭。');
        return await this.runDirect(method, params);
      } finally {
        if (acquiredPreview) this.releaseSlot('preview');
        if (acquiredDirect) this.releaseSlot('direct');
      }
    })();
    this.directInFlight.add(task);
    task.finally(() => this.directInFlight.delete(task)).catch(() => {});
    return task;
  }

  async runDirect(method, params) {
    if (this.closed) throw new Error('工作区已经关闭。');
    let root;
    try {
      root = await this.resolveAuthorizedRoot(params.root);
    } catch (error) {
      throw this.translateFsError(error, '项目目录不存在或已被移动。');
    }
    if (this.closed) throw new Error('工作区已经关闭。');
    if (method === 'workspaceList') {
      const rel = typeof params.path === 'string' ? params.path : '';
      try {
        const listed = await new WorkspaceFiles(root).list({ path: rel });
        return { ...listed, root };
      } catch (error) {
        throw this.translateFsError(error, '所选目录不存在或已被移动。');
      }
    }
    if (method === 'workspaceGitStatus') {
      return new WorkspaceGit(root).status({ includeStats: params.includeStats !== false });
    }
    if (method === 'workspaceGitDiff') {
      return new WorkspaceGit(root).diff({
        path: params.path ?? params.relativePath,
        staged: Boolean(params.staged),
      });
    }
    if (method === 'workspaceFilePreview') {
      const rawPath = typeof params.path === 'string' ? params.path : '';
      let relative = rawPath;
      if (path.isAbsolute(rawPath)) {
        assertSafeAbsolutePath(rawPath, '仅支持预览当前项目目录内的文件。');
        const rel = path.relative(root, path.resolve(rawPath));
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('仅支持预览当前项目目录内的文件。');
        }
        relative = rel.split(path.sep).join('/');
      }
      const normalizedRel = normalizeWorkspacePath(relative);
      const ext = path.extname(normalizedRel).toLowerCase();
      const absolutePath = path.join(root, ...normalizedRel.split('/'));
      try {
        const file = await new WorkspaceFiles(root).readPreview({ path: normalizedRel });
        return { ...file, missing: false, root, ext, absolutePath };
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return {
            missing: true,
            kind: 'missing',
            code: 'ENOENT',
            path: normalizedRel,
            root,
            ext,
            absolutePath,
            parentDir: path.dirname(absolutePath),
            message: '文件已移动或删除',
          };
        }
        throw this.translateFsError(error);
      }
    }
    throw new Error('工作区操作无效。');
  }

  async run(method, params) {
    if (this.closed) throw new Error('工作区已经关闭。');
    if (method === 'workspaceOpen') return this.open(params);
    // Direct root-based terminal start goes through resolveAuthorizedRoot() and returns workspaceId + terminalSessionId.
    if (method === 'terminalStart' && typeof params.root === 'string' && !params.workspaceId) {
      await this.open({ workspacePath: params.root }, { persist: false });
      const { root: _r, ...input } = params;
      const started = await this.current.terminal.start(input);
      return { ...started, workspaceId: this.current.id, terminalSessionId: started.id };
    }
    const project = this.current;
    if (!project || typeof params.workspaceId !== 'string' || params.workspaceId !== project.id) {
      throw new Error('项目已改变，请重新载入工作区后再操作。');
    }
    await this.ensureCurrentAuthorized(project);
    if (this.closed || this.current !== project) {
      throw new Error('项目已改变，请重新载入工作区后再操作。');
    }
    const { workspaceId: _w, ...input } = params;
    switch (method) {
      case 'workspaceList': return project.files.list(input);
      case 'workspaceRead': return project.files.read(input);
      case 'workspaceWrite': return project.files.write(input);
      case 'workspaceCreate': return project.files.create(input);
      case 'workspaceRename': return project.files.rename(input);
      case 'workspaceDelete': return project.files.remove(input);
      case 'workspaceGitStatus': return project.git.status({ includeStats: input.includeStats === true });
      case 'workspaceGitDiff': return project.git.diff(input);
      case 'workspaceFilePreview': {
        const normalizedRel = normalizeWorkspacePath(input.path);
        const ext = path.extname(normalizedRel).toLowerCase();
        const absolutePath = path.join(project.root, ...normalizedRel.split('/'));
        try {
          const file = await project.files.readPreview({ path: normalizedRel });
          return { ...file, missing: false, root: project.root, ext, absolutePath };
        } catch (error) {
          if (error?.code === 'ENOENT') {
            return {
              missing: true,
              kind: 'missing',
              code: 'ENOENT',
              path: normalizedRel,
              root: project.root,
              ext,
              absolutePath,
              parentDir: path.dirname(absolutePath),
              message: '文件已移动或删除',
            };
          }
          throw this.translateFsError(error);
        }
      }
      case 'terminalStart': {
        const started = await project.terminal.start(input);
        return { ...started, workspaceId: project.id, terminalSessionId: started.id };
      }
      case 'terminalWrite': {
        const sessionId = this.extractTerminalSessionId(params);
        const { terminalSessionId: _s, root: _r, ...rest } = input;
        project.terminal.write({ ...rest, id: sessionId });
        return {};
      }
      case 'terminalResize': {
        const sessionId = this.extractTerminalSessionId(params);
        const { terminalSessionId: _s, root: _r, ...rest } = input;
        project.terminal.resize({ ...rest, id: sessionId });
        return {};
      }
      case 'terminalStop': {
        if (typeof params.root === 'string' && params.root) {
          assertSafeAbsolutePath(params.root, '请选择已存在的项目绝对路径。');
          const realParamRoot = await fs.realpath(params.root).catch(() => null);
          if (!realParamRoot || !samePath(realParamRoot, project.root)) {
            throw new Error('项目已改变，请重新载入工作区后再操作。');
          }
        }
        const sessionId = this.extractTerminalSessionId(params);
        await project.terminal.stop({ id: sessionId });
        return project.terminal.snapshot();
      }
      default: throw new Error('工作区操作无效。');
    }
  }

  async open({ workspacePath }, { persist = true } = {}) {
    // This changes only the local file browser and its own terminal. The Agent's
    // profile, cwd, running turn and approval scope are owned by AgentHost.
    const root = await this.resolveAuthorizedRoot(workspacePath);
    if (this.closed) throw new Error('工作区已经关闭。');
    if (this.current?.root && samePath(this.current.root, root)) return this.snapshot();
    const next = {
      id: randomUUID(),
      root,
      files: new WorkspaceFiles(root),
      git: new WorkspaceGit(root),
      terminal: new WorkspaceTerminal({ root, profileRoot: this.runtimeRoot }),
    };
    if (persist) await writeJson(path.join(this.runtimeRoot, 'workspace-state.json'), { schema: 1, root });
    await this.current?.terminal.close();
    this.current = next;
    next.terminal.on('change', () => { if (!this.closed && this.current === next) this.emit('change'); });
    this.emit('change');
    return this.snapshot();
  }

  async close() {
    this.closed = true;
    const cancelErr = new Error('工作区已经关闭。');
    while (this.previewWaiters.length) this.previewWaiters.shift().reject(cancelErr);
    while (this.directWaiters.length) this.directWaiters.shift().reject(cancelErr);
    await Promise.allSettled([...this.directInFlight]);
    await this.queue;
    await this.current?.terminal.close();
    this.removeAllListeners();
  }
}
