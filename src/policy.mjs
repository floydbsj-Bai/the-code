/**
 * Legacy compatibility shim over canonical V3 `src/v3/provider-policy.mjs`.
 *
 * `validateEndpoint` now follows the open V3 provider policy (allowing official OpenAI/Anthropic/Gemini
 * HTTPS endpoints and local loopback HTTP endpoints such as Ollama / LM Studio, while still strictly
 * blocking embedded credentials, query/hash parameters, and remote unencrypted HTTP).
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { windowsDeveloperPath } from './developer-tools.mjs';
import {
  ENGINE_ID,
  BROWSER_TOOL_GUARD,
  executionPolicy,
  validateKey,
  redact,
  validateProviderEndpoint,
  validateWireApi,
} from './v3/provider-policy.mjs';

export const PROVIDER = 'bai_relay';
export {
  ENGINE_ID,
  BROWSER_TOOL_GUARD,
  executionPolicy,
  validateKey,
  redact,
  validateProviderEndpoint,
  validateWireApi,
};

const LEGACY_OFFICIAL_DOMAINS = ['openai.com', 'chatgpt.com', 'openai.org'];

/**
 * Open V3 endpoint validation returning normalized base URL without trailing slash.
 * @param {string} value
 * @returns {string}
 */
export function validateEndpoint(value) {
  return validateProviderEndpoint(value).baseUrl;
}

/**
 * Historical 2.x relay-only endpoint validator retained solely for explicit legacy diagnostics.
 * @param {string} value
 * @returns {string}
 */
export function validateRelayEndpointLegacy(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('请填写中转 API 地址。');
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('中转地址格式无效。'); }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (url.protocol !== 'https:' || !host || url.username || url.password || url.search || url.hash) {
    throw new Error('中转地址必须使用 HTTPS，且不能包含登录信息、查询参数或片段。');
  }
  if (LEGACY_OFFICIAL_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))) {
    throw new Error('此客户端拒绝 OpenAI / ChatGPT 官方地址，请使用独立的中转地址。');
  }
  if (host === 'localhost' || host === '[::1]' || /^127\./.test(host)) {
    throw new Error('正式连接不接受本机回环地址。');
  }
  return url.href.replace(/\/$/, '');
}

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('连接设置无效。');
  const allowed = new Set(['baseUrl', 'model', 'workspacePath', 'apiKey', 'executionMode', 'reasoningEffort', 'contextWindow', 'autoCompactTokenLimit']);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new Error('连接设置包含不支持的字段。');
  const baseUrl = validateEndpoint(input.baseUrl);
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) throw new Error('请填写中转支持的模型 ID。');
  const workspacePath = typeof input.workspacePath === 'string' ? input.workspacePath.trim() : '';
  if (!path.isAbsolute(workspacePath) || /[\x00-\x1f]/.test(workspacePath)) throw new Error('工作目录必须是已存在的绝对路径。');
  if (workspacePath.split(/[\\/]+/).some(part => /^\.codex(?:-switcher)?$/i.test(part))) {
    throw new Error('请使用业务项目目录，不能把现有 Codex 的配置目录作为工作目录。');
  }
  if (input.executionMode !== undefined && !['read-only', 'project', 'full'].includes(input.executionMode)) throw new Error('执行权限选择无效。');
  const preferences = {};
  if (input.reasoningEffort != null && input.reasoningEffort !== '') {
    if (typeof input.reasoningEffort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.reasoningEffort)) throw new Error('推理档位无效。');
    preferences.reasoningEffort = input.reasoningEffort;
  }
  for (const field of ['contextWindow', 'autoCompactTokenLimit']) {
    const value = input[field];
    if (value == null || value === '') continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('上下文与压缩上限须为有效的正整数。');
    preferences[field] = value;
  }
  if (preferences.contextWindow && preferences.autoCompactTokenLimit > preferences.contextWindow) throw new Error('自动压缩阈值不能大于手动上下文上限。');
  return { baseUrl, model, workspacePath: path.normalize(workspacePath), ...(input.executionMode !== undefined ? { executionMode: input.executionMode } : {}), ...preferences };
}

export function profileId(settings) {
  return 'p-' + createHash('sha256').update(JSON.stringify([
    settings.baseUrl, settings.model,
  ])).digest('hex').slice(0, 24);
}

// Construct a fresh environment. Do not copy model keys, proxies, NODE_OPTIONS,
// CODEX_HOME, PATH additions or arbitrary configuration from the parent process.
export function engineEnvironment(parent, profileRoot, settings, apiKey, { packagePath } = {}) {
  const env = {};
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
    'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    'LANG', 'LC_ALL', 'TZ']);
  for (const [name, value] of Object.entries(parent)) {
    if (allowed.has(name.toUpperCase()) && typeof value === 'string') env[name] = value;
  }
  env.PATH = process.platform === 'win32'
    ? windowsDeveloperPath({ parentEnv: parent })
    : '/usr/local/bin:/usr/bin:/bin';
  if (packagePath) env.PATH = packagePath + path.delimiter + env.PATH;
  env.CODEX_HOME = profileRoot;
  env.BAI_AGENT_PROFILE_ROOT = profileRoot;
  env.BAI_RELAY_BASE_URL = settings.baseUrl;
  const endpoint = validateProviderEndpoint(settings.baseUrl);
  env.BAI_RELAY_API_KEY = apiKey ? validateKey(apiKey) : (endpoint.isLocal ? 'local-no-key' : validateKey(apiKey));
  env.RUST_LOG = 'error';
  return env;
}

export function renderConfig(settings, servers = [], { legacyReasoning = false, legacyRelayDefaults = false } = {}) {
  const str = JSON.stringify; // A JSON basic string is also a TOML basic string for these validated values.
  const policy = executionPolicy(settings);
  const compactLimit = settings.autoCompactTokenLimit
    ?? (legacyRelayDefaults ? undefined : Math.min(160000, settings.contextWindow ?? 160000));
  return `# Generated by Independent Agent. No account credentials are stored here.
model = ${str(settings.model)}
${legacyReasoning && settings.reasoningEffort ? `model_reasoning_effort = ${str(settings.reasoningEffort)}\n` : ''}${settings.contextWindow ? `model_context_window = ${settings.contextWindow}\n` : ''}${compactLimit ? `model_auto_compact_token_limit = ${compactLimit}\n` : ''}\
model_provider = "${PROVIDER}"
approval_policy = ${str(policy.approval)}
sandbox_mode = ${str(policy.sandbox)}
cli_auth_credentials_store = "ephemeral"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false
web_search = "disabled"

[model_providers.${PROVIDER}]
name = "Independent relay"
base_url = ${str(settings.baseUrl)}
env_key = "BAI_RELAY_API_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = ${legacyRelayDefaults ? 0 : 3}
stream_max_retries = ${legacyRelayDefaults ? 0 : 4}

[analytics]
enabled = false

[memories]
generate_memories = false
use_memories = false

[shell_environment_policy]
inherit = "core"
exclude = ["*KEY*", "*TOKEN*", "*SECRET*", "BAI_*", "OPENAI_*", "CODEX_*"]
experimental_use_profile = false${(settings.executionMode ?? 'project') === 'project' ? '\n\n[sandbox_workspace_write]\nnetwork_access = true' : ''}
` + servers.map(server => `
[mcp_servers.${str(server.id)}]
enabled = ${server.enabled}
required = false
startup_timeout_sec = 10
tool_timeout_sec = 60
default_tools_approval_mode = ${str(policy.mcp)}
${server.id === 'mc-62726f7773657230' ? BROWSER_TOOL_GUARD + '\n' : ''}\
${server.transport === 'stdio' ? `command = ${str(server.command)}\nargs = ${str(server.args)}` : `url = ${str(server.url)}${server.tokenEnv ? `\nbearer_token_env_var = ${str(server.tokenEnv)}` : ''}`}
`).join('');
}
