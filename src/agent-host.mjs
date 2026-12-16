import fs from 'node:fs/promises';
import { constants as fsConstants, readFileSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { hostname } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ProfileStore, acquireRuntimeLock } from './profile-store.mjs';
import { RUNTIME_FORMAT_FILE } from './runtime-format.mjs';
import { KnowledgeStore } from './knowledge-store.mjs';
import { AutoMemoryService } from './auto-memory.mjs';
import { CodexAppServerDriver } from './host/engine-driver.mjs';
import { UserQuestions } from './host/user-questions.mjs';
import { IntentLedger } from './intent-ledger.mjs';
import { ENGINE_ID, redact, validateKey, executionPolicy, validateProviderEndpoint, validateWireApi } from './v3/provider-policy.mjs';
import { RelayCompactCache } from './relay-compact.mjs';
import { MODEL_ID } from './relay-models.mjs';
import { Workspace, WORKSPACE_METHODS } from './workspace.mjs';
import { describeIssue, projectTokenUsage } from './connection-status.mjs';
import { mcpTokenEnv } from './mcp-store.mjs';
import { DraftStore } from './draft-store.mjs';
import { FollowupStore } from './followup-store.mjs';
import { HistoryArchives, HISTORY_METHODS } from './history-archives.mjs';
import { LocalConversations, LOCAL_CONVERSATION_METHODS } from './local-conversations.mjs';
import { scrubStoredText } from './v3/sqlite-store.mjs';
import { TheCodeDaemon } from './v3/daemon.mjs';
import { ENGINE_CAPABILITIES, normalizeEngineKind } from './v3/engine-adapter.mjs';
import { resolveEffectiveEngineKind } from './v3/engine-pool.mjs';
import { ACP_PRESETS } from './v3/acp-adapter.mjs';
import { importLegacyDataReadOnly, readLegacyCatalogMetadata } from './v3/legacy-importer.mjs';
import { runNativeReadOnlyTool } from './v3/native-tools.mjs';
import {
  COMPONENT_ENGINE,
  COMPONENT_BROWSER,
  COMPONENT_CATALOG,
  getComponentStatus,
  installComponent,
  verifyComponentIntegrity,
  resolveComponentsDir,
  resolveDefaultChecksumsFile,
} from './component-installer.mjs';
import { projectExecutionItem, finishExecutionTurn } from './execution-items.mjs';
import { ProjectSnapshots, PROJECT_SNAPSHOT_LIMITS } from './project-snapshots.mjs';
import { LocalBridge, LOCAL_BRIDGE_METHODS } from './local-bridge.mjs';
import { RemoteNode, REMOTE_NODE_METHODS } from './host/remote-node.mjs';
import { AutoTitleService } from './auto-title.mjs';
import { CLIENT_ROOT, CLIENT_VERSION, BUILD_IDENTITY, runtimeLayout, PROJECT_ROOT, RUNTIME_ROOT, ENGINE_PATH, containsDirectory, emptyCatalog, emptyCompaction, isDirectoryPath, needsSubmissionReview, staleConnection, verifyEngine } from './host/engine-verifier.mjs';
import { ExtensionService } from './host/extension-service.mjs';
import { ProjectService } from './host/project-service.mjs';
import { WORKTREE_METHODS } from './worktree-manager.mjs';
import { KnowledgeService } from './host/knowledge-service.mjs';
import { ModelService } from './host/model-service.mjs';
import { RelaySelection, relayId } from './host/relay-selection.mjs';
import { RelayHealthTracker, probeRelayLatency, queryRelayBalance } from './relay-health.mjs';
import { buildSanitizedDiagnosticBundle } from './diagnostic-bundle.mjs';
import { ConversationEngines } from './host/conversation-engines.mjs';
import { TurnCoordinator } from './host/turn-coordinator.mjs';
import { BackgroundSessions } from './host/background-sessions.mjs';
import { DirectoryGrants } from './host/directory-grants.mjs';
import { Automations, AUTOMATION_METHODS } from './automations.mjs';

export { CLIENT_ROOT, CLIENT_VERSION, BUILD_IDENTITY, runtimeLayout, PROJECT_ROOT, RUNTIME_ROOT, ENGINE_PATH };
export { AUTOMATION_METHODS };

const execFileAsync = promisify(execFile);
const ACTIVE_PROVIDER_KV_KEY = 'active_provider_id';
const PROVIDER_ENGINE_KINDS_KV_KEY = 'provider_engine_kinds';
const LEGACY_MIGRATED_KV_KEY = 'legacy_in_place_migrated';
const LEGACY_METADATA_KV_KEY = 'legacy_catalog_metadata';
const COMPONENT_PROGRESS_THROTTLE_MS = 120;
const OFFICIAL_PROVIDER_DOMAINS = Object.freeze([
  'openai.com',
  'chatgpt.com',
  'openai.org',
  'anthropic.com',
  'googleapis.com',
  'generativelanguage.googleapis.com',
]);
const COMPONENT_METHODS = new Set(['componentsStatus', 'componentInstall', 'componentCancel', 'componentVerify']);
const CONTROL_METHODS = new Set([
  'interrupt', 'disconnect', 'forgetKey', 'steer', 'answerQuestions', 'resolveDirectoryGrant',
  'probeRelayHealth', 'probeAllRelaysHealth', 'dismissRelayHealthWarning', 'generateDiagnosticBundle',
]);
const DRAFT_METHODS = new Set(['draftList', 'draftSave', 'draftDelete', 'followupList', 'followupSave', 'followupDelete', 'followupHold']);
const CONNECTION_METHODS = new Set(['connect', 'send', 'steer', 'compactThread', 'modelsRefresh', 'modelPreferences', 'setThreadModel', 'setThreadPermission', 'newThread', 'openLocalThread', 'resumeThread', 'approve', 'extensionsRefresh', 'reviewSubmission', 'interrupt', 'retryLastTurn']);
const LOCAL_ERROR_METHODS = new Set([
  'modelChoices', 'setModelChoice',
  'providerList', 'providerUpsert', 'providerDelete',
  'acpConfigList', 'acpConfigUpsert', 'acpConfigDelete', 'engineCapabilities',
  'pluginIsolationStatus', 'pluginRuntimeStatus', 'pluginRuntimeStart', 'pluginRuntimeStop',
  'pluginSecretSet', 'pluginSecretDelete', 'pluginSecretKeys',
  'componentsStatus', 'componentInstall', 'componentCancel', 'componentVerify',
  'answerQuestions',
  'extensionPreview', 'pluginProbe', 'pluginProbeRemote',
  'followupList', 'followupSave', 'followupDelete', 'followupHold', 'saveComposerPreference',
  'projectCreate', 'projectRename', 'projectUpdate', 'projectRepoint', 'projectSwitch', 'projectRemove',
  'projectResumeSummary', 'dismissRecoveryNotice',
  'threadMoveProject', 'threadFork',
  'projectSnapshotList', 'projectSnapshotPreview', 'projectSnapshotRestore',
  ...WORKTREE_METHODS,
  'saveRules', 'saveMemory', 'deleteMemory', 'setExternalPreferenceFile', 'searchMemories', 'readMemories', 'saveChatPosition', 'openLocalThread',
  'probeRelayHealth', 'probeAllRelaysHealth', 'dismissRelayHealthWarning', 'generateDiagnosticBundle',
]);
const STREAM_STATE_FALLBACK_INTERVAL_MS = 500;
const PROJECT_STATE_MAX_BYTES = 16384;
const PROJECT_STATE_SNIPPET_CHARS = 400;
const PROJECT_STATE_NEXT_STEP_CHARS = 200;
const PROJECT_GIT_SUMMARY_TIMEOUT_MS = 1500;
const PROJECT_RESUME_CACHE_TTL_MS = 3000;

/**
 * @typedef {object} HostDeltaPacket
 * @property {number} seq
 * @property {number} sequence
 * @property {number} deltaSequence
 * @property {'item.delta' | 'item.upsert' | 'turn.status'} kind
 * @property {string | null} profileId
 * @property {string | null} threadId
 * @property {string | null} turnId
 * @property {string | null} itemId
 * @property {string | null} field
 * @property {string | null} delta
 * @property {string} [itemType]
 * @property {string} [role]
 * @property {number} [summaryIndex]
 * @property {string} [method]
 * @property {object} [item]
 */

/**
 * @typedef {object} ProjectResumeCommit
 * @property {string} hash
 * @property {string} subject
 * @property {string} relativeTime
 */

/**
 * @typedef {object} ProjectResumeSummary
 * @property {string} projectId
 * @property {string} projectName
 * @property {string | null} branch
 * @property {ProjectResumeCommit | null} latestCommit
 * @property {number} dirtyCount
 * @property {string} stateSnippet
 * @property {string} nextStep
 * @property {string} updatedAt
 */

/**
 * Strip lightweight Markdown formatting for single-line continuation summaries.
 * @param {string} line
 * @returns {string}
 */
function cleanMarkdownSummaryLine(line) {
  return String(line ?? '')
    .replace(/^\s*(?:[-*+]\s+|\d+\.\s+)/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a project's STATE.md into a compact status snippet (~400 chars) and next step.
 * @param {string} raw
 * @param {string[]} secrets
 * @returns {{ stateSnippet: string, nextStep: string }}
 */
function parseProjectStateMarkdown(raw, secrets) {
  const safe = scrubStoredText(String(raw ?? ''), secrets);
  const lines = safe.split(/\r?\n/);
  let section = 'intro';
  const snippetLines = [];
  const nextStepLines = [];
  let snippetLen = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^---+$/.test(trimmed) || trimmed.startsWith('>')) continue;
    const h2 = /^##+\s+(.+)$/.exec(trimmed);
    if (h2) {
      const heading = h2[1].trim();
      if (/^(?:下一步|next(?:\s+steps?)?|todo)/i.test(heading)) section = 'next';
      else if (/^(?:不做|non[- ]?goals?|out of scope)/i.test(heading)) section = 'skip';
      else section = 'body';
      continue;
    }
    if (/^#\s+/.test(trimmed)) continue;
    if (section === 'skip') continue;

    const clean = cleanMarkdownSummaryLine(trimmed);
    if (!clean) continue;
    if (section === 'next' && nextStepLines.length < 2) {
      nextStepLines.push(clean);
    }
    if (snippetLen < PROJECT_STATE_SNIPPET_CHARS) {
      const remaining = PROJECT_STATE_SNIPPET_CHARS - snippetLen - (snippetLines.length ? 1 : 0);
      if (remaining > 0) {
        const piece = clean.length > remaining ? `${clean.slice(0, Math.max(0, remaining - 1)).trimEnd()}…` : clean;
        snippetLines.push(piece);
        snippetLen += piece.length + (snippetLines.length > 1 ? 1 : 0);
      }
    }
  }

  const stateSnippet = snippetLines.join('\n').slice(0, PROJECT_STATE_SNIPPET_CHARS);
  const rawNext = nextStepLines.join(' ').trim() || snippetLines[0] || '';
  const nextStep = rawNext.length > PROJECT_STATE_NEXT_STEP_CHARS
    ? `${rawNext.slice(0, PROJECT_STATE_NEXT_STEP_CHARS - 1).trimEnd()}…`
    : rawNext;
  return { stateSnippet, nextStep };
}

/**
 * Read `<projectRoot>/STATE.md` strictly within the canonical project root,
 * refusing any symlink or escape outside the workspace.
 * @param {string} projectRoot
 * @param {string[]} secrets
 * @returns {Promise<{ stateSnippet: string, nextStep: string }>}
 */
async function readSafeProjectStateFile(projectRoot, secrets) {
  const realRoot = await fs.realpath(projectRoot).catch(() => null);
  if (!realRoot) return { stateSnippet: '', nextStep: '' };
  const statePath = path.join(realRoot, 'STATE.md');
  const linfo = await fs.lstat(statePath).catch(() => null);
  if (!linfo || linfo.isSymbolicLink() || !linfo.isFile() || linfo.nlink !== 1) {
    return { stateSnippet: '', nextStep: '' };
  }
  const realFile = await fs.realpath(statePath).catch(() => null);
  if (!realFile || !containsDirectory(realRoot, realFile)) {
    return { stateSnippet: '', nextStep: '' };
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle = null;
  try {
    handle = await fs.open(statePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.nlink !== 1 || stat.ino !== linfo.ino || stat.dev !== linfo.dev) {
      return { stateSnippet: '', nextStep: '' };
    }
    const bytesToRead = Math.min(stat.size, PROJECT_STATE_MAX_BYTES);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
    const decoder = new StringDecoder('utf8');
    const slice = buffer.subarray(0, bytesRead);
    // Avoid calling decoder.end() on a truncated read so an incomplete trailing
    // multi-byte UTF-8 sequence is cleanly omitted instead of producing U+FFFD.
    const content = bytesRead < stat.size ? decoder.write(slice) : (decoder.write(slice) + decoder.end());
    return parseProjectStateMarkdown(content, secrets);
  } catch {
    return { stateSnippet: '', nextStep: '' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Collect lightweight read-only git status & latest commit metadata without ever
 * executing repository hooks or blocking non-git directories.
 * @param {string} projectRoot
 * @param {string[]} secrets
 * @returns {Promise<{ branch: string | null, latestCommit: ProjectResumeCommit | null, dirtyCount: number }>}
 */
async function readSafeProjectGitSummary(projectRoot, secrets) {
  const realRoot = await fs.realpath(projectRoot).catch(() => null);
  if (!realRoot) return { branch: null, latestCommit: null, dirtyCount: 0 };

  // Refuse symlinked `.git` pointing outside the canonical project root.
  const dotGitPath = path.join(realRoot, '.git');
  const dotGitStat = await fs.lstat(dotGitPath).catch(() => null);
  if (dotGitStat?.isSymbolicLink()) {
    const realDotGit = await fs.realpath(dotGitPath).catch(() => null);
    if (!realDotGit || !containsDirectory(realRoot, realDotGit)) {
      return { branch: null, latestCommit: null, dirtyCount: 0 };
    }
  }

  const ceiling = path.dirname(realRoot);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_OPTIONAL_LOCKS: '0',
    ...(ceiling && ceiling !== realRoot ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
  };
  const baseArgs = [
    '-c', 'core.hooksPath=nonexistent-hooks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'diff.external=',
  ];
  const runGit = args => execFileAsync('git', [...baseArgs, ...args], {
    cwd: realRoot,
    env,
    timeout: PROJECT_GIT_SUMMARY_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  }).then(res => res.stdout, () => null);

  const [statusOut, logOut] = await Promise.all([
    runGit(['status', '--porcelain=v1', '-b']),
    runGit(['log', '-1', '--format=%h%x1f%s%x1f%cr']),
  ]);

  let branch = null;
  let dirtyCount = 0;
  if (typeof statusOut === 'string' && statusOut.length > 0) {
    const lines = statusOut.split(/\r?\n/);
    const header = lines[0] ?? '';
    if (header.startsWith('## ')) {
      const rest = header.slice(3).trim();
      const unborn = /^(?:No commits yet on|Initial commit on)\s+(.+)$/.exec(rest);
      if (unborn) {
        branch = unborn[1].trim();
      } else if (rest.startsWith('HEAD ')) {
        branch = 'HEAD';
      } else {
        branch = rest.split('...')[0].trim() || null;
      }
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim()) dirtyCount++;
      }
    } else {
      dirtyCount = lines.filter(line => line.trim()).length;
    }
  }
  if (branch) {
    branch = scrubStoredText(branch, secrets).slice(0, 128) || null;
  }

  let latestCommit = null;
  if (typeof logOut === 'string' && logOut.trim()) {
    const [hash = '', subject = '', relativeTime = ''] = logOut.replace(/\r?\n$/, '').split('\x1f');
    if (hash) {
      latestCommit = {
        hash: hash.trim(),
        subject: scrubStoredText(subject.trim(), secrets).slice(0, 200),
        relativeTime: relativeTime.trim(),
      };
    }
  }

  return { branch, latestCommit, dirtyCount };
}

const INVOKE_HANDLERS = {
  state: h => h.state(),
  modelChoices: (h, p) => h.requireRelaySelection().list(p),
  setModelChoice: (h, p) => h.requireRelaySelection().set(p),
  draftList: h => { if (h.draftError) throw h.draftError; return h.drafts.list(); },
  draftSave: (h, p) => h.turnCoordinator.saveDraft(p),
  draftDelete: (h, p) => h.turnCoordinator.deleteDraft(p),
  followupList: h => h.followups.list(item => h.turnCoordinator.followupReceipt(item)),
  followupSave: (h, p) => h.turnCoordinator.saveFollowup(p),
  followupDelete: (h, p) => h.followups.update(p, null),
  followupHold: (h, p) => h.followups.holdThread(p),
  saveChatPosition: (h, p) => h.turnCoordinator.saveChatPosition(p),
  configure: (h, p) => h.configure(p),
  selectProfile: (h, p) => h.selectProfile(p),
  projectCreate: (h, p) => h.projectService.projectCreate(p),
  worktreeList: h => h.projectService.worktreeList(),
  setWriteConcurrency: (h, p) => h.turnCoordinator.setWriteConcurrency(p),
  worktreeCreate: (h, p) => h.projectService.worktreeCreate(p),
  worktreePreviewMerge: (h, p) => h.projectService.worktreePreviewMerge(p),
  worktreePrepareMerge: (h, p) => h.projectService.worktreePrepareMerge(p),
  worktreeMerge: (h, p) => h.projectService.worktreeMerge(p),
  worktreeRemove: (h, p) => h.projectService.worktreeRemove(p),
  projectRename: (h, p) => h.projectService.projectRename(p),
  projectUpdate: (h, p) => h.projectService.projectUpdate(p),
  projectRepoint: (h, p) => h.projectService.projectRepoint(p),
  projectSwitch: (h, p) => h.projectService.projectSwitch(p),
  projectRemove: (h, p) => h.projectService.projectRemove(p),
  projectResumeSummary: (h, p) => h.projectResumeSummary(p),
  threadMoveProject: (h, p) => h.projectService.threadMoveProject(p),
  threadFork: (h, p) => h.projectService.threadFork(p),
  connect: h => h.connect(),
  disconnect: async (h, p) => {
    const record = h.store.selected;
    await h.disconnect();
    if (p.pauseChat === true && record === h.store.selected) await h.turnCoordinator.setChatPaused(true);
    return h.state();
  },
  allowChat: h => h.turnCoordinator.setChatPaused(false),
  forgetKey: h => h.forgetKey(),
  extensionPreview: (h, p) => h.extensionService.extensionPreview(p),
  extensionImport: (h, p) => h.extensionService.mutateExtensions('extensionImport', p),
  extensionSetEnabled: (h, p) => h.extensionService.mutateExtensions('extensionSetEnabled', p),
  extensionRemove: (h, p) => h.extensionService.mutateExtensions('extensionRemove', p),
  mcpSave: (h, p) => h.extensionService.mutateMcp('mcpSave', p),
  mcpRemove: (h, p) => h.extensionService.mutateMcp('mcpRemove', p),
  mcpSetToken: (h, p) => h.extensionService.setMcpToken(p),
  extensionsRefresh: h => h.extensionService.refreshExtensions(),
  extensionSkillBody: (h, p) => h.extensionService.extensionSkillBody(p),
  pluginCatalog: h => h.extensionService.pluginCatalog(),
  pluginSources: h => h.extensionService.pluginSourcesList(),
  pluginProbe: (h, p) => h.extensionService.pluginProbeRun('pluginProbe', p),
  pluginProbeRemote: (h, p) => h.extensionService.pluginProbeRun('pluginProbeRemote', p),
  pluginInstall: (h, p) => h.extensionService.pluginMutate('pluginInstall', p),
  pluginRemove: (h, p) => h.extensionService.pluginMutate('pluginRemove', p),
  pluginReport: (h, p) => h.extensionService.pluginReport(p),
  pluginIsolationStatus: (h, p) => h.extensionService.pluginIsolationStatus(p),
  pluginRuntimeStatus: (h, p) => h.buildPluginRuntimeView(p),
  pluginRuntimeStart: async (h, p) => {
    const res = await h.extensionService.startPluginRuntime(p);
    h.publish();
    return { ...res, status: h.buildPluginRuntimeView() };
  },
  pluginRuntimeStop: async (h, p) => {
    await h.extensionService.stopPluginRuntime(p);
    h.publish();
    return h.buildPluginRuntimeView();
  },
  pluginSecretSet: async (h, p) => {
    const res = await h.extensionService.setPluginSecret(p);
    h.publish();
    return res;
  },
  pluginSecretDelete: async (h, p) => {
    const res = await h.extensionService.deletePluginSecret(p);
    h.publish();
    return res;
  },
  pluginSecretKeys: (h, p) => h.extensionService.listPluginSecretKeys(p),
  providerList: (h, p) => h.providerList(p),
  providerUpsert: (h, p) => h.providerUpsert(p),
  providerDelete: (h, p) => h.providerDelete(p),
  acpConfigList: (h, p) => h.acpConfigList(p),
  acpConfigUpsert: (h, p) => h.acpConfigUpsert(p),
  acpConfigDelete: (h, p) => h.acpConfigDelete(p),
  engineCapabilities: (h, p) => h.engineCapabilities(p),
  componentsStatus: (h, p) => h.componentsStatus(p),
  componentInstall: (h, p) => h.componentInstall(p),
  componentCancel: (h, p) => h.componentCancel(p),
  componentVerify: (h, p) => h.componentVerify(p),
  newThread: (h, p) => h.turnCoordinator.newThread(p),
  openLocalThread: (h, p) => h.turnCoordinator.openLocalThread(p),
  resumeThread: (h, p) => h.resumeThread(p),
  send: (h, p) => h.turnCoordinator.send(p),
  steer: (h, p) => h.turnCoordinator.steer(p),
  compactThread: (h, p) => h.turnCoordinator.compactThread(p),
  modelPreferences: (h, p) => h.modelService.modelPreferences(p),
  setThreadModel: (h, p) => h.modelService.setThreadModel(p),
  setThreadPermission: (h, p) => h.modelService.setThreadPermission(p),
  modelsRefresh: h => h.modelService.modelsRefresh(),
  reviewSubmission: (h, p) => h.turnCoordinator.reviewSubmission(p),
  interrupt: (h, p) => h.turnCoordinator.interrupt(p),
  approve: (h, p) => h.turnCoordinator.approve(p),
  answerQuestions: (h, p) => {
    const qKey = p?.token ?? p?.questionId;
    if (qKey && h._daemonPendingQuestions?.has(qKey)) {
      return h.answerDaemonQuestion(p);
    }
    if (!h.userQuestions) throw new Error('当前客户端尚未启用结构化提问。');
    return h.userQuestions.answer(p);
  },
  resolveDirectoryGrant: (h, p) => {
    if (!h.directoryGrants) throw new Error('当前客户端尚未启用动态目录授权。');
    return h.directoryGrants.resolve(p);
  },
  acknowledgeIntentReview: async (h, { threadId }) => {
    if (!threadId || threadId !== h.activeThread) throw new Error('请先打开待核对的会话。');
    await h.intentLedger.acknowledge(threadId);
    h.recoveryNotices?.delete(threadId);
    h.publish();
    return h.state();
  },
  dismissRecoveryNotice: (h, p) => h.turnCoordinator.dismissRecoveryNotice(p),
  retryLastTurn: (h, p) => h.turnCoordinator.retryLastTurn(p),
  saveRules: (h, p) => h.knowledgeService.saveRules(p),
  setExternalPreferenceFile: (h, p) => h.knowledgeService.setExternalPreferenceFile(p),
  searchMemories: (h, p) => h.knowledgeService.searchMemories(p),
  readMemories: (h, p) => h.knowledgeService.readMemories(p),
  probeRelayHealth: (h, p) => h.probeRelayHealth(p),
  probeAllRelaysHealth: (h, p) => h.probeAllRelaysHealth(p),
  dismissRelayHealthWarning: (h, p) => h.dismissRelayHealthWarning(p),
  generateDiagnosticBundle: h => h.generateDiagnosticBundle(),
  saveComposerPreference: (h, p) => h.knowledgeService.saveComposerPreference(p),
  saveMemory: (h, p) => h.saveMemory(p),
  deleteMemory: (h, p) => h.knowledgeService.deleteMemory(p),
  autoMemorySetEnabled: (h, p) => h.knowledgeService.setAutoMemoryEnabled(p),
  autoMemoryUndoBatch: (h, p) => h.knowledgeService.undoAutoMemoryBatch(p),
  projectSnapshotList: (h, p) => h.projectService.projectSnapshotList(p),
  projectSnapshotPreview: (h, p) => h.projectService.projectSnapshotPreview(p),
  projectSnapshotRestore: (h, p) => h.projectService.projectSnapshotRestore(p),
  sqliteStats: h => h.primaryDb.stats(),
  sqliteImportLegacy: (h, p) => importLegacyDataReadOnly({ sourceDataRoot: p.sourceDataRoot, store: h.primaryDb, secrets: h.secrets() }),
  nativeReadOnlyTool: async (h, p) => {
    const workspacePath = p?.workspacePath || h.store.selected?.settings?.workspacePath || h.defaultWorkspace();
    if (!workspacePath || !(await h.workspace.isRootAuthorized(workspacePath))) {
      throw new Error('仅允许在已授权的项目工作区内调用内置只读工具。');
    }
    return runNativeReadOnlyTool(p?.name, { ...(p?.params ?? {}), workspacePath });
  },
};

export const HOST_METHODS = Object.freeze(new Set([
  ...Object.keys(INVOKE_HANDLERS),
  'relayModels',
  'conversationDefaults',
  ...WORKSPACE_METHODS,
  ...HISTORY_METHODS,
  ...LOCAL_CONVERSATION_METHODS,
  ...LOCAL_BRIDGE_METHODS,
  ...REMOTE_NODE_METHODS,
  ...AUTOMATION_METHODS,
]));

// The production constructor never accepts a binary override or falls back to PATH.
// Tests inject a transport factory directly; the UI has no such method.
export class AgentHost extends EventEmitter {
  constructor({
    runtimeRoot = RUNTIME_ROOT,
    transportFactory = null,
    engineVerifier = verifyEngine,
    enginePath = ENGINE_PATH,
    credentialCodec = null,
    autoMemoryModel = null,
    autoTitleModel = null,
    autoTitleFetch = null,
    localBridgePort,
    localBridgeFetch = null,
    localBridgeOptions = null,
    localBridgeLauncherSpec = null,
    bridgeClientsOptions = null,
    autoSyncBridgeClients = false,
    diskBudget,
    memoryBudget,
    heavySlots,
    enableUserQuestions = false,
    enableRelaySelection = false,
    enableDirectoryGrant = false,
    directoryGrantTimeoutMs,
    directoryGrantGetUiMode = null,
    directoryGrantOnNotification = null,
    trustedWorkspaceRoots = null,
    manageDaemonLock = false,
    enableDaemonHttp = false,
    daemonPort = 0,
    daemonAdapterFactory = null,
    daemonFetch = null,
    componentsDir,
    componentChecksumsFile,
    componentFetcher = null,
  } = {}) {
    super();
    this.store = new ProfileStore(runtimeRoot);
    this.diskBudget = diskBudget;
    this.intentLedger = new IntentLedger(runtimeRoot);
    this.enginePath = enginePath;
    this.transportFactory = transportFactory;
    this.engineVerifier = engineVerifier;
    this.credentialCodec = credentialCodec;
    this.manageDaemonLock = Boolean(manageDaemonLock);
    this.enableDaemonHttp = Boolean(enableDaemonHttp);
    this.daemonPort = daemonPort;
    this.daemonPortFallback = null;
    this.daemonAdapterFactory = daemonAdapterFactory;
    this.daemonFetch = daemonFetch;
    this.componentsDirOverride = componentsDir;
    this.componentChecksumsFileOverride = componentChecksumsFile;
    this.componentFetcher = componentFetcher;
    this._componentControllers = new Map();
    this.componentDownloads = {};
    this._componentsSnapshot = null;
    this._daemonSessionToThread = new Map();
    this._threadToDaemonSession = new Map();
    this._daemonPendingQuestions = new Map();
    this._daemonThreadsMeta = new Map();
    this.activeEngineMode = null;
    this.legacyMigrationIssue = null;
    this.daemon = this._createDaemon({ port: daemonPort });
    // Single shared SqliteStore & RelayCredentials owned by embedded TheCodeDaemon.
    this.primaryDb = this.daemon.store;
    this.credentials = this.daemon.credentials;
    this.localConversations = new LocalConversations(this.store, { primaryDb: this.primaryDb });
    this.knowledge = new KnowledgeStore(runtimeRoot);
    this.autoMemory = null; this.autoMemoryModel = autoMemoryModel; this.autoMemoryMarks = new Map();
    this.drafts = new DraftStore(runtimeRoot);
    this.followups = new FollowupStore(runtimeRoot);
    this.projectSnapshots = new ProjectSnapshots(runtimeRoot, { diskBudget }); this.projectSnapshotBusy = false;
    this.history = new HistoryArchives(runtimeRoot);
    this.loadedContexts = new Map();
    this.rpc = null; this.apiKey = ''; this.keyEndpoint = null; this.keyProfile = null;
    this.relayCompact = new RelayCompactCache(runtimeRoot);
    this.mcpTokens = new Map();
    this.extensions = null; this.mcp = null; this.pluginCenter = null;
    this.extensionsObserved = { skills: [], mcp: [], checkedAt: null, error: null };
    this.phase = 'disconnected'; this.lastError = null; this.lastIssue = null;
    // Monotonic occurrence id for issues (S1-25): state() snapshots are structuredClone
    // copies, so seq distinguishes repeated occurrences of the same error.
    this.issueSeq = 0;
    this.tokenUsage = new Map(); this.requestOutcomes = new Map();
    this.tokenUsageHighWater = new Map();
    this.dailyTokenStats = { date: this.localDateKey(), totalTokens: 0, inputTokens: 0, outputTokens: 0 };
    this.activeThread = null;
    this.runningTurns = new Map(); this.runningExecution = new Map(); this.threadCompactions = new Map();
    this.items = new Map(); this.turnStates = new Map();
    this.recoveryNotices = new Map(); this.lastPrompts = new Map();
    this.approvals = new Map(); this.sessionApprovals = new Set();
    // Only clients with a working reply surface should opt in, never engine data.
    this.userQuestions = enableUserQuestions === true ? new UserQuestions(this) : null;
    this.directoryGrants = enableDirectoryGrant === true ? new DirectoryGrants(this, {
      ...(directoryGrantTimeoutMs ? { timeoutMs: directoryGrantTimeoutMs } : {}),
      ...(typeof directoryGrantGetUiMode === 'function' ? { getUiMode: directoryGrantGetUiMode } : {}),
      ...(typeof directoryGrantOnNotification === 'function' ? { onGrantNotification: directoryGrantOnNotification } : {}),
      ...(trustedWorkspaceRoots ? { trustedWorkspaceRoots } : {}),
    }) : null;
    this.relaySelection = enableRelaySelection === true ? new RelaySelection(this) : null;
    this.conversationEngines = this.relaySelection ? new ConversationEngines(this) : null;
    this.relayHealth = new RelayHealthTracker();
    this.sequence = 0; this.deltaSequence = 0;
    this.queue = Promise.resolve(); this.draftQueue = Promise.resolve(); this.submissionSaves = Promise.resolve();
    this.connectionEpoch = 0; this.pendingSubmission = null; this.tracedSubmission = null;
    this.catalog = emptyCatalog(); this.relayLookups = new Map(); this.engineReasoning = new Set();
    this.compaction = emptyCompaction();
    this.pendingSteers = new Map(); this.interruptingTurns = new Set(); this.pendingCancels = new Set();
    this.closed = false; this.closePromise = null;
    this._deviceIdentityCache = null;
    this._deltaPublishTimer = null; this._deltaPublishPending = false; this._lastDeltaPublishAt = 0;
    this._uiDeltaConsumers = new Set();
    this._projectResumeCache = new Map();
    this._projectResumeInFlight = new Map();
    this.workspace = new Workspace(runtimeRoot, {
      isTaskRunning: () => Boolean(this.runningTurns.size || this.projectSnapshotBusy),
      allowedRoots: () => [
        ...this.store.listProjectsView().map(project => project.path),
        this.store.selected?.settings?.workspacePath,
        path.join(this.store.root, 'workspace'),
      ].filter(Boolean),
    });
    this.extensionService = new ExtensionService(this, { extensionsRoot: path.join(runtimeRoot, 'extensions') });
    this.projectService = new ProjectService(this);
    this.knowledgeService = new KnowledgeService(this);
    this.modelService = new ModelService(this);
    this.turnCoordinator = new TurnCoordinator(this, heavySlots, memoryBudget);
    this.background = new BackgroundSessions(this);
    this.backgroundSessions = this.background.runs;
    this.automations = new Automations(runtimeRoot, {
      memoryBudget,
      writerBlock: () => this.turnCoordinator.writerCapacity().blocked,
      authorizeProject: id => this.background.project(id),
      launch: rule => this.background.dispatch({ ...rule, title: rule.name }),
      clean: text => redact(text, this.secrets()),
      onChange: () => { if (!this.closed) this.publish(); },
    });
    this.localBridge = new LocalBridge(runtimeRoot, {
      clientRoot: CLIENT_ROOT,
      daemon: this.daemon,
      primaryDb: this.primaryDb,
      sqliteStore: this.primaryDb,
      ...(localBridgePort !== undefined ? { port: localBridgePort } : {}),
      ...(localBridgeFetch ? { fetchImpl: localBridgeFetch } : {}),
      ...(localBridgeLauncherSpec ? { launcherSpec: localBridgeLauncherSpec } : {}),
      ...(bridgeClientsOptions ? { bridgeClientsOptions } : {}),
      ...(localBridgeOptions && typeof localBridgeOptions === 'object' ? localBridgeOptions : {}),
      autoSyncClients: Boolean(autoSyncBridgeClients),
      resolveUpstream: () => this.resolveLocalBridgeUpstream(),
      resolveCachedModels: () => this.modelService.relayCatalog(),
      sessions: this.background,
      knownSecrets: () => this.secrets(),
      onChange: () => { if (!this.closed) this.publish(); },
    });
    this.remoteNode = new RemoteNode(this, {
      runtimeRoot,
      credentialCodec,
      onChange: () => { if (!this.closed) this.publish(); },
    });
    this.autoTitle = new AutoTitleService({
      resolveUpstream: profileId => {
        if (this.transportFactory && !autoTitleModel && !autoTitleFetch) return null;
        return this.resolveLocalBridgeUpstream(profileId);
      },
      resolveEffort: (modelId, profileId) => {
        const target = profileId
          ? (Object.hasOwn(this.store.index.profiles, profileId) ? this.store.index.profiles[profileId] : null)
          : this.store.selected;
        const supported = target ? this.modelService.supportedEfforts(target, modelId) : [];
        if (supported.includes('none')) return 'none';
        if (supported.includes('minimal')) return 'minimal';
        if (supported.includes('low')) return 'low';
        return null;
      },
      knownSecrets: () => this.secrets(),
      ...(autoTitleFetch ? { fetchImpl: autoTitleFetch } : {}),
      ...(autoTitleModel ? { callModel: autoTitleModel } : {}),
      applyTitle: async ({ profileId, threadId, title }) => {
        if (this.closed) return;
        const record = Object.hasOwn(this.store.index.profiles, profileId) ? this.store.index.profiles[profileId] : null;
        if (!record) return;
        const thread = record.threads.find(item => item.id === threadId);
        if (!thread || thread.titleLockedByUser === true) return;
        const prevTitle = thread.title;
        thread.title = title;
        try {
          await this.store.save();
        } catch {
          if (thread.title === title && thread.titleLockedByUser !== true) thread.title = prevTitle;
          return;
        }
        if (this.closed) return;
        this.localConversations.revision++;
        this.localConversations.emit('change');
      },
    });
  }

  scheduleAutoTitle(record, threadId, text, model) {
    if (!this.autoTitle || !record?.id || !threadId) return null;
    return this.autoTitle.schedule({ profileId: record.id, threadId, text, model });
  }

  get activeTurn() { return this.runningTurns.get(this.activeThread) ?? null; }
  get runningConversationCount() { return this.runningTurns.size; }
  set activeTurn(turnId) { this.setRunningTurn(this.activeThread, turnId); }

  setRunningTurn(threadId, turnId) {
    if (turnId && threadId) this.runningTurns.set(threadId, turnId);
    else { this.runningTurns.delete(threadId); this.runningExecution.delete(threadId); }
  }

  get compaction() {
    if (this.activeThread) return this.threadCompactions.get(this.activeThread) ?? emptyCompaction();
    return [...this.threadCompactions.values()].at(-1) ?? emptyCompaction();
  }

  set compaction(value) {
    if (value.threadId) this.threadCompactions.set(value.threadId, value);
    else this.threadCompactions.delete(this.activeThread);
  }

  _createDaemon({ port }) {
    const daemon = new TheCodeDaemon({
      dataRoot: this.store.root,
      port,
      engineBinary: this.enginePath,
      credentialCodec: this.credentialCodec ?? null,
      manageRuntimeLock: this.manageDaemonLock,
      enableHttpServer: this.enableDaemonHttp,
      adapterFactory: this.daemonAdapterFactory ?? null,
      fetchImpl: this.daemonFetch ?? null,
      resolveMcpServers: ctx => this._resolveHealthyMcpServersForDaemon(ctx),
      resolveDeveloperInstructions: ctx => this._resolveDeveloperInstructionsForDaemon(ctx),
      resolveExtraEnv: ctx => this._resolveHealthyExtraEnvForDaemon(ctx),
    });
    this._attachDaemonListeners(daemon);
    return daemon;
  }

  async _startDaemonWithPortFallback() {
    try {
      await this.daemon.start();
    } catch (err) {
      if (this.enableDaemonHttp && this.daemonPort !== 0 && err?.code === 'EADDRINUSE') {
        this.daemonPortFallback = {
          requestedPort: this.daemonPort,
          actualPort: null,
          reason: 'EADDRINUSE',
        };
        this.daemon = this._createDaemon({ port: 0 });
        this.primaryDb = this.daemon.store;
        this.credentials = this.daemon.credentials;
        this.localConversations.primaryDb = this.primaryDb;
        if (this.localBridge) {
          this.localBridge.daemon = this.daemon;
          this.localBridge.primaryDb = this.primaryDb;
          this.localBridge.sqliteStore = this.primaryDb;
        }
        await this.daemon.start();
        this.daemonPortFallback.actualPort = this.daemon.actualPort;
      } else {
        throw err;
      }
    }
  }

  async _runLegacyInPlaceMigrationIfNeeded() {
    if (!this.primaryDb?.db || this.primaryDb.closed) return;
    if (this.primaryDb.getKv(LEGACY_MIGRATED_KV_KEY, null)) return;
    const legacyProfilesPath = path.join(this.store.root, 'profiles.json');
    const exists = await fs.lstat(legacyProfilesPath).then(s => s.isFile() && !s.isSymbolicLink(), () => false);
    if (!exists) return;
    try {
      const report = await importLegacyDataReadOnly({
        sourceDataRoot: this.store.root,
        store: this.primaryDb,
        secrets: this.secrets(),
        allowInPlaceReadOnly: true,
      });
      const metadata = await readLegacyCatalogMetadata(this.store.root);
      this.primaryDb.setKv(LEGACY_METADATA_KV_KEY, metadata);
      this.primaryDb.setKv(LEGACY_MIGRATED_KV_KEY, {
        migratedAt: new Date().toISOString(),
        providersImported: report.providersImported,
        workspacesImported: report.workspacesImported,
        importedSessions: report.importedSessions,
        partialSessions: report.partialSessions,
        totalMessages: report.totalMessages,
      });
    } catch (error) {
      this.legacyMigrationIssue = error;
    }
  }

  async init({ background = false } = {}) {
    const interruptedRestore = await fs.stat(this.projectSnapshots.journal).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    const hasRuntimeFormat = await fs.lstat(path.join(this.store.root, RUNTIME_FORMAT_FILE))
      .then(s => s.isFile() && !s.isSymbolicLink(), () => false);

    if (this.manageDaemonLock) {
      if (hasRuntimeFormat) {
        await this._startDaemonWithPortFallback();
      } else {
        const preUnlock = await acquireRuntimeLock(this.store.root);
        try {
          if (interruptedRestore) await this.projectSnapshots.init();
          await this.store.init();
        } finally {
          await preUnlock().catch(() => {});
        }
        await this._startDaemonWithPortFallback();
      }
    }

    try {
      if (!this.manageDaemonLock || hasRuntimeFormat) {
        if (interruptedRestore) await this.projectSnapshots.init();
        await this.store.init();
      }
      if (!this.manageDaemonLock) {
        await this._startDaemonWithPortFallback();
      }
      await this.turnCoordinator.limits.init();
      await this.intentLedger.init();
      if (!interruptedRestore) await this.projectSnapshots.init();
      // Q5：低频轮询项目挂载的存在性，只在 pathValid 发生变化时推送一次；无变化不推送。
      clearInterval(this.projectPathTimer);
      this.projectPathValidity = this.readProjectPathValidity();
      this.projectPathTimer = setInterval(() => {
        try {
          const previous = this.projectPathValidity;
          const current = this.readProjectPathValidity();
          this.projectPathValidity = current;
          if ([...current].some(([id, valid]) => previous.has(id) && previous.get(id) !== valid)) this.publish();
        } catch { /* 监测失败不许拖垮宿主；下一轮再试 */ }
      }, 250);
      this.projectPathTimer.unref();
      this.restoreKey(this.store.selected);
      await this._runLegacyInPlaceMigrationIfNeeded();
      await this.localConversations.init();
      this.localConversations.on('change', () => this.publish());
      // A previous host may have exited after acceptance but before completion.
      let recovered = false;
      for (const record of Object.values(this.store.index.profiles)) {
        recovered = this.turnCoordinator.markUnfinishedSubmissions(record) || recovered;
      }
      if (recovered) await this.store.save();
      this.turnCoordinator.restoreCompaction();
      await this.knowledge.init();
      const selectedRecord = this.store.selected;
      // 加载期只做内存归一化（不落盘、不顶 revision）：把已选连接的存量路径桶并入其项目桶。
      if (selectedRecord) this.knowledge.attachProjectInPlace(selectedRecord.projectId, selectedRecord.settings.workspacePath);
      this.autoMemory = new AutoMemoryService(this.knowledge.root, {
        store: this.knowledge,
        callModel: prompt => this.callExtractionModel(prompt),
        knownSecrets: () => this.secrets(),
        onChange: () => { if (!this.closed) this.publish(); },
      });
      await this.autoMemory.init().catch(error => { this.autoMemoryIssue = error; });
      await this.drafts.init().catch(error => { this.draftError = error; });
      await this.history.init().catch(error => { this.historyError = error; });
      this.history.on('change', () => this.publish());
      await this.workspace.init();
      await this.loadExtensions();
      await this.localBridge.init({ background }).catch(error => { this.localBridgeIssue = error; });
      await this.remoteNode.init().catch(error => { this.remoteNodeIssue = error; });
      await this.automations.init().catch(error => this.automations.report(error));
      const position = this.turnCoordinator.chatPosition();
      if (position?.threadId) await this.turnCoordinator.showLocalThread(this.store.selected, position.threadId);
      if (this.store.selected && this.activeThread && !this.runningTurns.has(this.activeThread)) {
        await this.turnCoordinator.reconcileInterruptedThread(this.store.selected, this.activeThread, { source: 'init' });
      }
      this.workspace.on('change', () => this.publish());
      this.engineAvailable = await fs.stat(this.enginePath).then(s => s.isFile(), () => false);
      const compSnapshot = await this.componentsStatus().catch(() => null);
      const cachedEngine = compSnapshot?.items?.[COMPONENT_ENGINE];
      if (!this.engineAvailable && cachedEngine?.status === 'installed' && cachedEngine.executablePath) {
        this._syncInstalledEngineBinary(cachedEngine.executablePath);
      }
      return this;
    } catch (error) {
      clearInterval(this.projectPathTimer);
      this.projectPathTimer = undefined;
      await this.daemon?.stop().catch(() => {});
      throw error;
    }
  }

  state() {
    const record = this.store.selected;
    const scopeId = record?.id ?? 'daemon';
    const lastSubmission = Object.values(record?.submissions ?? {}).findLast(submission => submission.threadId === this.activeThread);
    const currentProjectId = record?.projectId ?? this.store.index.selectedProject ?? null;
    const projects = this.store.listProjectsView().map(p => ({ ...p, pathValid: isDirectoryPath(p.path), isCurrent: p.id === currentProjectId }));
    const providers = this.listProvidersView();
    const activeProviderId = this.activeProviderId();
    const activeProvider = providers.find(item => item.id === activeProviderId) ?? null;
    const activeEngineKind = this.activeEngineKind();
    const acpConfigsList = this._readAcpConfigsSummary();
    const sqliteOk = Boolean(this.primaryDb?.db && !this.primaryDb.closed);
    const sqliteSummary = sqliteOk
      ? { ok: true, ...this.primaryDb.stats() }
      : { ok: false };

    const legacyThreads = record ? record.threads.map(t => (
      this.recoveryNotices?.has(t.id)
        ? { ...t, recoveryNotice: structuredClone(this.recoveryNotices.get(t.id)) }
        : { ...t }
    )) : [];
    const seenThreadIds = new Set(legacyThreads.map(t => t.id));
    const v3Threads = [];
    if (sqliteOk) {
      for (const sess of this.primaryDb.listSessions({ limit: 500 })) {
        if (sess.legacyProfileId || seenThreadIds.has(sess.id)) continue;
        seenThreadIds.add(sess.id);
        v3Threads.push({
          id: sess.id,
          title: sess.title || '新对话',
          createdAt: new Date(sess.createdAt || Date.now()).toISOString(),
          projectId: sess.workspaceId ?? null,
          ...(sess.pinned ? { pinned: true } : {}),
          ...(sess.archived ? { archived: true } : {}),
          engineKind: sess.engineKind ?? 'codex',
          providerId: sess.providerId ?? null,
          model: sess.model ?? null,
          permissionMode: sess.permissionMode ?? 'project',
        });
      }
    }
    const allThreads = [...v3Threads, ...legacyThreads];

    const baseQuestionsState = this.userQuestions?.state() ?? {};
    const daemonQuestions = this._daemonPendingQuestions?.size
      ? [...this._daemonPendingQuestions.values()]
        .filter(q => !this.activeThread || q.threadId === this.activeThread)
        .map(q => structuredClone({
          token: q.token,
          questionId: q.questionId,
          threadId: q.threadId,
          turnId: q.turnId,
          itemId: q.itemId,
          questions: q.questions,
        }))
      : [];
    const mergedQuestionsState = daemonQuestions.length
      ? {
          ...baseQuestionsState,
          userQuestions: [...(baseQuestionsState.userQuestions ?? []), ...daemonQuestions],
        }
      : baseQuestionsState;

    return {
      product: '独立 Agent', version: CLIENT_VERSION, build: BUILD_IDENTITY, phase: this.phase,
      engineAvailable: this.engineAvailable, engineIdentity: this.rpc?.identity ?? ENGINE_ID,
      engine: {
        engineKind: activeEngineKind,
        wireApi: activeProvider?.wireApi ?? 'responses',
        providerKind: activeProvider?.kind ?? 'codex-relay',
        acpPreset: activeProvider?.acpPreset ?? null,
        capabilities: ENGINE_CAPABILITIES[activeEngineKind] ?? ENGINE_CAPABILITIES.codex,
        mode: 'v3-daemon',
        daemonPort: this.daemon?.actualPort ?? null,
        daemonPortFallback: this.daemonPortFallback ? { ...this.daemonPortFallback } : null,
        enginePath: this.enginePath,
        engineAvailable: this.engineAvailable,
        available: this.engineAvailable,
      },
      providers,
      activeProviderId,
      activeProvider,
      acpPresets: Object.values(ACP_PRESETS),
      acpConfigs: acpConfigsList,
      pluginRuntime: this.buildPluginRuntimeView(),
      components: this._buildComponentsStateView(),
      sqlite: sqliteSummary,
      settings: record ? { ...record.settings } : null,
      conversationDefaults: { ...this.store.index.conversationDefaults },
      ...(this.relaySelection && record && {
        modelSelection: this.relaySelection.view(record, record.threads.find(t => t.id === this.activeThread)),
      }),
      writeConcurrency: this.turnCoordinator.writerCapacity(),
      lastUsedModel: typeof record?.lastUsedModel === 'string' && MODEL_ID.test(record.lastUsedModel) ? record.lastUsedModel : (activeProvider?.defaultModel ?? null),
      profileId: record?.id ?? null,
      hasKey: Boolean((this.apiKey && this.keyProfile === record?.id) || (activeProvider && (activeProvider.hasKey || activeProvider.isLocal))),
      keyStorage: this.credentials.view(record?.settings.baseUrl ?? activeProvider?.baseUrl),
      profiles: this.store.catalog(), projects, currentProject: projects.find(p => p.isCurrent) ?? null,
      localConversations: this.localConversations.view(), historyArchive: this.history.view(),
      defaultWorkspace: path.join(this.store.root, 'workspace'),
      profileRoot: record ? this.store.profileRoot(record.id) : null,
      threads: allThreads,
      activeThread: this.activeThread, activeTurn: this.activeTurn, chatPosition: this.turnCoordinator.chatPosition(), chatPaused: record?.chatPaused === true,
      activeTurnStopping: Boolean(this.activeTurn && (this.interruptingTurns.has(JSON.stringify([this.activeThread, this.activeTurn]))
        || (this.activeTurn === 'starting' && this.pendingCancels.has(this.activeThread)))),
      activeConversationLoaded: this.loadedContexts.has(this.activeThread),
      items: this.activeThread ? structuredClone(this.items.get(this.activeThread) ?? []) : [],
      runningThreads: [...this.runningTurns].map(([threadId, turnId]) => ({
        threadId, turnId, ...(this.interruptingTurns.has(JSON.stringify([threadId, turnId])) || (turnId === 'starting' && this.pendingCancels.has(threadId)) ? { stopping: true } : {}),
      })),
      approvalThreads: [...new Set([...this.approvals.values()].map(approval => approval.threadId))],
      ...mergedQuestionsState,
      intentReview: this.intentLedger.review(this.activeThread),
      recoveryNotice: this.activeThread && this.recoveryNotices?.has(this.activeThread)
        ? structuredClone(this.recoveryNotices.get(this.activeThread))
        : null,
      approvals: [...this.approvals.values()].filter(a => a.threadId === this.activeThread).map(a => ({ token: a.token, method: a.method, threadId: a.threadId, turnId: a.turnId, itemId: a.itemId, command: a.command, cwd: a.cwd, reason: a.reason, grantRoot: a.grantRoot })),
      lastError: this.lastError, issue: this.lastIssue ? structuredClone(this.lastIssue) : null,
      usage: this.activeThread ? structuredClone(this.tokenUsage.get(`${scopeId}/${this.activeThread}`) ?? null) : null,
      requestOutcome: this.activeThread ? this.requestOutcomes.get(`${scopeId}/${this.activeThread}`) ?? null : null,
      terminalThreadOutcomes: record ? record.threads.flatMap(({ id }) => {
        const outcome = this.requestOutcomes.get(`${record.id}/${id}`);
        return ['completed', 'failed', 'interrupted'].includes(outcome) ? [{ threadId: id, outcome }] : [];
      }) : [],
      lastSubmissionError: Boolean(lastSubmission && needsSubmissionReview(lastSubmission)),
      harness: {
        catalog: structuredClone(this.catalog),
        relayCatalog: this.modelService.relayCatalog(record),
        compaction: structuredClone(this.compaction),
        steering: Object.entries(record?.submissions ?? {}).filter(([, s]) => s.kind === 'steer' && s.threadId === this.activeThread)
          .slice(-12).map(([requestId, s]) => this.turnCoordinator.harnessReceipt(requestId, s)),
      },
      pendingSubmissions: Object.entries(record?.submissions ?? {}).filter(([, value]) => value.threadId === this.activeThread && needsSubmissionReview(value))
        .map(([requestId, value]) => ({ requestId, threadId: value.threadId, status: value.status, turnId: value.turnId, foundInHistory: value.foundInHistory ?? null })),
      knowledge: {
        ...this.knowledge.view(record?.settings.workspacePath, record?.projectId ?? null),
        checkpoint: this.knowledgeService.checkpointSummary(this.activeThread),
      },
      device: this.deviceIdentity(),
      autoMemory: this.autoMemory?.view() ?? null,
      projectSnapshots: { root: this.projectSnapshots.root, busy: this.projectSnapshotBusy, limits: PROJECT_SNAPSHOT_LIMITS },
      installation: { mode: runtimeLayout.mode, dataMode: runtimeLayout.dataMode, applicationRoot: runtimeLayout.portableRoot ?? CLIENT_ROOT, runtimeRoot: this.store.root },
      contextPending: Boolean(this.activeThread && (() => {
        const threadProject = this.threadProjectContext(record, this.activeThread);
        const activeEntry = record?.threads?.find(t => t.id === this.activeThread) ?? null;
        return this.loadedContexts.get(this.activeThread) !== this.knowledgeService.taskContext(threadProject.workspacePath, threadProject.projectId, activeEntry).digest;
      })()),
      workspace: this.workspace.snapshot(),
      extensions: this.extensions?.view() ?? { revision: 0, packages: [] },
      mcp: this.mcp?.view(this.mcpTokens) ?? { revision: 0, servers: [] },
      extensionsObserved: structuredClone(this.extensionsObserved),
      localBridge: this.localBridge?.view() ?? null,
      remoteNode: this.remoteNode?.view() ?? null,
      directoryGrants: this.directoryGrants?.view() ?? [],
      automations: this.automations?.summary() ?? null,
      quotaSummary: this.buildQuotaSummary(),
      relayHealth: this.buildRelayHealthState(record),
      capabilities: { text: true, approvals: true, sandbox: executionPolicy(record?.settings).sandbox, localRules: true, explicitMemory: true, automaticMemory: true, dualDevice: false, migration: false },
      sequence: this.sequence,
      deltaSequence: this.deltaSequence ?? 0,
    };
  }

  localDateKey(now = new Date()) {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  recordTokenUsage(profileId, threadId, usage) {
    if (typeof profileId !== 'string' || !profileId || typeof threadId !== 'string' || !threadId || !usage || typeof usage !== 'object') return;
    const validNonNeg = value => Number.isSafeInteger(value) && value >= 0;
    const totalObj = usage.total;
    if (!totalObj || typeof totalObj !== 'object'
      || !validNonNeg(totalObj.totalTokens)
      || !validNonNeg(totalObj.inputTokens)
      || !validNonNeg(totalObj.outputTokens)) {
      return;
    }
    const key = JSON.stringify([profileId, threadId]);
    this.tokenUsage.set(`${profileId}/${threadId}`, usage);
    const today = this.localDateKey();
    // 换日只重置日桶，绝不清空跨日会话的高水位基线（避免跨午夜将历史累计整包重算进新一天）
    if (this.dailyTokenStats.date !== today) {
      this.dailyTokenStats = { date: today, totalTokens: 0, inputTokens: 0, outputTokens: 0 };
    }
    const prev = this.tokenUsageHighWater.get(key) ?? { totalTokens: 0, inputTokens: 0, outputTokens: 0 };
    const nextTotal = totalObj.totalTokens;
    const nextInput = totalObj.inputTokens;
    const nextOutput = totalObj.outputTokens;
    // 同会话单调高水位增量：乱序迟到下降不误判为新消耗，也不压低高水位基线
    const deltaTotal = nextTotal > prev.totalTokens ? nextTotal - prev.totalTokens : 0;
    const deltaInput = nextInput > prev.inputTokens ? nextInput - prev.inputTokens : 0;
    const deltaOutput = nextOutput > prev.outputTokens ? nextOutput - prev.outputTokens : 0;
    this.dailyTokenStats.totalTokens += deltaTotal;
    this.dailyTokenStats.inputTokens += deltaInput;
    this.dailyTokenStats.outputTokens += deltaOutput;
    this.tokenUsageHighWater.set(key, {
      totalTokens: Math.max(prev.totalTokens, nextTotal),
      inputTokens: Math.max(prev.inputTokens, nextInput),
      outputTokens: Math.max(prev.outputTokens, nextOutput),
    });
  }

  buildQuotaSummary() {
    const today = this.localDateKey();
    if (this.dailyTokenStats.date !== today) {
      this.dailyTokenStats = { date: today, totalTokens: 0, inputTokens: 0, outputTokens: 0 };
    }
    const bridgeView = this.localBridge?.view() ?? null;
    const activeTokens = Array.isArray(bridgeView?.tokens) ? bridgeView.tokens.filter(t => t && !t.revokedAt) : [];
    const nonNeg = v => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
    const bridgeUsedToday = activeTokens.reduce((sum, t) => sum + nonNeg(t.usedToday), 0);
    const bridgeDailyLimit = activeTokens.reduce((sum, t) => sum + nonNeg(t.dailyLimit), 0);
    const selectedId = this.store.selected?.id ?? null;
    let activeThreadsWithUsage = 0;
    if (selectedId) {
      const prefix = `${selectedId}/`;
      for (const k of this.tokenUsage.keys()) {
        if (k.startsWith(prefix)) activeThreadsWithUsage += 1;
      }
    }
    return {
      date: today,
      sessionTokensToday: this.dailyTokenStats.totalTokens,
      sessionInputTokensToday: this.dailyTokenStats.inputTokens,
      sessionOutputTokensToday: this.dailyTokenStats.outputTokens,
      activeThreadsWithUsage,
      bridgeEnabled: Boolean(bridgeView?.enabled),
      bridgeListening: Boolean(bridgeView?.listening),
      bridgeUsedToday,
      bridgeDailyLimit,
      bridgeActiveTokens: activeTokens.length,
    };
  }

  _collectRelayHealthCandidates(record = this.store.selected) {
    const map = new Map();
    const providers = this.listProvidersView();
    for (const p of providers) {
      if (!p?.id) continue;
      // Key every configured provider by its stable providerId so duplicate URLs/names never collide.
      const id = `provider:${p.id}`;
      map.set(id, {
        relayId: id,
        providerId: p.id,
        profileId: null,
        name: p.name || p.baseUrl || p.id,
        baseUrl: p.baseUrl || '',
        wireApi: p.wireApi || 'responses',
        kind: p.kind || p.engineKind || 'codex-relay',
        engineKind: p.engineKind || 'codex',
        available: true,
      });
    }
    const existingByUrl = new Map();
    for (const entry of map.values()) {
      if (entry.baseUrl && !existingByUrl.has(entry.baseUrl)) {
        existingByUrl.set(entry.baseUrl, entry);
      }
    }
    for (const prof of Object.values(this.store.index.profiles ?? {})) {
      if (!prof?.settings?.baseUrl) continue;
      const matchedProv = existingByUrl.get(prof.settings.baseUrl);
      if (matchedProv) {
        if (!matchedProv.profileId || prof.id === record?.id) matchedProv.profileId = prof.id;
        continue;
      }
      const id = relayId(prof.settings.baseUrl);
      if (!map.has(id)) {
        let hostName = prof.settings.baseUrl;
        try { hostName = new URL(prof.settings.baseUrl).host || hostName; } catch { /* ignore */ }
        map.set(id, {
          relayId: id,
          providerId: null,
          profileId: prof.id,
          name: hostName,
          baseUrl: prof.settings.baseUrl,
          wireApi: 'responses',
          kind: 'codex-relay',
          engineKind: 'codex',
          available: true,
        });
      }
    }
    return [...map.values()];
  }

  _resolveActiveRelayId(record = this.store.selected) {
    const activeProv = this.activeProviderView();
    if (activeProv?.id) return `provider:${activeProv.id}`;
    if (record?.settings?.baseUrl) {
      const candidates = this._collectRelayHealthCandidates(record);
      const matched = candidates.find(c => c.profileId === record.id) ?? candidates.find(c => c.baseUrl === record.settings.baseUrl);
      if (matched) return matched.relayId;
      return relayId(record.settings.baseUrl);
    }
    return null;
  }

  buildRelayHealthState(record = this.store.selected) {
    const candidates = this._collectRelayHealthCandidates(record);
    const activeId = this._resolveActiveRelayId(record);
    const snap = this.relayHealth.snapshot(activeId, candidates);
    const activeEntry = activeId ? (snap.relays[activeId] ?? null) : null;
    return {
      ...snap,
      activeEntry,
    };
  }

  recordRelayHealthOutcome(targetRelayId, outcome = {}) {
    try {
      const id = targetRelayId || this._resolveActiveRelayId();
      if (!id) return null;
      const before = this.relayHealth.entries.get(id);
      const prevKey = before
        ? `${before.consecutiveTransientFailures}|${before.lastErrorStatus ?? ''}|${before.failureEpoch}|${before.dismissedEpoch}|${before.dismissedAtCount}`
        : '0||0|0|0';
      const candidates = this._collectRelayHealthCandidates();
      const meta = candidates.find(c => c.relayId === id);
      const updated = this.relayHealth.recordOutcome(id, {
        ...outcome,
        providerId: outcome.providerId ?? meta?.providerId ?? null,
        name: outcome.name || meta?.name || '',
        baseUrl: outcome.baseUrl || meta?.baseUrl || '',
      });
      const nextKey = updated
        ? `${updated.consecutiveTransientFailures}|${updated.lastErrorStatus ?? ''}|${updated.failureEpoch}|${updated.dismissedEpoch}|${updated.dismissedAtCount}`
        : prevKey;
      if (updated && nextKey !== prevKey) {
        this.publish();
      }
      return updated;
    } catch {
      return null;
    }
  }

  async _resolveRelayProbeTarget(params = {}) {
    const candidates = this._collectRelayHealthCandidates();
    if (typeof params.baseUrl === 'string' && params.baseUrl.trim()) {
      const baseUrl = params.baseUrl.trim();
      const id = params.relayId || relayId(baseUrl);
      return {
        relayId: id,
        name: params.name || baseUrl,
        baseUrl,
        apiKey: typeof params.apiKey === 'string' ? params.apiKey : '',
        wireApi: params.wireApi || 'responses',
        kind: params.kind || 'codex-relay',
        ephemeral: true,
      };
    }
    let candidate = null;
    if (typeof params.providerId === 'string' && params.providerId) {
      candidate = candidates.find(c => c.providerId === params.providerId) ?? null;
    } else if (typeof params.relayId === 'string' && params.relayId) {
      candidate = candidates.find(c => c.relayId === params.relayId) ?? null;
    } else {
      const activeId = this._resolveActiveRelayId();
      candidate = candidates.find(c => c.relayId === activeId) ?? candidates[0] ?? null;
    }
    if (!candidate) throw new Error('请先配置至少一个模型或中转站连接。');
    let apiKey = '';
    if (candidate.profileId) {
      const up = this.resolveLocalBridgeUpstream(candidate.profileId);
      if (up?.apiKey) apiKey = up.apiKey;
    }
    if (!apiKey && candidate.providerId) {
      const up = this.resolveLocalBridgeUpstream(candidate.providerId);
      if (up?.apiKey) apiKey = up.apiKey;
    }
    if (!apiKey && this.store.selected?.settings?.baseUrl === candidate.baseUrl && this.apiKey) {
      apiKey = this.apiKey;
    }
    return {
      relayId: candidate.relayId,
      providerId: candidate.providerId ?? null,
      name: candidate.name,
      baseUrl: candidate.baseUrl,
      apiKey,
      wireApi: candidate.wireApi,
      kind: candidate.kind,
      ephemeral: false,
    };
  }

  async probeRelayHealth(params = {}) {
    const mode = ['all', 'latency', 'balance'].includes(params?.mode) ? params.mode : 'all';
    const target = await this._resolveRelayProbeTarget(params);
    if (!this._relayProbeSeq) this._relayProbeSeq = new Map();
    const nextSeq = (this._relayProbeSeq.get(target.relayId) ?? 0) + 1;
    if (!target.ephemeral) this._relayProbeSeq.set(target.relayId, nextSeq);
    const fetchImpl = typeof this.relayHealthFetch === 'function' ? this.relayHealthFetch : null;
    const [latency, balance] = await Promise.all([
      (mode === 'all' || mode === 'latency')
        ? probeRelayLatency({
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            wireApi: target.wireApi,
            kind: target.kind,
            fetchImpl,
          })
        : Promise.resolve(undefined),
      (mode === 'all' || mode === 'balance')
        ? queryRelayBalance({
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            wireApi: target.wireApi,
            kind: target.kind,
            fetchImpl,
          })
        : Promise.resolve(undefined),
    ]);
    if (target.ephemeral) {
      return { relayId: target.relayId, name: target.name, latency: latency ?? null, balance: balance ?? null };
    }
    // Discard stale out-of-order probe responses if a newer probe for the same relay already started.
    if (this._relayProbeSeq.get(target.relayId) !== nextSeq) {
      return { entry: this.relayHealth.entries.get(target.relayId) ?? null, stale: true, relayHealth: this.buildRelayHealthState() };
    }
    const entry = this.relayHealth.setProbeResult(target.relayId, {
      providerId: target.providerId ?? null,
      name: target.name,
      baseUrl: target.baseUrl,
      ...(latency !== undefined ? { latency } : {}),
      ...(balance !== undefined ? { balance } : {}),
    });
    this.publish();
    return { entry, relayHealth: this.buildRelayHealthState() };
  }

  async probeAllRelaysHealth(params = {}) {
    const mode = ['all', 'latency', 'balance'].includes(params?.mode) ? params.mode : 'all';
    const candidates = this._collectRelayHealthCandidates();
    const concurrency = 4;
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const current = candidates[cursor++];
        try {
          await this.probeRelayHealth({ relayId: current.relayId, mode });
        } catch {
          // Individual relay failure must never abort probing remaining relays.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, candidates.length)) }, worker));
    return { relayHealth: this.buildRelayHealthState() };
  }

  dismissRelayHealthWarning(params = {}) {
    const id = typeof params?.relayId === 'string' && params.relayId ? params.relayId : this._resolveActiveRelayId();
    if (id) this.relayHealth.dismissWarning(id);
    this.publish();
    return { relayHealth: this.buildRelayHealthState() };
  }

  async generateDiagnosticBundle() {
    const state = this.state();
    let sqliteStats = null;
    try {
      if (this.primaryDb && !this.primaryDb.closed) sqliteStats = this.primaryDb.stats();
    } catch { /* ignore */ }
    let componentsStatus = null;
    try {
      componentsStatus = await this.componentsStatus();
    } catch { /* ignore */ }
    const result = await buildSanitizedDiagnosticBundle({
      hostState: state,
      buildIdentity: BUILD_IDENTITY,
      sqliteStats,
      componentsStatus,
      runtimeRoot: this.store.root,
      secrets: this.secrets(),
    });
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      filename: `the-code-diagnostic-${stamp}.json`,
      bytes: result.bytes,
      hygiene: result.hygiene,
      json: result.json,
    };
  }

  deviceIdentity() {
    // 设备名取自数据根（this.store.root）下的 device-identity.json；缺省时用系统主机名兜底。
    const file = path.join(this.store.root, 'device-identity.json');
    try {
      const info = statSync(file);
      if (this._deviceIdentityCache && this._deviceIdentityCache.mtimeMs === info.mtimeMs
          && this._deviceIdentityCache.ctimeMs === info.ctimeMs && this._deviceIdentityCache.size === info.size) {
        return { ...this._deviceIdentityCache.value };
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
        const value = { id: typeof parsed.id === 'string' ? parsed.id : null, name: parsed.name.trim(), registered: true };
        this._deviceIdentityCache = { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, value };
        return { ...value };
      }
      this._deviceIdentityCache = null;
    } catch { this._deviceIdentityCache = null; }
    return { id: null, name: hostname(), registered: false };
  }

  /**
   * Subscribe to incremental streaming delta packets emitted during active turns.
   * Defaults to `uiDeltaConsumer: false` so sidecar/passive observers (e.g. RemoteNode)
   * do not suppress full-state 500ms fallback snapshots for legacy UIs.
   * UI renderers that patch streaming state incrementally (e.g. `desktop/main.mjs`)
   * should explicitly pass `{ uiDeltaConsumer: true }`.
   * @param {(event: HostDeltaPacket) => void} listener
   * @param {{ uiDeltaConsumer?: boolean }} [options]
   * @returns {() => void}
   */
  onDelta(listener, { uiDeltaConsumer = false } = {}) {
    if (typeof listener !== 'function') throw new TypeError('Delta listener must be a function.');
    this._uiDeltaConsumers ??= new Set();
    this.on('delta', listener);
    if (uiDeltaConsumer) this._uiDeltaConsumers.add(listener);
    return () => {
      this._uiDeltaConsumers?.delete(listener);
      this.off('delta', listener);
    };
  }

  removeListener(eventName, listener) {
    if (eventName === 'delta') this._uiDeltaConsumers?.delete(listener);
    return super.removeListener(eventName, listener);
  }

  /**
   * Emit a compact monotonic-sequence delta packet without deep-cloning full host state.
   * Sequence fields are applied last so event payloads cannot spoof or overwrite them.
   * @param {Omit<HostDeltaPacket, 'seq' | 'sequence' | 'deltaSequence'>} event
   * @returns {HostDeltaPacket}
   */
  emitDelta(event) {
    this.deltaSequence = (this.deltaSequence ?? 0) + 1;
    const packet = {
      ...event,
      seq: this.deltaSequence,
      sequence: this.sequence,
      deltaSequence: this.deltaSequence,
    };
    this.emit('delta', packet);
    return packet;
  }

  /**
   * Read-only project continuation summary: reads symlink-safe STATE.md plus
   * lightweight git branch, latest commit, and dirty file count without hooks.
   * Deduplicates concurrent in-flight requests and caches per project for 3s.
   * @param {{ projectId?: string | null, force?: boolean }} [params]
   * @returns {Promise<ProjectResumeSummary | null>}
   */
  async projectResumeSummary(params = {}) {
    if (params !== null && params !== undefined && (typeof params !== 'object' || Array.isArray(params))) {
      throw new Error('项目续接摘要参数无效。');
    }
    const { projectId, force = false, ...extra } = params ?? {};
    if (Object.keys(extra).length || typeof force !== 'boolean') throw new Error('项目续接摘要包含不支持的参数。');
    const projects = this.store.listProjectsView();
    const targetId = projectId ?? this.store.selected?.projectId ?? this.store.index.selectedProject ?? null;
    if (!targetId) return null;
    if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('项目 ID 无效。');
    const project = projects.find(entry => entry.id === targetId);
    if (!project) {
      if (projectId !== undefined && projectId !== null) throw new Error('未找到指定项目。');
      return null;
    }

    this._projectResumeCache ??= new Map();
    this._projectResumeInFlight ??= new Map();
    const cacheKey = `${project.id}::${project.path}`;

    if (!isDirectoryPath(project.path)) {
      this._projectResumeCache.delete(cacheKey);
      return {
        projectId: project.id,
        projectName: project.name,
        branch: null,
        latestCommit: null,
        dirtyCount: 0,
        stateSnippet: '',
        nextStep: '',
        updatedAt: new Date().toISOString(),
      };
    }

    const stateStat = await fs.lstat(path.join(project.path, 'STATE.md')).catch(() => null);
    const stateSig = stateStat
      ? `${stateStat.isSymbolicLink() ? 'L' : 'F'}:${stateStat.mtimeMs}:${stateStat.size}`
      : 'none';
    const now = Date.now();
    const cached = !force ? this._projectResumeCache.get(cacheKey) : null;
    if (cached && cached.stateSig === stateSig && (now - cached.at) < PROJECT_RESUME_CACHE_TTL_MS) {
      return structuredClone(cached.value);
    }

    if (!force && this._projectResumeInFlight.has(cacheKey)) {
      const pending = await this._projectResumeInFlight.get(cacheKey);
      return structuredClone(pending);
    }

    const run = (async () => {
      const secrets = this.secrets();
      const [{ stateSnippet, nextStep }, { branch, latestCommit, dirtyCount }] = await Promise.all([
        readSafeProjectStateFile(project.path, secrets),
        readSafeProjectGitSummary(project.path, secrets),
      ]);
      const value = {
        projectId: project.id,
        projectName: project.name,
        branch,
        latestCommit,
        dirtyCount,
        stateSnippet,
        nextStep,
        updatedAt: new Date().toISOString(),
      };
      this._projectResumeCache.set(cacheKey, { at: Date.now(), stateSig, value });
      if (this._projectResumeCache.size > 64) {
        this._projectResumeCache.delete(this._projectResumeCache.keys().next().value);
      }
      return value;
    })();

    this._projectResumeInFlight.set(cacheKey, run);
    try {
      return structuredClone(await run);
    } finally {
      if (this._projectResumeInFlight.get(cacheKey) === run) {
        this._projectResumeInFlight.delete(cacheKey);
      }
    }
  }

  clearDeltaPublish() {
    if (this._deltaPublishTimer) { clearTimeout(this._deltaPublishTimer); this._deltaPublishTimer = null; }
    this._deltaPublishPending = false;
    this._lastDeltaPublishAt = 0;
  }

  _emitState() {
    this.userQuestions?.prune();
    this.sequence++;
    const state = this.state();
    this.projectPathValidity = new Map(state.projects.map(project => [project.id, project.pathValid]));
    this.emit('state', state);
  }

  publish() { this.clearDeltaPublish(); this._emitState(); }

  publishDelta() {
    // Only UI delta consumers that render incrementally suppress the 500ms
    // full-state fallback; sidecar observers (e.g. RemoteNode) do not silence it.
    if ((this._uiDeltaConsumers?.size ?? 0) > 0) return;
    const now = Date.now(), elapsed = now - this._lastDeltaPublishAt;
    this._deltaPublishPending = true;
    if (!this._deltaPublishTimer) {
      this._deltaPublishTimer = setTimeout(() => {
        this._deltaPublishTimer = null;
        if (!this._deltaPublishPending || this.closed) return;
        this._deltaPublishPending = false;
        this._lastDeltaPublishAt = Date.now();
        this._emitState();
      }, Math.max(20, STREAM_STATE_FALLBACK_INTERVAL_MS - elapsed));
      this._deltaPublishTimer.unref?.();
    }
  }

  setIssue(error, options = {}) {
    this.lastIssue = { ...describeIssue(error, { secrets: this.secrets(), ...options }), seq: ++this.issueSeq };
    this.lastError = this.lastIssue.message;
  }

  clearIssue() { this.lastError = null; this.lastIssue = null; }
  error(error) { this.setIssue(error, { threadId: error.threadId }); this.publish(); }

  // Submission mutations remain serialized. Controls must reach the current
  // transport even while turn/start is waiting for its response, and local
  // drafts must be flushable before the native window closes.
  invoke(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('客户端已经关闭。'));
    // Directory lookups must not lock up the conversation/control queue.
    if (method === 'relayModels') return this.modelService.relayModels(params);
    if (method === 'projectResumeSummary') return this.projectResumeSummary(params);
    if (COMPONENT_METHODS.has(method)) {
      const secrets = this.secrets();
      return Promise.resolve().then(() => INVOKE_HANDLERS[method](this, params)).catch(error => {
        const clean = new Error(redact(error.message, [...secrets, ...this.secrets()]));
        if (error.code) clean.code = error.code;
        throw clean;
      });
    }
    if (WORKSPACE_METHODS.has(method)) return this.workspace.invoke(method, params);
    // Reading belongs to the local application, never to the engine queue.
    if (LOCAL_CONVERSATION_METHODS.has(method)) {
      if (params?.profileId === this.store.selected?.id) {
        const tid = params?.threadId;
        const running = this.runningTurns.has(tid);
        const busyDelete = running
          || this.pendingSubmission?.threadId === tid
          || this.projectSnapshotBusy
          || this.threadCompactions.get(tid)?.status === 'running';
        if (method === 'conversationDelete' && busyDelete) return Promise.reject(new Error('请先等待或停止此对话的当前任务，再删除。'));
        if (method === 'conversationUpdate' && params?.archived === true && running) return Promise.reject(new Error('请先停止此会话，再归档。'));
      }
      const delegated = this.localConversations.invoke(method, params, this.secrets())
        .catch(error => { throw new Error(redact(error.message, this.secrets())); });
      return method === 'conversationDelete' ? delegated.then(result => {
        const tid = params?.threadId;
        const scopedKey = params?.profileId && tid ? `${params.profileId}/${tid}` : null;
        if (scopedKey) {
          this.autoTitle?.abortThread?.(params.profileId, tid);
          this.tokenUsage.delete(scopedKey);
          this.tokenUsageHighWater.delete(JSON.stringify([params.profileId, tid]));
          this.requestOutcomes.delete(scopedKey);
        }
        this.sessionApprovals.delete(tid);
        if (params?.profileId === this.store.selected?.id && tid) {
          this.items.delete(tid);
          this.turnStates.delete(tid);
          this.loadedContexts.delete(tid);
          this.engineReasoning.delete(tid);
          this.autoMemoryMarks.delete(tid);
          this.threadCompactions.delete(tid);
          this.recoveryNotices.delete(tid);
          this.lastPrompts.delete(tid);
          this.directoryGrants?.clearOnceThread(tid);
          let approvalsRemoved = false;
          for (const [id, entry] of this.approvals.entries()) {
            if (entry.threadId === tid) {
              this.approvals.delete(id);
              approvalsRemoved = true;
            }
          }
          const wasActive = tid === this.activeThread;
          if (wasActive) this.activeThread = null;
          if (wasActive || approvalsRemoved) this.publish();
        }
        return result;
      }) : delegated;
    }
    // Local archives never enter the engine queue or affect its error/approval state.
    if (HISTORY_METHODS.has(method)) {
      if (this.historyError) return Promise.reject(this.historyError);
      return this.history.invoke(method, params, this.secrets()).catch(error => { throw new Error(redact(error.message, this.secrets())); });
    }
    if (LOCAL_BRIDGE_METHODS.has(method)) {
      return this.localBridge.invoke(method, params).catch(error => { throw new Error(redact(error.message, this.secrets())); });
    }
    if (REMOTE_NODE_METHODS.has(method)) {
      return this.remoteNode.handleMethod(method, params).catch(error => { throw new Error(redact(error.message, this.secrets())); });
    }
    if (AUTOMATION_METHODS.has(method)) {
      return this.automations.invoke(method, params).catch(error => { throw new Error(redact(error.message, this.secrets())); });
    }
    if (method === 'conversationDefaults') return this.modelService.saveConversationDefaults(params);
    const epoch = this.connectionEpoch, secrets = this.secrets();
    const execute = async () => {
      try {
        if (this.closed && !DRAFT_METHODS.has(method)) throw staleConnection();
        if (CONNECTION_METHODS.has(method) && epoch !== this.connectionEpoch) throw staleConnection();
        if (method === 'draftSave' && secrets.some(secret => secret && JSON.stringify(params).includes(secret))) throw new Error('保存内容不能包含当前连接的密钥。');
        const handler = Object.hasOwn(INVOKE_HANDLERS, method) ? INVOKE_HANDLERS[method] : null;
        if (!handler) throw new Error('此客户端不支持该操作。');
        return await handler(this, params);
      } catch (error) {
        // Retired requests must not overwrite a replacement connection's issue;
        // local-error operations report in their own card without poisoning connection state.
        if (['STALE_CONNECTION', 'HEAVY_SLOT_BUSY', 'WORKSPACE_BUSY', 'UNCONFIRMED_WRITE_REVIEW_REQUIRED'].includes(error.code) || epoch !== this.connectionEpoch || this.closed || LOCAL_ERROR_METHODS.has(method)) {
          const clean = new Error(redact(error.message, [...secrets, ...this.secrets()]));
          if (error.code) clean.code = error.code;
          throw clean;
        }
        this.error(error); throw new Error(this.lastError);
      }
    };
    // Controls bypass the submission queue; drafts serialize on their own lane so close can flush them.
    if (CONTROL_METHODS.has(method)) return execute();
    if (DRAFT_METHODS.has(method)) {
      const run = this.draftQueue.then(execute);
      this.draftQueue = run.catch(() => {});
      return run;
    }
    const run = this.queue.then(execute);
    this.queue = run.catch(() => {});
    return run;
  }

  async configure(input) {
    if (this.rpc || this.phase === 'connecting') throw new Error('修改连接前请先断开引擎。');
    const epoch = this.connectionEpoch;
    this.autoTitle?.abortAll?.();
    const key = input.apiKey ? validateKey(input.apiKey) : '';
    if (input.rememberKey !== undefined && typeof input.rememberKey !== 'boolean') throw new Error('记住密钥选项无效。');
    const { apiKey: _, rememberKey, ...settings } = input;
    const previousId = this.store.selected?.id;
    const record = await this.store.configure(settings);
    this.assertConnection(epoch, record);
    if (previousId !== record.id) { this.mcpTokens.clear(); this.items.clear(); this.turnStates.clear(); this.recoveryNotices.clear(); this.lastPrompts.clear(); this.catalog = emptyCatalog(); }
    this.compaction = emptyCompaction();
    await this.loadExtensions();
    this.assertConnection(epoch, record);
    this.restoreKey(record, key);
    if (rememberKey === false) await this.credentials.forget(record.settings.baseUrl);
    else if ((rememberKey ?? this.credentials.writable) && this.apiKey) await this.credentials.set(record.settings.baseUrl, this.apiKey);
    this.assertConnection(epoch, record);
    this.activeThread = null;
    await this.knowledge.attachProject(record.projectId, record.settings.workspacePath);
    this.clearIssue(); this.publish();
    return this.state();
  }

  async selectProfile({ profileId, ...other }) {
    if (Object.keys(other).length) throw new Error('切换连接包含不支持的字段。');
    if (this.rpc || this.phase !== 'disconnected' || this.activeTurn) throw new Error('切换连接前请先停止任务并断开引擎。');
    const epoch = this.connectionEpoch, previousId = this.store.selected?.id;
    this.autoTitle?.abortAll?.();
    await this.store.select(profileId);
    const record = this.store.selected;
    this.assertConnection(epoch, record);
    this.mcpTokens.clear();
    if (previousId !== profileId) { this.items.clear(); this.turnStates.clear(); this.recoveryNotices.clear(); this.lastPrompts.clear(); this.catalog = emptyCatalog(); }
    this.compaction = emptyCompaction();
    await this.loadExtensions();
    this.assertConnection(epoch, record);
    this.restoreKey(record);
    this.activeThread = null;
    await this.knowledge.attachProject(record.projectId, record.settings.workspacePath);
    this.clearIssue(); this.publish();
    return this.state();
  }

  restoreKey(record, key = '') {
    const endpoint = record?.settings.baseUrl;
    this.apiKey = key || (endpoint && endpoint === this.keyEndpoint ? this.apiKey : '') || this.credentials.get(endpoint);
    this.keyEndpoint = this.apiKey ? endpoint : null;
    this.keyProfile = this.apiKey ? record?.id : null;
  }

  async forgetKey() {
    const endpoint = this.store.selected?.settings.baseUrl;
    this.autoTitle?.abortAll?.();
    this.apiKey = ''; this.keyProfile = null; this.keyEndpoint = null; this.mcpTokens.clear();
    this.modelService.clearRelayLookups();
    await this.disconnect();
    await this.credentials.forget(endpoint);
    this.publish(); return this.state();
  }

  secrets() {
    return [
      this.apiKey,
      ...this.credentials.keys.values(),
      ...(this.daemon?.ephemeralKeys?.values() ?? []),
      ...this.mcpTokens.values(),
      ...(this.extensionService?.extensionCredentials?.allValues() ?? []),
      this.remoteNode?.config?.nodeToken,
    ].filter(Boolean);
  }

  _isOfficialUrl(baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      return OFFICIAL_PROVIDER_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
    } catch {
      return false;
    }
  }

  _isLocalUrl(baseUrl) {
    try {
      return validateProviderEndpoint(baseUrl).isLocal;
    } catch {
      return false;
    }
  }

  _readProviderEngineKindsMap() {
    if (!this.primaryDb?.db || this.primaryDb.closed) return {};
    const raw = this.primaryDb.getKv(PROVIDER_ENGINE_KINDS_KV_KEY, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  }

  resolveProviderEngineKind(provider) {
    if (!provider) return 'codex';
    const saved = this._readProviderEngineKindsMap();
    if (provider.id && typeof saved[provider.id] === 'string') {
      try {
        return normalizeEngineKind(saved[provider.id]);
      } catch { /* fall through */ }
    }
    return resolveEffectiveEngineKind('codex', provider);
  }

  _readAcpConfigsSummary() {
    if (!this.daemon || !this.primaryDb?.db || this.primaryDb.closed) return [];
    return this.daemon.handleAcpConfigList().configs;
  }

  activeProviderId() {
    if (!this.primaryDb?.db || this.primaryDb.closed) return null;
    const saved = this.primaryDb.getKv(ACTIVE_PROVIDER_KV_KEY, null);
    if (typeof saved !== 'string' || !saved) return null;
    return this.primaryDb.getProvider(saved) ? saved : null;
  }

  activeProvider() {
    const id = this.activeProviderId();
    return id ? this.primaryDb.getProvider(id) : null;
  }

  providerViewOf(provider, activeId = this.activeProviderId()) {
    if (!provider) return null;
    const engineKind = this.resolveProviderEngineKind(provider);
    const isLocal = engineKind === 'acp' ? true : this._isLocalUrl(provider.baseUrl);
    const isOfficial = engineKind === 'acp' ? false : this._isOfficialUrl(provider.baseUrl);
    const hasKey = Boolean(this.daemon?.resolveProviderApiKey(provider));
    const view = {
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      engineKind,
      baseUrl: provider.baseUrl,
      wireApi: provider.wireApi ?? 'responses',
      defaultModel: provider.defaultModel ?? null,
      isLocal,
      isOfficial,
      hasKey,
      isActive: provider.id === activeId,
      capabilities: ENGINE_CAPABILITIES[engineKind] ?? ENGINE_CAPABILITIES.codex,
    };
    if (engineKind === 'acp') {
      const acpMap = this.daemon?.readPersistedAcpConfigsMap?.() ?? {};
      const cfg = acpMap[provider.id.toLowerCase()] ?? acpMap[String(provider.kind ?? '').toLowerCase()] ?? null;
      const presetKey = (cfg?.preset || (Object.hasOwn(ACP_PRESETS, String(provider.kind ?? '').toLowerCase()) ? String(provider.kind).toLowerCase() : 'custom-acp'));
      const presetObj = ACP_PRESETS[presetKey] ?? ACP_PRESETS['custom-acp'];
      view.acpPreset = presetKey;
      view.acpCommand = cfg?.command ?? presetObj?.command ?? '';
      view.acpArgs = Array.isArray(cfg?.args) ? [...cfg.args] : [...(presetObj?.args ?? [])];
    }
    return view;
  }

  listProvidersView() {
    if (!this.primaryDb?.db || this.primaryDb.closed) return [];
    const activeId = this.activeProviderId();
    return this.primaryDb.listProviders().map(provider => this.providerViewOf(provider, activeId));
  }

  activeProviderView() {
    const prov = this.activeProvider();
    return prov ? this.providerViewOf(prov, prov.id) : null;
  }

  activeEngineKind() {
    const prov = this.activeProvider();
    return prov ? this.resolveProviderEngineKind(prov) : 'codex';
  }

  providerList() {
    const providers = this.listProvidersView();
    return {
      providers,
      activeProviderId: this.activeProviderId(),
      engineCapabilities: ENGINE_CAPABILITIES,
    };
  }

  async providerUpsert(params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('模型服务商参数无效。');
    }
    const rawKind = typeof params.kind === 'string' ? params.kind.trim().toLowerCase() : '';
    const rawWire = typeof params.wireApi === 'string' ? params.wireApi.trim().toLowerCase() : '';
    const rawPreset = typeof params.acpPreset === 'string' ? params.acpPreset.trim().toLowerCase() : '';
    let requestedEngineKind;
    if (params.engineKind !== undefined && params.engineKind !== null && params.engineKind !== '') {
      requestedEngineKind = normalizeEngineKind(params.engineKind);
    } else if (rawPreset || params.acpCommand || rawWire === 'acp' || rawKind === 'acp' || Object.hasOwn(ACP_PRESETS, rawKind)) {
      requestedEngineKind = 'acp';
    } else if (['openai-chat', 'anthropic', 'gemini'].includes(rawWire) || ['light-chat', 'openai-chat', 'anthropic', 'gemini', 'ollama'].includes(rawKind)) {
      requestedEngineKind = 'light-chat';
    } else {
      requestedEngineKind = 'codex';
    }

    let wireApi;
    if (requestedEngineKind === 'acp') {
      wireApi = 'acp';
    } else if (rawWire) {
      wireApi = validateWireApi(rawWire);
    } else if (requestedEngineKind === 'light-chat') {
      if (rawKind === 'anthropic') wireApi = 'anthropic';
      else if (rawKind === 'gemini') wireApi = 'gemini';
      else wireApi = 'openai-chat';
    } else {
      wireApi = 'responses';
    }

    const effectiveBaseUrl = requestedEngineKind === 'acp' && !params.baseUrl
      ? 'http://127.0.0.1'
      : validateProviderEndpoint(params.baseUrl).baseUrl;
    const effectivePreset = requestedEngineKind === 'acp'
      ? (rawPreset || (Object.hasOwn(ACP_PRESETS, rawKind) ? rawKind : 'custom-acp'))
      : null;
    const effectiveKind = requestedEngineKind === 'acp'
      ? (rawKind || effectivePreset || 'acp')
      : requestedEngineKind === 'light-chat'
        ? (rawKind || (wireApi === 'anthropic' ? 'anthropic' : wireApi === 'gemini' ? 'gemini' : 'light-chat'))
        : (rawKind || 'codex-relay');

    let defaultName = effectiveKind;
    if (requestedEngineKind === 'acp') {
      defaultName = ACP_PRESETS[effectivePreset]?.label ?? 'Custom ACP Agent';
    } else {
      try { defaultName = new URL(effectiveBaseUrl).host || effectiveKind; } catch { /* fallback */ }
    }
    const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : defaultName;

    let validatedKey;
    if (params.apiKey !== undefined) {
      const trimmed = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
      validatedKey = trimmed ? validateKey(trimmed) : '';
    }

    const res = await this.daemon.invoke('provider.upsert', {
      ...(params.id ? { id: params.id } : {}),
      name,
      kind: effectiveKind,
      baseUrl: effectiveBaseUrl,
      wireApi,
      defaultModel: typeof params.defaultModel === 'string' && params.defaultModel.trim() ? params.defaultModel.trim() : null,
      ...(validatedKey !== undefined ? { apiKey: validatedKey } : {}),
      ...(params.rememberKey !== undefined ? { rememberKey: Boolean(params.rememberKey) } : {}),
      ...(params.config && typeof params.config === 'object' ? { config: params.config } : {}),
    }, { origin: 'local' });

    const kindsMap = this._readProviderEngineKindsMap();
    kindsMap[res.provider.id] = requestedEngineKind;
    this.primaryDb.setKv(PROVIDER_ENGINE_KINDS_KV_KEY, kindsMap);

    if (requestedEngineKind === 'acp') {
      const presetObj = ACP_PRESETS[effectivePreset] ?? ACP_PRESETS['custom-acp'];
      const command = typeof params.acpCommand === 'string' && params.acpCommand.trim()
        ? params.acpCommand.trim()
        : (presetObj?.command || '');
      const args = Array.isArray(params.acpArgs)
        ? params.acpArgs.map(String)
        : [...(presetObj?.args ?? [])];
      await this.daemon.invoke('acp.config.upsert', {
        key: res.provider.id,
        preset: effectivePreset,
        label: name,
        ...(command ? { command } : {}),
        args,
        ...(params.acpEnv && typeof params.acpEnv === 'object' ? { extraEnv: params.acpEnv } : {}),
      }, { origin: 'local' });
    }

    const previousActiveId = this.activeProviderId();
    if (params.select !== false) {
      this.primaryDb.setKv(ACTIVE_PROVIDER_KV_KEY, res.provider.id);
      if (previousActiveId !== res.provider.id && this.phase === 'ready' && this.activeEngineMode === 'daemon' && this.runningTurns.size === 0) {
        this.phase = 'disconnected';
        this.activeEngineMode = null;
      }
    }

    this.clearIssue();
    this.publish();
    return {
      ok: true,
      provider: this.providerViewOf(res.provider),
      state: this.state(),
    };
  }

  async providerDelete(params = {}) {
    const id = typeof params?.id === 'string' ? params.id.trim() : '';
    if (!id) throw new Error('请指定要删除的服务商 ID。');
    await this.daemon.invoke('provider.delete', { id }, { origin: 'local' });
    const kindsMap = this._readProviderEngineKindsMap();
    if (Object.hasOwn(kindsMap, id)) {
      delete kindsMap[id];
      this.primaryDb.setKv(PROVIDER_ENGINE_KINDS_KV_KEY, kindsMap);
    }
    await this.daemon.invoke('acp.config.delete', { key: id }, { origin: 'local' }).catch(() => {});
    if (this.primaryDb.getKv(ACTIVE_PROVIDER_KV_KEY, null) === id) {
      this.primaryDb.setKv(ACTIVE_PROVIDER_KV_KEY, null);
      if (this.activeEngineMode === 'daemon' && this.runningTurns.size === 0) {
        this.phase = 'disconnected';
        this.activeEngineMode = null;
      }
    }
    this.publish();
    return { ok: true, state: this.state() };
  }

  async acpConfigList() {
    const res = await this.daemon.invoke('acp.config.list', {}, { origin: 'local' });
    return {
      presets: res.presets,
      configs: res.configs,
      configsByKey: res.configsByKey,
    };
  }

  async acpConfigUpsert(params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('ACP 配置参数无效。');
    }
    const key = params.key ?? params.id ?? params.preset ?? '';
    const res = await this.daemon.invoke('acp.config.upsert', {
      key,
      label: params.label,
      command: params.command,
      args: params.args,
      preset: params.preset,
      apiKeyEnv: params.apiKeyEnv,
      baseUrlEnv: params.baseUrlEnv,
      extraEnv: params.extraEnv ?? params.env,
    }, { origin: 'local' });
    this.publish();
    return { ok: true, ...res, state: this.state() };
  }

  async acpConfigDelete(params = {}) {
    const key = params?.key ?? params?.id ?? '';
    const res = await this.daemon.invoke('acp.config.delete', { key }, { origin: 'local' });
    this.publish();
    return { ok: true, ...res, state: this.state() };
  }

  engineCapabilities(params = {}) {
    const activeEngineKind = this.activeEngineKind();
    const targetKind = params?.engineKind ? normalizeEngineKind(params.engineKind) : activeEngineKind;
    return {
      activeEngineKind,
      capabilities: ENGINE_CAPABILITIES[targetKind] ?? ENGINE_CAPABILITIES.codex,
      all: ENGINE_CAPABILITIES,
    };
  }

  useDaemonExecution() {
    const prov = this.activeProvider();
    if (!prov) return false;
    const engineKind = this.resolveProviderEngineKind(prov);
    if (engineKind === 'light-chat' || engineKind === 'acp') return true;
    if (this.daemonAdapterFactory) return true;
    if (engineKind === 'codex' && !this.transportFactory) return true;
    return false;
  }

  isDaemonThread(threadId) {
    if (typeof threadId !== 'string' || !threadId) return false;
    if (this._threadToDaemonSession?.has(threadId)) return true;
    if (this.primaryDb?.db && !this.primaryDb.closed) {
      const sess = this.primaryDb.getSession(threadId);
      if (sess && (!sess.legacyProfileId || sess.engineKind !== 'codex')) {
        return true;
      }
    }
    return false;
  }

  async _ensureDaemonWorkspace() {
    const currentProjectId = this.store.selected?.projectId ?? this.store.index.selectedProject ?? null;
    const currentProject = currentProjectId
      ? this.store.listProjectsView().find(p => p.id === currentProjectId)
      : null;
    const defaultWs = path.join(this.store.root, 'workspace');
    const wsPath = currentProject?.path && isDirectoryPath(currentProject.path)
      ? currentProject.path
      : (this.store.selected?.settings?.workspacePath && isDirectoryPath(this.store.selected.settings.workspacePath)
        ? this.store.selected.settings.workspacePath
        : defaultWs);
    if (wsPath === defaultWs) {
      await fs.mkdir(defaultWs, { recursive: true });
    }
    const wsId = currentProject?.id ?? 'ws-default';
    const wsName = currentProject?.name ?? (path.basename(wsPath) || 'workspace');
    this.primaryDb.upsertWorkspace({ id: wsId, name: wsName, path: wsPath });
    return { id: wsId, name: wsName, path: wsPath };
  }

  _upsertDaemonItem(threadId, nextItem) {
    if (!threadId || !nextItem?.id) return;
    let list = this.items.get(threadId);
    if (!list) {
      list = [];
      this.items.set(threadId, list);
    }
    const idx = list.findIndex(item => item.id === nextItem.id);
    if (idx >= 0) {
      const prev = list[idx];
      list[idx] = {
        ...prev,
        ...nextItem,
        text: nextItem.text !== undefined && nextItem.text !== '' ? nextItem.text : (prev.text ?? nextItem.text ?? ''),
        ...(prev.output !== undefined && nextItem.output === undefined ? { output: prev.output } : {}),
      };
    } else {
      list.push(nextItem);
    }
  }

  _appendDaemonDelta(threadId, { turnId, itemId, role, itemType, field, delta }) {
    if (!threadId || !itemId || !delta) return;
    let list = this.items.get(threadId);
    if (!list) {
      list = [];
      this.items.set(threadId, list);
    }
    const idx = list.findIndex(item => item.id === itemId);
    if (idx >= 0) {
      const prev = list[idx];
      const targetField = field || 'text';
      list[idx] = {
        ...prev,
        status: prev.status === 'completed' ? 'completed' : 'inProgress',
        [targetField]: `${typeof prev[targetField] === 'string' ? prev[targetField] : ''}${delta}`,
      };
    } else {
      list.push({
        id: itemId,
        type: itemType || 'agentMessage',
        role: role || 'assistant',
        status: 'inProgress',
        turnId,
        [field || 'text']: delta,
      });
    }
  }

  _attachDaemonListeners(daemon) {
    daemon.on('event', event => {
      if (this.closed || !event) return;
      this._handleDaemonEvent(event);
    });
  }

  _handleDaemonEvent(event) {
    const kind = event.kind;
    const sessionId = event.sessionId ?? null;
    const turnId = event.turnId ?? null;
    const payload = event.payload ?? {};
    const profileId = this.store.selected?.id ?? null;
    const scopeId = profileId ?? 'daemon';
    const threadId = sessionId ? (this._daemonSessionToThread.get(sessionId) ?? sessionId) : null;

    if (kind === 'turn.started' && threadId) {
      this._daemonSessionToThread.set(sessionId, threadId);
      this._threadToDaemonSession.set(threadId, sessionId);
      this.setRunningTurn(threadId, turnId);
      const userText = typeof payload.text === 'string' ? payload.text : '';
      if (payload.userMessageId || userText) {
        this._upsertDaemonItem(threadId, {
          id: payload.userMessageId || `user-${turnId}`,
          type: 'userMessage',
          role: 'user',
          status: 'completed',
          turnId,
          text: userText,
        });
      }
      this.emitDelta({
        kind: 'turn.status',
        profileId,
        threadId,
        turnId,
        itemId: null,
        field: null,
        delta: null,
        method: 'turn/started',
      });
      this.publish();
      return;
    }

    if (kind === 'turn.running' && threadId) {
      this.setRunningTurn(threadId, turnId);
      this.emitDelta({
        kind: 'turn.status',
        profileId,
        threadId,
        turnId,
        itemId: null,
        field: null,
        delta: null,
        method: 'turn/running',
      });
      return;
    }

    if (kind === 'item.delta' && threadId) {
      const itemId = payload.itemId || `msg-${turnId}`;
      const role = payload.role || 'assistant';
      const itemType = payload.kind || 'agentMessage';
      const field = payload.field || 'text';
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      this._appendDaemonDelta(threadId, { turnId, itemId, role, itemType, field, delta });
      this.emitDelta({
        kind: 'item.delta',
        profileId,
        threadId,
        turnId,
        itemId,
        field,
        delta,
        itemType,
        role,
      });
      this.publishDelta();
      return;
    }

    if ((kind === 'item.started' || kind === 'item.updated' || kind === 'item.completed') && threadId) {
      const rawItem = payload.item ?? {};
      const phase = payload.phase || (kind === 'item.started' ? 'started' : kind === 'item.updated' ? 'updated' : 'completed');
      const projected = projectExecutionItem(rawItem, { turnId, phase }) ?? (rawItem.id ? {
        id: rawItem.id,
        type: rawItem.type || 'agentMessage',
        role: rawItem.role || (rawItem.type === 'userMessage' ? 'user' : rawItem.type === 'agentMessage' ? 'assistant' : 'activity'),
        status: rawItem.status || (phase === 'completed' ? 'completed' : 'inProgress'),
        turnId,
        text: typeof rawItem.text === 'string' ? rawItem.text : '',
      } : null);
      if (projected) {
        this._upsertDaemonItem(threadId, projected);
        this.emitDelta({
          kind: 'item.upsert',
          profileId,
          threadId,
          turnId,
          itemId: projected.id,
          field: null,
          delta: null,
          item: structuredClone(projected),
        });
      }
      this.publishDelta();
      return;
    }

    if (kind === 'turn.stopping' && threadId && turnId) {
      this.interruptingTurns.add(JSON.stringify([threadId, turnId]));
      this.publish();
      return;
    }

    if (kind === 'turn.completed' && threadId) {
      const finalStatus = payload.status || 'completed';
      this.setRunningTurn(threadId, null);
      if (turnId) {
        this.interruptingTurns.delete(JSON.stringify([threadId, turnId]));
        const items = this.items.get(threadId);
        if (items) {
          this.items.set(threadId, finishExecutionTurn(items, turnId, finalStatus));
        }
      }
      this.pendingCancels.delete(threadId);
      for (const [token, appr] of [...this.approvals.entries()]) {
        if (appr.threadId === threadId && (!turnId || appr.turnId === turnId)) {
          this.approvals.delete(token);
        }
      }
      for (const [qId, q] of [...this._daemonPendingQuestions.entries()]) {
        if (q.threadId === threadId && (!turnId || q.turnId === turnId)) {
          this._daemonPendingQuestions.delete(qId);
        }
      }
      this.requestOutcomes.set(`${scopeId}/${threadId}`, finalStatus);
      if (finalStatus === 'failed' && payload.error) {
        this.setIssue(new Error(String(payload.error)), { threadId, source: 'engine' });
      }
      this.emitDelta({
        kind: 'turn.status',
        profileId,
        threadId,
        turnId,
        itemId: null,
        field: null,
        delta: null,
        method: 'turn/completed',
      });
      this.publish();
      return;
    }

    if (kind === 'approval.requested' && threadId) {
      const appr = payload.approval;
      if (!appr?.id) return;
      this.approvals.set(appr.id, {
        token: appr.id,
        daemonApprovalId: appr.id,
        method: appr.method,
        threadId,
        turnId: appr.turnId ?? turnId,
        itemId: appr.payload?.itemId ?? null,
        command: appr.payload?.command ?? null,
        cwd: appr.payload?.cwd ?? null,
        reason: appr.payload?.reason ?? null,
        grantRoot: appr.payload?.grantRoot ?? null,
        riskLevel: appr.riskLevel ?? 'medium',
        localOnly: Boolean(appr.localOnly),
        source: 'daemon',
      });
      this.publish();
      return;
    }

    if (kind === 'approval.resolved') {
      const appr = payload.approval;
      if (appr?.id && this.approvals.delete(appr.id)) {
        this.publish();
      }
      return;
    }

    if (kind === 'token.usage' && threadId) {
      const raw = payload.tokenUsage ?? payload.usage ?? null;
      if (raw && typeof raw === 'object') {
        const projected = projectTokenUsage(raw) ?? (
          Number.isSafeInteger(raw.totalTokens)
            ? {
                total: {
                  totalTokens: raw.totalTokens,
                  inputTokens: Number.isSafeInteger(raw.inputTokens) ? raw.inputTokens : 0,
                  outputTokens: Number.isSafeInteger(raw.outputTokens) ? raw.outputTokens : 0,
                },
              }
            : null
        );
        if (projected) {
          this.recordTokenUsage(scopeId, threadId, projected);
          this.publishDelta();
        }
      }
      return;
    }

    if (kind === 'question.requested' && threadId) {
      const qId = payload.questionId;
      if (!qId) return;
      this._daemonPendingQuestions.set(qId, {
        token: qId,
        questionId: qId,
        sessionId,
        threadId,
        turnId,
        itemId: payload.itemId ?? null,
        questions: Array.isArray(payload.params?.questions) ? payload.params.questions : [],
        params: payload.params ?? {},
      });
      this.publish();
      return;
    }

    if (kind === 'question.resolved' || kind === 'serverRequest.resolved') {
      let changed = false;
      if (payload.questionId && this._daemonPendingQuestions.delete(payload.questionId)) changed = true;
      if (payload.approvalId && this.approvals.delete(payload.approvalId)) changed = true;
      if (changed) this.publish();
      return;
    }

    if (kind === 'session.created' || kind === 'session.updated' || kind === 'session.deleted' || kind === 'session.forked' || kind === 'session.workspaceMoved') {
      this.publishDelta();
    }
  }

  async createDaemonThread({ model, reasoningEffort, permission } = {}) {
    if (this.phase !== 'ready' || this.activeEngineMode !== 'daemon') {
      throw new Error('请先连接模型引擎。');
    }
    const provider = this.activeProviderView();
    if (!provider) throw new Error('请先配置并选择一个模型服务商。');
    const workspace = await this._ensureDaemonWorkspace();
    const effectiveModel = model || provider.defaultModel || this.store.selected?.settings?.model || 'gpt-5.4';
    const effectivePermission = permission || this.store.selected?.settings?.executionMode || 'project';
    const { session } = await this.daemon.invoke('session.create', {
      workspaceId: workspace.id,
      providerId: provider.id,
      engineKind: provider.engineKind,
      title: '新对话',
      model: effectiveModel,
      reasoningEffort: reasoningEffort ?? null,
      permissionMode: effectivePermission,
    }, { origin: 'local' });
    const threadId = session.id;
    this._daemonSessionToThread.set(session.id, threadId);
    this._threadToDaemonSession.set(threadId, session.id);
    this.activeThread = threadId;
    this.items.set(threadId, []);
    this.loadedContexts.set(threadId, 'daemon');
    this.clearIssue();
    this.publish();
    return this.state();
  }

  async sendDaemonTurn({ threadId, text = '', requestId, attachments = [], model, reasoningEffort, permission } = {}) {
    if (this.phase !== 'ready' || this.activeEngineMode !== 'daemon') {
      throw new Error('请先连接模型引擎。');
    }
    let targetThreadId = threadId || this.activeThread;
    if (!targetThreadId) {
      await this.createDaemonThread({ model, reasoningEffort, permission });
      targetThreadId = this.activeThread;
    }
    const sessionId = this._threadToDaemonSession.get(targetThreadId) ?? targetThreadId;
    let session = this.primaryDb.getSession(sessionId);
    if (!session) {
      await this.createDaemonThread({ model, reasoningEffort, permission });
      targetThreadId = this.activeThread;
      session = this.primaryDb.getSession(this._threadToDaemonSession.get(targetThreadId));
    }
    const actualSessionId = session.id;
    this._daemonSessionToThread.set(actualSessionId, targetThreadId);
    this._threadToDaemonSession.set(targetThreadId, actualSessionId);
    this.activeThread = targetThreadId;
    if (!this.items.has(targetThreadId)) this.items.set(targetThreadId, []);
    this.setRunningTurn(targetThreadId, 'starting');
    this.runningExecution.set(targetThreadId, { executionMode: permission ?? session.permissionMode ?? 'project' });
    const cleanRequestId = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : randomUUID();
    const res = await this.daemon.invoke('session.send', {
      sessionId: actualSessionId,
      text: String(text ?? ''),
      attachments: Array.isArray(attachments) ? attachments : [],
      clientRequestId: cleanRequestId,
      ...(model ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(permission ? { permissionMode: permission } : {}),
    }, { origin: 'local' });
    if (res?.turnId) {
      this.setRunningTurn(targetThreadId, res.turnId);
    }
    const provisional = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (session.title === '新对话' && provisional) {
      this.primaryDb.upsertSession({ id: actualSessionId, title: provisional }, this.secrets());
    }
    this.publish();
    return this.state();
  }

  async steerDaemonTurn({ threadId, text = '', requestId, attachments = [] } = {}) {
    const targetThreadId = threadId || this.activeThread;
    const sessionId = this._threadToDaemonSession.get(targetThreadId) ?? targetThreadId;
    await this.daemon.invoke('session.steer', {
      sessionId,
      text: String(text ?? ''),
      attachments: Array.isArray(attachments) ? attachments : [],
      clientRequestId: typeof requestId === 'string' && requestId.trim() ? requestId.trim() : randomUUID(),
    }, { origin: 'local' });
    this.publish();
    return this.state();
  }

  async interruptDaemonTurn({ threadId } = {}) {
    const targetThreadId = threadId || this.activeThread;
    if (!targetThreadId) return this.state();
    const sessionId = this._threadToDaemonSession.get(targetThreadId) ?? targetThreadId;
    const runningTurn = this.runningTurns.get(targetThreadId);
    if (runningTurn) {
      this.interruptingTurns.add(JSON.stringify([targetThreadId, runningTurn]));
    }
    await this.daemon.invoke('session.stop', { sessionId }, { origin: 'local' });
    this.publish();
    return this.state();
  }

  async approveDaemonRequest({ token, decision } = {}) {
    const entry = this.approvals.get(token);
    if (!entry?.daemonApprovalId) throw new Error('审批请求已失效或不存在。');
    const mapped = ['accept', 'acceptForSession', 'approved'].includes(decision) ? 'approved' : 'denied';
    await this.daemon.invoke('approval.resolve', {
      approvalId: entry.daemonApprovalId,
      decision: mapped,
    }, { origin: 'local' });
    this.approvals.delete(token);
    this.publish();
    return this.state();
  }

  async resumeDaemonThread(threadId) {
    const sessionId = this._threadToDaemonSession.get(threadId) ?? threadId;
    const res = await this.daemon.invoke('session.get', { sessionId }, { origin: 'local' });
    const mappedItems = (res.messages ?? []).map(msg => ({
      id: msg.originalId || msg.id,
      type: msg.kind || (msg.role === 'user' ? 'userMessage' : 'agentMessage'),
      role: msg.role || 'assistant',
      status: msg.status || 'completed',
      turnId: msg.turnId ?? null,
      text: msg.text ?? '',
      ...(msg.command !== undefined ? { command: msg.command } : {}),
      ...(msg.output !== undefined ? { output: msg.output } : {}),
      ...(msg.cwd !== undefined ? { cwd: msg.cwd } : {}),
      ...(msg.exitCode !== undefined ? { exitCode: msg.exitCode } : {}),
      ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
      ...(msg.changes !== undefined ? { changes: msg.changes } : {}),
      ...(msg.plan !== undefined ? { plan: msg.plan } : {}),
    }));
    this._daemonSessionToThread.set(sessionId, threadId);
    this._threadToDaemonSession.set(threadId, sessionId);
    this.activeThread = threadId;
    this.items.set(threadId, mappedItems);
    this.loadedContexts.set(threadId, 'daemon');
    this.publish();
    return this.state();
  }

  async answerDaemonQuestion(params = {}) {
    const questionId = params.token ?? params.questionId;
    if (!questionId || !this._daemonPendingQuestions.has(questionId)) {
      throw new Error('提问请求不存在或已失效。');
    }
    const res = await this.daemon.invoke('question.resolve', {
      questionId,
      answers: params.answers,
      result: params.result,
      reject: params.reject === true,
      reason: params.reason,
    }, { origin: 'local' });
    this._daemonPendingQuestions.delete(questionId);
    this.publish();
    return res;
  }

  buildPluginRuntimeView(options = {}) {
    const base = this.extensionService?.pluginRuntimeStatus?.(options) ?? {
      isolation: null,
      registered: [],
      running: [],
      faulted: [],
      faultedExtensions: [],
      active: 0,
    };
    const mergedFaulted = [];
    const seen = new Set();
    for (const item of [...(base.faulted ?? []), ...(base.faultedExtensions ?? [])]) {
      if (!item || typeof item !== 'object') continue;
      const key = `${item.kind ?? 'plugin'}::${item.id ?? item.pluginId ?? item.name ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mergedFaulted.push({ ...item });
    }
    return {
      ...base,
      faulted: mergedFaulted,
      faultedExtensions: (base.faultedExtensions ?? []).map(item => ({ ...item })),
    };
  }

  async _inspectAndRecordMcpFaults() {
    if (!this.mcp) return { healthy: [], faulted: [] };
    try {
      const inspection = await this.mcp.inspectExecutables({ secretLookup: this.mcpTokens });
      if (this.extensionService) {
        const preserved = (this.extensionService.faultedExtensions ?? []).filter(item => item.kind !== 'mcp');
        const mcpFaults = inspection.faulted.map(item => ({
          kind: 'mcp',
          id: item.id,
          name: item.name,
          reason: item.reason,
          code: item.code,
        }));
        this.extensionService.faultedExtensions = [...preserved, ...mcpFaults];
      }
      return inspection;
    } catch (error) {
      if (this.extensionService) {
        const preserved = (this.extensionService.faultedExtensions ?? []).filter(item => item.kind !== 'mcp');
        this.extensionService.faultedExtensions = [
          ...preserved,
          {
            kind: 'mcp',
            id: 'mcp-inspect',
            name: 'MCP 检查',
            reason: error instanceof Error ? error.message : String(error),
            code: 'ERR_MCP_INSPECT_FAILED',
          },
        ];
      }
      return { healthy: [], faulted: [] };
    }
  }

  async _resolveHealthyMcpServersForDaemon() {
    if (!this.mcp) return [];
    const { healthy } = await this._inspectAndRecordMcpFaults();
    return healthy.map(server => ({
      ...server,
      tokenEnv: server.auth === 'bearer' ? mcpTokenEnv(server.id) : null,
    }));
  }

  _resolveDeveloperInstructionsForDaemon(ctx = {}) {
    try {
      const workspacePath = ctx.workspacePath || this.store.selected?.settings?.workspacePath || path.join(this.store.root, 'workspace');
      const candidateProjectId = ctx.workspaceId ?? this.store.selected?.projectId ?? null;
      const projectId = typeof candidateProjectId === 'string' && Object.hasOwn(this.store.index.projects, candidateProjectId)
        ? candidateProjectId
        : null;
      const toolCapable = ctx.engineKind !== 'light-chat';
      return this.knowledgeService.taskContext(workspacePath, projectId, null, {
        toolCapable,
        ...(typeof ctx.userText === 'string' ? { query: ctx.userText } : {}),
      })?.instructions ?? '';
    } catch {
      return '';
    }
  }

  async _resolveHealthyExtraEnvForDaemon() {
    const extraEnv = {};
    if (!this.mcp) return extraEnv;
    const { healthy } = await this._inspectAndRecordMcpFaults();
    const healthyPluginIds = new Set();
    for (const server of healthy) {
      if (server.pluginId) healthyPluginIds.add(server.pluginId);
      if (server.auth === 'bearer' && this.mcpTokens.has(server.id)) {
        extraEnv[mcpTokenEnv(server.id)] = this.mcpTokens.get(server.id);
      }
    }
    const creds = this.extensionService?.extensionCredentials;
    if (creds && healthyPluginIds.size > 0) {
      const owner = this.store.selected?.id ?? 'shared';
      const forbiddenKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'HOME', 'USERPROFILE', 'TEMP', 'TMP']);
      for (const pluginId of healthyPluginIds) {
        const scoped = creds.entriesForScope(`plugin:${owner}:${pluginId}`);
        for (const [k, v] of Object.entries(scoped)) {
          if (!forbiddenKeys.has(k.toUpperCase()) && typeof v === 'string' && v) {
            extraEnv[k] = v;
          }
        }
      }
    }
    return extraEnv;
  }

  _componentsOptions(params = {}) {
    const componentsDir = params?.componentsDir ?? this.componentsDirOverride ?? resolveComponentsDir({ dataRoot: this.store.root });
    const checksumsFile = params?.checksumsFile !== undefined
      ? params.checksumsFile
      : (this.componentChecksumsFileOverride !== undefined
        ? this.componentChecksumsFileOverride
        : resolveDefaultChecksumsFile(CLIENT_ROOT));
    return {
      componentsDir,
      dataRoot: this.store.root,
      clientRoot: params?.clientRoot ?? CLIENT_ROOT,
      checksumsFile,
    };
  }

  _syncInstalledEngineBinary(executablePath) {
    if (typeof executablePath !== 'string' || !executablePath) return;
    this.enginePath = executablePath;
    this.engineAvailable = true;
    if (this.daemon?.enginePool) {
      this.daemon.enginePool.engineBinary = executablePath;
    }
  }

  _buildComponentsStateView() {
    const opts = this._componentsOptions();
    if (!this._componentsSnapshot) {
      return {
        componentsDir: opts.componentsDir,
        defaultChecksumsFile: opts.checksumsFile ?? null,
        items: {},
        components: {},
        activeDownloads: structuredClone(this.componentDownloads),
        checkedAt: null,
      };
    }
    const items = structuredClone(this._componentsSnapshot.items ?? {});
    for (const kind of Object.keys(items)) {
      items[kind].download = this.componentDownloads[kind] ? structuredClone(this.componentDownloads[kind]) : null;
    }
    return {
      ...structuredClone(this._componentsSnapshot),
      items,
      components: structuredClone(items),
      activeDownloads: structuredClone(this.componentDownloads),
    };
  }

  async componentsStatus(params = {}) {
    const opts = this._componentsOptions(params);
    const [engineStatus, browserStatus] = await Promise.all([
      getComponentStatus(COMPONENT_ENGINE, opts),
      getComponentStatus(COMPONENT_BROWSER, opts),
    ]);
    if (engineStatus.status === 'installed' && engineStatus.executablePath && !this.engineAvailable) {
      this._syncInstalledEngineBinary(engineStatus.executablePath);
    }
    const snapshot = {
      componentsDir: opts.componentsDir,
      defaultChecksumsFile: opts.checksumsFile ?? null,
      items: {
        [COMPONENT_ENGINE]: {
          ...engineStatus,
          displayName: COMPONENT_CATALOG[COMPONENT_ENGINE].displayName,
          approxSizeBytes: COMPONENT_CATALOG[COMPONENT_ENGINE].approxSizeBytes,
          download: this.componentDownloads[COMPONENT_ENGINE] ? structuredClone(this.componentDownloads[COMPONENT_ENGINE]) : null,
        },
        [COMPONENT_BROWSER]: {
          ...browserStatus,
          displayName: COMPONENT_CATALOG[COMPONENT_BROWSER].displayName,
          approxSizeBytes: COMPONENT_CATALOG[COMPONENT_BROWSER].approxSizeBytes,
          download: this.componentDownloads[COMPONENT_BROWSER] ? structuredClone(this.componentDownloads[COMPONENT_BROWSER]) : null,
        },
      },
      activeDownloads: structuredClone(this.componentDownloads),
      checkedAt: new Date().toISOString(),
    };
    snapshot.components = structuredClone(snapshot.items);
    this._componentsSnapshot = snapshot;
    return structuredClone(snapshot);
  }

  async componentInstall(params = {}) {
    const kind = typeof params?.kind === 'string' ? params.kind.trim() : '';
    if (!Object.hasOwn(COMPONENT_CATALOG, kind)) {
      throw new Error(`未知的可选组件类型：${kind || '(空)'}`);
    }
    if (this._componentControllers.has(kind)) {
      throw Object.assign(new Error(`组件「${kind}」正在下载或安装中，请等待完成或先取消。`), { code: 'COMPONENT_INSTALL_BUSY' });
    }
    const controller = new AbortController();
    this._componentControllers.set(kind, controller);
    const opts = this._componentsOptions(params);
    this.componentDownloads[kind] = {
      kind,
      phase: 'starting',
      receivedBytes: 0,
      totalBytes: COMPONENT_CATALOG[kind].approxSizeBytes ?? null,
      percent: 0,
      error: null,
      errorCode: null,
      updatedAt: Date.now(),
    };
    this.publish();

    let lastEmitAt = 0;
    let lastPhase = 'starting';
    const onProgress = progress => {
      const now = Date.now();
      const packet = {
        kind,
        phase: progress.phase ?? 'downloading',
        receivedBytes: progress.receivedBytes ?? 0,
        totalBytes: progress.totalBytes ?? null,
        percent: progress.percent ?? null,
        ...(progress.path ? { path: progress.path } : {}),
        error: null,
        errorCode: null,
        updatedAt: now,
      };
      this.componentDownloads[kind] = packet;
      const phaseChanged = packet.phase !== lastPhase;
      const terminal = packet.phase === 'installed';
      if (phaseChanged || terminal || (now - lastEmitAt) >= COMPONENT_PROGRESS_THROTTLE_MS) {
        lastEmitAt = now;
        lastPhase = packet.phase;
        this.emitDelta({
          kind: 'component.progress',
          profileId: this.store.selected?.id ?? null,
          threadId: null,
          turnId: null,
          itemId: kind,
          field: null,
          delta: null,
          progress: structuredClone(packet),
        });
      }
    };

    try {
      const result = await installComponent(kind, {
        componentsDir: opts.componentsDir,
        dataRoot: opts.dataRoot,
        clientRoot: opts.clientRoot,
        checksumsFile: opts.checksumsFile,
        ...(params.checksumManifest ? { checksumManifest: params.checksumManifest } : {}),
        ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
        ...(params.expectedExecutableSha256 !== undefined ? { expectedExecutableSha256: params.expectedExecutableSha256 } : {}),
        ...(params.url ? { url: params.url } : {}),
        ...(params.packageKind ? { packageKind: params.packageKind } : {}),
        ...(params.fileName ? { fileName: params.fileName } : {}),
        ...(params.requiredFiles ? { requiredFiles: params.requiredFiles } : {}),
        ...(params.ignoreDefaultChecksums !== undefined ? { ignoreDefaultChecksums: Boolean(params.ignoreDefaultChecksums) } : {}),
        ...(this.componentFetcher ? { fetcher: this.componentFetcher } : {}),
        signal: controller.signal,
        onProgress,
      });

      this.componentDownloads[kind] = {
        kind,
        phase: 'installed',
        receivedBytes: result.sizeBytes ?? 0,
        totalBytes: result.sizeBytes ?? 0,
        percent: 100,
        path: result.path,
        executablePath: result.executablePath,
        error: null,
        errorCode: null,
        updatedAt: Date.now(),
      };
      if (kind === COMPONENT_ENGINE && result.executablePath) {
        this._syncInstalledEngineBinary(result.executablePath);
      }
      const components = await this.componentsStatus();
      this.publish();
      return { ok: true, result, components, state: this.state() };
    } catch (error) {
      const cancelled = controller.signal.aborted || /已取消/.test(String(error?.message ?? ''));
      const entry = cancelled
        ? {
            kind,
            phase: 'cancelled',
            receivedBytes: this.componentDownloads[kind]?.receivedBytes ?? 0,
            totalBytes: this.componentDownloads[kind]?.totalBytes ?? null,
            percent: null,
            error: '组件下载已取消。',
            errorCode: 'COMPONENT_CANCELLED',
            updatedAt: Date.now(),
          }
        : {
            kind,
            phase: 'error',
            receivedBytes: this.componentDownloads[kind]?.receivedBytes ?? 0,
            totalBytes: this.componentDownloads[kind]?.totalBytes ?? null,
            percent: null,
            error: redact(error?.message ?? '组件安装失败。', this.secrets()),
            errorCode: error?.code ?? null,
            updatedAt: Date.now(),
          };
      this.componentDownloads[kind] = entry;
      this.emitDelta({
        kind: 'component.progress',
        profileId: this.store.selected?.id ?? null,
        threadId: null,
        turnId: null,
        itemId: kind,
        field: null,
        delta: null,
        progress: structuredClone(entry),
      });
      this.publish();
      throw error;
    } finally {
      if (this._componentControllers.get(kind) === controller) {
        this._componentControllers.delete(kind);
      }
    }
  }

  componentCancel(params = {}) {
    const kind = typeof params?.kind === 'string' && params.kind.trim() ? params.kind.trim() : null;
    if (kind) {
      const controller = this._componentControllers.get(kind);
      if (controller) controller.abort();
      if (this.componentDownloads[kind] && !['installed', 'error'].includes(this.componentDownloads[kind].phase)) {
        this.componentDownloads[kind] = {
          ...this.componentDownloads[kind],
          phase: 'cancelled',
          error: '组件下载已取消。',
          errorCode: 'COMPONENT_CANCELLED',
          updatedAt: Date.now(),
        };
      }
      this.publish();
      return { ok: true, kind, cancelled: Boolean(controller) };
    }
    let count = 0;
    for (const [k, controller] of this._componentControllers.entries()) {
      controller.abort();
      count++;
      if (this.componentDownloads[k]) {
        this.componentDownloads[k] = {
          ...this.componentDownloads[k],
          phase: 'cancelled',
          error: '组件下载已取消。',
          errorCode: 'COMPONENT_CANCELLED',
          updatedAt: Date.now(),
        };
      }
    }
    this.publish();
    return { ok: true, cancelled: count > 0, count };
  }

  async componentVerify(params = {}) {
    if (params?.filePath && params?.expectedSha256) {
      return verifyComponentIntegrity(params.filePath, params.expectedSha256);
    }
    const kind = typeof params?.kind === 'string' ? params.kind.trim() : COMPONENT_ENGINE;
    const opts = this._componentsOptions(params);
    const status = await getComponentStatus(kind, opts);
    const targetSha = params?.expectedSha256 ?? status.sha256 ?? null;
    if (status.status === 'installed' && status.executablePath && targetSha) {
      const check = await verifyComponentIntegrity(status.executablePath, targetSha);
      return {
        kind,
        ok: check.ok,
        status: check.ok ? 'installed' : 'corrupted',
        ...check,
        component: status,
      };
    }
    return {
      kind,
      ok: status.status === 'installed',
      status: status.status,
      sha256: status.sha256 ?? null,
      expectedSha256: targetSha,
      sizeBytes: status.sizeBytes ?? 0,
      reason: status.reason ?? (status.status === 'missing' ? 'missing' : null),
      component: status,
    };
  }

  resolveLocalBridgeUpstream(profileId = null) {
    if (profileId) {
      const record = Object.hasOwn(this.store.index.profiles, profileId) ? this.store.index.profiles[profileId] : null;
      if (record?.settings?.baseUrl) {
        const baseUrl = record.settings.baseUrl;
        const isLocal = this._isLocalUrl(baseUrl);
        const apiKey = (this.apiKey && this.keyEndpoint === baseUrl && this.keyProfile === record.id)
          ? this.apiKey
          : this.credentials.get(baseUrl);
        if (!apiKey && !isLocal) return null;
        return {
          baseUrl,
          apiKey: apiKey || '',
          defaultModel: record.settings.model,
          model: record.settings.model,
          wireApi: 'responses',
          providerKind: 'codex-relay',
          isLocal,
          providerId: null,
        };
      }
      if (this.primaryDb?.db && !this.primaryDb.closed) {
        const prov = this.primaryDb.getProvider(profileId);
        if (prov && this.resolveProviderEngineKind(prov) !== 'acp' && prov.baseUrl) {
          const isLocal = this._isLocalUrl(prov.baseUrl);
          const apiKey = this.daemon?.resolveProviderApiKey(prov) || '';
          if (!apiKey && !isLocal) return null;
          return {
            baseUrl: prov.baseUrl,
            apiKey,
            defaultModel: prov.defaultModel ?? null,
            model: prov.defaultModel ?? null,
            wireApi: prov.wireApi ?? 'responses',
            providerKind: prov.kind ?? 'codex-relay',
            isLocal,
            providerId: prov.id,
          };
        }
      }
      return null;
    }

    const activeProv = this.activeProvider();
    if (activeProv && this.resolveProviderEngineKind(activeProv) !== 'acp' && activeProv.baseUrl) {
      const isLocal = this._isLocalUrl(activeProv.baseUrl);
      const apiKey = this.daemon?.resolveProviderApiKey(activeProv) || '';
      if (apiKey || isLocal) {
        const model = activeProv.defaultModel ?? this.store.selected?.settings?.model ?? null;
        return {
          baseUrl: activeProv.baseUrl,
          apiKey,
          defaultModel: model,
          model,
          wireApi: activeProv.wireApi ?? 'responses',
          providerKind: activeProv.kind ?? 'codex-relay',
          isLocal,
          providerId: activeProv.id,
        };
      }
    }

    const record = this.store.selected;
    if (!record?.settings?.baseUrl) return null;
    const baseUrl = record.settings.baseUrl;
    const isLocal = this._isLocalUrl(baseUrl);
    const apiKey = (this.apiKey && this.keyEndpoint === baseUrl)
      ? this.apiKey
      : this.credentials.get(baseUrl);
    if (!apiKey && !isLocal) return null;
    return {
      baseUrl,
      apiKey: apiKey || '',
      defaultModel: record.settings.model,
      model: record.settings.model,
      wireApi: 'responses',
      providerKind: 'codex-relay',
      isLocal,
      providerId: null,
    };
  }

  assertNoSavedKey(input) {
    if (this.secrets().some(secret => secret && JSON.stringify(input).includes(secret))) throw new Error('保存内容不能包含当前连接的密钥。');
  }

  requireRelaySelection() {
    if (!this.relaySelection) throw new Error('当前客户端尚未开启会话中转选择。');
    return this.relaySelection;
  }

  engineExtraEnv(healthyServers = null) {
    const extraEnv = {};
    const list = Array.isArray(healthyServers) ? healthyServers : (this.mcp?.index?.servers ?? []);
    for (const server of list) {
      if (!server.enabled || server.auth !== 'bearer') continue;
      if (!this.mcpTokens.has(server.id)) continue;
      extraEnv[mcpTokenEnv(server.id)] = this.mcpTokens.get(server.id);
    }
    return extraEnv;
  }

  async _connectDaemon() {
    if (this.phase === 'ready' && this.activeEngineMode === 'daemon') return this.state();
    const provider = this.activeProviderView();
    if (!provider) throw new Error('请先配置并选择一个模型服务商。');
    const engineKind = provider.engineKind;
    if (engineKind === 'light-chat') {
      validateProviderEndpoint(provider.baseUrl);
      if (!provider.isLocal && !provider.hasKey) {
        throw new Error('请为当前模型服务商填写 API 密钥并保存。');
      }
    } else if (engineKind === 'acp') {
      if (!provider.acpCommand) {
        throw new Error('请为当前 ACP 引擎配置可执行命令后再连接。');
      }
    } else if (engineKind === 'codex') {
      validateProviderEndpoint(provider.baseUrl);
      if (!provider.isLocal && !provider.hasKey) {
        throw new Error('请为当前 Codex 服务商填写 API 密钥并保存。');
      }
      if (!this.daemonAdapterFactory && !this.engineAvailable) {
        throw new Error('本地 Codex 引擎尚未安装，请先在设置中下载 Codex 引擎，或切换轻聊天 / ACP 引擎。');
      }
    }
    await this.loadExtensions();
    await this._inspectAndRecordMcpFaults();
    this.activeEngineMode = 'daemon';
    this.phase = 'ready';
    this.clearIssue();
    this.publish();
    return this.state();
  }

  async connect() {
    if (this.closed) throw staleConnection();
    if (this.phase === 'connecting') throw new Error('引擎正在连接，请等待或先断开。');
    if (this.useDaemonExecution()) {
      return this._connectDaemon();
    }
    if (this.phase === 'ready' && this.rpc && !this.rpc.closed) return this.state();
    const record = this.store.selected;
    if (!record) throw new Error('请先保存中转连接。');
    const isLocalRecord = this._isLocalUrl(record.settings.baseUrl);
    if (!isLocalRecord && (!this.apiKey || this.keyProfile !== record.id)) throw new Error('请为当前中转填写密钥并保存。');
    const epoch = this.connectionEpoch;
    this.phase = 'connecting'; this.clearIssue(); this.publish();
    let startupDiagnostic = '';
    let rpc;
    try {
      const profileRoot = await this.store.assertProfile(record);
      this.assertConnection(epoch, record);
      if (!isDirectoryPath(record.settings.workspacePath)) {
        throw new Error(`连接的工作目录不存在或不可访问：${record.settings.workspacePath}。请在连接设置中选择可用目录。`);
      }
      await this.loadExtensions();
      this.assertConnection(epoch, record);
      this.requireExtensions();
      await this.extensions.prepareEngineSkills();
      this.assertConnection(epoch, record);
      await this.mcp.init();
      this.assertConnection(epoch, record);
      const { healthy: healthyMcps } = await this._inspectAndRecordMcpFaults();
      this.assertConnection(epoch, record);
      const extraEnv = this.engineExtraEnv(healthyMcps);
      const driver = new CodexAppServerDriver({ binary: this.enginePath, verify: this.engineVerifier, transportFactory: this.transportFactory });
      await driver.connect({
        profileRoot, settings: record.settings, apiKey: this.apiKey, extraEnv, secrets: this.secrets(),
        beforeSpawn: () => this.assertConnection(epoch, record),
        onTransport: () => {
          this.assertConnection(epoch, record);
          this.engineAvailable = true;
          rpc = driver;
          this.rpc = rpc;
          this.loadedContexts.clear();
          rpc.on('notification', msg => this.notification(record, msg, rpc, epoch));
          rpc.on('serverRequest', msg => this.serverRequest(record, msg, rpc, epoch));
          rpc.on('diagnostic', message => {
            if (this.isConnection(epoch, record, rpc) && this.phase === 'connecting') startupDiagnostic = (startupDiagnostic + message).slice(-4000);
          });
          rpc.on('closed', message => {
            if (!this.isConnection(epoch, record, rpc)) return;
            if (this.turnCoordinator.markUnfinishedSubmissions(record)) {
              void this.persistSubmissions().catch(error => { if (this.isConnection(epoch, record, rpc)) this.error(error); });
            }
            for (const compaction of this.threadCompactions.values()) {
              if (compaction.status === 'running') Object.assign(compaction, { status: 'uncertain', error: message });
            }
            this.phase = 'disconnected'; this.activeEngineMode = null; this.runningTurns.clear(); this.runningExecution.clear(); this.approvals.clear();
            void this.conversationEngines?.close();
            this.setIssue(new Error(message), { source: 'engine' }); this.publish();
            void this.intentLedger.recover().then(() => { if (!this.closed) this.publish(); })
              .catch(error => { if (!this.closed) this.error(error); });
          });
        },
      });
      this.assertConnection(epoch, record, rpc);
      this.engineWorkspace = record.settings.workspacePath;
      if (record.chatPaused === true) await this.turnCoordinator.setChatPaused(false);
      this.assertConnection(epoch, record, rpc);
      this.activeEngineMode = 'legacy-codex';
      this.phase = 'ready'; this.publish();
      if (this.activeThread && !this.runningTurns.has(this.activeThread)) {
        const reconcileThreadId = this.activeThread;
        void this.turnCoordinator.reconcileInterruptedThread(record, reconcileThreadId, { source: 'connect', expectedEpoch: epoch })
          .then(notice => {
            if (notice && this.isConnection(epoch, record, rpc) && !this.runningTurns.has(reconcileThreadId)) {
              this.publish();
            }
          })
          .catch(() => {});
      }
      await this.extensionService.refreshExtensions();
      this.assertConnection(epoch, record, rpc);
      return this.state();
    } catch (error) {
      const detail = startupDiagnostic.replace(/\x1b\[[0-9;]*m/g, '').trim();
      const failure = new Error(error.message + (detail ? `\n引擎启动诊断：${redact(detail, this.secrets())}` : ''));
      if (this.isConnection(epoch, record) && (!rpc || this.rpc === rpc)) {
        const stopping = this.disconnect(), retiredEpoch = this.connectionEpoch;
        await stopping;
        if (this.isConnection(retiredEpoch, record) && !this.rpc) this.error(failure);
      }
      throw failure;
    }
  }

  requireConnection() {
    if (this.closed || !this.rpc || this.rpc.closed || this.phase !== 'ready') throw new Error('请先连接专用引擎。');
    return { rpc: this.rpc, record: this.store.selected };
  }

  requireThreadConnection(threadId) {
    const { rpc, record } = this.requireConnection();
    return { rpc: this.conversationEngines?.get(threadId)?.rpc ?? rpc, record };
  }

  isConnection(epoch, record, rpc = null) {
    return !this.closed && epoch === this.connectionEpoch && record === this.store.selected
      && (!rpc || this.rpc === rpc || Boolean(this.conversationEngines?.owns(rpc)));
  }

  assertConnection(epoch, record, rpc = null) { if (!this.isConnection(epoch, record, rpc)) throw staleConnection(); }

  persistSubmissions() {
    const saved = this.submissionSaves.then(() => this.store.save());
    this.submissionSaves = saved.catch(() => {});
    return saved;
  }

  async disconnect() {
    const rpc = this.rpc;
    const wasDaemonMode = this.activeEngineMode === 'daemon';
    const activeDaemonSessions = wasDaemonMode
      ? [...this.runningTurns.keys()].map(tid => this._threadToDaemonSession.get(tid) ?? tid)
      : [];
    this.clearDeltaPublish();
    this.connectionEpoch++;
    this.rpc = null; this.tracedSubmission = null; this.activeEngineMode = null;
    this.engineReasoning.clear(); this.loadedContexts.clear();
    const approvals = [...this.approvals.values()];
    const pending = this.pendingSubmission;
    const unsettled = this.store.selected && this.turnCoordinator.markUnfinishedSubmissions(this.store.selected);
    const wasPending = pending && (pending.rpc === rpc || this.conversationEngines?.owns(pending.rpc));
    if (wasPending) { pending.submission.status = 'uncertain'; pending.submission.reviewRequired = true; }
    for (const compaction of this.threadCompactions.values()) { if (compaction.status === 'running') compaction.status = 'uncertain'; }
    if (this.catalog.status === 'loading') this.catalog = emptyCatalog();
    this.approvals.clear(); this._daemonPendingQuestions.clear(); this.sessionApprovals.clear(); this.interruptingTurns.clear(); this.pendingCancels.clear(); this.runningTurns.clear(); this.runningExecution.clear(); this.phase = 'disconnected'; this.publish();
    const daemonStops = (this.daemon && !this.daemon.closed && activeDaemonSessions.length)
      ? Promise.all(activeDaemonSessions.map(sessionId => this.daemon.invoke('session.stop', { sessionId }, { origin: 'local' }).catch(() => {})))
      : Promise.resolve();
    const saved = Promise.all([
      unsettled || wasPending ? this.persistSubmissions() : Promise.resolve(),
      this.intentLedger.recover().then(() => { if (!this.closed) this.publish(); }),
      daemonStops,
    ]);
    if (rpc) {
      for (const approval of approvals) {
        if (!approval.rpc) continue;
        try { approval.rpc.respondApproval(approval.serverId, approval.method === 'mcpServer/elicitation/request' ? { action: 'decline', content: null, _meta: null } : { decision: 'decline' }); } catch {}
      }
      await Promise.all([rpc.disconnect(), this.conversationEngines?.close(), saved]);
    } else await saved;
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const controller of this._componentControllers.values()) {
      try { controller.abort(); } catch {}
    }
    this._componentControllers.clear();
    this.automations?.stop();
    this.clearDeltaPublish();
    clearInterval(this.projectPathTimer); this.projectPathTimer = undefined;
    this.autoMemory?.close();
    this.autoTitle?.close();
    this.apiKey = ''; this.keyProfile = null; this.keyEndpoint = null; this.mcpTokens.clear(); this.credentials.clearMemory(); this.modelService.clearRelayLookups();
    const disconnected = this.disconnect();
    this.closePromise = (async () => {
      this.directoryGrants?.close();
      await this.extensionService?.close?.();
      await this.localBridge?.close();
      await this.remoteNode?.close();
      await disconnected;
      await this.automations?.close();
      await this.draftQueue; await this.submissionSaves; await this.store.saving;
      await this.intentLedger.queue;
      await this.projectSnapshots.cacheWrite;
      await this.localConversations.close(); await this.workspace.close(); await this.history.close();
      await this._prunePristineExtensionsDir().catch(() => {});
      await this.credentials.queue;
      if (this.daemon && !this.daemon.closed) {
        await this.daemon.stop().catch(() => {});
      } else {
        this.primaryDb?.close();
      }
      this.credentials.clearMemory();
    })();
    return this.closePromise;
  }

  async _prunePristineExtensionsDir() {
    const extRoot = this.extensionService?.extensionsRoot;
    if (!extRoot) return;
    const extState = this.extensions?.state ? this.extensions.view() : null;
    const mcpServers = this.mcp?.index?.servers ?? [];
    if ((extState?.revision ?? 0) > 0 || (extState?.packages?.length ?? 0) > 0 || mcpServers.length > 0) return;
    const topEntries = await fs.readdir(extRoot).catch(() => null);
    if (!topEntries) return;
    if (topEntries.length === 0) {
      await fs.rmdir(extRoot).catch(() => {});
      return;
    }
    if (topEntries.length !== 1 || topEntries[0] !== 'skill-packages') return;
    const spDir = path.join(extRoot, 'skill-packages');
    const spEntries = (await fs.readdir(spDir).catch(() => null))?.sort();
    if (!spEntries) return;
    const allowedPristine = new Set(['index.json', 'snapshots', 'store.json']);
    if (spEntries.some(name => !allowedPristine.has(name))) return;
    const snapEntries = await fs.readdir(path.join(spDir, 'snapshots')).catch(() => []);
    if (snapEntries.length > 0) return;
    const indexRaw = await fs.readFile(path.join(spDir, 'index.json'), 'utf8').catch(() => null);
    if (indexRaw) {
      try {
        const parsed = JSON.parse(indexRaw);
        if ((parsed?.revision ?? 0) !== 0 || (parsed?.packages?.length ?? 0) !== 0) return;
      } catch {
        return;
      }
    }
    await fs.rm(extRoot, { recursive: true, force: true });
  }

  // Thin compatibility delegates (memoized to support Object.create(AgentHost.prototype) unit tests).
  loadExtensions() { return (this.extensionService ??= new ExtensionService(this, { extensionsRoot: this.store?.root ? path.join(this.store.root, 'extensions') : null })).loadExtensions(); }
  requireExtensions(options) { return (this.extensionService ??= new ExtensionService(this)).requireExtensions(options); }
  readProjectPathValidity() { return (this.projectService ??= new ProjectService(this)).readProjectPathValidity(); }
  threadProjectContext(record, threadId = null) { return (this.projectService ??= new ProjectService(this)).threadProjectContext(record, threadId); }
  gitWorkspace(workspacePath, args) { return (this.projectService ??= new ProjectService(this)).gitWorkspace(workspacePath, args); }
  effectiveModel(record, threadId = null) { return (this.modelService ??= new ModelService(this)).effectiveModel(record, threadId); }
  effectiveSettings(record, threadId = null) { return (this.modelService ??= new ModelService(this)).effectiveSettings(record, threadId); }
  threadOptions(record, threadId = null) { return (this.modelService ??= new ModelService(this)).threadOptions(record, threadId); }
  saveMemory(params) { return (this.knowledgeService ??= new KnowledgeService(this)).saveMemory(params); }
  callExtractionModel(prompt) { return (this.knowledgeService ??= new KnowledgeService(this)).callExtractionModel(prompt); }
  enqueueAutoMemory(record, threadId, turnId) { return (this.knowledgeService ??= new KnowledgeService(this)).enqueueAutoMemory(record, threadId, turnId); }
  hydrate(thread, before = null) { return (this.turnCoordinator ??= new TurnCoordinator(this)).hydrate(thread, before); }
  resumeThread(params) { return (this.turnCoordinator ??= new TurnCoordinator(this)).resumeThread(params); }
  projectItem(item, options) { return (this.turnCoordinator ??= new TurnCoordinator(this)).projectItem(item, options); }
  upsert(threadId, item) { return (this.turnCoordinator ??= new TurnCoordinator(this)).upsert(threadId, item); }
  notification(record, msg, rpc = this.rpc, epoch = this.connectionEpoch) { return (this.turnCoordinator ??= new TurnCoordinator(this)).notification(record, msg, rpc, epoch); }
  serverRequest(record, message, rpc = this.rpc, epoch = this.connectionEpoch) { return (this.turnCoordinator ??= new TurnCoordinator(this)).serverRequest(record, message, rpc, epoch); }
}
