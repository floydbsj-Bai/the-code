/**
 * Standard Engine Adapter contract & capability matrix for The Code V3.
 *
 * Unifies all execution engines behind a single event-driven interface so
 * `EnginePool` and `TheCodeDaemon` can route turns seamlessly across:
 * - `'codex'`: Built-in coding engine (`CodexAdapter`)
 * - `'acp'`: External ACP v1 coding agents (`AcpAdapter` — Claude Code, OpenCode, custom ACP)
 * - `'light-chat'`: Zero-subprocess direct HTTP streaming (`LightChatAdapter` — Responses / Chat / Anthropic / Gemini)
 */
import { EventEmitter } from 'node:events';

/**
 * @typedef {'codex' | 'acp' | 'light-chat'} EngineKind
 */

/**
 * @typedef {{
 *   streaming: boolean,
 *   toolUse: boolean,
 *   fileEdit: boolean,
 *   approvals: boolean,
 *   steer: boolean,
 *   reasoningEffort: boolean,
 *   threadResume: boolean,
 *   localHttp: boolean,
 *   cloudSafe: boolean,
 * }} EngineCapabilities
 */

/**
 * @typedef {{
 *   externalThreadId?: string | null,
 *   model?: string | null,
 *   permissionMode?: 'read-only' | 'project' | 'full',
 *   developerInstructions?: string,
 * }} EnsureSessionParams
 */

/**
 * @typedef {{
 *   externalThreadId: string,
 *   text: string,
 *   attachments?: Array<object>,
 *   model?: string | null,
 *   reasoningEffort?: string | null,
 *   permissionMode?: 'read-only' | 'project' | 'full',
 *   clientRequestId?: string,
 *   messages?: Array<{ role: string, content: string }>,
 * }} StartTurnParams
 */

/**
 * @typedef {{
 *   externalThreadId: string,
 *   expectedTurnId: string,
 *   text: string,
 *   attachments?: Array<object>,
 *   clientRequestId?: string,
 * }} SteerTurnParams
 */

/**
 * @typedef {{
 *   externalThreadId?: string | null,
 *   engineTurnId?: string | null,
 * }} InterruptTurnParams
 */

export const ENGINE_KINDS = Object.freeze(['codex', 'acp', 'light-chat']);

/**
 * Capability matrix for every supported V3 engine kind.
 * @type {Readonly<Record<EngineKind, Readonly<EngineCapabilities>>>}
 */
export const ENGINE_CAPABILITIES = Object.freeze({
  codex: Object.freeze({
    streaming: true,
    toolUse: true,
    fileEdit: true,
    approvals: true,
    steer: true,
    reasoningEffort: true,
    threadResume: true,
    localHttp: true,
    cloudSafe: true,
  }),
  acp: Object.freeze({
    streaming: true,
    toolUse: true,
    fileEdit: true,
    approvals: true,
    steer: false,
    reasoningEffort: false,
    threadResume: true,
    localHttp: false,
    cloudSafe: false,
  }),
  'light-chat': Object.freeze({
    streaming: true,
    toolUse: false,
    fileEdit: false,
    approvals: false,
    steer: false,
    reasoningEffort: true,
    threadResume: true,
    localHttp: true,
    cloudSafe: true,
  }),
});

/**
 * Validate and normalize an engine kind identifier.
 * @param {any} kind
 * @returns {EngineKind}
 */
export function normalizeEngineKind(kind) {
  const normalized = String(kind || 'codex').trim().toLowerCase();
  if (normalized === 'codex' || normalized === 'acp' || normalized === 'light-chat') {
    return normalized;
  }
  throw new Error(`不支持的引擎类型：${kind}`);
}

/**
 * Return the frozen capability matrix entry for the given engine kind.
 * @param {string} kind
 * @returns {Readonly<EngineCapabilities>}
 */
export function getEngineCapabilities(kind) {
  return ENGINE_CAPABILITIES[normalizeEngineKind(kind)];
}

/**
 * Verify that an adapter instance implements the required V3 EngineAdapter contract.
 * @param {any} adapter
 * @returns {boolean}
 */
export function assertEngineAdapterContract(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('引擎适配器实例无效。');
  }
  normalizeEngineKind(adapter.kind);
  const requiredMethods = [
    'start',
    'ensureSession',
    'startTurn',
    'steerTurn',
    'interruptTurn',
    'respondApproval',
    'stop',
  ];
  for (const method of requiredMethods) {
    if (typeof adapter[method] !== 'function') {
      throw new Error(`引擎适配器（${adapter.kind}）缺少必需方法：${method}`);
    }
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
    throw new Error(`引擎适配器（${adapter.kind}）缺少能力矩阵声明（capabilities）。`);
  }
  return true;
}

/**
 * Base class defining the standard V3 EngineAdapter contract and lifecycle events:
 * - `'turnStarted'`: `{ threadId, engineTurnId, raw? }`
 * - `'delta'`: `{ threadId, engineTurnId, itemId, role, kind, field, delta }`
 * - `'item'`: `{ threadId, engineTurnId, phase, item }`
 * - `'approvalRequest'`: `{ serverId, method, threadId, engineTurnId, itemId?, riskLevel, localOnly, params }`
 * - `'turnCompleted'`: `{ threadId, engineTurnId, status, error?, raw? }`
 * - `'diagnostic'`: `string`
 * - `'closed'`: `string`
 */
export class EngineAdapter extends EventEmitter {
  /**
   * @param {{
   *   id: string,
   *   kind: EngineKind,
   *   capabilities?: Readonly<EngineCapabilities>,
   * }} options
   */
  constructor(options) {
    super();
    this.id = options?.id || '';
    this.kind = normalizeEngineKind(options?.kind);
    this.capabilities = options?.capabilities ?? ENGINE_CAPABILITIES[this.kind];
    this.closed = true;
  }

  /**
   * Start or initialize the adapter runtime.
   * @returns {Promise<this>}
   */
  async start() {
    throw new Error(`引擎适配器（${this.kind}）未实现 start()。`);
  }

  /**
   * Ensure an engine session/thread exists or is resumed.
   * @param {EnsureSessionParams} _params
   * @returns {Promise<{ externalThreadId: string, raw?: any }>}
   */
  async ensureSession(_params = {}) {
    throw new Error(`引擎适配器（${this.kind}）未实现 ensureSession()。`);
  }

  /**
   * Start a new turn on the given thread and return `{ engineTurnId }` promptly
   * while streaming `turnStarted` / `delta` / `turnCompleted` events asynchronously.
   * @param {StartTurnParams} _params
   * @returns {Promise<{ engineTurnId: string | null, raw?: any }>}
   */
  async startTurn(_params) {
    throw new Error(`引擎适配器（${this.kind}）未实现 startTurn()。`);
  }

  /**
   * Inject mid-turn steering input (supported only when `capabilities.steer === true`).
   * @param {SteerTurnParams} _params
   * @returns {Promise<any>}
   */
  async steerTurn(_params) {
    throw new Error(`当前引擎（${this.kind}）不支持运行中补充指令（steer）。`);
  }

  /**
   * Interrupt or cancel an active turn.
   * @param {InterruptTurnParams} _params
   * @returns {Promise<void>}
   */
  async interruptTurn(_params = {}) {
    throw new Error(`引擎适配器（${this.kind}）未实现 interruptTurn()。`);
  }

  /**
   * Reply to an engine-initiated approval request.
   * @param {any} _serverId
   * @param {'approved' | 'denied' | 'accept' | 'decline'} _decision
   */
  respondApproval(_serverId, _decision) {
    // No-op for adapters without interactive tool approvals.
  }

  /**
   * Gracefully shut down the adapter and release all resources.
   * @returns {Promise<void>}
   */
  async stop() {
    if (this.closed) return;
    this.closed = true;
    this.emit('closed', 'stopped');
  }
}
