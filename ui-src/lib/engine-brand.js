// Extensible multi-engine brand & channel-color registry.
// Visual rule:
// - Icon shape follows the underlying engine / provider brand.
// - Icon color follows channel source across ALL engines:
//   * Relay / third-party proxy API -> neutral gray (`isRelay: true`, `channelType: 'relay'`)
//   * Official direct quota / local native engine -> foreground primary (`isRelay: false`, `channelType: 'official' | 'local'`)

export const ENGINE_BRANDS = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    iconId: 'i-engine-codex',
    officialDomains: Object.freeze(['openai.com', 'chatgpt.com', 'openai.org']),
    isLocalNative: false,
  }),
  'light-chat': Object.freeze({
    id: 'light-chat',
    label: '轻聊天',
    iconId: 'i-engine-light-chat',
    officialDomains: Object.freeze(['openai.com', 'anthropic.com', 'googleapis.com']),
    isLocalNative: false,
  }),
  openai: Object.freeze({
    id: 'openai',
    label: 'OpenAI',
    iconId: 'i-engine-codex',
    officialDomains: Object.freeze(['openai.com', 'chatgpt.com', 'openai.org']),
    isLocalNative: false,
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    label: 'Anthropic',
    iconId: 'i-engine-anthropic',
    officialDomains: Object.freeze(['anthropic.com', 'claude.ai']),
    isLocalNative: false,
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini',
    iconId: 'i-engine-gemini',
    officialDomains: Object.freeze(['googleapis.com', 'google.dev', 'ai.google.dev']),
    isLocalNative: false,
  }),
  ollama: Object.freeze({
    id: 'ollama',
    label: 'Ollama',
    iconId: 'i-engine-ollama',
    officialDomains: Object.freeze(['localhost', '127.0.0.1', '::1', '[::1]', 'ollama.com']),
    isLocalNative: true,
  }),
  acp: Object.freeze({
    id: 'acp',
    label: 'ACP',
    iconId: 'i-engine-acp',
    officialDomains: Object.freeze([]),
    isLocalNative: true,
  }),
  'claude-code': Object.freeze({
    id: 'claude-code',
    label: 'Claude Code',
    iconId: 'i-engine-anthropic',
    officialDomains: Object.freeze(['anthropic.com', 'claude.ai']),
    isLocalNative: true,
  }),
  agy: Object.freeze({
    id: 'agy',
    label: 'AGY',
    iconId: 'i-engine-agy',
    officialDomains: Object.freeze(['googleapis.com', 'antigravity.google', 'google.dev']),
    isLocalNative: true,
  }),
  opencode: Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    iconId: 'i-engine-acp',
    officialDomains: Object.freeze(['openai.com', 'anthropic.com', 'opencode.ai']),
    isLocalNative: true,
  }),
  'custom-acp': Object.freeze({
    id: 'custom-acp',
    label: '自定义 ACP',
    iconId: 'i-engine-acp',
    officialDomains: Object.freeze([]),
    isLocalNative: true,
  }),
});

const ENGINE_ALIASES = Object.freeze({
  codex: 'codex',
  'light-chat': 'light-chat',
  lightchat: 'light-chat',
  light_chat: 'light-chat',
  'direct-chat': 'light-chat',
  openai: 'openai',
  'openai-chat': 'openai',
  'openai-responses': 'openai',
  anthropic: 'anthropic',
  'anthropic-messages': 'anthropic',
  claude: 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  'google-gemini': 'gemini',
  ollama: 'ollama',
  'local-ollama': 'ollama',
  acp: 'acp',
  'claude-code': 'claude-code',
  claudecode: 'claude-code',
  claude_code: 'claude-code',
  agy: 'agy',
  antigravity: 'agy',
  opencode: 'opencode',
  'open-code': 'opencode',
  'custom-acp': 'custom-acp',
  custom_acp: 'custom-acp',
});

const ACP_SPECIFIC_BRANDS = new Set(['claude-code', 'agy', 'opencode', 'custom-acp']);

function parseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

function hostnameOf(rawUrl) {
  const parsed = parseUrl(rawUrl);
  return parsed ? parsed.hostname.toLowerCase().replace(/\.+$/, '') : '';
}

function normalizeEngineKey(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return '';
  if (Object.hasOwn(ENGINE_BRANDS, cleaned)) return cleaned;
  return ENGINE_ALIASES[cleaned] ?? '';
}

export function isLocalEndpoint(baseUrl) {
  const host = hostnameOf(baseUrl);
  if (!host) return false;
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '[::1]'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function isOfficialEndpoint(baseUrl, officialDomains = []) {
  const host = hostnameOf(baseUrl);
  if (!host) return false;
  return officialDomains.some(rawDomain => {
    const domain = String(rawDomain || '').trim().toLowerCase();
    if (!domain) return false;
    return host === domain || host.endsWith(`.${domain}`);
  });
}

function inferBrandFromWireAndUrl(wireApi, baseUrl) {
  if (wireApi === 'anthropic' || wireApi === 'anthropic-messages') return 'anthropic';
  if (wireApi === 'gemini' || wireApi === 'google-gemini') return 'gemini';
  if (wireApi === 'ollama') return 'ollama';
  if (wireApi === 'acp') return 'acp';

  const parsed = parseUrl(baseUrl);
  if (parsed) {
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
    if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) return 'gemini';
    if (isLocalEndpoint(baseUrl) && parsed.port === '11434') return 'ollama';
  }
  return '';
}

/**
 * Resolve engine brand icon, label, and channel color classification (`isRelay`) from either:
 * - A full application `state` object (`state.engine`, `state.settings`, `state.activeProvider`, `state.provider`)
 * - A single V3 provider or model-menu option object (`kind`, `engineKind`, `wireApi`, `baseUrl`, `preset`, `isOfficial`, `isRelay`)
 *
 * @param {any} stateOrTarget
 * @returns {{
 *   engineId: string,
 *   engineLabel: string,
 *   iconId: string,
 *   channelType: 'relay' | 'official' | 'local',
 *   isRelay: boolean,
 *   tooltip: string,
 * }}
 */
export function resolveEngineBrand(stateOrTarget) {
  const target = stateOrTarget && typeof stateOrTarget === 'object' ? stateOrTarget : null;
  const isStateLike = Boolean(
    target && (target.settings || target.engine || target.activeProvider || target.provider),
  );
  const provider = target?.activeProvider ?? target?.provider ?? (!isStateLike ? target : null);
  const settings = target?.settings ?? null;
  const engineObj = target?.engine ?? null;
  const choice = target?.choice ?? null;

  const baseUrl = String(
    provider?.baseUrl
      ?? target?.baseUrl
      ?? settings?.baseUrl
      ?? choice?.baseUrl
      ?? '',
  ).trim();

  const authMode = String(
    provider?.authMode
      ?? provider?.channelType
      ?? target?.authMode
      ?? target?.channelType
      ?? settings?.authMode
      ?? settings?.channelType
      ?? '',
  ).trim().toLowerCase();

  const wireApi = String(
    provider?.wireApi
      ?? target?.wireApi
      ?? engineObj?.wireApi
      ?? settings?.wireApi
      ?? choice?.wireApi
      ?? '',
  ).trim().toLowerCase();

  const presetKey = normalizeEngineKey(
    provider?.preset
      ?? provider?.acpPreset
      ?? provider?.config?.preset
      ?? target?.preset
      ?? target?.acpPreset
      ?? engineObj?.preset
      ?? settings?.acpPreset
      ?? choice?.preset
      ?? '',
  );

  // Resolve explicit brand candidate in specificity order (provider kind -> option/target -> engine -> settings -> choice).
  const rawCandidates = [
    provider?.kind,
    provider?.engineId,
    provider?.engineKind,
    target?.kind,
    target?.engineId,
    target?.engineKind,
    choice?.providerKind,
    choice?.engineId,
    choice?.engineKind,
    engineObj?.id,
    engineObj?.kind,
    settings?.engine,
    settings?.engineKind,
  ];

  let brandKey = '';
  for (const candidate of rawCandidates) {
    const normalized = normalizeEngineKey(candidate);
    if (normalized) {
      brandKey = normalized;
      break;
    }
  }

  // Refine generic `acp` with specific preset (`claude-code` / `agy` / `opencode` / `custom-acp`).
  if ((!brandKey || brandKey === 'acp') && presetKey && ACP_SPECIFIC_BRANDS.has(presetKey)) {
    brandKey = presetKey;
  }

  // Refine generic `light-chat` when explicit wireApi indicates a specific vendor protocol.
  if (brandKey === 'light-chat') {
    if (wireApi === 'anthropic' || wireApi === 'anthropic-messages') brandKey = 'anthropic';
    else if (wireApi === 'gemini' || wireApi === 'google-gemini') brandKey = 'gemini';
    else if (wireApi === 'ollama') brandKey = 'ollama';
  }

  // Infer from wireApi or distinctive vendor/local URL when no explicit engine/kind was specified.
  if (!brandKey) {
    brandKey = inferBrandFromWireAndUrl(wireApi, baseUrl) || 'codex';
  }

  const brand = ENGINE_BRANDS[brandKey] ?? ENGINE_BRANDS.codex;

  // Determine channelType (`relay` vs `official` vs `local`) & `isRelay` (gray vs foreground primary).
  const explicitIsRelay = typeof provider?.isRelay === 'boolean'
    ? provider.isRelay
    : (typeof target?.isRelay === 'boolean' ? target.isRelay : null);
  const explicitIsOfficial = typeof provider?.isOfficial === 'boolean'
    ? provider.isOfficial
    : (typeof target?.isOfficial === 'boolean' ? target.isOfficial : null);

  let channelType;
  if (authMode === 'relay' || authMode === 'proxy') {
    channelType = 'relay';
  } else if (authMode === 'local') {
    channelType = 'local';
  } else if (authMode === 'official' || authMode === 'direct') {
    channelType = 'official';
  } else if (explicitIsRelay !== null) {
    channelType = explicitIsRelay ? 'relay' : (brand.isLocalNative && (!baseUrl || isLocalEndpoint(baseUrl)) ? 'local' : 'official');
  } else if (explicitIsOfficial !== null) {
    channelType = explicitIsOfficial ? 'official' : 'relay';
  } else if (baseUrl) {
    if (isLocalEndpoint(baseUrl)) {
      channelType = 'local';
    } else if (isOfficialEndpoint(baseUrl, brand.officialDomains)) {
      channelType = 'official';
    } else {
      channelType = 'relay';
    }
  } else if (brand.isLocalNative) {
    channelType = 'local';
  } else {
    channelType = 'relay';
  }

  const isRelay = channelType === 'relay';
  const channelLabel = channelType === 'relay'
    ? '中转站通道'
    : (channelType === 'local' ? '本地引擎' : '官方额度');

  return {
    engineId: brand.id,
    engineLabel: brand.label,
    iconId: brand.iconId,
    channelType,
    isRelay,
    tooltip: `引擎：${brand.label} · ${channelLabel}`,
  };
}
