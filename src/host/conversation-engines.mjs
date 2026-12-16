import { CodexAppServerDriver } from './engine-driver.mjs';
import { relayId } from './relay-selection.mjs';
import { PROVIDER } from '../policy.mjs';
import { V3_CODEX_PROVIDER_KEY } from '../v3/provider-policy.mjs';

const ACCEPTED_MODEL_PROVIDERS = new Set([PROVIDER, V3_CODEX_PROVIDER_KEY, 'openai', 'ollama']);

// Thin bridge between per-thread legacy Codex routing and the V3 EnginePool.
// Retains existing driver methods for legacy relay-selection tests while delegating
// V3 multi-engine pooling (`codex` / `light-chat` / `acp`) to `host.daemon.enginePool`.
export class ConversationEngines {
  #threads = new Map();
  #starting = new Set();

  constructor(host) { this.host = host; }

  get pool() { return this.host?.daemon?.enginePool ?? null; }
  listSlots() { return this.pool?.listSlots?.() ?? []; }
  acquireFromPool(options) {
    if (!this.pool) throw new Error('引擎池尚未初始化。');
    return this.pool.acquire(options);
  }
  releasePoolTurn(slot, turnId) {
    return this.pool?.releaseTurn?.(slot, turnId) ?? Promise.resolve();
  }

  get(threadId) { return this.#threads.get(threadId); }
  owns(rpc) { return [...this.#threads.values()].some(engine => engine.rpc === rpc); }

  detach(threadId, expectedRpc = null) {
    const engine = this.get(threadId);
    if (!engine || (expectedRpc && engine.rpc !== expectedRpc)) return null;
    const { host } = this;
    this.#threads.delete(threadId);
    host.loadedContexts.delete(threadId);
    host.engineReasoning.delete(threadId);
    for (const [token, item] of host.approvals) {
      if (item.threadId === threadId && (!expectedRpc || item.rpc === expectedRpc)) host.approvals.delete(token);
    }
    return engine;
  }

  async release(threadId, expectedRpc = null) {
    const engine = this.detach(threadId, expectedRpc);
    if (!engine) return false;
    await engine.rpc.disconnect();
    return true;
  }

  async close() {
    const pending = [...this.#starting].map(rpc => rpc.disconnect());
    await Promise.all([...pending, ...[...this.#threads.keys()].map(id => this.release(id))]);
  }

  async open(record, params, target) {
    const { host } = this;
    const epoch = host.connectionEpoch;
    const primary = host.requireConnection().rpc;
    const assertLive = () => host.assertConnection(epoch, record, primary);
    const { threadId } = params;
    const { baseUrl, apiKey } = target.upstream;
    const relay = relayId(baseUrl);
    const current = this.get(threadId);
    if (threadId && host.runningTurns.has(threadId)) throw new Error('当前任务还在运行。');
    if (current && !current.rpc.closed && current.relayId === relay && current.model === params.model) {
      const result = await current.rpc.resumeThread(params);
      host.assertConnection(epoch, record, current.rpc);
      current.model = params.model;
      current.info = target.info;
      return result;
    }
    const profileRoot = await host.store.assertProfile(record);
    assertLive();
    for (const id of this.#threads.keys()) {
      if (!host.runningTurns.has(id) && !host.turnCoordinator.rollovers.has(record.id + '/' + id)
        && ![...host.approvals.values()].some(approval => approval.threadId === id)) {
        await this.release(id);
        assertLive();
      }
    }
    if (this.get(threadId)) throw new Error('此会话还有待处理的操作。');
    const rpc = new CodexAppServerDriver({
      binary: host.enginePath, verify: host.engineVerifier, transportFactory: host.transportFactory,
    });
    this.#starting.add(rpc);
    try {
      await rpc.connect({
        profileRoot, settings: { ...record.settings, baseUrl, model: params.model }, apiKey,
        extraEnv: host.engineExtraEnv(), secrets: host.secrets(), routed: true,
        beforeSpawn: assertLive, onTransport: assertLive,
      });
      assertLive();
      const result = threadId ? await rpc.resumeThread(params) : await rpc.startThread(params);
      assertLive();
      const id = result.thread?.id;
      const providerOk = !result.thread?.modelProvider || ACCEPTED_MODEL_PROVIDERS.has(result.thread.modelProvider);
      if (!id || !providerOk || (threadId ? id !== threadId : record.threads.some(t => t.id === id))
        || this.get(id) || rpc.closed) throw new Error('引擎返回了不匹配的会话。');
      this.#threads.set(id, { rpc, relayId: relay, baseUrl, model: params.model, info: target.info });
      const owns = () => this.get(id)?.rpc === rpc && host.isConnection(epoch, record, primary);
      rpc.on('notification', msg => {
        if (owns() && msg.params?.threadId === id) host.notification(record, msg, rpc, epoch);
      });
      rpc.on('serverRequest', msg => {
        if (owns() && msg.params?.threadId === id) host.serverRequest(record, msg, rpc, epoch);
        else if (!rpc.closed) rpc.reject(msg.id);
      });
      rpc.on('closed', message => {
        if (!owns()) return;
        this.detach(id, rpc);
        host.setRunningTurn(id, null);
        if (host.turnCoordinator.markUnfinishedSubmissions(record, id)) {
          void host.persistSubmissions().catch(error => { if (!host.closed) host.error(error); });
        }
        const compact = host.threadCompactions.get(id);
        if (compact?.status === 'running') Object.assign(compact, { status: 'uncertain', error: message });
        host.setIssue(new Error(message), { source: 'engine', threadId: id });
        host.publish();
      });
      return result;
    } catch (error) {
      await rpc.disconnect();
      throw error;
    } finally {
      this.#starting.delete(rpc);
    }
  }
}
