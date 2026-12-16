import { createHash } from 'node:crypto';
import { validateConversationDefaults } from '../profile-store.mjs';
import { PROVIDER } from '../policy.mjs';
import { executionPolicy, redact, validateKey, validateProviderEndpoint } from '../v3/provider-policy.mjs';
import { emptyRelayCatalog, fetchRelayModels, MODEL_ID } from '../relay-models.mjs';
import { emptyCatalog, staleConnection } from './engine-verifier.mjs';
import { relayCardInstructions } from '../relay-compact.mjs';
import { selectedChoice } from './relay-selection.mjs';

export class ModelService {
  constructor(host) {
    this.host = host;
  }

  relayScope(baseUrl, key) {
    return createHash('sha256').update(JSON.stringify([baseUrl, key])).digest('hex');
  }

  currentRelayScope(record = this.host.store.selected) {
    const host = this.host;
    return record && host.apiKey && host.keyProfile === record.id && host.keyEndpoint === record.settings.baseUrl
      ? this.relayScope(record.settings.baseUrl, host.apiKey) : null;
  }

  relayCatalog(record = this.host.store.selected) {
    const scope = this.currentRelayScope(record);
    return structuredClone(this.host.relayLookups.get(scope)?.result ?? emptyRelayCatalog(record?.settings.baseUrl));
  }

  clearRelayLookups() {
    for (const lookup of this.host.relayLookups.values()) lookup.controller?.abort();
    this.host.relayLookups.clear();
  }

  async relayModels({ baseUrl, apiKey, profileId, providerId, wireApi, providerKind, kind, ...other } = {}) {
    const host = this.host;
    if (Object.keys(other).length || (apiKey !== undefined && typeof apiKey !== 'string')
      || (wireApi !== undefined && typeof wireApi !== 'string')
      || (providerKind !== undefined && typeof providerKind !== 'string')
      || (kind !== undefined && typeof kind !== 'string')) {
      throw new Error('模型列表请求参数无效。');
    }
    const parsedEndpoint = validateProviderEndpoint(baseUrl);
    const endpoint = parsedEndpoint.baseUrl;
    const effectiveKind = providerKind ?? kind ?? '';
    const record = host.store.selected;
    const useSavedKey = !apiKey;
    let key = '';
    if (useSavedKey) {
      if (providerId && host.primaryDb?.db && !host.primaryDb.closed) {
        const provider = host.primaryDb.getProvider(providerId);
        if (!provider || provider.baseUrl !== endpoint) {
          throw new Error('请填写这个服务商地址对应的密钥。');
        }
        key = host.daemon?.resolveProviderApiKey?.(provider) || '';
        if (!key && !parsedEndpoint.isLocal) {
          throw new Error('请填写这个中转地址对应的密钥。');
        }
      } else if (parsedEndpoint.isLocal) {
        // Local loopback endpoints (e.g. Ollama / LM Studio / vLLM) allow keyless model probing.
        key = (record && profileId === record.id && endpoint === record.settings.baseUrl && this.currentRelayScope(record))
          ? host.apiKey
          : (host.credentials?.get?.(endpoint) || '');
      } else {
        if (!record || profileId !== record.id || endpoint !== record.settings.baseUrl || !this.currentRelayScope(record)) {
          throw new Error('请填写这个中转地址对应的密钥。');
        }
        key = host.apiKey;
      }
    } else {
      key = validateKey(apiKey);
    }
    const scope = this.relayScope(endpoint, key);
    const existing = host.relayLookups.get(scope);
    let promise = existing?.promise;
    if (!promise) {
      const controller = new AbortController();
      const lookup = { result: { ...emptyRelayCatalog(endpoint), status: 'loading' }, controller };
      host.relayLookups.delete(scope);
      host.relayLookups.set(scope, lookup);
      while (host.relayLookups.size > 6) {
        const retired = [...host.relayLookups.keys()].find(id => id !== scope && id !== this.currentRelayScope());
        host.relayLookups.get(retired)?.controller?.abort();
        host.relayLookups.delete(retired);
      }
      promise = fetchRelayModels({
        baseUrl: endpoint,
        apiKey: key,
        wireApi: wireApi ?? '',
        kind: effectiveKind,
        secrets: host.secrets(),
        signal: controller.signal,
        fetchImpl: host.daemon?.fetchImpl ?? null,
      }).then(result => {
        if (host.relayLookups.get(scope) === lookup) {
          host.relayLookups.set(scope, { result });
          if (!host.closed && this.currentRelayScope() === scope) host.publish();
        }
        return result;
      });
      lookup.promise = promise;
      if (this.currentRelayScope() === scope) host.publish();
    }
    const result = await promise;
    if (host.closed || (useSavedKey && !parsedEndpoint.isLocal && !providerId && (host.store.selected !== record || this.currentRelayScope() !== scope))) {
      throw new Error('连接已改变，请为当前中转重新获取模型列表。');
    }
    return structuredClone(result);
  }

  relayModel(record, model) {
    const catalog = this.host.relayLookups.get(this.currentRelayScope(record))?.result;
    return catalog?.status === 'ready' ? catalog.models.find(entry => entry.id === model) : undefined;
  }

  supportedEfforts(record, model) {
    return this.relayModel(record, model)?.supportedReasoningEfforts.map(entry => entry.reasoningEffort) ?? [];
  }

  effectiveModel(record, threadId = null) {
    const entry = threadId ? record.threads.find(thread => thread.id === threadId) : null;
    const override = entry?.model;
    if (entry?.backgroundPermission) return override ?? record.settings.model;
    const index = this.host.store.index;
    return selectedChoice(index, entry)?.model ?? index.conversationDefaults?.model
      ?? (typeof override === 'string' && override ? override : record.settings.model);
  }

  effectiveSettings(record, threadId = null) {
    const entry = threadId ? record.threads.find(thread => thread.id === threadId) : null;
    const { workspacePath } = this.host.threadProjectContext(record, threadId);
    return {
      ...record.settings,
      workspacePath,
      executionMode: entry?.analysisOnly ? 'read-only' : entry?.backgroundPermission ?? this.host.store.index.conversationDefaults?.permission ?? entry?.permission ?? record.settings.executionMode ?? 'project',
    };
  }

  threadOptions(record, threadId = null) {
    const host = this.host;
    const entry = threadId ? record.threads.find(thread => thread.id === threadId) ?? null : null;
    const policy = executionPolicy(host.effectiveSettings(record, threadId));
    const { workspacePath, projectId } = host.threadProjectContext(record, threadId);
    return {
      model: host.effectiveModel(record, threadId),
      modelProvider: PROVIDER,
      cwd: workspacePath,
      approvalPolicy: policy.approval,
      sandbox: policy.sandbox,
      developerInstructions: (host.knowledgeService.taskContext(workspacePath, projectId, entry).instructions ?? '') + relayCardInstructions(entry?.relayCard),
    };
  }

  async modelPreferences({ profileId, threadId, model, scope, ...changes }) {
    const host = this.host;
    const record = host.store.selected;
    if (!record || profileId !== record.id) throw new Error('请先选择要修改的连接。');
    if (scope === 'conversation') {
      const entry = host.store.thread(record, threadId);
      const effort = changes.reasoningEffort;
      const target = host.relaySelection?.target(record, entry, model);
      const efforts = target ? target.info?.supportedReasoningEfforts?.map(item => item.reasoningEffort) ?? []
        : this.supportedEfforts(record, model);
      if (Object.keys(changes).length !== 1 || model !== host.effectiveModel(record, threadId)
        || (effort !== null && !efforts.includes(effort))) {
        throw new Error('模型或推理档位已变更，请重新选择。');
      }
      const previous = entry.reasoning;
      entry.reasoning = { model, effort, ...(target && { relayId: target.choice.relayId }) };
      try { await host.store.save(); }
      catch (error) { if (previous) entry.reasoning = previous; else delete entry.reasoning; throw error; }
      host.publish();
      return host.state();
    }
    if (scope !== undefined) throw new Error('模型偏好范围无效。');
    if (Object.keys(changes).some(key => !['reasoningEffort', 'contextWindow', 'autoCompactTokenLimit'].includes(key))) {
      throw new Error('模型偏好包含不支持的字段。');
    }
    if (host.runningTurns.size || host.pendingSubmission || host.phase === 'connecting') {
      throw new Error('请在运行中的会话结束后修改连接的模型偏好。');
    }
    if (threadId) host.store.thread(record, threadId);
    const selected = threadId ? host.effectiveModel(record, threadId) : model ?? host.effectiveModel(record, host.activeThread);
    if (model != null && (typeof model !== 'string' || !MODEL_ID.test(model) || (threadId && model !== selected))) {
      throw new Error('当前模型已变更，请重新选择推理档位。');
    }
    if (changes.reasoningEffort && !this.supportedEfforts(record, selected).includes(changes.reasoningEffort)) {
      throw new Error('该中转尚未为此模型声明这个推理档位，请刷新模型列表后重试。');
    }
    const epoch = host.connectionEpoch, wasConnected = host.phase === 'ready', currentThreadId = host.activeThread;
    await host.store.assertProfile(record);
    host.assertConnection(epoch, record);
    const before = record.settings;
    await host.store.configure({ ...before, ...changes });
    host.assertConnection(epoch, record);
    const contextLimitsChanged = ['contextWindow', 'autoCompactTokenLimit'].some(key => before[key] !== record.settings[key]);
    const clearedEffort = before.reasoningEffort !== record.settings.reasoningEffort && !record.settings.reasoningEffort;
    if (clearedEffort) {
      // Rotate warm V3 engine pool slots smoothly without abruptly disconnecting the host session.
      const activeProv = host.activeProvider?.();
      if (activeProv?.id && host.daemon) {
        host.daemon.bumpConfigGeneration(activeProv.id);
        await host.daemon.enginePool?.rotateMatching?.(slot => slot.credentialDomain === activeProv.id).catch(() => {});
      }
    }
    // Only context window / auto-compact limit changes require reloading a legacy RPC transport.
    if (wasConnected && contextLimitsChanged && host.rpc) {
      await host.disconnect();
      host.assertConnection(epoch + 1, record);
      await host.connect();
      host.assertConnection(epoch + 1, record);
      if (currentThreadId) await host.resumeThread({ threadId: currentThreadId });
    }
    host.clearIssue();
    host.publish();
    return host.state();
  }

  saveConversationDefaults({ profileId, ...changes }) {
    const host = this.host;
    if (host.closed || !host.store.selected || host.store.selected.id !== profileId) throw staleConnection();
    validateConversationDefaults(changes);
    if (changes.model && host.store.index.defaultModelChoice) throw new Error('请同时选择默认模型和中转站。');
    if (Object.keys(changes).length !== 1) throw new Error('每次请选择一项全局会话设置。');
    const write = (host.conversationDefaultsWrite ?? Promise.resolve()).then(async () => {
      if (host.closed || host.store.selected?.id !== profileId) throw staleConnection();
      await host.store.save({ ...host.store.index.conversationDefaults, ...changes });
      host.publish();
      return { ...host.store.index.conversationDefaults };
    });
    host.conversationDefaultsWrite = write.catch(() => {});
    host.pendingConversationDefaults = write;
    return write.finally(() => {
      if (host.pendingConversationDefaults === write) host.pendingConversationDefaults = null;
    });
  }

  async setThreadModel({ threadId, model, ...extra }) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('模型切换包含不支持的参数。');
    const record = host.store.selected;
    if (!record) throw new Error('请先选择会话所属连接。');
    const entry = host.store.thread(record, threadId);
    if (selectedChoice(host.store.index, entry)) throw new Error('请同时选择会话模型和中转站。');
    if (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model.trim()))) throw new Error('模型 ID 无效。');
    if (host.activeTurn || host.pendingSubmission || host.compaction.status === 'running') throw new Error('请在当前任务结束后切换模型。');
    const value = model === null ? null : model.trim();
    if (value === (typeof entry.model === 'string' ? entry.model : null)) { host.publish(); return host.state(); }
    const previous = entry.model;
    if (value) entry.model = value; else delete entry.model;
    try { await host.store.save(); }
    catch (error) { if (previous) entry.model = previous; else delete entry.model; throw error; }
    host.clearIssue();
    host.publish();
    return host.state();
  }

  async setThreadPermission({ threadId, mode, ...extra }) {
    const host = this.host;
    if (Object.keys(extra).length) throw new Error('权限切换包含不支持的参数。');
    const record = host.store.selected;
    if (!record) throw new Error('请先选择会话所属连接。');
    const entry = host.store.thread(record, threadId);
    if (mode !== null && !['read-only', 'project', 'full'].includes(mode)) throw new Error('执行权限选择无效。');
    // Unlike the model override, the execution policy is read fresh at
    // every turn/start, so no resume is needed and a running turn keeps
    // the policy it started with; the change applies from the next turn.
    if (mode) entry.permission = mode; else delete entry.permission;
    await host.store.save();
    host.clearIssue();
    host.publish();
    return host.state();
  }

  async modelsRefresh() {
    const host = this.host;
    const { rpc, record } = host.requireConnection();
    const epoch = host.connectionEpoch;
    if (host.activeTurn) throw new Error('请在任务结束后刷新模型目录。');
    host.catalog = { ...emptyCatalog(), status: 'loading' };
    host.publish();
    try {
      const models = [], cursors = new Set();
      let cursor = null;
      for (let page = 0; page < 8; page++) {
        const result = await rpc.request('model/list', { cursor, limit: 100, includeHidden: false });
        host.assertConnection(epoch, record, rpc);
        if (!Array.isArray(result?.data)) throw new Error('模型目录格式无效。');
        models.push(...result.data);
        cursor = result.nextCursor;
        if (!cursor) break;
        if (cursors.has(cursor) || page === 7) throw new Error('模型目录分页超出上限。');
        cursors.add(cursor);
      }
      host.catalog = { ...emptyCatalog(), status: 'ready', models: redact(models, host.secrets()), checkedAt: new Date().toISOString() };
    } catch (error) {
      host.assertConnection(epoch, record, rpc);
      host.catalog = { ...emptyCatalog(), status: 'error', error: redact(error.message, host.secrets()) };
    }
    host.publish();
    return host.state();
  }
}
