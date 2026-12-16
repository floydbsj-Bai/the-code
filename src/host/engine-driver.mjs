import { existsSync } from 'node:fs';
import path from 'node:path';
import { AppServerRpc, spawnAppServer } from '../rpc.mjs';
import { engineEnvironment, PROVIDER } from '../policy.mjs';
import { CLIENT_ROOT, verifyEngine } from './engine-verifier.mjs';
import { isolateManagedChild } from '../process-guard.mjs';

export function resolveDriverSpawnCwd(clientRoot = CLIENT_ROOT) {
  if (typeof clientRoot === 'string' && clientRoot.toLowerCase().endsWith(`${path.sep}app.asar`)) {
    const unpacked = `${clientRoot}.unpacked`;
    if (existsSync(unpacked)) return unpacked;
    return path.dirname(clientRoot);
  }
  return clientRoot;
}

export class CodexAppServerDriver {
  kind = 'codex-app-server';
  version = null;
  capabilities = Object.freeze({ resume: true, read: true, steer: true, interrupt: true, compact: true, approvals: true });

  constructor({ binary, verify = verifyEngine, transportFactory } = {}) {
    Object.assign(this, { binary, verify, transportFactory });
  }

  async connect({ profileRoot, settings, apiKey, extraEnv, secrets, routed = false, beforeSpawn = () => {}, onTransport = () => {} }) {
    const identity = await this.verify(this.binary, { profileRoot });
    this.version = identity?.version ?? null;
    this.identity = identity?.identity ?? null;
    beforeSpawn();
    const env = engineEnvironment(process.env, profileRoot, settings, apiKey, { packagePath: identity?.packagePath });
    Object.assign(env, extraEnv);
    this.routeConfig = null;
    if (routed) {
      // The on-disk provider belongs to the original profile. It must have
      // no usable key if an engine ignores the per-thread overrides.
      env.BAI_SELECTED_RELAY_KEY = env.BAI_RELAY_API_KEY;
      delete env.BAI_RELAY_API_KEY;
      this.routeConfig = {
        [`model_providers.${PROVIDER}.base_url`]: settings.baseUrl,
        [`model_providers.${PROVIDER}.env_key`]: 'BAI_SELECTED_RELAY_KEY',
      };
    }
    const cwd = settings.workspacePath;
    const child = this.transportFactory
      ? await this.transportFactory({ env, cwd })
      : await spawnAppServer(this.binary, { env, cwd: identity?.packagePath ? resolveDriverSpawnCwd(CLIENT_ROOT) : cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.transport = new AppServerRpc(child, { secrets });
    try {
      if (!this.transportFactory && identity?.packagePath) await isolateManagedChild(child);
      await onTransport(this);
      this.handshake = await this.request('initialize', { clientInfo: { name: 'bai_independent_agent', title: '独立 Agent', version: '0.1.0' }, capabilities: { experimentalApi: false } });
      this.transport.initialized();
    } catch (error) {
      await this.disconnect();
      throw error;
    }
    return this;
  }

  get closed() { return this.transport?.closed ?? true; }
  get child() { return this.transport?.child; }
  on(event, listener) { this.transport.on(event, listener); return this; }
  emit(event, payload) { return this.transport.emit(event, payload); }
  request(method, params) { return this.transport.request(method, params); }
  respond(id, result) { return this.transport.respond(id, result); }
  reject(id, message) { return this.transport.reject(id, message); }
  disconnect() { return this.transport?.stop(); }
  threadParams(params) {
    return this.routeConfig ? { ...params, config: { ...params.config, ...this.routeConfig } } : params;
  }
  async startThread(params) {
    const result = await this.request('thread/start', this.threadParams(params));
    if (this.identity?.startsWith('codex-app-server ') && params.ephemeral !== true) {
      await this.request('thread/inject_items', { threadId: result.thread.id, items: [{
        type: 'message', role: 'developer', content: [{ type: 'input_text', text: '这是新建会话的本地持久化标记。' }],
      }] });
    }
    return result;
  }
  resumeThread(params) { return this.request('thread/resume', this.threadParams(params)); }
  readThread(params) { return this.request('thread/read', params); }
  startTurn(params) { return this.request('turn/start', params); }
  steerTurn(params) { return this.request('turn/steer', params); }
  interruptTurn(params) { return this.request('turn/interrupt', params); }
  compactThread(params) { return this.request('thread/compact/start', params); }
  respondApproval(id, result) { return this.respond(id, result); }
}
