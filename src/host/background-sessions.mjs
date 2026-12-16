import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertSafeAbsolutePath } from '../workspace-files.mjs';
import { assertNoLinks, LOCAL_DEVICE } from '../profile-store.mjs';
import { redact } from '../policy.mjs';
import { containsDirectory } from './engine-verifier.mjs';

const requestError = (message, status = 403) => Object.assign(new Error(message), { httpStatus: status });
const samePath = (first, second) => path.relative(first, second) === '';

export const DEFAULT_SUMMARY_REPLY_LIMIT = 16_000;
export const MAX_UNCLIPPED_REPLY_CHARS = 1_048_576; // 1 MiB safe ceiling for unclipped replies

function sliceHeadSafe(text, maxLen) {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function sliceTailSafe(text, maxLen) {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  const firstCode = text.charCodeAt(start);
  if (firstCode >= 0xDC00 && firstCode <= 0xDFFF) start += 1;
  return text.slice(Math.min(text.length, start));
}

export class BackgroundSessions {
  constructor(host) {
    this.host = host;
    this.runs = new Map();
  }

  async resolveRegisteredProject(projectId, projectPath) {
    const { store } = this.host;
    let requested;
    try {
      if (projectPath !== undefined) requested = assertSafeAbsolutePath(projectPath);
    } catch {
      throw requestError('只允许使用已登记的本地项目目录。');
    }
    const project = store.listProjectsView().find(item => item.path
      && (projectId === undefined || item.id === projectId)
      && (requested === undefined || samePath(item.path, requested)));
    if ((!projectId && !requested) || !project || !store.index.projects[project.id]?.workspaceConfirmed) {
      return null;
    }
    return project;
  }

  async verifyProjectDir(project) {
    const { store } = this.host;
    try {
      await assertNoLinks(project.path);
      const actual = await store.resolveProjectPath(project.path);
      if (!samePath(project.path, actual)) throw new Error('无效项目。');
      if (project.id && containsDirectory(store.root, actual) && !samePath(path.join(store.root, 'workspace'), actual)) {
        await this.host.projectService.worktrees.repositories(project);
      }
    } catch {
      throw requestError('已登记项目目录不可用或已改变。');
    }
    return { ...project, mounts: { [LOCAL_DEVICE]: project.path } };
  }

  async project(projectId, projectPath) {
    const project = await this.resolveRegisteredProject(projectId, projectPath);
    if (!project) throw requestError('只允许使用已登记的本地项目目录。');
    return this.verifyProjectDir(project);
  }

  enqueue(action) {
    const host = this.host;
    const run = host.queue.then(() => {
      if (host.closed) throw requestError('应用正在退出。', 503);
      return action();
    });
    host.queue = run.catch(() => {});
    return run;
  }

  async dispatch({ projectId, projectPath, prompt, model, reasoningEffort, permission = 'project', title, caller }, authorize = () => {}) {
    const host = this.host;
    let dynamicGrant = null;
    let pinnedConnection = null;
    if (projectId === undefined && projectPath !== undefined) {
      const existing = await this.resolveRegisteredProject(undefined, projectPath);
      if (!existing && host.directoryGrants) {
        authorize();
        // Pin the active connection/profile before releasing the turn to user confirmation
        // so switching profiles while the modal is open can never dispatch to a different account.
        const initialRecord = host.store.selected;
        const initialEpoch = host.connectionEpoch;
        if (!initialRecord) throw requestError('当前尚未连接可用的中转配置。', 503);
        pinnedConnection = { record: initialRecord, epoch: initialEpoch };
        dynamicGrant = await host.directoryGrants.request({ caller, projectPath, permission });
        authorize();
      }
    }
    return this.enqueue(async () => {
      authorize();
      if (pinnedConnection && (host.store.selected !== pinnedConnection.record || host.connectionEpoch !== pinnedConnection.epoch)) {
        throw requestError('等待目录授权期间连接或账号已切换，已取消本次派单。', 409);
      }
      let project;
      let isOnceGrant = false;
      if (dynamicGrant) {
        if (dynamicGrant.decision === 'allow_and_add') {
          let existing = await this.resolveRegisteredProject(undefined, dynamicGrant.projectPath);
          if (!existing) {
            const created = await host.store.createProject({ name: dynamicGrant.projectName, path: dynamicGrant.projectPath });
            host.store.index.projects[created.id].workspaceConfirmed = true;
            await host.store.save();
            host.publish();
            existing = await this.resolveRegisteredProject(created.id, dynamicGrant.projectPath);
          }
          if (!existing) throw requestError('无法登记已授权的项目目录。', 500);
          project = await this.verifyProjectDir(existing);
        } else {
          isOnceGrant = true;
          project = await this.verifyProjectDir({ id: null, name: dynamicGrant.projectName, path: dynamicGrant.projectPath });
        }
      } else {
        project = await this.project(projectId, projectPath);
      }
      authorize();
      const { record } = host.requireConnection();
      // Background jobs are authorized against the original profile.
      model ??= host.store.index.conversationDefaults?.model ?? record.settings.model;
      authorize({ model, reasoningEffort, permission });
      if (permission !== 'read-only') host.turnCoordinator.requireHeavySlot();
      const session = await host.turnCoordinator.newThread({
        model, reasoningEffort, permission,
      }, { project, title });
      if (isOnceGrant) {
        host.directoryGrants?.registerOnceThread(session.threadId, project);
      }
      try {
        authorize();
        if (isOnceGrant) await this.verifyProjectDir(project);
        else await this.project(project.id, project.path);
        authorize();
        return await this.send(session, prompt, permission, authorize);
      } catch (error) {
        if (isOnceGrant) host.directoryGrants?.clearOnceThread(session.threadId);
        error.session = session;
        throw error;
      }
    });
  }

  async lookup(threadId) {
    const host = this.host;
    const record = host.store.selected;
    const thread = record?.threads.find(item => item.id === threadId);
    if (!thread || thread.archived) throw requestError('当前连接中找不到可用的会话。', 404);
    let project;
    if (thread.projectId) {
      project = await this.project(thread.projectId);
      if (host.store.selected !== record || thread.projectId !== project.id || thread.archived) {
        throw requestError('会话所在连接或项目已改变。', 409);
      }
    } else {
      const once = host.directoryGrants?.getOnceThread(threadId);
      if (!once) throw requestError('该会话没有已登记的项目。');
      project = await this.verifyProjectDir(once);
      if (host.store.selected !== record || thread.archived) {
        throw requestError('会话所在连接或项目已改变。', 409);
      }
    }
    return { record, project, thread, permission: host.effectiveSettings(record, threadId).executionMode };
  }

  /**
   * Read persisted thread items from V3 SQLite (`host.primaryDb`) if available.
   * @param {object} record
   * @param {string} threadId
   * @returns {Array<object>}
   */
  loadSqliteItems(record, threadId) {
    const db = this.host?.primaryDb;
    if (!db?.db || db.closed || !threadId) return [];
    try {
      const session = (record?.id ? db.findSessionByLegacy(record.id, threadId) : null)
        ?? db.findSessionByExternalThread(threadId)
        ?? db.getSession(threadId);
      if (!session) return [];
      const rows = db.getSessionMessages(session.id, { limit: 500, hydrateBlobs: true });
      return rows.map(msg => ({
        ...(msg.meta && typeof msg.meta === 'object' ? msg.meta : {}),
        id: msg.meta?.originalId ?? msg.id,
        turnId: msg.turnId ?? null,
        type: msg.kind || (msg.role === 'user' ? 'userMessage' : 'agentMessage'),
        role: msg.role || (msg.kind === 'userMessage' ? 'user' : 'assistant'),
        status: msg.status ?? 'completed',
        text: msg.text ?? '',
      }));
    } catch {
      return [];
    }
  }

  /**
   * Read the current status, verification summary, and reply text of a session.
   * Pass `{ fullReply: true }` or `{ maxReplyLength }` to retrieve unclipped replies beyond 16,000 chars.
   * @param {string} threadId
   * @param {(ctx?: object) => void} authorize
   * @param {{ fullReply?: boolean, maxReplyLength?: number }} [options]
   */
  async status(threadId, authorize, options = {}) {
    return this.enqueue(async () => {
      const host = this.host;
      const { record, project, permission } = await this.lookup(threadId);
      authorize({ permission });
      const submissionEntry = Object.entries(record.submissions ?? {}).findLast(([, item]) => item.threadId === threadId && !item.kind);
      const submissionId = submissionEntry?.[0] ?? null;
      const submission = submissionEntry?.[1];
      const live = host.runningTurns.has(threadId);
      let stored = [];
      if (!host.items.has(threadId)) {
        stored = this.loadSqliteItems(record, threadId);
        if (!stored.length) {
          stored = await host.localConversations.load(record).then(data => data.entries.get(threadId)?.items ?? []).catch(() => []);
        }
      }
      authorize({ permission });
      const items = host.items.get(threadId) ?? stored;
      const branch = await host.projectService.gitWorkspace(project.path, ['branch', '--show-current']).catch(() => '');
      authorize({ permission });
      const limit = options?.fullReply === true
        ? MAX_UNCLIPPED_REPLY_CHARS
        : (Number.isSafeInteger(options?.maxReplyLength) && options.maxReplyLength > 0
          ? Math.min(MAX_UNCLIPPED_REPLY_CHARS, options.maxReplyLength)
          : DEFAULT_SUMMARY_REPLY_LIMIT);
      const formatted = this.formatReply(items, limit);
      const verification = this.summarizeVerification(items, { live, submission, submissionId });
      return {
        threadId, profileId: record.id, projectPath: project.path, projectName: project.name,
        status: live ? 'running' : !submission ? 'idle' : submission.status === 'completed' ? 'completed' : 'error',
        reply: formatted.text,
        replyTruncated: formatted.truncated,
        replyTotalLength: formatted.totalLength,
        verification,
        changedFiles: new Set(items.filter(item => item.type === 'fileChange').flatMap(item => (item.changes ?? []).map(change => change.path)).filter(Boolean)).size,
        branch: branch || null,
      };
    });
  }

  async message(threadId, prompt, authorize) {
    return this.enqueue(async () => {
      const host = this.host;
      const { record, project, permission, thread } = await this.lookup(threadId);
      const model = host.effectiveModel(record, threadId);
      const reasoningEffort = thread.reasoning?.model === model ? thread.reasoning.effort : record.settings.reasoningEffort;
      authorize({ permission, model, reasoningEffort });
      if (host.runningTurns.has(threadId)) throw requestError('会话正在运行，请在完成后续发。', 409);
      return this.send({ threadId, profileId: record.id, projectPath: project.path, projectName: project.name }, prompt, permission, authorize);
    });
  }

  /**
   * Format the latest agent reply with secret redaction and an optional char limit.
   * Handles `limit <= 0` safely (never expanding to 1 MiB) and avoids splitting UTF-16 surrogate pairs.
   * @param {Array<object>} items
   * @param {number} [limit]
   * @returns {{ text: string, truncated: boolean, totalLength: number }}
   */
  formatReply(items, limit = DEFAULT_SUMMARY_REPLY_LIMIT) {
    const answer = items.findLast(item => item.type === 'agentMessage');
    const clean = redact(String(answer?.text ?? ''), this.host.secrets())
      .replace(/<(?:think|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|reasoning)>|$)/gi, '');
    if (limit === undefined || limit === null) limit = DEFAULT_SUMMARY_REPLY_LIMIT;
    if (typeof limit !== 'number' || Number.isNaN(limit)) limit = DEFAULT_SUMMARY_REPLY_LIMIT;
    if (limit <= 0) {
      return { text: '', truncated: clean.length > 0, totalLength: clean.length };
    }
    const safeLimit = limit === Infinity
      ? MAX_UNCLIPPED_REPLY_CHARS
      : Math.min(MAX_UNCLIPPED_REPLY_CHARS, Math.floor(limit));
    if (clean.length <= safeLimit) {
      return { text: clean, truncated: false, totalLength: clean.length };
    }
    const headLen = Math.min(4000, Math.floor(safeLimit * 0.25));
    let tailLen = Math.max(0, safeLimit - headLen - 64);
    let marker = '';
    for (let pass = 0; pass < 2; pass++) {
      const omitted = Math.max(0, clean.length - headLen - tailLen);
      marker = `\n\n[...中间已省略 ${omitted} 字符，已保留开头与末尾关键结果...]\n\n`;
      tailLen = Math.max(0, safeLimit - headLen - marker.length);
    }
    if (marker.length >= safeLimit) {
      return { text: sliceHeadSafe(clean, safeLimit), truncated: true, totalLength: clean.length };
    }
    const combined = sliceHeadSafe(clean, headLen) + marker + (tailLen > 0 ? sliceTailSafe(clean, tailLen) : '');
    return { text: sliceHeadSafe(combined, safeLimit), truncated: true, totalLength: clean.length };
  }

  /**
   * Retrieve the full unclipped agent reply up to `MAX_UNCLIPPED_REPLY_CHARS`.
   * @param {Array<object>} items
   * @returns {string}
   */
  fullReply(items) {
    return this.formatReply(items, MAX_UNCLIPPED_REPLY_CHARS).text;
  }

  reply(items) {
    return this.formatReply(items).text;
  }

  summarizeVerification(items, { live, submission, submissionId = null }) {
    const secrets = this.host.secrets();
    const turnId = submission?.turnId ?? null;
    let startIdx = -1;
    if (submissionId) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]?.type === 'userMessage' && items[i]?.clientId === submissionId) { startIdx = i + 1; break; }
      }
    }
    if (startIdx < 0 && turnId) {
      const firstMatchingIdx = items.findIndex(item => item?.turnId === turnId);
      if (firstMatchingIdx >= 0) {
        // Walk back to the end of the previous turn (an item from a different turnId or a prior turn's agentMessage),
        // so untagged early failures and same-turn steering userMessages stay inside the current turn.
        let boundary = firstMatchingIdx;
        while (boundary > 0) {
          const prev = items[boundary - 1];
          if (prev?.turnId && prev.turnId !== turnId) break;
          if (prev?.type === 'agentMessage') break;
          boundary--;
        }
        startIdx = boundary;
      }
    }
    if (startIdx < 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]?.type === 'userMessage') { startIdx = i + 1; break; }
      }
    }
    const sliced = startIdx >= 0 ? items.slice(startIdx) : items;
    const turnItems = turnId
      ? sliced.filter(item => !item?.turnId || item.turnId === turnId)
      : sliced;
    const failedCommands = [];
    let completedCommands = 0;
    let failedFileChanges = 0;
    for (const item of turnItems) {
      if (item?.type === 'commandExecution') {
        const failed = item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
        if (failed) {
          failedCommands.push({
            command: redact(String(item.command ?? ''), secrets).replace(/\s+/g, ' ').trim().slice(0, 200),
            exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
            status: item.status ?? 'failed',
          });
        } else if (item.status === 'completed') {
          completedCommands++;
        }
      } else if (item?.type === 'fileChange' && item.status === 'failed') {
        failedFileChanges++;
      }
    }
    const status = live ? 'pending'
      : !submission ? 'unverified'
      : submission.status !== 'completed' ? 'failed'
      : (failedCommands.length > 0 || failedFileChanges > 0) ? 'issues_found'
      : completedCommands > 0 ? 'passed'
      : 'unverified';
    return {
      status,
      failedCommands: failedCommands.length,
      failedFileChanges,
      completedCommands,
      failures: failedCommands.slice(-5),
    };
  }

  async send(session, prompt, permission, authorize) {
    const host = this.host;
    const { threadId, profileId } = session;
    const { rpc, record } = host.requireConnection();
    const epoch = host.connectionEpoch;
    const background = {
      permission, blocked: false, projectPath: session.projectPath,
      beforeDispatch: async values => {
        const { project } = await this.lookup(threadId);
        if (!samePath(project.path, session.projectPath)) throw requestError('会话的项目目录已改变。', 409);
        authorize(values);
      },
    };
    const requestId = randomUUID();
    this.runs.set(threadId, background);
    let accepted;
    try {
      accepted = await host.turnCoordinator.send({ threadId, text: prompt, requestId }, background);
    } catch (error) {
      this.runs.delete(threadId);
      throw error;
    }
    const completion = new Promise(resolve => {
      const check = () => {
        if (host.isConnection(epoch, record, rpc) && host.runningTurns.has(threadId)) return;
        host.off('state', check);
        this.runs.delete(threadId);
        const success = record.submissions[requestId]?.status === 'completed';
        const status = background.blocked ? 'blocked' : success ? 'completed' : 'error';
        const summary = background.blocked ? background.blockReason || '无人值守时自动拒绝了越界审批。' : success
          ? this.reply(host.items.get(threadId) ?? []) || '会话已完成。' : '会话运行失败或已中断。';
        resolve({ status, summary });
      };
      host.on('state', check);
      check();
    });
    const model = host.effectiveModel(record, threadId);
    const projectName = session.projectName ?? host.store.listProjectsView().find(project => samePath(project.path, session.projectPath))?.name;
    return { ...session, projectName, model, status: accepted.status === 'accepted' ? 'running' : accepted.status === 'completed' ? 'completed' : 'error', completion };
  }
}
