import { createHash } from 'node:crypto';
import { validateModelChoice } from '../relay-models.mjs';
import { ENGINE_CAPABILITIES } from '../v3/engine-adapter.mjs';
import { validateProviderEndpoint } from '../v3/provider-policy.mjs';

// Existing profiles include a default model in their identity. A relay does not.
// Match the address boundary used by RelayCredentials, never a display name.
const OFFICIAL_DOMAINS = [
  'openai.com',
  'chatgpt.com',
  'openai.org',
  'anthropic.com',
  'googleapis.com',
  'generativelanguage.googleapis.com',
];

function isOfficialBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return OFFICIAL_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function isLocalBaseUrl(baseUrl) {
  try {
    return validateProviderEndpoint(baseUrl).isLocal;
  } catch {
    return false;
  }
}

function hostLabelOf(baseUrl, fallback = '') {
  try {
    return new URL(baseUrl).host || fallback;
  } catch {
    return fallback;
  }
}

export function relayId(baseUrl) {
  return 'r-' + createHash('sha256').update(baseUrl).digest('hex').slice(0, 24);
}

export function selectedChoice(index, entry) {
  if (entry?.backgroundPermission) return null;
  return entry?.modelChoice ?? index.defaultModelChoice ?? null;
}

export class RelaySelection {
  constructor(host) { this.host = host; }

  sources() {
    const host = this.host;
    const sources = new Map();
    const names = new Map();
    for (const { id, settings: { baseUrl, model } } of Object.values(host.store.index.profiles)) {
      const key = relayId(baseUrl);
      if (!sources.has(key)) {
        const label = hostLabelOf(baseUrl, key);
        names.set(label, (names.get(label) ?? 0) + 1);
        sources.set(key, {
          relayId: key,
          label,
          profileId: id,
          providerId: null,
          baseUrl,
          engineKind: 'codex',
          wireApi: 'responses',
          providerKind: 'codex-relay',
          acpPreset: null,
          isOfficial: isOfficialBaseUrl(baseUrl),
          isLocal: isLocalBaseUrl(baseUrl),
          capabilities: ENGINE_CAPABILITIES.codex,
          configured: new Set(),
        });
      }
      const source = sources.get(key);
      source.configured.add(model);
      if (id === host.store.selected?.id) source.profileId = id;
    }

    // Merge all configured V3 providers (Codex + Light Chat + ACP) so the picker
    // reflects every engine with full brand/protocol capabilities metadata.
    const providers = host.listProvidersView?.() ?? [];
    for (const provider of providers) {
      if (!provider?.id) continue;
      const isAcp = provider.engineKind === 'acp';
      const key = isAcp
        ? relayId(`acp://${provider.id}`)
        : (provider.baseUrl ? relayId(provider.baseUrl) : relayId(`provider://${provider.id}`));
      if (sources.has(key)) {
        const existing = sources.get(key);
        existing.providerId = provider.id;
        existing.engineKind = provider.engineKind ?? existing.engineKind;
        existing.wireApi = provider.wireApi ?? existing.wireApi;
        existing.providerKind = provider.kind ?? existing.providerKind;
        existing.acpPreset = provider.acpPreset ?? existing.acpPreset;
        existing.isOfficial = Boolean(provider.isOfficial ?? existing.isOfficial);
        existing.isLocal = Boolean(provider.isLocal ?? existing.isLocal);
        existing.capabilities = provider.capabilities ?? ENGINE_CAPABILITIES[existing.engineKind] ?? ENGINE_CAPABILITIES.codex;
        if (provider.defaultModel) existing.configured.add(provider.defaultModel);
      } else {
        const fallbackLabel = isAcp
          ? (provider.name || provider.acpPreset || provider.kind || provider.id)
          : (provider.name || hostLabelOf(provider.baseUrl, provider.id));
        const safeLabel = String(fallbackLabel).replace(/^https?:\/\//i, '').trim() || provider.id;
        names.set(safeLabel, (names.get(safeLabel) ?? 0) + 1);
        const configured = new Set();
        if (provider.defaultModel) configured.add(provider.defaultModel);
        else if (isAcp) configured.add(provider.acpPreset || provider.kind || 'acp');
        sources.set(key, {
          relayId: key,
          label: safeLabel,
          profileId: null,
          providerId: provider.id,
          baseUrl: provider.baseUrl ?? '',
          engineKind: provider.engineKind ?? 'codex',
          wireApi: provider.wireApi ?? 'responses',
          providerKind: provider.kind ?? 'codex-relay',
          acpPreset: provider.acpPreset ?? null,
          isOfficial: Boolean(provider.isOfficial),
          isLocal: Boolean(provider.isLocal || isAcp),
          capabilities: provider.capabilities ?? ENGINE_CAPABILITIES[provider.engineKind ?? 'codex'] ?? ENGINE_CAPABILITIES.codex,
          configured,
        });
      }
    }

    for (const source of sources.values()) {
      if (names.get(source.label) > 1) source.label += ' · ' + source.relayId.slice(2, 10);
    }
    // Keep a previously chosen directory-only model usable across a restart.
    // A fresh, authoritative list still takes precedence if it drops that ID.
    const remember = choice => { if (choice) sources.get(choice.relayId)?.configured.add(choice.model); };
    remember(host.store.index.defaultModelChoice);
    for (const record of Object.values(host.store.index.profiles)) {
      for (const entry of record.threads) remember(entry.modelChoice);
    }
    return sources;
  }

  directory(source) {
    let upstream = null;
    if (source.profileId) {
      upstream = this.host.resolveLocalBridgeUpstream(source.profileId);
    } else if (source.providerId) {
      upstream = this.host.resolveLocalBridgeUpstream(source.providerId);
    }
    const isAcp = source.engineKind === 'acp';
    const available = isAcp
      ? true
      : Boolean(upstream && (upstream.apiKey || upstream.isLocal || source.isLocal));
    const scope = (!isAcp && upstream?.baseUrl)
      ? this.host.modelService.relayScope(upstream.baseUrl, upstream.apiKey ?? '')
      : null;
    const catalog = scope ? this.host.relayLookups.get(scope)?.result : null;
    const models = catalog?.status === 'ready' ? catalog.models
      : Array.from(source.configured, id => ({ id, displayName: id }));
    return { upstream, available, models, status: catalog?.status ?? 'idle' };
  }

  // Reading the picker never contacts any relay. A directory refresh names one
  // previously configured source and returns only public selection metadata.
  async list({ profileId, query = '', relayId: only, offset = 0, limit = 8, refresh = false, ...extra } = {}) {
    const host = this.host;
    const record = host.store.selected;
    const sources = this.sources();
    const profileMismatch = record
      ? (profileId !== undefined && profileId !== record.id)
      : (profileId !== undefined && profileId !== null && sources.size === 0);
    if ((!record && sources.size === 0) || profileMismatch || Object.keys(extra).length || typeof query !== 'string' || query.length > 256
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || typeof refresh !== 'boolean' || (only !== undefined && !sources.has(only)) || (refresh && !only)) {
      throw new Error('请核对当前连接和模型筛选条件。');
    }
    if (refresh) {
      const targetSource = sources.get(only);
      const { upstream, available } = this.directory(targetSource);
      if (targetSource.engineKind !== 'acp') {
        if (!available || !upstream?.baseUrl) throw new Error('该中转站还未配置可用连接。');
        await host.modelService.relayModels({
          baseUrl: upstream.baseUrl,
          apiKey: upstream.apiKey || '',
          ...(targetSource.wireApi && targetSource.wireApi !== 'responses' ? { wireApi: targetSource.wireApi } : {}),
          ...(targetSource.providerKind && targetSource.providerKind !== 'codex-relay' ? { providerKind: targetSource.providerKind } : {}),
        });
        if (host.closed || host.store.selected !== record) throw new Error('连接已变化，请重新查看模型。');
      }
    }
    const terms = query.toLowerCase().trim().split(/\s+/);
    const relays = [], options = [], groups = [];
    let total = 0;
    for (const source of sources.values()) {
      if (only && only !== source.relayId) continue;
      const { available, models, status } = this.directory(source);
      const rows = models.filter(({ id, displayName }) => {
        const search = [id, displayName, source.label].join(' ').toLowerCase();
        return terms.every(term => search.includes(term));
      });
      const relay = {
        relayId: source.relayId,
        name: source.label,
        isOfficial: Boolean(source.isOfficial),
        isLocal: Boolean(source.isLocal),
        engineKind: source.engineKind ?? 'codex',
        wireApi: source.wireApi ?? 'responses',
        providerKind: source.providerKind ?? 'codex-relay',
        acpPreset: source.acpPreset ?? null,
        capabilities: source.capabilities ?? ENGINE_CAPABILITIES[source.engineKind ?? 'codex'] ?? ENGINE_CAPABILITIES.codex,
        available: Boolean(available),
        status,
        matches: rows.length,
      };
      relays.push(relay);
      total += rows.length;
      if (rows.length) groups.push({ relay, rows });
    }
    // Avoid filling the whole first page with the first configured relay.
    let index = 0;
    for (let row = 0; index < total && options.length < limit; row++) {
      for (const { relay, rows } of groups) {
        if (!rows[row] || index++ < offset) continue;
        const { id, displayName } = rows[row];
        const name = displayName || id;
        options.push({
          choice: { relayId: relay.relayId, model: id },
          relayName: relay.name,
          isOfficial: Boolean(relay.isOfficial),
          isLocal: Boolean(relay.isLocal),
          engineKind: relay.engineKind,
          wireApi: relay.wireApi,
          providerKind: relay.providerKind,
          acpPreset: relay.acpPreset,
          capabilities: relay.capabilities,
          label: (name === id ? id : name + ' (' + id + ')') + ' · ' + relay.name,
          available: relay.available,
        });
        if (options.length === limit) break;
      }
    }
    const next = offset + options.length;
    return { relays, options, total, nextOffset: next < total ? next : null };
  }

  resolve(choice) {
    const key = validateModelChoice(choice);
    const source = this.sources().get(key.relayId);
    if (!source) throw new Error('所选中转站已移除，请重新选择。');
    const { upstream, available, models } = this.directory(source);
    if (!available || (source.engineKind !== 'acp' && !upstream)) throw new Error('所选中转站的连接不可用，请重新选择。');
    const info = models.find(item => item.id === key.model);
    if (!info) throw new Error('该中转站当前目录中没有此模型，请刷新目录或重新选择。');
    return { choice: key, upstream, info, source };
  }

  target(record, entry, model) {
    const choice = selectedChoice(this.host.store.index, entry);
    if (choice) return this.resolve(choice);
    const upstream = this.host.resolveLocalBridgeUpstream(record.id);
    if (!upstream) throw new Error('当前中转站没有可用连接。');
    return {
      choice: { relayId: relayId(upstream.baseUrl), model }, upstream,
      info: this.host.modelService.relayModel(record, model),
    };
  }

  forSend(record, entry, model, expected, shareHistoryWith) {
    const target = this.target(record, entry, model);
    if (expected !== undefined) {
      const view = validateModelChoice(expected);
      if (view.relayId !== target.choice.relayId || view.model !== target.choice.model) {
        throw new Error('发送目标已改变，请核对中转站和模型。');
      }
    }
    const previous = this.lastRelay(record, entry);
    if ((shareHistoryWith !== undefined || (previous && previous !== target.choice.relayId))
      && shareHistoryWith !== target.choice.relayId) {
      throw new Error('继续会把会话上下文发送到另一个中转站，请先确认目标。');
    }
    return target;
  }

  async set({ profileId, scope, threadId, choice, ...extra }) {
    const host = this.host;
    const record = host.store.selected;
    if (!record || profileId !== record.id || Object.keys(extra).length
      || (scope !== 'default' && scope !== 'thread')
      || (scope === 'thread' ? typeof threadId !== 'string' : threadId !== undefined)) {
      throw new Error('请指定当前连接和选择范围。');
    }
    const entry = scope === 'thread' ? host.store.thread(record, threadId) : null;
    if (entry?.archived || entry?.backgroundPermission) throw new Error('只能为可用的前台会话选择中转站。');
    const selection = choice === null ? null : this.resolve(choice).choice;
    await host.store.saveModelChoice(record, entry, selection);
    host.publish();
    return this.view(record, entry);
  }

  view(record, entry) {
    const choice = selectedChoice(this.host.store.index, entry);
    const activeProv = this.host.activeProviderView?.() ?? null;
    const fallbackRelayId = record?.settings?.baseUrl
      ? relayId(record.settings.baseUrl)
      : (activeProv ? (activeProv.engineKind === 'acp' ? relayId(`acp://${activeProv.id}`) : relayId(activeProv.baseUrl)) : null);
    const fallbackModel = record
      ? this.host.effectiveModel(record, entry?.id)
      : (activeProv?.defaultModel ?? null);
    const current = choice ?? (fallbackRelayId ? { relayId: fallbackRelayId, model: fallbackModel } : null);
    const sources = this.sources();
    const source = current ? sources.get(current.relayId) : null;
    const defaultChoice = this.host.store.index.defaultModelChoice ? { ...this.host.store.index.defaultModelChoice } : null;
    const defaultSource = defaultChoice ? sources.get(defaultChoice.relayId) : null;
    const last = record ? this.lastRelay(record, entry) : null;
    const running = entry?.id && this.host.runningTurns.has(entry.id) && this.host.conversationEngines?.get?.(entry.id);
    const engineKind = source?.engineKind ?? activeProv?.engineKind ?? 'codex';
    return {
      choice: current ? { ...current } : null,
      pinned: Boolean(entry?.modelChoice),
      relayName: source?.label ?? activeProv?.name ?? null,
      engineKind,
      wireApi: source?.wireApi ?? activeProv?.wireApi ?? 'responses',
      providerKind: source?.providerKind ?? activeProv?.kind ?? 'codex-relay',
      acpPreset: source?.acpPreset ?? activeProv?.acpPreset ?? null,
      isOfficial: source ? Boolean(source.isOfficial) : Boolean(activeProv?.isOfficial ?? (record?.settings?.baseUrl ? isOfficialBaseUrl(record.settings.baseUrl) : false)),
      isLocal: source ? Boolean(source.isLocal) : Boolean(activeProv?.isLocal ?? (record?.settings?.baseUrl ? isLocalBaseUrl(record.settings.baseUrl) : false)),
      capabilities: source?.capabilities ?? activeProv?.capabilities ?? ENGINE_CAPABILITIES[engineKind] ?? ENGINE_CAPABILITIES.codex,
      defaultIsOfficial: defaultSource ? Boolean(defaultSource.isOfficial) : (record?.settings?.baseUrl ? isOfficialBaseUrl(record.settings.baseUrl) : Boolean(activeProv?.isOfficial)),
      runningChoice: running ? { relayId: running.relayId, model: running.model } : null,
      defaultChoice,
      historyChangesRelay: Boolean(last && current && last !== current.relayId),
    };
  }

  lastRelay(record, entry) {
    if (!entry) return null;
    if (entry.contextRelayId) return entry.contextRelayId;
    const previous = Object.values(record.submissions ?? {}).findLast(item => item.threadId === entry.id && !item.kind);
    if (previous) return previous.relayId ?? relayId(record.settings.baseUrl);
    if (entry.forkSummary || entry.relayCard || this.host.items.get(entry.id)?.length) return relayId(record.settings.baseUrl);
    return null;
  }
}
