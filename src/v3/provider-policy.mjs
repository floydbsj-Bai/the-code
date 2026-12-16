/**
 * V3 Provider Endpoint & Engine Config Policy (Canonical Source of Truth).
 *
 * Unlike legacy 2.x relay-only policy, V3 opens up:
 * - Official OpenAI (`https://api.openai.com/v1`), Anthropic (`https://api.anthropic.com/v1`),
 *   and Google Gemini (`https://generativelanguage.googleapis.com/v1beta`)
 * - Any HTTPS OpenAI-compatible / multi-protocol relay
 * - Local loopback endpoints (`http://localhost:11434/v1`, `http://127.0.0.1:<port>/v1`, `http://[::1]:<port>/v1`)
 *   for Ollama, LM Studio, and vLLM.
 *
 * Still blocks embedded URL credentials, query/fragment injection, and unencrypted remote HTTP.
 * Decouples providers from `[baseUrl, model]` directory fingerprints.
 */
import path from 'node:path';
import { windowsDeveloperPath } from '../developer-tools.mjs';

export const ENGINE_ID = 'bai-agent 0.1.0 (Codex 0.162.1; relay-only)';
export const BROWSER_TOOL_GUARD = 'disabled_tools = ["browser_run_code_unsafe"]';
export const V3_CODEX_PROVIDER_KEY = 'thecode_provider';
export const SUPPORTED_WIRE_APIS = Object.freeze(['responses']);
export const ALL_SUPPORTED_WIRE_APIS = Object.freeze(['responses', 'openai-chat', 'anthropic', 'gemini', 'acp']);

const FORBIDDEN_CONFIG_SECRET_KEYS = new Set([
  'apiKey', 'api_key', 'secret', 'password', 'passwd', 'accessToken', 'access_token',
  'refreshToken', 'refresh_token', 'privateKey', 'private_key', 'bearerToken', 'nodeToken',
  'authToken', 'remoteToken', 'cloudToken',
]);

const PROVIDER_CONFIG_INT_BOUNDS = Object.freeze({
  contextWindow: [4096, 10_000_000],
  autoCompactTokenLimit: [4096, 10_000_000],
});

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function assertNoConfigSecretFields(obj, label = 'record', depth = 0) {
  if (depth > 16 || !obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      assertNoConfigSecretFields(obj[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_CONFIG_SECRET_KEYS.has(k) && typeof v === 'string' && v.trim()) {
      throw new Error(`数据库严禁写入明文密钥字段（${label}.${k}），请使用系统凭据保险箱。`);
    }
    if (v && typeof v === 'object') assertNoConfigSecretFields(v, `${label}.${k}`, depth + 1);
  }
}

/**
 * Resolve execution approval and sandbox policy from workspace settings.
 * @param {{ executionMode?: 'read-only' | 'project' | 'full', workspacePath?: string } | null | undefined} settings
 * @returns {{ approval: string, sandbox: string, sandboxPolicy: object, mcp: string }}
 */
export function executionPolicy(settings) {
  if (settings?.executionMode === 'full') {
    return { approval: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, mcp: 'auto' };
  }
  if (settings && (settings.executionMode ?? 'project') === 'project') {
    return {
      approval: 'on-request',
      sandbox: 'workspace-write',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [settings.workspacePath],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      mcp: 'auto',
    };
  }
  return { approval: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, mcp: 'prompt' };
}

/**
 * Validate a non-empty API key with no whitespace or control characters.
 * @param {string} value
 * @returns {string}
 */
export function validateKey(value) {
  if (typeof value !== 'string' || value.length < 4 || value.length > 16384 || /[\x00-\x20\x7f]/.test(value)) {
    throw new Error('密钥不能为空，也不能含空白或控制字符。');
  }
  return value;
}

/**
 * Redact known secrets and Bearer/credential fields recursively from strings, arrays, and objects.
 * @param {any} value
 * @param {string[]} [secrets]
 * @returns {any}
 */
export function redact(value, secrets = []) {
  if (typeof value === 'string') {
    let result = value;
    for (const secret of secrets) if (secret) result = result.split(secret).join('[已隐藏密钥]');
    return result.replace(/(Bearer\s+)[^\s"\\]+/gi, '$1[已隐藏密钥]');
  }
  if (Array.isArray(value)) return value.map(item => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /^(apiKey|authorization|access_token|refresh_token)$/i.test(k) ? '[已隐藏密钥]' : redact(v, secrets)]));
  }
  return value;
}

/**
 * Validate and whitelist provider config fields so arbitrary strings or secret objects
 * can never enter SQLite or corrupt generated TOML configs.
 * @param {any} raw
 * @returns {Record<string, number>}
 */
export function sanitizeProviderConfig(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('服务商扩展配置必须是普通对象。');
  }
  assertNoConfigSecretFields(raw, 'provider.config');
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(PROVIDER_CONFIG_INT_BOUNDS, key)) {
      throw new Error(`服务商配置包含不支持的字段：${key}`);
    }
    if (value == null) continue;
    const [min, max] = PROVIDER_CONFIG_INT_BOUNDS[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`服务商配置 ${key} 必须是 ${min} 到 ${max} 之间的整数。`);
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Validate a V3 provider endpoint URL.
 * Allows HTTPS everywhere (including official OpenAI/Anthropic/Gemini & custom relays)
 * and HTTP strictly on loopback hosts (Ollama / LM Studio / vLLM).
 * Still blocks embedded credentials, query/fragment injection, and unencrypted remote HTTP.
 * @param {string} value
 * @returns {{ baseUrl: string, isLocal: boolean, isOfficialOpenAI: boolean, host: string }}
 */
export function validateProviderEndpoint(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new Error('请填写有效的模型服务商 API 地址。');
  }
  let url;
  try { url = new URL(value.trim()); }
  catch { throw new Error('模型服务商 API 地址格式无效。'); }

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址不能包含登录凭据、查询参数或片段。');
  }
  const local = isLoopbackHost(host);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('远程 API 地址必须使用 HTTPS；仅本机回环地址（localhost / 127.0.0.1）允许 HTTP。');
  }
  const isOfficialOpenAI = host === 'api.openai.com' || host.endsWith('.openai.com');
  return {
    baseUrl: url.href.replace(/\/$/, ''),
    isLocal: local,
    isOfficialOpenAI,
    host,
  };
}

/**
 * Validate a V3 provider wire API protocol identifier across all supported engines.
 * @param {string} [wireApi]
 * @returns {'responses' | 'openai-chat' | 'anthropic' | 'gemini' | 'acp'}
 */
export function validateWireApi(wireApi = 'responses') {
  const normalized = String(wireApi ?? 'responses').trim().toLowerCase();
  if (!ALL_SUPPORTED_WIRE_APIS.includes(normalized)) {
    throw new Error(`不支持的模型接口协议："${normalized}"。支持：${ALL_SUPPORTED_WIRE_APIS.join(' / ')}。`);
  }
  return /** @type {'responses' | 'openai-chat' | 'anthropic' | 'gemini' | 'acp'} */ (normalized);
}

/**
 * Validate provider wire API compatibility with CodexAdapter (`codex-app-server v0.177.4`).
 * Empirical M0 finding: `codex-app-server 0.177.4` strictly requires `wire_api = "responses"`.
 * @param {string} [wireApi]
 * @returns {'responses'}
 */
export function assertCodexWireApi(wireApi = 'responses') {
  const normalized = String(wireApi || 'responses').trim().toLowerCase();
  if (normalized !== 'responses') {
    throw new Error(
      `Codex 引擎（v0.177.4）仅支持 OpenAI Responses 协议（wire_api="responses"），不支持 "${normalized}"。` +
      '本地 Ollama 请升级至支持 /v1/responses 的版本（>= v0.13.3），或切换至轻聊天直连通道。',
    );
  }
  return 'responses';
}

/**
 * Construct a clean isolated child environment for a V3 engine process.
 * Never copies parent process keys, proxies, NODE_OPTIONS, or foreign CODEX_HOME.
 * @param {{
 *   parentEnv?: Record<string, string | undefined>,
 *   codexHome: string,
 *   baseUrl: string,
 *   apiKey?: string,
 *   isLocal?: boolean,
 *   packagePath?: string | null,
 *   extraEnv?: Record<string, string>,
 * }} options
 * @returns {Record<string, string>}
 */
export function buildV3EngineEnv({
  parentEnv = process.env,
  codexHome,
  baseUrl,
  apiKey = '',
  isLocal = false,
  packagePath = null,
  extraEnv = {},
}) {
  const env = {};
  const allowed = new Set([
    'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
    'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    'LANG', 'LC_ALL', 'TZ',
  ]);
  for (const [name, value] of Object.entries(parentEnv)) {
    if (allowed.has(name.toUpperCase()) && typeof value === 'string') env[name] = value;
  }
  env.PATH = process.platform === 'win32'
    ? windowsDeveloperPath({ parentEnv })
    : '/usr/local/bin:/usr/bin:/bin';
  if (packagePath) env.PATH = packagePath + path.delimiter + env.PATH;

  env.CODEX_HOME = codexHome;
  env.THECODE_PROVIDER_BASE_URL = baseUrl;
  // Local endpoints (e.g. Ollama) may work without an API key; pass a benign placeholder if omitted.
  env.THECODE_PROVIDER_API_KEY = apiKey ? validateKey(apiKey) : (isLocal ? 'local-no-key' : validateKey(apiKey));
  env.RUST_LOG = 'error';
  Object.assign(env, extraEnv);
  return env;
}

/**
 * Render clean `config.toml` for a V3 CodexAdapter engine slot (never contains credentials).
 * @param {{
 *   baseUrl: string,
 *   model: string,
 *   workspacePath: string,
 *   executionMode?: 'read-only' | 'project' | 'full',
 *   reasoningEffort?: string | null,
 *   contextWindow?: number | null,
 *   autoCompactTokenLimit?: number | null,
 *   wireApi?: string,
 *   mcpServers?: object[],
 * }} settings
 * @returns {string}
 */
export function renderV3CodexConfig(settings) {
  const str = JSON.stringify;
  const wireApi = assertCodexWireApi(settings.wireApi ?? 'responses');
  const safeCfg = sanitizeProviderConfig({
    ...(settings.contextWindow != null ? { contextWindow: settings.contextWindow } : {}),
    ...(settings.autoCompactTokenLimit != null ? { autoCompactTokenLimit: settings.autoCompactTokenLimit } : {}),
  });
  const policy = executionPolicy({
    workspacePath: settings.workspacePath,
    executionMode: settings.executionMode ?? 'project',
  });
  const compactLimit = safeCfg.autoCompactTokenLimit
    ?? Math.min(160000, safeCfg.contextWindow ?? 160000);
  const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];

  return `# Generated by The Code V3. No credentials are stored here.
model = ${str(settings.model || 'gpt-5.4')}
${settings.reasoningEffort ? `model_reasoning_effort = ${str(settings.reasoningEffort)}\n` : ''}${safeCfg.contextWindow ? `model_context_window = ${safeCfg.contextWindow}\n` : ''}${compactLimit ? `model_auto_compact_token_limit = ${compactLimit}\n` : ''}\
model_provider = "${V3_CODEX_PROVIDER_KEY}"
approval_policy = ${str(policy.approval)}
sandbox_mode = ${str(policy.sandbox)}
cli_auth_credentials_store = "ephemeral"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false
web_search = "disabled"

[model_providers.${V3_CODEX_PROVIDER_KEY}]
name = "The Code Provider"
base_url = ${str(settings.baseUrl)}
env_key = "THECODE_PROVIDER_API_KEY"
wire_api = ${str(wireApi)}
requires_openai_auth = false
supports_websockets = false
request_max_retries = 3
stream_max_retries = 4

[analytics]
enabled = false

[memories]
generate_memories = false
use_memories = false

[shell_environment_policy]
inherit = "core"
exclude = ["*KEY*", "*TOKEN*", "*SECRET*", "THECODE_PROVIDER_*", "BAI_*", "OPENAI_*", "CODEX_*"]
experimental_use_profile = false${(settings.executionMode ?? 'project') === 'project' ? '\n\n[sandbox_workspace_write]\nnetwork_access = true' : ''}
` + servers.map(server => `
[mcp_servers.${str(server.id)}]
enabled = ${Boolean(server.enabled)}
required = false
startup_timeout_sec = 10
tool_timeout_sec = 60
default_tools_approval_mode = ${str(policy.mcp)}
${server.id === 'mc-62726f7773657230' ? BROWSER_TOOL_GUARD + '\n' : ''}\
${server.transport === 'stdio' ? `command = ${str(server.command)}\nargs = ${str(server.args ?? [])}` : `url = ${str(server.url)}${server.tokenEnv ? `\nbearer_token_env_var = ${str(server.tokenEnv)}` : ''}`}
`).join('');
}
