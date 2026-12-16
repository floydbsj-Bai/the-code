/**
 * Bounded Multi-Engine Pool keyed by `(workspacePath + credentialDomain + configGeneration + configFingerprint)`.
 *
 * Key V3 properties:
 * - Reuses a warm engine process across sessions sharing the same workspace + provider credential
 *   domain + config fingerprint (preventing multi-session MCP/process explosion on 16GB machines).
 * - Deduplicates concurrent cold starts (`pendingByKey`) and serializes global capacity reservation
 *   so concurrent requests can NEVER breach `maxEngines`.
 * - Separates ephemeral process slot IDs from the persistent session storage domain (`codex-domains/<hash>`)
 *   so threads survive engine rotation, LRU eviction, and full daemon restarts seamlessly.
 * - Smooth background rotation: config changes move running engines to `'draining'`, letting in-flight
 *   turns finish uninterrupted and auto-retire while new turns launch immediately on a fresh engine.
 */
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { transitionState } from './state-machine.mjs';
import { CodexAdapter } from './codex-adapter.mjs';
import { LightChatAdapter } from './light-chat-adapter.mjs';
import { AcpAdapter, ACP_PRESETS } from './acp-adapter.mjs';
import { ENGINE_CAPABILITIES, normalizeEngineKind } from './engine-adapter.mjs';

export const DEFAULT_MAX_ENGINES = 3;

const ACP_PROVIDER_KINDS = new Set(['acp', ...Object.keys(ACP_PRESETS)]);
const LIGHT_CHAT_PROVIDER_KINDS = new Set(['light-chat', 'openai-chat', 'anthropic', 'gemini']);
const LIGHT_CHAT_ONLY_WIRE_APIS = new Set(['openai-chat', 'anthropic', 'gemini']);

function isHeavyEngineKind(kind) {
  return kind !== 'light-chat';
}

function sanitizeAcpFingerprint(acpConfig) {
  if (!acpConfig || typeof acpConfig !== 'object') return null;
  const extraEnv = acpConfig.extraEnv && typeof acpConfig.extraEnv === 'object'
    ? Object.fromEntries(
      Object.entries(acpConfig.extraEnv)
        .filter(([k, v]) => typeof k === 'string' && typeof v === 'string')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
    : {};
  return {
    preset: acpConfig.preset ?? null,
    command: acpConfig.command ?? null,
    args: Array.isArray(acpConfig.args) ? acpConfig.args.map(String) : null,
    apiKeyEnv: acpConfig.apiKeyEnv ?? null,
    baseUrlEnv: acpConfig.baseUrlEnv ?? null,
    extraEnv,
  };
}

/**
 * Resolve the effective engine adapter kind for an acquire request.
 * Honors explicit `'light-chat'` / `'acp'` requests, and also infers `'light-chat'` or `'acp'`
 * from provider metadata when the caller passes default `'codex'`.
 * @param {string | undefined} engineKind
 * @param {{ kind?: string, wireApi?: string } | null | undefined} provider
 * @returns {'codex' | 'acp' | 'light-chat'}
 */
export function resolveEffectiveEngineKind(engineKind, provider) {
  const requested = normalizeEngineKind(engineKind ?? 'codex');
  if (requested === 'light-chat' || requested === 'acp') {
    return requested;
  }
  const provKind = typeof provider?.kind === 'string' ? provider.kind.trim().toLowerCase() : '';
  const wireApi = typeof provider?.wireApi === 'string' ? provider.wireApi.trim().toLowerCase() : '';
  if (ACP_PROVIDER_KINDS.has(provKind) || wireApi === 'acp') {
    return 'acp';
  }
  if (LIGHT_CHAT_PROVIDER_KINDS.has(provKind) || LIGHT_CHAT_ONLY_WIRE_APIS.has(wireApi)) {
    return 'light-chat';
  }
  return 'codex';
}

/**
 * Compute deterministic fingerprint for provider + effective ACP config so changes rotate slots cleanly.
 * @param {object | null | undefined} provider
 * @param {object | null | undefined} [acpConfig]
 * @returns {string}
 */
export function buildProviderConfigFingerprint(provider, acpConfig = null) {
  if (!provider || typeof provider !== 'object') return 'none';
  return createHash('sha256')
    .update(JSON.stringify({
      kind: provider.kind ?? '',
      baseUrl: provider.baseUrl ?? '',
      wireApi: provider.wireApi ?? 'responses',
      credentialRef: provider.credentialRef ?? '',
      config: provider.config ?? {},
      acp: sanitizeAcpFingerprint(acpConfig),
    }))
    .digest('hex')
    .slice(0, 16);
}

export function buildPersistentCodexDomain(dataRoot, { workspacePath, credentialDomain = 'default', engineKind = 'codex' }) {
  const normWorkspace = process.platform === 'win32'
    ? path.resolve(workspacePath).toLowerCase()
    : path.resolve(workspacePath);
  // Isolate writable config.toml strictly per `(engineKind, workspacePath, credentialDomain)` so two providers
  // on the same workspace can NEVER overwrite each other's base_url while keeping session state across rotations!
  const hash = createHash('sha256')
    .update(JSON.stringify([engineKind, normWorkspace, String(credentialDomain || 'default')]))
    .digest('hex')
    .slice(0, 20);
  return path.join(path.resolve(dataRoot), 'codex-domains', hash);
}

export function buildEnginePoolKey({
  workspacePath,
  credentialDomain,
  configGeneration = 1,
  configFingerprint = 'none',
  engineKind = 'codex',
}) {
  const normWorkspace = process.platform === 'win32'
    ? path.resolve(workspacePath).toLowerCase()
    : path.resolve(workspacePath);
  return createHash('sha256')
    .update(JSON.stringify([
      engineKind,
      normWorkspace,
      String(credentialDomain || 'default'),
      Number(configGeneration) || 1,
      String(configFingerprint || 'none'),
    ]))
    .digest('hex')
    .slice(0, 24);
}

export class EnginePool {
  /**
   * @param {{
   *   dataRoot: string,
   *   engineBinary?: string,
   *   maxEngines?: number,
   *   reaper?: import('./daemon-lock.mjs').ChildProcessReaper | null,
   *   adapterFactory?: Function | null,
   *   acpConfigs?: Record<string, object>,
   *   onEngineStateChange?: (slot: object) => void,
   * }} options
   */
  constructor(options) {
    this.dataRoot = path.resolve(options.dataRoot);
    this.engineBinary = options.engineBinary ?? '';
    this.maxEngines = Math.max(1, Number(options.maxEngines) || DEFAULT_MAX_ENGINES);
    this.reaper = options.reaper ?? null;
    this.adapterFactory = options.adapterFactory ?? null;
    this.acpConfigs = new Map();
    for (const [rawKey, cfg] of Object.entries(options.acpConfigs ?? {})) {
      const normKey = typeof rawKey === 'string' ? rawKey.trim().toLowerCase() : '';
      if (normKey && cfg && typeof cfg === 'object') {
        this.acpConfigs.set(normKey, { ...cfg });
      }
    }
    this.onEngineStateChange = options.onEngineStateChange ?? (() => {});

    /** @type {Map<string, object>} key -> active (non-draining) slot */
    this.activeByKey = new Map();
    /** @type {Map<string, Promise<object>>} key -> in-flight cold-start promise */
    this.pendingByKey = new Map();
    /** @type {Map<string, object>} slot.id -> slot (includes draining slots) */
    this.allSlots = new Map();
    this.reservedHeavyCount = 0;
    this.reservedLightCount = 0;
    this.capacityQueue = Promise.resolve();
    this.closed = false;
  }

  get reservedCount() {
    return this.reservedHeavyCount + this.reservedLightCount;
  }

  #resolveEffectiveAcpConfig(provider, overrideConfig = null) {
    const provId = typeof provider?.id === 'string' ? provider.id.trim().toLowerCase() : '';
    const provKind = typeof provider?.kind === 'string' ? provider.kind.trim().toLowerCase() : '';
    const registered = (provId ? this.acpConfigs.get(provId) : null)
      ?? (provKind ? this.acpConfigs.get(provKind) : null)
      ?? this.acpConfigs.get('default')
      ?? {};
    return { ...registered, ...(overrideConfig ?? {}) };
  }

  /**
   * Register launch configuration (`preset`, `command`, `args`, `extraEnv`) for an ACP provider ID or preset.
   * Automatically drains/rotates any active ACP slots matching `key`.
   * @param {string} key
   * @param {object} config
   */
  registerAcpConfig(key, config) {
    const normalizedKey = typeof key === 'string' ? key.trim().toLowerCase() : '';
    if (normalizedKey && config && typeof config === 'object') {
      this.acpConfigs.set(normalizedKey, { ...config });
      void this.rotateMatching(slot =>
        slot.engineKind === 'acp'
        && (
          normalizedKey === 'default'
          || String(slot.credentialDomain ?? '').trim().toLowerCase() === normalizedKey
          || String(slot.providerKind ?? '').trim().toLowerCase() === normalizedKey
        ),
      ).catch(() => {});
    }
  }

  /**
   * Remove a previously registered ACP launch configuration and rotate matching active ACP slots.
   * @param {string} key
   */
  unregisterAcpConfig(key) {
    const normalizedKey = typeof key === 'string' ? key.trim().toLowerCase() : '';
    if (!normalizedKey) return;
    if (this.acpConfigs.delete(normalizedKey)) {
      void this.rotateMatching(slot =>
        slot.engineKind === 'acp'
        && (
          normalizedKey === 'default'
          || String(slot.credentialDomain ?? '').trim().toLowerCase() === normalizedKey
          || String(slot.providerKind ?? '').trim().toLowerCase() === normalizedKey
        ),
      ).catch(() => {});
    }
  }

  #createAdapter({
    slotId,
    engineKind,
    codexHome,
    workspacePath,
    provider,
    apiKey,
    executionMode,
    mcpServers,
    extraEnv,
    secrets,
    acpConfig,
  }) {
    if (engineKind === 'light-chat') {
      return new LightChatAdapter({
        id: slotId,
        provider,
        apiKey,
        secrets,
      });
    }
    if (engineKind === 'acp') {
      const merged = this.#resolveEffectiveAcpConfig(provider, acpConfig);
      return new AcpAdapter({
        id: slotId,
        workspacePath,
        dataRoot: this.dataRoot,
        preset: merged.preset ?? null,
        command: merged.command ?? null,
        args: merged.args ?? null,
        apiKeyEnv: merged.apiKeyEnv,
        baseUrlEnv: merged.baseUrlEnv,
        executionMode,
        provider,
        apiKey,
        mcpServers,
        extraEnv: { ...(merged.extraEnv ?? {}), ...(extraEnv ?? {}) },
        secrets,
        reaper: this.reaper,
        transportFactory: merged.transportFactory ?? null,
      });
    }
    return new CodexAdapter({
      id: slotId,
      binary: this.engineBinary,
      codexHome,
      dataRoot: this.dataRoot,
      workspacePath,
      provider,
      apiKey,
      executionMode,
      mcpServers,
      extraEnv,
      secrets,
      reaper: this.reaper,
    });
  }

  setSlotState(slot, nextState) {
    slot.state = transitionState('engine', slot.state, nextState);
    slot.updatedAt = Date.now();
    try {
      this.onEngineStateChange(this.describeSlot(slot));
    } catch {
      // Observer callback exceptions must never mask or corrupt FSM state transitions.
    }
  }

  describeSlot(slot) {
    return {
      id: slot.id,
      poolKey: slot.poolKey,
      engineKind: slot.engineKind,
      capabilities: slot.capabilities ?? ENGINE_CAPABILITIES[slot.engineKind] ?? null,
      workspacePath: slot.workspacePath,
      credentialDomain: slot.credentialDomain,
      configGeneration: slot.configGeneration,
      configFingerprint: slot.configFingerprint,
      codexHome: slot.codexHome,
      state: slot.state,
      activeTurns: slot.activeTurnIds.size,
      lastUsedAt: slot.lastUsedAt,
    };
  }

  listSlots() {
    return [...this.allSlots.values()].map(slot => this.describeSlot(slot));
  }

  /**
   * Mark any active engines matching a filter as `'draining'`.
   * Idle matching engines retire immediately; busy engines finish their in-flight turn and auto-retire!
   * @param {(slot: object) => boolean} predicate
   */
  async rotateMatching(predicate) {
    const toRetireNow = [];
    for (const [key, slot] of [...this.activeByKey.entries()]) {
      if (!predicate(slot)) continue;
      this.activeByKey.delete(key);
      if (slot.state === 'ready' || slot.state === 'starting') {
        this.setSlotState(slot, 'draining');
      }
      if (slot.activeTurnIds.size === 0) {
        toRetireNow.push(slot);
      }
    }
    await Promise.all(toRetireNow.map(slot => this.retireSlot(slot)));
  }

  /**
   * Serialize capacity check & LRU eviction so concurrent cold starts on different keys
   * cannot both slip past `maxEngines`.
   */
  runCapacityStep(fn) {
    const next = this.capacityQueue.then(fn, fn);
    this.capacityQueue = next.catch(() => {});
    return next;
  }

  /**
   * Acquire a ready engine slot for the given `(workspacePath, credentialDomain, configGeneration, provider)`.
   * Deduplicates concurrent cold starts on the same key and enforces strict global `maxEngines` ceiling.
   */
  async acquire({
    workspacePath,
    credentialDomain,
    configGeneration = 1,
    engineKind = 'codex',
    provider,
    apiKey = '',
    executionMode = 'project',
    mcpServers = [],
    extraEnv = {},
    secrets = [],
    acpConfig = null,
    turnId,
  }) {
    if (this.closed) throw new Error('引擎池已关闭。');
    const effectiveEngineKind = resolveEffectiveEngineKind(engineKind, provider);
    const effectiveAcpConfig = effectiveEngineKind === 'acp'
      ? this.#resolveEffectiveAcpConfig(provider, acpConfig)
      : null;
    const configFingerprint = buildProviderConfigFingerprint(provider, effectiveAcpConfig);
    const poolKey = buildEnginePoolKey({
      workspacePath,
      credentialDomain,
      configGeneration,
      configFingerprint,
      engineKind: effectiveEngineKind,
    });
    const heavy = isHeavyEngineKind(effectiveEngineKind);

    // Loop to handle waiting on an in-flight cold start or mid-start rotation cleanly
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.closed) throw new Error('引擎池已关闭。');

      // 1. Reuse already-active or currently-starting slot for this exact key
      const existing = this.activeByKey.get(poolKey);
      if (existing && (existing.state === 'ready' || existing.state === 'starting')) {
        if (existing.state === 'starting' && existing.startingPromise) {
          await existing.startingPromise.catch(() => {});
        }
        if (this.closed) throw new Error('引擎池已关闭。');
        if (existing.state === 'ready' && !existing.adapter.closed && this.activeByKey.get(poolKey) === existing) {
          existing.lastUsedAt = Date.now();
          if (turnId) existing.activeTurnIds.add(turnId);
          return existing;
        }
        continue;
      }

      // 2. Join an in-flight cold-start reservation for this exact key (fixes concurrent cold-start race!)
      const pending = this.pendingByKey.get(poolKey);
      if (pending) {
        try {
          const joined = await pending;
          if (this.closed) throw new Error('引擎池已关闭。');
          if (joined && joined.state === 'ready' && !joined.adapter.closed && this.activeByKey.get(poolKey) === joined) {
            joined.lastUsedAt = Date.now();
            if (turnId) joined.activeTurnIds.add(turnId);
            return joined;
          }
        } catch {
          // Prior cold start failed; retry or propagate on next pass
        }
        continue;
      }

      // 3. Synchronously reserve capacity & register pendingByKey BEFORE any `await`!
      // Wrap the ENTIRE lifecycle (including capacity check!) in one try/finally so `ENGINE_POOL_FULL`
      // can NEVER poison `pendingByKey`!
      let reservationHeld = false;
      const releaseReservation = () => {
        if (!reservationHeld) return;
        reservationHeld = false;
        if (heavy) this.reservedHeavyCount = Math.max(0, this.reservedHeavyCount - 1);
        else this.reservedLightCount = Math.max(0, this.reservedLightCount - 1);
      };

      const startPromise = (async () => {
        let slot = null;
        let adapter = null;
        try {
          await this.runCapacityStep(async () => {
            if (this.closed) throw new Error('引擎池已关闭。');
            await this.evictIfFull(effectiveEngineKind);
            if (heavy) this.reservedHeavyCount++;
            else this.reservedLightCount++;
            reservationHeld = true;
          });

          if (this.closed) throw new Error('引擎池已关闭。');
          const slotId = `eng-${randomUUID().slice(0, 12)}`;
          const codexHome = buildPersistentCodexDomain(this.dataRoot, {
            workspacePath,
            credentialDomain,
            engineKind: effectiveEngineKind,
          });

          adapter = this.adapterFactory
            ? await this.adapterFactory({
              id: slotId,
              poolKey,
              engineKind: effectiveEngineKind,
              codexHome,
              dataRoot: this.dataRoot,
              workspacePath,
              provider,
              apiKey,
              executionMode,
              mcpServers,
              extraEnv,
              secrets,
              acpConfig: effectiveAcpConfig,
              configGeneration,
              configFingerprint,
              reaper: this.reaper,
            })
            : this.#createAdapter({
              slotId,
              engineKind: effectiveEngineKind,
              codexHome,
              workspacePath,
              provider,
              apiKey,
              executionMode,
              mcpServers,
              extraEnv,
              secrets,
              acpConfig: effectiveAcpConfig,
            });

          if (this.closed) {
            await adapter.stop?.().catch(() => {});
            throw new Error('引擎池已关闭。');
          }

          slot = {
            id: slotId,
            poolKey,
            engineKind: effectiveEngineKind,
            providerKind: typeof provider?.kind === 'string' ? provider.kind.trim().toLowerCase() : '',
            capabilities: adapter.capabilities ?? ENGINE_CAPABILITIES[effectiveEngineKind] ?? null,
            codexHome,
            workspacePath: path.resolve(workspacePath),
            credentialDomain,
            configGeneration,
            configFingerprint,
            adapter,
            state: 'cold',
            activeTurnIds: new Set(turnId ? [turnId] : []),
            lastUsedAt: Date.now(),
            updatedAt: Date.now(),
            startingPromise: null,
          };

          // Transfer reservation to active slot synchronously
          this.allSlots.set(slotId, slot);
          this.activeByKey.set(poolKey, slot);
          releaseReservation();
          this.setSlotState(slot, 'starting');

          adapter.on('closed', () => {
            if (this.activeByKey.get(poolKey) === slot) this.activeByKey.delete(poolKey);
            if (slot.state !== 'stopped') {
              try { this.setSlotState(slot, 'stopped'); } catch { slot.state = 'stopped'; }
            }
            this.allSlots.delete(slotId);
          });

          slot.startingPromise = (async () => {
            await adapter.start();
            if (this.closed) {
              await this.retireSlot(slot);
              throw new Error('引擎池已关闭。');
            }
            if (slot.state === 'starting') {
              this.setSlotState(slot, 'ready');
            }
            return slot;
          })();

          return await slot.startingPromise;
        } catch (err) {
          releaseReservation();
          if (slot) {
            if (this.activeByKey.get(poolKey) === slot) this.activeByKey.delete(poolKey);
            slot.activeTurnIds.clear();
            try { this.setSlotState(slot, 'error'); } catch { slot.state = 'error'; }
            await slot.adapter.stop?.().catch(() => {});
            this.allSlots.delete(slot.id);
          } else if (adapter) {
            await adapter.stop?.().catch(() => {});
          }
          throw err;
        } finally {
          if (slot) slot.startingPromise = null;
          if (this.pendingByKey.get(poolKey) === startPromise) {
            this.pendingByKey.delete(poolKey);
          }
        }
      })();

      this.pendingByKey.set(poolKey, startPromise);
      const acquired = await startPromise;
      if (this.closed) {
        if (turnId) await this.releaseTurn(acquired, turnId).catch(() => {});
        throw new Error('引擎池已关闭。');
      }
      if (acquired && acquired.state === 'ready' && !acquired.adapter.closed && this.activeByKey.get(poolKey) === acquired) {
        acquired.lastUsedAt = Date.now();
        if (turnId) acquired.activeTurnIds.add(turnId);
        return acquired;
      }
      // Slot was rotated/drained or closed during startup — release lease and retry cleanly!
      if (turnId) await this.releaseTurn(acquired, turnId).catch(() => {});
    }
    throw new Error('获取引擎实例失败，请重试。');
  }

  /**
   * Release a turn's lease on an engine slot. If the slot is `'draining'` and now idle,
   * automatically retire and terminate it in the background!
   * @param {object} slot
   * @param {string} turnId
   */
  async releaseTurn(slot, turnId) {
    if (!slot) return;
    slot.activeTurnIds.delete(turnId);
    slot.lastUsedAt = Date.now();
    if (slot.state === 'draining' && slot.activeTurnIds.size === 0) {
      await this.retireSlot(slot);
    }
  }

  async evictIfFull(engineKind = 'codex') {
    const heavy = isHeavyEngineKind(engineKind);
    const ceiling = heavy ? this.maxEngines : Math.max(16, this.maxEngines * 8);
    const matchesBucket = slot => isHeavyEngineKind(slot.engineKind) === heavy;
    const countReserved = () => (heavy ? this.reservedHeavyCount : this.reservedLightCount);
    const countAllBucket = () => [...this.allSlots.values()].filter(matchesBucket).length;

    while (countAllBucket() + countReserved() >= ceiling) {
      const idleCandidates = [...this.allSlots.values()]
        .filter(s => matchesBucket(s) && s.activeTurnIds.size === 0 && (s.state === 'ready' || s.state === 'draining'))
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      if (!idleCandidates.length) {
        // Hard-cap total live slots (including draining) to `ceiling + 1` so repeated rapid rotations can't OOM 16GB!
        const hardTotalCeiling = ceiling + 1;
        const activeNonDraining = [...this.activeByKey.values()]
          .filter(s => matchesBucket(s) && (s.activeTurnIds.size > 0 || s.state === 'starting'));
        if (activeNonDraining.length + countReserved() >= ceiling || countAllBucket() + countReserved() >= hardTotalCeiling) {
          throw Object.assign(
            new Error(`同时运行的引擎数量已达内存安全上限（${ceiling} 个），请等待其中一个任务结束。`),
            { code: 'ENGINE_POOL_FULL' },
          );
        }
        break;
      }
      await this.retireSlot(idleCandidates[0]);
    }
  }

  async retireSlot(slot) {
    if (!slot || slot.state === 'stopping' || slot.state === 'stopped') return;
    if (this.activeByKey.get(slot.poolKey) === slot) {
      this.activeByKey.delete(slot.poolKey);
    }
    try { this.setSlotState(slot, 'stopping'); } catch { slot.state = 'stopping'; }
    try {
      await slot.adapter.stop?.();
    } finally {
      try { this.setSlotState(slot, 'stopped'); } catch { slot.state = 'stopped'; }
      this.allSlots.delete(slot.id);
    }
  }

  async closeAll() {
    this.closed = true;
    const inflight = [...this.pendingByKey.values()];
    this.activeByKey.clear();
    this.pendingByKey.clear();
    if (inflight.length) {
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise(r => setTimeout(r, 2000)),
      ]);
    }
    const slots = [...this.allSlots.values()];
    await Promise.all(slots.map(slot => this.retireSlot(slot)));
    this.allSlots.clear();
    this.reservedHeavyCount = 0;
    this.reservedLightCount = 0;
  }
}
