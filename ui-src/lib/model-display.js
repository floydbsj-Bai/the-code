// Official canonical model display-name mapping.
// UI-only presentation layer: underlying API / engine requests ALWAYS transmit the raw model ID verbatim.

export const MODEL_DISPLAY_PRESETS = Object.freeze({
  // OpenAI / Codex family
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6.3': 'GPT-6.3',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.2-codex': 'GPT-6.2 Codex',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
  'gpt-5.6-terra': 'GPT-5.6 Terra',
  'gpt-5.4': 'GPT-5.4',
  'gpt-5.4-mini': 'GPT-5.4 Mini',
  'gpt-5.4-nano': 'GPT-5.4 Nano',
  'gpt-5.3-codex': 'GPT-5.3 Codex',
  'gpt-5.2-codex': 'GPT-5.2 Codex',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5.1-codex': 'GPT-5.1 Codex',
  'gpt-5.1-codex-mini': 'GPT-5.1 Codex Mini',
  'gpt-5.1': 'GPT-5.1',
  'gpt-5-codex': 'GPT-5 Codex',
  'gpt-5-pro': 'GPT-5 Pro',
  'gpt-5-mini': 'GPT-5 Mini',
  'gpt-5-nano': 'GPT-5 Nano',
  'gpt-5': 'GPT-5',
  'gpt-4.1': 'GPT-4.1',
  'gpt-4.1-mini': 'GPT-4.1 Mini',
  'gpt-4.1-nano': 'GPT-4.1 Nano',
  'gpt-4o': 'GPT-4o',
  'gpt-4o-mini': 'GPT-4o Mini',
  'o4-mini': 'o4-mini',
  'o3-pro': 'o3 Pro',
  'o3-mini': 'o3-mini',
  'o3': 'o3',
  'o1-pro': 'o1 Pro',
  'o1-mini': 'o1-mini',
  'o1': 'o1',

  // Anthropic Claude family
  'claude-opus-4-7': 'Claude Opus 4.7',
  'claude-opus-4.7': 'Claude Opus 4.7',
  'claude-sonnet-4-7': 'Claude Sonnet 4.7',
  'claude-sonnet-4.7': 'Claude Sonnet 4.7',
  'claude-haiku-4-6': 'Claude Haiku 4.6',
  'claude-haiku-4.6': 'Claude Haiku 4.6',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-opus-4.6': 'Claude Opus 4.6',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-sonnet-4.6': 'Claude Sonnet 4.6',
  'claude-opus-4-5': 'Claude Opus 4.5',
  'claude-opus-4.5': 'Claude Opus 4.5',
  'claude-sonnet-4-5': 'Claude Sonnet 4.5',
  'claude-sonnet-4.5': 'Claude Sonnet 4.5',
  'claude-haiku-4-5': 'Claude Haiku 4.5',
  'claude-haiku-4.5': 'Claude Haiku 4.5',
  'claude-opus-4-1': 'Claude Opus 4.1',
  'claude-opus-4.1': 'Claude Opus 4.1',
  'claude-opus-4': 'Claude Opus 4',
  'claude-4-opus': 'Claude Opus 4',
  'claude-sonnet-4': 'Claude Sonnet 4',
  'claude-4-sonnet': 'Claude Sonnet 4',
  'claude-3-7-sonnet': 'Claude 3.7 Sonnet',
  'claude-3.7-sonnet': 'Claude 3.7 Sonnet',
  'claude-3-5-sonnet': 'Claude 3.5 Sonnet',
  'claude-3.5-sonnet': 'Claude 3.5 Sonnet',
  'claude-3-5-haiku': 'Claude 3.5 Haiku',
  'claude-3.5-haiku': 'Claude 3.5 Haiku',

  // Google Gemini family
  'gemini-3.1-pro': 'Gemini 3.1 Pro',
  'gemini-3.1-flash': 'Gemini 3.1 Flash',
  'gemini-3.0-pro': 'Gemini 3.0 Pro',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gemini-3.0-flash': 'Gemini 3.0 Flash',
  'gemini-3-flash': 'Gemini 3 Flash',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
  'gemini-2.0-flash': 'Gemini 2.0 Flash',
  'gemini-2.0-flash-lite': 'Gemini 2.0 Flash Lite',

  // DeepSeek family
  'deepseek-r1': 'DeepSeek R1',
  'deepseek-r1-0528': 'DeepSeek R1 (0528)',
  'deepseek-v3': 'DeepSeek V3',
  'deepseek-v3.1': 'DeepSeek V3.1',
  'deepseek-v3.2': 'DeepSeek V3.2',
  'deepseek-chat': 'DeepSeek Chat',
  'deepseek-reasoner': 'DeepSeek Reasoner',
  'deepseek-coder': 'DeepSeek Coder',
  'deepseek-coder-v2': 'DeepSeek Coder V2',

  // Qwen family
  'qwen3': 'Qwen3',
  'qwen3-coder': 'Qwen3 Coder',
  'qwen3-coder-plus': 'Qwen3 Coder Plus',
  'qwen3-coder-30b': 'Qwen3 Coder 30B',
  'qwen3-max': 'Qwen3 Max',
  'qwen3-235b': 'Qwen3 235B',
  'qwen2.5-coder': 'Qwen 2.5 Coder',
  'qwen2.5': 'Qwen 2.5',
  'qwq': 'QwQ',
  'qwq-32b': 'QwQ 32B',
  'qwen-max': 'Qwen Max',
  'qwen-plus': 'Qwen Plus',
  'qwen-turbo': 'Qwen Turbo',

  // Meta Llama / Ollama / Open-weights light-chat family
  'llama4': 'Llama 4',
  'llama4-scout': 'Llama 4 Scout',
  'llama4-maverick': 'Llama 4 Maverick',
  'llama3.3': 'Llama 3.3',
  'llama3.2': 'Llama 3.2',
  'llama3.1': 'Llama 3.1',
  'llama3': 'Llama 3',
  'gemma3': 'Gemma 3',
  'gemma2': 'Gemma 2',
  'phi4': 'Phi-4',
  'phi4-mini': 'Phi-4 Mini',
  'mistral': 'Mistral',
  'mistral-nemo': 'Mistral Nemo',
  'codestral': 'Codestral',
  'devstral': 'Devstral',
  'glm4': 'GLM-4',
  'glm-4.5': 'GLM-4.5',
  'kimi-k2': 'Kimi K2',
  'minimax-m1': 'MiniMax M1',

  // xAI Grok family
  'grok-4': 'Grok 4',
  'grok-3': 'Grok 3',
  'grok-3-mini': 'Grok 3 Mini',
});

const VENDOR_PREFIX_RE = /^(?:[a-z0-9._-]+\/)+/i;
const DATE_OR_CHANNEL_SUFFIX_RE = /(?:[-@](?:20\d{6}|20\d{2}-\d{2}-\d{2})|-latest|-preview(?:-\d{2}-\d{2})?|-exp(?:-\d{2}-\d{2})?)$/i;
const OLLAMA_TAG_RE = /:([a-z0-9._-]+)$/i;
const MODEL_SIZE_TAG_RE = /^\d+(?:\.\d+)?[bm]$/i;

export function resolvePresetModelDisplay(rawId) {
  if (typeof rawId !== 'string') return { displayName: '', matched: false };
  const trimmed = rawId.trim();
  if (!trimmed) return { displayName: '', matched: false };

  // Strip optional vendor namespace prefix (e.g. "openai/gpt-6.2-sol", "anthropic/claude-sonnet-4-5-20250929")
  const stripped = trimmed.replace(VENDOR_PREFIX_RE, '').toLowerCase();
  if (Object.hasOwn(MODEL_DISPLAY_PRESETS, stripped)) {
    return { displayName: MODEL_DISPLAY_PRESETS[stripped], matched: true };
  }

  // Handle Ollama colon tags (e.g. "qwen2.5-coder:32b", "llama3.3:latest", "deepseek-r1:14b")
  const tagMatch = stripped.match(OLLAMA_TAG_RE);
  if (tagMatch) {
    const baseName = stripped.slice(0, tagMatch.index);
    const tag = tagMatch[1].toLowerCase();
    if (baseName && Object.hasOwn(MODEL_DISPLAY_PRESETS, baseName)) {
      const baseDisplay = MODEL_DISPLAY_PRESETS[baseName];
      if (tag === 'latest') {
        return { displayName: baseDisplay, matched: true };
      }
      if (MODEL_SIZE_TAG_RE.test(tag)) {
        return { displayName: `${baseDisplay} ${tag.toUpperCase()}`, matched: true };
      }
      return { displayName: `${baseDisplay} (${tag})`, matched: true };
    }
  }

  // Strip optional trailing date / -latest / -preview / -exp suffix
  const base = stripped.replace(DATE_OR_CHANNEL_SUFFIX_RE, '');
  if (base && base !== stripped && Object.hasOwn(MODEL_DISPLAY_PRESETS, base)) {
    return { displayName: MODEL_DISPLAY_PRESETS[base], matched: true };
  }

  return { displayName: trimmed, matched: false };
}

export function isPresetModelDisplay(rawId) {
  return resolvePresetModelDisplay(rawId).matched;
}

export function formatModelDisplayName(rawId, catalogDisplayName = null) {
  if (typeof rawId !== 'string') return '';
  const trimmed = rawId.trim();
  if (!trimmed) return '';

  const preset = resolvePresetModelDisplay(trimmed);
  const customCatalog = typeof catalogDisplayName === 'string' ? catalogDisplayName.trim() : '';
  if (customCatalog) {
    const normRaw = trimmed.replace(VENDOR_PREFIX_RE, '').toLowerCase();
    const normCat = customCatalog.replace(VENDOR_PREFIX_RE, '').toLowerCase();
    // Respect human-friendly custom catalog names (e.g. "Relay B"), while upgrading machine IDs / prefixed IDs to official names
    if (normCat !== normRaw && !resolvePresetModelDisplay(customCatalog).matched) {
      return customCatalog;
    }
  }

  return preset.displayName;
}
