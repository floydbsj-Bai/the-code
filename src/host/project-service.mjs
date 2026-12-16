import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { LOCAL_DEVICE } from '../profile-store.mjs';
import { executionPolicy, redact, validateProviderEndpoint } from '../v3/provider-policy.mjs';
import { validateProjectColor, validateProjectIcon } from '../project-appearance.mjs';
import { FOUNDATION_ID } from '../foundation.mjs';
import { BROWSER_MCP_ID } from '../builtin-browser.mjs';
import { PROJECT_SNAPSHOT_LIMITS } from '../project-snapshots.mjs';
import { WorktreeManager } from '../worktree-manager.mjs';
import { makeForkSummary } from '../relay-compact.mjs';
import { containsDirectory, emptyCompaction, isDirectoryPath } from './engine-verifier.mjs';

export class ProjectService {
  constructor(host) {
    this.host = host;
    this.worktrees = new WorktreeManager({
      runtimeRoot: host.store.root,
      diskBudget: host.diskBudget,
      listProjects: () => this.worktreeList(),
      isActive: (root, { writersOnly = false } = {}) => {
        const record = host.store.selected;
        return [...host.runningTurns.keys()].some(id => {
          const execution = host.runningExecution.get(id);
          // Unknown permissions on a resumed turn must not authorize a merge.
          if (writersOnly && execution?.executionMode === 'read-only') return false;
          const cwd = execution?.workspacePath ?? (record && this.threadProjectContext(record, id).workspacePath);
          return cwd && (containsDirectory(root, cwd) || containsDirectory(cwd, root));
        });
      },
    });
  }

  worktreeList() {
    return this.host.store.listProjectsView().filter(project => project.worktree);
  }

  async worktreeCreate({ projectId } = {}) {
    const host = this.host;
    const project = host.store.listProjectsView().find(item => item.id === (projectId ?? host.store.selected?.projectId ?? host.store.index.selectedProject));
    if (!project) throw new Error('请先选择要创建工作树的 Git 项目。');
    const created = await this.createWorktree(project.path);
    return this.worktreeList().find(item => item.id === created.id);
  }

  async createWorktree(origin) {
    const host = this.host;
    const project = await this.worktrees.create(origin, input => host.store.createProject(input));
    host.publish();
    return project;
  }

  mergeProjects({ projectId, projectIds }) {
    const ids = projectIds === undefined ? [projectId] : projectIds;
    if ((projectId !== undefined && projectIds !== undefined) || !Array.isArray(ids)
      || ids.length < 1 || ids.length > 64 || new Set(ids).size !== ids.length) {
      throw Object.assign(new Error('请选取 1 至 64 个不同的独立工作区。'), { code: 'WORKTREE_INPUT' });
    }
    const available = new Map(this.worktreeList().map(project => [project.id, project]));
    return ids.map(id => available.get(id));
  }

  worktreePreviewMerge(params) {
    return this.worktrees.previewMerge(this.mergeProjects(params), params.file);
  }

  async worktreePrepareMerge(params) {
    const created = await this.worktrees.prepareMerge(this.mergeProjects(params), params, input => this.host.store.createProject(input));
    this.host.publish();
    return this.worktreeList().find(item => item.id === created.id);
  }

  worktreeMerge(params) {
    return this.worktrees.merge(this.mergeProjects(params), params);
  }

  async worktreeRemove({ projectId, force = false }) {
    const host = this.host;
    const project = this.worktreeList().find(item => item.id === projectId);
    await this.worktrees.remove(project, force, async () => {
      if (!host.rpc || !host.engineWorkspace || !containsDirectory(project.path, host.engineWorkspace)) return;
      if (host.runningTurns.size) throw Object.assign(new Error('引擎仍使用此工作树。请等其他任务结束后再移除。'), { code: 'WORKTREE_ACTIVE' });
      // Windows keeps the child process's current directory open.
      await host.disconnect();
    });
    return this.projectRemove({ projectId, cleanupInvalid: true }, true);
  }

  readProjectPathValidity() {
    return new Map(this.host.store.listProjectsView().map(project => [
      project.id, isDirectoryPath(project.path),
    ]));
  }

  threadProjectContext(record, threadId = null) {
    const entry = threadId && Array.isArray(record?.threads) ? record.threads.find(thread => thread.id === threadId) : null;
    const project = typeof entry?.projectId === 'string' && Object.hasOwn(this.host.store.index.projects, entry.projectId)
      ? this.host.store.index.projects[entry.projectId] : null;
    if (project) return { workspacePath: project.mounts[LOCAL_DEVICE], projectId: entry.projectId };
    const once = threadId ? this.host.directoryGrants?.getOnceThread(threadId) : null;
    if (once) return { workspacePath: once.path, projectId: null };
    if (record?.settings?.workspacePath) {
      return { workspacePath: record.settings.workspacePath, projectId: record.projectId ?? null };
    }
    if (threadId && this.host.primaryDb?.db && !this.host.primaryDb.closed) {
      const sess = this.host.primaryDb.getSession(threadId);
      if (sess?.workspaceId) {
        const ws = this.host.primaryDb.getWorkspace(sess.workspaceId);
        const validProjectId = Object.hasOwn(this.host.store.index.projects, sess.workspaceId) ? sess.workspaceId : null;
        if (ws?.path) return { workspacePath: ws.path, projectId: validProjectId };
      }
    }
    const selectedProjId = this.host.store?.index?.selectedProject ?? null;
    const selectedProj = selectedProjId && Object.hasOwn(this.host.store.index.projects, selectedProjId)
      ? this.host.store.index.projects[selectedProjId] : null;
    return {
      workspacePath: selectedProj?.mounts?.[LOCAL_DEVICE] ?? path.join(this.host.store.root, 'workspace'),
      projectId: selectedProj?.id ?? null,
    };
  }

  writerAt(record, workspacePath, threadId = null, includeNested = false) {
    const host = this.host;
    return [...host.runningTurns.keys()].find(id => {
      if (id === threadId) return false;
      const other = host.runningExecution.get(id) ?? host.effectiveSettings(record, id);
      if (!other.executionMode || other.executionMode === 'read-only') return false;
      if (!includeNested) return path.relative(workspacePath, other.workspacePath) === '';
      return containsDirectory(workspacePath, other.workspacePath) || containsDirectory(other.workspacePath, workspacePath);
    });
  }

  async gitWorkspace(workspacePath, args) {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_OPTIONAL_LOCKS: '0',
    };
    const { stdout } = await promisify(execFile)('git', [
      '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false',
      '-c', 'core.hooksPath=' + path.join(this.host.store.root, 'disabled-worktree-hooks'),
      ...args,
    ], {
      cwd: workspacePath, env, timeout: 30000, windowsHide: true,
    });
    return stdout.replace(/\r?\n$/, '');
  }

  async firstSendWorkspace(record, workspace) {
    const host = this.host;
    const origin = record.settings.workspacePath;
    const fixedTools = (host.mcp?.index.servers ?? []).some(server => server.enabled
      && !([FOUNDATION_ID, BROWSER_MCP_ID].includes(server.id) && server.args?.at(-1) === '@session-cwd'));
    if (fixedTools && host.runningTurns.size) {
      return { workspaceConflict: {
        message: '工具绑定了原目录。可直接在当前目录发送，或等任务结束后再切换目录。',
      } };
    }

    let destination;
    let name;
    if (workspace === 'worktree') {
      try { return { project: await this.createWorktree(origin) }; }
      catch (error) {
        return { workspaceConflict: { message: error.code ? error.message : '创建 Git 工作区失败。草稿已保留，可以重试或另选目录。' } };
      }
    } else {
      try { destination = await host.store.resolveProjectPath(workspace.path); }
      catch { return { workspaceConflict: { message: '所选目录不可用，请重新选择。' } }; }
      if (containsDirectory(origin, destination) || containsDirectory(destination, origin) || this.writerAt(record, destination, null, true)) {
        return { workspaceConflict: { message: '请选一个没有可写任务的独立目录。' } };
      }
      name = path.basename(destination) || '独立工作区';
    }
    const project = await host.store.createProject({ name, path: destination });
    return { project };
  }

  async projectCreate({ name, path: projectPath, icon, color, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('新建项目包含不支持的字段。');
    const connected = host.phase === 'ready' && host.rpc && !host.rpc.closed;
    if (!connected && host.phase !== 'disconnected') throw new Error('请在引擎连接完成后新建项目。');
    const resolved = await host.store.resolveProjectPath(projectPath);
    const fixedTools = (host.mcp?.index.servers ?? []).some(server => server.enabled
      && !([FOUNDATION_ID, BROWSER_MCP_ID].includes(server.id) && server.args?.at(-1) === '@session-cwd'));
    const restart = connected && fixedTools && path.relative(host.engineWorkspace, resolved) !== '';
    if (restart && host.runningTurns.size) throw new Error('当前连接的工具绑定了原项目。请等后台任务结束后再新建项目。');
    const project = await host.store.createProject({
      name: name === undefined && typeof projectPath === 'string' ? path.basename(projectPath) : name,
      path: projectPath,
      icon,
      color,
    });
    if (restart) await host.disconnect();
    await host.store.assignProjectToSelected(project.id);
    if (host.store.selected) {
      host.activeThread = null;
      if (!connected || restart) {
        host.compaction = emptyCompaction();
        await host.loadExtensions();
        host.restoreKey(host.store.selected);
      }
    }
    const projectView = host.store.listProjectsView().find(p => p.id === project.id);
    await host.knowledge.attachProject(project.id, projectView.path);
    if (restart) await host.connect();
    host.clearIssue();
    host.publish();
    return host.state();
  }

  async projectSwitch({ projectId, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('切换项目包含不支持的字段。');
    const connected = host.phase === 'ready' && host.rpc && !host.rpc.closed;
    if (!connected && host.phase !== 'disconnected') throw new Error('请在引擎连接完成后切换项目。');
    const project = host.store.listProjectsView().find(p => p.id === projectId);
    if (!project || !isDirectoryPath(project.path)) {
      throw Object.assign(new Error('所选目录在磁盘上已不存在，已保持当前工作区不受影响。'), { code: 'PROJECT_PATH_INVALID', projectId });
    }
    const fixedTools = (host.mcp?.index.servers ?? []).some(server => server.enabled
      && !([FOUNDATION_ID, BROWSER_MCP_ID].includes(server.id) && server.args?.at(-1) === '@session-cwd'));
    const restart = connected && fixedTools && path.relative(host.engineWorkspace, project.path) !== '';
    if (restart && host.runningTurns.size) throw new Error('当前连接的工具绑定了原项目。请等后台任务结束后再切换项目。');
    if (restart) await host.disconnect();
    await host.store.assignProjectToSelected(projectId);
    host.activeThread = null;
    if (!connected || restart) {
      host.compaction = emptyCompaction();
      await host.loadExtensions();
      host.restoreKey(host.store.selected);
    }
    await host.knowledge.attachProject(projectId, project.path);
    if (restart) await host.connect();
    host.clearIssue();
    host.publish();
    return host.state();
  }

  async syncManagedConfigsAfterProjectChange() {
    const host = this.host;
    for (const record of Object.values(host.store.index.profiles ?? {})) {
      if (!record?.id) continue;
      await host.store.writeManagedConfig(record).catch(() => {});
    }
  }

  async projectRepoint({ projectId, path: projectPath, ...other }) {
    const host = this.host;
    if (host.rpc || host.phase !== 'disconnected' || host.activeTurn) throw new Error('操作项目之前请先停止任务并断开引擎。');
    if (Object.keys(other).length) throw new Error('重新指向项目包含不支持的字段。');
    if (host.store.index.projects[projectId]?.worktree) throw new Error('受管工作树的目录由 Git 登记，无法重新定位。');
    const project = await host.store.repointProject(projectId, projectPath);
    await host.workspace.revokeUnauthorizedRoot();
    await this.syncManagedConfigsAfterProjectChange();
    await host.loadExtensions();
    await host.knowledge.attachProject(projectId, project.mounts['local']);
    host.publish();
    return host.state();
  }

  async projectRename({ projectId, name, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('重命名项目包含不支持的字段。');
    await host.store.renameProject(projectId, name);
    host.publish();
    return host.state();
  }

  async projectUpdate({ projectId, name, icon, color, pinned, path: projectPath, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('更新项目包含不支持的字段。');
    const existing = host.store.listProjectsView().find(p => p.id === projectId);
    if (!existing) throw new Error('保存的项目不存在。');

    // Validate metadata fields up front before any engine disconnect or repoint.
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error('项目名称不能为空。');
    if (icon !== undefined) validateProjectIcon(icon);
    if (color !== undefined) validateProjectColor(color);
    if (pinned !== undefined && typeof pinned !== 'boolean') throw new Error('项目置顶参数无效。');

    let repointTarget = null;
    if (projectPath !== undefined) {
      const resolved = await host.store.resolveProjectPath(projectPath);
      const normExisting = path.normalize(existing.path);
      const normResolved = path.normalize(resolved);
      const samePath = process.platform === 'win32'
        ? normExisting.toLowerCase() === normResolved.toLowerCase()
        : normExisting === normResolved;
      if (!samePath) {
        const conflict = host.store.listProjectsView().find(p => {
          if (p.id === projectId) return false;
          const otherNorm = path.normalize(p.path);
          return process.platform === 'win32'
            ? otherNorm.toLowerCase() === normResolved.toLowerCase()
            : otherNorm === normResolved;
        });
        if (conflict) throw new Error(`该目录已被项目「${conflict.name}」使用，请另选目录。`);
        // Pre-validate workspace path and provider endpoints against open V3 policy before disconnecting any live engine.
        if (!path.isAbsolute(resolved) || /[\x00-\x1f]/.test(resolved)) {
          throw new Error('工作目录必须是已存在的绝对路径。');
        }
        if (resolved.split(/[\\/]+/).some(part => /^\.codex(?:-switcher)?$/i.test(part))) {
          throw new Error('请使用业务项目目录，不能把现有 Codex 的配置目录作为工作目录。');
        }
        for (const record of Object.values(host.store.index.profiles).filter(r => r.projectId === projectId)) {
          validateProviderEndpoint(record.settings.baseUrl);
        }
        repointTarget = resolved;
      }
    }

    if (repointTarget) {
      if (existing.worktree) throw new Error('受管工作树的目录由 Git 登记，无法重新定位。');
      const isSelectedProject = host.store.selected?.projectId === projectId;
      const loadedForProject = [...host.loadedContexts.keys()].filter(tid => {
        const ctx = host.store.selected ? host.threadProjectContext(host.store.selected, tid) : null;
        return ctx?.projectId === projectId;
      });
      const runningInProject = [...host.runningTurns.keys()].some(tid => {
        const ctx = host.store.selected ? host.threadProjectContext(host.store.selected, tid) : null;
        return ctx?.projectId === projectId;
      });
      const needsEngineRestart = isSelectedProject || loadedForProject.length > 0;
      if (
        runningInProject
        || (needsEngineRestart && host.runningTurns.size > 0)
        || host.projectSnapshotBusy
        || host.pendingSubmission
        || host.compaction?.status === 'running'
      ) {
        throw new Error('该项目的对话正在运行任务或备份中，请等结束后再更换源文件夹。');
      }
      const connected = host.phase === 'ready' && host.rpc && !host.rpc.closed;
      if (needsEngineRestart && !connected && host.phase !== 'disconnected') {
        throw new Error('请在引擎连接完成后再更换源文件夹。');
      }
      const shouldRestart = needsEngineRestart && connected;
      if (shouldRestart) await host.disconnect();

      let repointed = false;
      try {
        await host.store.repointProject(projectId, repointTarget);
        repointed = true;
        await host.store.updateProject(projectId, { name, icon, color, pinned });
      } catch (err) {
        if (repointed) {
          await host.store.repointProject(projectId, existing.path).catch(() => {});
        }
        if (shouldRestart) {
          await host.connect().catch(() => {});
        }
        host.publish();
        throw err;
      }

      // Clear stale loaded thread contexts & reattach project knowledge bucket so cwd never drifts.
      for (const tid of loadedForProject) host.loadedContexts.delete(tid);
      if (isSelectedProject) {
        await host.loadExtensions().catch(() => {});
      }
      await host.knowledge.attachProject(projectId, repointTarget);
      await host.workspace.revokeUnauthorizedRoot();
      await this.syncManagedConfigsAfterProjectChange();
      host.localConversations.revision++;
      host.localConversations.emit('change');
      host.clearIssue();
      host.publish();

      if (shouldRestart) {
        try {
          await host.connect();
        } catch (err) {
          host.publish();
          throw new Error(`项目已保存，但自动重连引擎失败：${err?.message || '请稍后重试连接'}`, { cause: err });
        }
      }
      return host.state();
    }

    await host.store.updateProject(projectId, { name, icon, color, pinned });
    host.publish();
    return host.state();
  }

  async projectRemove({ projectId, cleanupInvalid = false, ...other }, removedWorktree = false) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('删除项目包含不支持的字段。');
    if (typeof cleanupInvalid !== 'boolean') throw new Error('清理参数无效。');
    if (!cleanupInvalid && host.store.index.projects[projectId]?.worktree) throw new Error('请在改动审阅中移除受管工作树。');
    if (cleanupInvalid && host.runningTurns.size && !removedWorktree) {
      throw Object.assign(new Error('当前有后台任务正在运行，请等任务结束后再清理失效目录。'), { code: 'THREAD_RUNNING' });
    }
    const previousProjectId = host.store.selected?.projectId ?? null;
    await host.store.removeProject(projectId, { cleanupInvalid });
    await host.workspace.revokeUnauthorizedRoot();
    await this.syncManagedConfigsAfterProjectChange();
    if (cleanupInvalid) {
      const nextPid = host.store.selected?.projectId ?? null;
      const nextProject = nextPid ? host.store.listProjectsView().find(p => p.id === nextPid) : null;
      if (nextProject && nextProject.id !== previousProjectId) {
        await host.knowledge.attachProject(nextProject.id, nextProject.path);
        if (host.phase === 'disconnected') await host.loadExtensions();
      }
      host.localConversations.revision++;
      host.localConversations.emit('change');
    }
    host.publish();
    return host.state();
  }

  async threadMoveProject({ threadId, projectId, path: directoryPath, unpin = false, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('迁移会话目录包含不支持的字段。');
    const record = host.store.selected;
    if (!record) throw new Error('请先保存连接后再操作会话。');
    const entry = host.store.thread(record, threadId);
    if (host.runningTurns.has(threadId)) {
      throw Object.assign(new Error(`「${entry.title || '该对话'}」正在运行任务，完成后再跨目录移动。`), { code: 'THREAD_RUNNING', threadId });
    }
    const connected = host.phase === 'ready' && host.rpc && !host.rpc.closed;
    if (!connected && host.phase !== 'disconnected') {
      throw new Error('引擎正在连接或断开中，请稍后再移动对话。');
    }
    const previousCtx = host.threadProjectContext(record, threadId);
    const currentProjectId = entry.projectId === null ? null : (entry.projectId ?? record.projectId ?? null);
    let targetProjectId = projectId ?? null;
    let targetProject = null;

    if (typeof directoryPath === 'string' && directoryPath.trim()) {
      const resolved = await host.store.resolveProjectPath(directoryPath).catch(() => {
        throw Object.assign(new Error('所选目录在磁盘上已不存在，已保持当前工作区不受影响。'), { code: 'PROJECT_PATH_INVALID' });
      });
      const created = await host.store.createProject({ name: path.basename(resolved) || resolved, path: resolved });
      targetProjectId = created.id;
      targetProject = host.store.listProjectsView().find(p => p.id === targetProjectId);
    } else if (targetProjectId !== null) {
      targetProject = host.store.listProjectsView().find(p => p.id === targetProjectId);
      if (!targetProject || !isDirectoryPath(targetProject.path)) {
        throw Object.assign(new Error('所选目录在磁盘上已不存在，已保持当前工作区不受影响。'), { code: 'PROJECT_PATH_INVALID', projectId: targetProjectId });
      }
    }

    const sameProject = currentProjectId === targetProjectId;
    if (unpin && entry.pinned) delete entry.pinned;
    if (sameProject) {
      const hadOnce = !targetProject && Boolean(host.directoryGrants?.getOnceThread(threadId));
      if (hadOnce) host.directoryGrants.clearOnceThread(threadId);
      if (unpin || hadOnce) {
        if (unpin) await host.store.save();
        host.localConversations.revision++;
        host.localConversations.emit('change');
        host.publish();
      }
      return host.state();
    }

    if (targetProject) {
      const isActive = host.activeThread === threadId;
      const fixedTools = (host.mcp?.index.servers ?? []).some(server => server.enabled
        && !([FOUNDATION_ID, BROWSER_MCP_ID].includes(server.id) && server.args?.at(-1) === '@session-cwd'));
      const restart = isActive && connected && fixedTools && path.relative(host.engineWorkspace, targetProject.path) !== '';
      if (restart && host.runningTurns.size) {
        throw Object.assign(new Error('当前连接的工具绑定了原项目，请等其他后台任务结束后再跨目录移动。'), { code: 'THREAD_RUNNING', threadId });
      }
      if (restart) await host.disconnect();
      entry.projectId = targetProjectId;
      host.directoryGrants?.clearOnceThread(threadId);
      const switchedAt = new Date().toISOString();
      entry.lastDirSwitch = {
        fromPath: previousCtx.workspacePath,
        toPath: targetProject.path,
        toName: targetProject.name,
        switchedAt,
      };
      // Hydrate unloaded local reading copy before appending the directory-switch anchor so history is never overwritten.
      let baseItems = host.items.get(threadId);
      if (!baseItems) {
        const cached = await host.localConversations.invoke('conversationRead', { profileId: record.id, threadId }, host.secrets()).catch(() => null);
        baseItems = Array.isArray(cached?.items) ? cached.items : [];
      }
      const items = [...baseItems];
      items.push({
        id: `dir-switch-${randomUUID()}`,
        type: 'dirSwitch',
        role: 'activity',
        status: 'completed',
        phase: targetProject.name,
        cwd: targetProject.path,
        text: `已切换目录 → ${targetProject.name} · 已重载项目规则与 Git`,
      });
      host.items.set(threadId, items);
      host.localConversations.observe(record, threadId, items, host.secrets());
      await host.store.save();
      if (isActive) {
        await host.store.assignProjectToSelected(targetProjectId);
        await host.knowledge.attachProject(targetProjectId, targetProject.path);
        if (!connected) await host.loadExtensions();
      }
      if (restart) await host.connect();
    } else {
      // Unbind from project -> moves conversation to 「最近」 and clears stale dirSwitch anchor.
      host.directoryGrants?.clearOnceThread(threadId);
      entry.projectId = null;
      delete entry.lastDirSwitch;
      host.loadedContexts.delete(threadId);
      await host.store.save();
    }

    host.localConversations.revision++;
    host.localConversations.emit('change');
    host.publish();
    return host.state();
  }

  async threadFork({ threadId, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('创建对话分叉包含不支持的字段。');
    const record = host.store.selected;
    if (!record) throw new Error('请先保存连接后再分叉会话。');
    const source = host.store.thread(record, threadId);
    if (host.phase !== 'ready' || !host.rpc || host.rpc.closed) {
      await host.connect();
    }
    const { rpc } = host.requireConnection();
    const epoch = host.connectionEpoch;
    // Load visible items from memory or local cache to seed fork context.
    let sourceItems = host.items.get(threadId);
    if (!sourceItems?.length) {
      const cached = await host.localConversations.invoke('conversationRead', { profileId: record.id, threadId }, host.secrets()).catch(() => null);
      sourceItems = cached?.items ?? [];
    }
    const forkSummary = makeForkSummary(sourceItems, host.secrets(), 4000);
    const targetProjectId = source.projectId === null ? null : (source.projectId ?? record.projectId);
    const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
    if (!isDirectoryPath(workspacePath)) {
      throw Object.assign(new Error('所选目录在磁盘上已不存在，已保持当前工作区不受影响。'), { code: 'PROJECT_PATH_INVALID' });
    }
    const model = host.relaySelection ? host.effectiveModel(record, threadId) : source.model ?? host.effectiveModel(record, threadId);
    const permission = source.permission;
    const policy = permission ? executionPolicy({ ...record.settings, executionMode: permission }) : null;
    const syntheticEntry = { ...source, forkSummary };
    const options = {
      ...host.threadOptions(record, threadId),
      cwd: workspacePath,
      developerInstructions: host.knowledgeService.taskContext(workspacePath, projectId, syntheticEntry).instructions,
    };
    const params = {
      ...options,
      model,
      ephemeral: false,
      ...(policy ? { approvalPolicy: policy.approval, sandbox: policy.sandbox } : {}),
    };
    const target = host.relaySelection?.target(record, source, model);
    const result = target ? await host.conversationEngines.open(record, params, target) : await rpc.startThread(params);
    host.assertConnection(epoch, record, rpc);
    await host.store.addThread(record, result.thread, source.model, source.reasoning, source.permission, targetProjectId, Boolean(source.analysisOnly), undefined, source.modelChoice);
    const forked = host.store.thread(record, result.thread.id);
    if (target) forked.contextRelayId = host.relaySelection.lastRelay(record, source) ?? target.choice.relayId;
    const baseTitle = (source.title || '新聊天').replace(/（分叉）$/, '');
    forked.title = `${baseTitle}（分叉）`.slice(0, 120);
    if (forkSummary) forked.forkSummary = forkSummary;
    if (targetProjectId === null) forked.projectId = null;
    await host.store.save();
    const clonedItems = structuredClone(sourceItems).map(item => ({ ...item, id: `fork-${item.id}` }));
    clonedItems.push({
      id: `fork-anchor-${randomUUID()}`,
      type: 'dirSwitch',
      role: 'activity',
      status: 'completed',
      phase: '分叉',
      text: `已从「${source.title || '原对话'}」创建对话分叉 · 保留原上下文`,
    });
    host.activeThread = forked.id;
    host.items.set(forked.id, clonedItems);
    host.localConversations.observe(record, forked.id, clonedItems, host.secrets());
    if (host.isConnection(epoch, record, rpc)) {
      host.loadedContexts.set(forked.id, host.knowledgeService.taskContext(workspacePath, projectId, forked).digest);
    }
    host.localConversations.revision++;
    host.localConversations.emit('change');
    host.clearIssue();
    host.publish();
    return host.state();
  }

  snapshotProject(projectId) {
    const project = this.host.store.index.projects[projectId];
    if (!project) throw new Error('项目登记不存在，请重新选择项目。');
    return { id: project.id, name: project.name, path: project.mounts[LOCAL_DEVICE] };
  }

  assertSnapshotIdle() {
    const host = this.host;
    if (host.runningTurns.size || host.projectSnapshotBusy || host.phase === 'connecting'
      || host.workspace.snapshot()?.terminal?.status === 'running') {
      throw new Error('请先停止当前任务和项目终端，再预览或恢复项目文件。');
    }
  }

  async projectSnapshotList({ projectId = this.host.store.selected?.projectId, ...other } = {}) {
    if (Object.keys(other).length) throw new Error('恢复点查询参数无效。');
    const project = this.snapshotProject(projectId);
    return {
      project,
      snapshots: await this.host.projectSnapshots.list(project.id),
      limits: PROJECT_SNAPSHOT_LIMITS,
      backupRoot: this.host.projectSnapshots.root,
    };
  }

  async projectSnapshotPreview({ projectId, id, ...other }) {
    if (Object.keys(other).length) throw new Error('恢复预览参数无效。');
    this.assertSnapshotIdle();
    const project = this.snapshotProject(projectId);
    return this.host.projectSnapshots.preview({ id, projectId, root: project.path });
  }

  async projectSnapshotRestore({ projectId, id, token, paths, ...other }) {
    const host = this.host;
    if (Object.keys(other).length) throw new Error('恢复参数无效。');
    if (paths !== undefined && (!Array.isArray(paths) || paths.some(item => typeof item !== 'string' || !item))) {
      throw new Error('恢复文件列表参数无效。');
    }
    this.assertSnapshotIdle();
    const project = this.snapshotProject(projectId);
    const partial = Array.isArray(paths) && paths.length > 0;
    // Full-directory swap requires disconnecting the idle engine so Windows releases directory handles.
    if (!partial && host.phase !== 'disconnected') await host.disconnect();
    host.projectSnapshotBusy = true;
    host.publish();
    try {
      const result = await host.projectSnapshots.restore({ id, projectId, root: project.path, token, paths: partial ? paths : null });
      host.clearIssue();
      return result;
    } finally {
      host.projectSnapshotBusy = false;
      host.publish();
    }
  }
}
