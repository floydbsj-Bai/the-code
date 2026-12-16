import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { copyText } from '@ui/messages.mjs';
import { mountRelayModelField } from '@ui/relay-models.mjs';
import {
  planSettingsSubmit,
  projectFocusAfterRepoint,
  projectFocusAfterResume,
  settingsOtherChanges,
  submitSettingsSave,
} from '@ui/workflow.mjs';
import { formatBuildBadge } from '../lib/thread-monitor.js';
import { formatModelDisplayName } from '../lib/model-display.js';
import { isLocalEndpoint, resolveEngineBrand } from '../lib/engine-brand.js';
import {
  SETTINGS_TAB_LABELS,
  filterSettingsSearch,
  normalizeSettingsTab,
} from '../lib/settings-catalog.js';
import { CustomSelect } from '../components/CustomSelect.jsx';
import { Icon } from '../components/Icons.jsx';
import { Switch } from '../components/Switch.jsx';
import { SettingsIcon } from '../components/SettingsIcons.jsx';
import { useModalFocus } from '../lib/modal-focus.js';
import {
  action,
  appearanceVersionSignal,
  archivedVersionSignal,
  bumpAppearanceVersion,
  busySignal,
  changeConversationDefault,
  channelOnlineSignal,
  clearFormDraft,
  closeActionSignal,
  componentsStateSignal,
  composerTransitionSignal,
  connectionStateOf,
  controlPendingSignal,
  conversationDefault,
  conversationDefaultsVersionSignal,
  draftTransitionSignal,
  formDraftKeyOf,
  getBridge,
  getState,
  hooks,
  hostStateSignal,
  isSettingsShellPage,
  notificationPermissionSignal,
  notifyPrefSignal,
  notifyStorageFailedSignal,
  pageSignal,
  pluginRuntimeSignal,
  providersSummarySignal,
  render,
  renderControls,
  savedExecutionMode,
  setNotifyPreference,
  setShowReadOnlyPermission,
  showReadOnlyPermissionSignal,
  setShowMultiRelayModels,
  showMultiRelayModelsSignal,
  settingsErrorSignal,
  settingsFeedbackSignal,
  settingsScopeSignal,
  settingsSearchSignal,
  settingsTabSignal,
  showKnowledge,
  showSettings,
  storeFormDraft,
  toast,
  ui,
} from '../store/app-store.js';

const ENGINE_MODE_CHOICES = [
  { value: 'codex', label: 'Codex 编程' },
  { value: 'light-chat', label: '轻聊天直连' },
  { value: 'acp', label: 'ACP 代理' },
];

const LIGHT_CHAT_PROTOCOLS = [
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-chat', label: 'OpenAI Chat · Ollama' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
];

const ACP_PRESETS = [
  { value: 'agy', label: 'Antigravity (agy acp)', command: 'agy', args: ['acp'], displayName: 'Antigravity' },
  { value: 'claude-code', label: 'Claude Code (claude-code-acp)', command: 'claude-code-acp', args: [], displayName: 'Claude Code' },
  { value: 'opencode', label: 'OpenCode (opencode acp)', command: 'opencode', args: ['acp'], displayName: 'OpenCode' },
  { value: 'custom-acp', label: '自定义 ACP 命令', command: '', args: [], displayName: '自定义 ACP' },
];

const COMPONENT_DEFINITIONS = [
  { kind: 'codex-engine', title: 'Codex 引擎 (codex-engine)' },
  { kind: 'playwright-chromium', title: '隔离浏览器 (playwright-chromium)' },
];

const COMPONENT_PHASE_LABELS = Object.freeze({
  queued: '准备中',
  starting: '准备中',
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  activating: '生效中',
  done: '已安装',
  installed: '已安装',
  completed: '已安装',
  cancelled: '已取消',
  error: '失败',
  failed: '失败',
});

function formatByteSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const EXECUTION_MODE_CHOICES = [
  { value: 'read-only', label: '只读审批' },
  { value: 'project', label: '项目内自动' },
  { value: 'full', label: '完全访问' },
];

const TOKEN_SCOPES = [
  { value: 'project', label: '项目内自动派单' },
  { value: 'full', label: '完全访问派单' },
  { value: 'readonly', label: '仅只读' },
];
const scopeLabel = value => TOKEN_SCOPES.find(scope => scope.value === value)?.label ?? '仅只读';

const EXECUTION_NOTES = {
  'read-only': '只读查看，修改文件或运行命令前先询问',
  project: '项目内自动读写与运行命令，越界时询问',
  full: '按当前系统用户权限直接执行，无目录隔离',
};

const GENERAL_EFFORT_CHOICES = [
  { value: null, label: '跟随默认', attr: 'default' },
  { value: 'low', label: '低', attr: 'low' },
  { value: 'medium', label: '标准', attr: 'medium' },
  { value: 'high', label: '高', attr: 'high' },
  { value: 'xhigh', label: '极高', attr: 'xhigh' },
];

const REASONING_EFFORT_CHOICES = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '标准' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '极高' },
];

const FONT_SIZE_CHOICES = [
  { value: 'normal', label: '标准 15px' },
  { value: 'comfort', label: '舒展 16px' },
];

const THEME_CARDS = [
  {
    id: 'light',
    title: '浅色 · 晶莹微白',
    bg: '#f9f9fa',
    pane: '#ffffff',
    line: '#e8e8ec',
    bar: '#d4d4da',
    accent: '#1d1c1a',
  },
  {
    id: 'dark',
    title: '深色 · 温润炭灰',
    bg: '#131312',
    pane: '#191918',
    line: '#2a2927',
    bar: '#383632',
    accent: '#eeede9',
  },
  {
    id: 'system',
    title: '跟随系统',
    split: true,
  },
];

const EFFORT_LABELS = {
  low: '低',
  medium: '标准',
  high: '高',
  xhigh: '极高',
};

function formatRelativeUsed(iso) {
  if (!iso) return '未使用';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return '未使用';
  if (diffSec < 45) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function buildMcpConfigJson({ scriptPath, baseUrl, tokenValue }) {
  const normalizedScript = String(scriptPath || '<data-root>/bridge/local-bridge-mcp.mjs').replace(/\\/g, '/');
  return JSON.stringify({
    mcpServers: {
      'thecode-local': {
        command: 'node',
        args: [normalizedScript],
        env: {
          THECODE_LOCAL_URL: baseUrl || 'http://127.0.0.1:47891',
          THECODE_LOCAL_TOKEN: tokenValue,
        },
      },
    },
  }, null, 2);
}

function SettingsGroup({ title, actionNode = null, id, children }) {
  return (
    <div class="s-group" id={id}>
      {title || actionNode ? (
        <div class="s-group-head">
          {title ? <div class="s-group-title">{title}</div> : <span />}
          {actionNode}
        </div>
      ) : null}
      <div class="s-card">{children}</div>
    </div>
  );
}

function SettingsRow({ icon, label, labelId, labelFor, desc, descId, control }) {
  return (
    <div class="s-row">
      <div class="s-row-main">
        {icon ? (
          <span class="s-row-icon">
            <SettingsIcon name={icon} size={16} />
          </span>
        ) : null}
        <div class="s-row-text">
          {labelFor ? (
            <label id={labelId} for={labelFor} class="s-row-label">{label}</label>
          ) : (
            <div id={labelId} class="s-row-label">{label}</div>
          )}
          {desc ? <div id={descId} class="s-row-desc">{desc}</div> : null}
        </div>
      </div>
      <div class="s-row-ctrl">{control}</div>
    </div>
  );
}

function WriterSettings({ capacity, disabled }) {
  const { setting, limit, maximum, running, fixed, blocked, issue } = capacity;
  const automatic = setting === 'auto';
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const locked = disabled || fixed || Boolean(issue);
  const count = Number(draft ?? limit);
  const inRange = Number.isInteger(count) && count > 0 && count <= maximum;
  const status = issue || error || (blocked === 'memory' ? '可用内存不足，暂缓新增写入。'
    : running > limit ? `已有 ${running} 项在写入，正在运行的任务会继续。`
    : running ? `正在写入 ${running} 项。` : '');

  async function save(next) {
    setDraft(null);
    if (locked) return;
    if (next !== 'auto' && (!Number.isSafeInteger(next) || next < 1 || next > maximum)) {
      setError(`请输入 1 到 ${maximum} 之间的整数，原上限已保留。`);
      return;
    }
    setError('');
    if (next !== setting) await action('setWriteConcurrency', { setting: next }, { onError: setError });
  }

  return (
    <>
      <SettingsRow
        icon="sliders"
        label="同时写入的任务数"
        control={(
          <div class="s-seg writer-mode" role="group" aria-label="同时写入的任务数">
            {[[true, '自动'], [false, '自定']].map(([auto, label]) => (
              <button key={label} type="button" class={`s-seg-btn${automatic === auto ? ' is-active' : ''}`}
                aria-pressed={String(automatic === auto)} disabled={locked}
                onMouseDown={e => e.preventDefault()} onClick={() => void save(auto ? 'auto' : count)}>{label}</button>
            ))}
          </div>
        )}
      />
      <SettingsRow
        label={automatic || fixed ? '本机当前上限' : '并行上限'}
        desc={(
          <>
            {fixed ? '启动参数已指定上限。' : ''}只读会话不占用写入名额。
            <span class={error || issue ? 'writer-error' : ''} role="status">{status}</span>
          </>
        )}
        control={automatic || fixed ? <output class="writer-count">{limit} 项</output> : (
          <div class="writer-stepper" role="group" aria-label="并行上限">
            <button type="button" aria-label="减少写入任务数" disabled={locked || !inRange || count <= 1}
              onMouseDown={e => e.preventDefault()} onClick={() => void save(count - 1)}>−</button>
            <input type="number" inputMode="numeric" aria-label="同时写入的任务上限"
              min={1} max={maximum} step={1} disabled={locked} value={draft ?? limit}
              onInput={e => setDraft(e.currentTarget.value)}
              onBlur={() => { if (draft !== null) void save(count); }}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); setError(''); }
              }}
            />
            <button type="button" aria-label="增加写入任务数" disabled={locked || !inRange || count >= maximum}
              onMouseDown={e => e.preventDefault()} onClick={() => void save(count + 1)}>＋</button>
          </div>
        )}
      />
    </>
  );
}

function RemoteNodeSection({ remoteNode, online }) {
  const configured = Boolean(remoteNode?.hasToken && remoteNode?.gatewayUrl);
  const enabled = Boolean(remoteNode?.enabled);
  const connected = Boolean(remoteNode?.connected);
  const connecting = Boolean(remoteNode?.connecting);
  const lastError = remoteNode?.lastError || '';

  const [editing, setEditing] = useState(false);
  const [gatewayUrl, setGatewayUrl] = useState(remoteNode?.gatewayUrl || '');
  const [nodeToken, setNodeToken] = useState('');
  const [deviceName, setDeviceName] = useState(remoteNode?.deviceName || '');
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!editing) {
      setGatewayUrl(remoteNode?.gatewayUrl || '');
      setDeviceName(remoteNode?.deviceName || '');
    }
  }, [remoteNode?.gatewayUrl, remoteNode?.deviceName, editing]);

  const showForm = !configured || editing;
  const errorMessage = localError || lastError;
  const statusClass = connected ? 'is-ok' : (errorMessage && enabled) ? 'is-err' : '';
  const statusText = connected ? '已连接' : connecting ? '连接中' : (enabled && errorMessage) ? '异常' : '未启用';

  async function handleToggle(next) {
    if (busy || !online) return;
    setLocalError('');
    if (next && !configured) {
      setEditing(true);
      setLocalError('请先填写网关地址和配对令牌。');
      return;
    }
    setBusy(true);
    try {
      await action('remoteNodeSetEnabled', { enabled: Boolean(next) }, { onError: msg => setLocalError(msg) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(e) {
    e?.preventDefault?.();
    if (busy || !online) return;
    const url = gatewayUrl.trim();
    const tok = nodeToken.trim();
    const name = deviceName.trim();
    if (!url) { setLocalError('请填写有效的 wss:// 网关地址。'); return; }
    if (!configured && !tok) { setLocalError('请粘贴配对令牌（至少 16 位）。'); return; }
    setLocalError('');
    setBusy(true);
    try {
      let failed = false;
      const payload = {
        gatewayUrl: url,
        ...(tok ? { nodeToken: tok } : {}),
        ...(name ? { deviceName: name } : {}),
        enabled: true,
      };
      await action('remoteNodeConfigure', payload, {
        onError: msg => { failed = true; setLocalError(msg); },
      });
      if (!failed) {
        setNodeToken('');
        setEditing(false);
        toast('远程节点配置已保存');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnectForget() {
    if (busy || !online) return;
    setLocalError('');
    setBusy(true);
    try {
      let failed = false;
      await action('remoteNodeDisconnect', { forgetToken: true }, {
        onError: msg => { failed = true; setLocalError(msg); },
      });
      if (!failed) {
        setNodeToken('');
        setEditing(false);
        toast('已断开并清除配对令牌');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsGroup
      id="remote-node-section"
      title="手机轻遥控（外连网关）"
      actionNode={configured ? (
        <button
          id="remote-node-toggle-edit"
          type="button"
          class="settings-ghost-btn"
          disabled={!online || busy}
          onClick={() => { setEditing(v => !v); setLocalError(''); }}
        >
          {editing ? '收起' : '修改配置'}
        </button>
      ) : null}
    >
      <SettingsRow
        icon="pulse"
        label="远程节点"
        labelId="remote-node-enabled-label"
        labelFor="remote-node-enabled"
        control={(
          <div class="settings-inline-actions">
            <span id="remote-node-status-pill" class={`s-status-pill ${statusClass}`}>
              <span class="s-status-dot" />
              <span>{statusText}</span>
            </span>
            <Switch
              id="remote-node-enabled"
              checked={enabled}
              disabled={!online || busy}
              labelledBy="remote-node-enabled-label"
              onChange={(val, { programmatic } = {}) => {
                if (!programmatic) void handleToggle(val);
              }}
            />
          </div>
        )}
      />

      {errorMessage ? (
        <div id="remote-node-error" class="s-remote-error-bar" role="alert">
          <span>{errorMessage}</span>
          {configured && enabled ? (
            <button
              type="button"
              class="s-outline-btn"
              disabled={!online || busy}
              onClick={() => void handleToggle(true)}
            >
              立即重连
            </button>
          ) : null}
        </div>
      ) : null}

      {!showForm ? (
        <div class="s-row">
          <div class="s-row-text t-mono settings-muted-sm" style="word-break: break-all;">
            {`${remoteNode.gatewayUrl}  ·  ${remoteNode.deviceName || 'The Code Desktop'}  ·  ${remoteNode.tokenPreview || '••••'}`}
          </div>
          <div class="s-row-ctrl">
            <button
              id="remote-node-forget"
              type="button"
              class="s-danger-soft-btn"
              disabled={!online || busy}
              onClick={() => void handleDisconnectForget()}
            >
              断开并清除令牌
            </button>
          </div>
        </div>
      ) : (
        <form class="s-remote-form" onSubmit={handleSave}>
          <div class="s-remote-field">
            <label for="remote-node-url">网关地址</label>
            <input
              id="remote-node-url"
              type="url"
              placeholder="wss://你的域名/ws/node"
              value={gatewayUrl}
              disabled={!online || busy}
              onInput={e => setGatewayUrl(e.currentTarget.value)}
            />
          </div>
          <div class="s-remote-field">
            <label for="remote-node-token">配对令牌</label>
            <input
              id="remote-node-token"
              type="password"
              autoComplete="off"
              placeholder={configured ? '留空则沿用已保存令牌' : '粘贴节点令牌（至少 16 位）'}
              value={nodeToken}
              disabled={!online || busy}
              onInput={e => setNodeToken(e.currentTarget.value)}
            />
          </div>
          <div class="s-remote-field">
            <label for="remote-node-device">设备名称</label>
            <input
              id="remote-node-device"
              type="text"
              maxLength={64}
              placeholder="The Code Desktop"
              value={deviceName}
              disabled={!online || busy}
              onInput={e => setDeviceName(e.currentTarget.value)}
            />
          </div>
          <div class="s-remote-actions">
            {configured ? (
              <button
                type="button"
                class="s-danger-soft-btn"
                disabled={!online || busy}
                onClick={() => void handleDisconnectForget()}
              >
                断开并清除令牌
              </button>
            ) : null}
            <button
              id="remote-node-save"
              type="submit"
              class="s-primary-btn s-primary-btn-sm"
              disabled={!online || busy}
            >
              {busy ? '保存中…' : (configured ? '保存配置' : '保存并连接')}
            </button>
          </div>
        </form>
      )}
    </SettingsGroup>
  );
}

/**
 * Plugin lazy-registration, runtime status, and fault isolation strip shown in the Extensions tab.
 * @param {{
 *   runtime: object | null,
 *   isolation: object | null,
 *   online?: boolean,
 *   busyPluginId?: string,
 *   onStart?: (pluginId: string) => void,
 *   onStop?: (pluginId: string) => void,
 * }} props
 */
export function PluginRuntimePanel({ runtime, isolation, online = true, busyPluginId = '', onStart, onStop }) {
  const registered = Array.isArray(runtime?.registered) ? runtime.registered : [];
  const running = Array.isArray(runtime?.running) ? runtime.running : [];
  const faulted = Array.isArray(runtime?.faulted) ? runtime.faulted : [];

  const rowsMap = new Map();
  const upsert = (entry, status) => {
    const id = typeof entry === 'string' ? entry : (entry?.id || entry?.pluginId || entry?.name || '');
    if (!id) return;
    const prev = rowsMap.get(id) ?? { id, name: id, status: 'registered', error: '' };
    rowsMap.set(id, {
      ...prev,
      id,
      name: (typeof entry === 'object' && entry?.name) ? entry.name : prev.name,
      status,
      error: (typeof entry === 'object' && (entry?.error || entry?.lastError || entry?.reason))
        ? String(entry.error || entry.lastError || entry.reason)
        : prev.error,
    });
  };
  for (const item of registered) upsert(item, 'registered');
  for (const item of running) upsert(item, 'running');
  for (const item of faulted) upsert(item, 'faulted');
  const rows = [...rowsMap.values()];

  const isolationBadge = isolation?.isolationLevel || isolation?.sandboxMechanism || '按需懒启动';

  return (
    <div id="plugin-runtime-panel" class="s-card plugin-runtime-panel" data-plugin-runtime="">
      <div class="plugin-runtime-head">
        <div class="plugin-runtime-counts">
          <span class="s-row-label">插件运行隔离</span>
          <span class="settings-chip">{isolationBadge}</span>
          <span class="settings-chip" data-plugin-count="registered">{`懒注册 ${registered.length}`}</span>
          <span class="settings-chip is-teal" data-plugin-count="running">{`运行中 ${running.length}`}</span>
          <span class={`settings-chip${faulted.length ? ' is-danger' : ''}`} data-plugin-count="faulted">
            {`已隔离故障 ${faulted.length}`}
          </span>
        </div>
      </div>
      {rows.length > 0 ? (
        <div class="plugin-runtime-list">
          {rows.map(item => {
            const isBusy = busyPluginId === item.id;
            const statusClass = item.status === 'running' ? 'is-ok' : item.status === 'faulted' ? 'is-err' : '';
            const statusLabel = item.status === 'running' ? '运行中' : item.status === 'faulted' ? '故障已隔离' : '懒注册';
            return (
              <div key={item.id} class="s-row plugin-runtime-row" data-plugin-id={item.id}>
                <div class="s-row-text">
                  <div class="settings-token-title-line">
                    <span class="s-row-label">{item.name}</span>
                    <span class={`s-status-pill ${statusClass}`}>
                      <span class="s-status-dot" />
                      <span>{statusLabel}</span>
                    </span>
                  </div>
                  {item.error ? (
                    <div class="plugin-runtime-error" role="alert">{item.error}</div>
                  ) : null}
                </div>
                <div class="s-row-ctrl settings-inline-actions">
                  {item.status === 'running' ? (
                    <button
                      type="button"
                      class="s-outline-btn"
                      disabled={!online || isBusy}
                      onClick={() => onStop?.(item.id)}
                    >
                      {isBusy ? '停止中…' : '停止'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="s-outline-btn"
                      disabled={!online || isBusy}
                      onClick={() => onStart?.(item.id)}
                    >
                      {isBusy ? '启动中…' : '启动'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * On-demand runtime components manager inside Settings -> Data tab (never adds a 9th tab).
 * @param {{
 *   componentsState: object | null,
 *   runtimeRoot?: string,
 *   online?: boolean,
 *   busyKind?: string,
 *   localErrors?: Record<string, { message: string, code: string }>,
 *   checksumsFile?: string,
 *   onOpenCacheDir?: (dir: string) => void,
 *   onPickChecksums?: () => void,
 *   onInstall?: (kind: string) => void,
 *   onCancel?: (kind: string) => void,
 *   onVerify?: (kind: string) => void,
 * }} props
 */
export function ComponentsManagerGroup({
  componentsState,
  runtimeRoot = '',
  online = true,
  busyKind = '',
  localErrors = {},
  checksumsFile = '',
  onOpenCacheDir,
  onPickChecksums,
  onInstall,
  onCancel,
  onVerify,
}) {
  const cacheDir = componentsState?.cacheDir
    || componentsState?.componentsDir
    || (runtimeRoot ? `${runtimeRoot}/components` : '—');
  const rawCompMap = componentsState?.components ?? componentsState?.items;
  const compMap = rawCompMap && typeof rawCompMap === 'object' ? rawCompMap : {};
  const downloadsMap = componentsState?.activeDownloads && typeof componentsState.activeDownloads === 'object'
    ? componentsState.activeDownloads
    : {};

  return (
    <SettingsGroup title="按需运行组件" id="components-settings">
      <div class="s-row">
        <div class="s-row-text">
          <div class="s-row-label">组件缓存目录</div>
          <div id="components-cache-dir" class="s-row-desc t-mono">{cacheDir}</div>
          {checksumsFile ? (
            <div class="s-row-desc t-mono">{`校验清单：${checksumsFile}`}</div>
          ) : null}
        </div>
        <div class="s-row-ctrl settings-inline-actions">
          {cacheDir && cacheDir !== '—' && onOpenCacheDir ? (
            <button
              id="open-components-dir"
              type="button"
              class="s-outline-btn"
              onClick={() => onOpenCacheDir(cacheDir)}
            >
              打开缓存目录
            </button>
          ) : null}
          <button
            id="choose-checksums-file"
            type="button"
            class="s-outline-btn"
            onClick={() => onPickChecksums?.()}
          >
            选择校验清单 JSON
          </button>
        </div>
      </div>

      {COMPONENT_DEFINITIONS.map(def => {
        const info = compMap[def.kind] ?? null;
        const prog = downloadsMap[def.kind] ?? null;
        const localErr = localErrors[def.kind] ?? null;
        const activePhase = prog?.phase || '';
        const isDownloading = busyKind === def.kind
          || ['queued', 'starting', 'downloading', 'verifying', 'extracting', 'activating'].includes(activePhase);
        const isInstalled = !isDownloading && (info?.status === 'installed' || ['done', 'installed', 'completed'].includes(activePhase));
        const isCorrupted = !isDownloading && info?.status === 'corrupted';
        const percent = Math.max(0, Math.min(100, Math.round(Number(prog?.percent) || 0)));
        const errText = localErr?.message || prog?.error || (isCorrupted ? (info?.reason || '组件 SHA-256 校验未通过') : '');
        const errCode = localErr?.code || prog?.errorCode || '';
        const needsChecksum = errCode === 'COMPONENT_CHECKSUM_REQUIRED' || errText.includes('COMPONENT_CHECKSUM_REQUIRED');

        const pillClass = isInstalled ? 'is-ok' : isDownloading ? 'is-info' : (isCorrupted || errText) ? 'is-err' : '';
        const pillText = isDownloading
          ? (COMPONENT_PHASE_LABELS[activePhase] || '下载中')
          : isInstalled
            ? '已安装'
            : isCorrupted
              ? '校验异常'
              : '未安装';

        return (
          <div key={def.kind} class="s-row component-item-row" data-component-kind={def.kind}>
            <div class="component-item-main">
              <div class="component-item-head">
                <div class="settings-token-title-line">
                  <span class="s-row-label">{def.title}</span>
                  <span class={`s-status-pill ${pillClass}`} data-component-status={def.kind}>
                    <span class="s-status-dot" />
                    <span>{pillText}</span>
                  </span>
                </div>
                <div class="settings-inline-actions">
                  {isDownloading ? (
                    <button
                      type="button"
                      class="s-outline-btn"
                      data-component-cancel={def.kind}
                      onClick={() => onCancel?.(def.kind)}
                    >
                      取消
                    </button>
                  ) : isInstalled ? (
                    <button
                      type="button"
                      class="s-outline-btn"
                      data-component-verify={def.kind}
                      disabled={!online || Boolean(busyKind)}
                      onClick={() => onVerify?.(def.kind)}
                    >
                      重新校验
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="s-primary-btn s-primary-btn-sm"
                      data-component-install={def.kind}
                      disabled={!online || Boolean(busyKind)}
                      onClick={() => onInstall?.(def.kind)}
                    >
                      {isCorrupted || errText ? '重试下载' : '下载组件'}
                    </button>
                  )}
                </div>
              </div>

              {isDownloading ? (
                <div class="component-progress-wrap">
                  <div class="component-progress-meta">
                    <span class="component-progress-phase">{COMPONENT_PHASE_LABELS[activePhase] || '下载中'}</span>
                    <span class="component-progress-stats mono">
                      {prog?.totalBytes > 0
                        ? `${formatByteSize(prog.receivedBytes)} / ${formatByteSize(prog.totalBytes)} · ${percent}%`
                        : `${percent}%`}
                    </span>
                  </div>
                  <div class="component-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                    <div class="component-progress-fill" style={{ width: `${percent}%` }} />
                  </div>
                </div>
              ) : null}

              {errText ? (
                <div class="component-error-box" role="alert">
                  <span>{errText}</span>
                  {needsChecksum ? (
                    <button
                      type="button"
                      class="s-outline-btn"
                      onClick={() => onPickChecksums?.()}
                    >
                      选择校验清单 JSON
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </SettingsGroup>
  );
}

export function SettingsPage() {
  void archivedVersionSignal.value;
  void notificationPermissionSignal.value;
  void settingsScopeSignal.value;
  void conversationDefaultsVersionSignal.value;
  const appearanceVersion = appearanceVersionSignal.value;
  const providersSummary = providersSummarySignal.value;
  const pluginRuntime = pluginRuntimeSignal.value;
  const componentsState = componentsStateSignal.value;

  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const activeTab = settingsTabSignal.value;
  const searchQuery = settingsSearchSignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  const controlPending = controlPendingSignal.value;
  const composerTransition = composerTransitionSignal.value;
  const draftTransition = draftTransitionSignal.value;
  const feedback = settingsFeedbackSignal.value;
  const errorText = settingsErrorSignal.value;
  const notifyEnabled = notifyPrefSignal.value;
  const notifyStorageFailed = notifyStorageFailedSignal.value;

  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [executionMode, setExecutionMode] = useState('project');
  const [selectedProfile, setSelectedProfile] = useState('');
  const [forgetKeyArmed, setForgetKeyArmed] = useState(false);
  const [showAdvancedConn, setShowAdvancedConn] = useState(false);
  const [updateStatus, setUpdateStatus] = useState({ text: '', links: [] });
  const [themeMode, setThemeMode] = useState(
    () => hooks.appearanceUI?.themeMode ?? document.documentElement.dataset.themeMode ?? document.documentElement.dataset.theme ?? 'light'
  );
  const [readingFontSize, setReadingFontSize] = useState(
    () => hooks.appearanceUI?.fontSize ?? document.documentElement.dataset.fontSize ?? 'normal'
  );
  const closeAction = closeActionSignal.value;

  // 多引擎配置状态（Codex / 轻聊天直连 / ACP）
  const [engineMode, setEngineMode] = useState('codex');
  const [providersList, setProvidersList] = useState([]);
  const [acpConfigsList, setAcpConfigsList] = useState([]);
  const [engineActionBusy, setEngineActionBusy] = useState(false);
  const [relayProbeBusy, setRelayProbeBusy] = useState('');
  const [diagExportBusy, setDiagExportBusy] = useState(false);
  const [diagExportNote, setDiagExportNote] = useState('');

  // 轻聊天直连表单状态
  const [lcName, setLcName] = useState('');
  const [lcWireApi, setLcWireApi] = useState('openai-responses');
  const [lcBaseUrl, setLcBaseUrl] = useState('');
  const [lcModel, setLcModel] = useState('');
  const [lcApiKey, setLcApiKey] = useState('');
  const [lcModels, setLcModels] = useState([]);
  const [lcModelsLoading, setLcModelsLoading] = useState(false);
  const [lcFeedback, setLcFeedback] = useState('');
  const [lcError, setLcError] = useState('');

  // ACP 代理表单状态
  const [acpPreset, setAcpPreset] = useState('agy');
  const [acpName, setAcpName] = useState('');
  const [acpCommand, setAcpCommand] = useState('');
  const [acpArgs, setAcpArgs] = useState('');
  const [acpFeedback, setAcpFeedback] = useState('');
  const [acpError, setAcpError] = useState('');

  // 按需运行组件状态
  const [componentBusyKind, setComponentBusyKind] = useState('');
  const [componentErrors, setComponentErrors] = useState({});
  const [checksumsFile, setChecksumsFile] = useState('');

  // 插件运行隔离状态与 Portal 挂载点
  const [pluginIsolation, setPluginIsolation] = useState(null);
  const [pluginBusyId, setPluginBusyId] = useState('');
  const [extPortalTarget, setExtPortalTarget] = useState(null);

  // 受限本地接口交互状态
  const [bridgeBusy, setBridgeBusy] = useState(false);
  const [bridgeClients, setBridgeClients] = useState([]);
  const [bridgeClientsBusy, setBridgeClientsBusy] = useState('');
  const [showRevoked, setShowRevoked] = useState(false);
  const [tokenModal, setTokenModal] = useState(null); // null | 'create' | 'edit' | 'reveal' | 'revoke'
  const [editingTokenId, setEditingTokenId] = useState(null);
  const [newTokenName, setNewTokenName] = useState('Local MCP Client');
  const [newTokenScope, setNewTokenScope] = useState('project');
  const [newTokenAllowAll, setNewTokenAllowAll] = useState(true);
  const [newTokenAdvancedOpen, setNewTokenAdvancedOpen] = useState(false);
  const [newTokenModel, setNewTokenModel] = useState('gpt-6.2-sol');
  const [newTokenEffort, setNewTokenEffort] = useState('xhigh');
  const [newTokenLimit, setNewTokenLimit] = useState('50');
  const [tokenModalError, setTokenModalError] = useState('');
  const [justCreated, setJustCreated] = useState(null);
  const [pendingRevoke, setPendingRevoke] = useState(null);

  const pageRef = useRef(null);
  const baseUrlRef = useRef(null);
  const modelRef = useRef(null);
  const apiKeyRef = useRef(null);
  const workspaceRef = useRef(null);
  const modelOptionsRef = useRef(null);
  const modelsRefreshRef = useRef(null);
  const catalogStatusRef = useRef(null);
  const forgetTimerRef = useRef(null);
  const bridgeModalRef = useRef(null);

  useModalFocus(bridgeModalRef, Boolean(tokenModal), {
    initialSelector: tokenModal === 'reveal'
      ? '#bridge-copy-raw-token'
      : tokenModal === 'revoke'
        ? '#bridge-revoke-cancel'
        : '#bridge-token-name',
    deps: [tokenModal],
  });

  const formStateRef = useRef({});
  formStateRef.current = { baseUrl, model, apiKey, workspace, executionMode };

  const hasSearch = Boolean(searchQuery.trim());
  const inSettingsShell = isSettingsShellPage(page);
  const isVisible = page === 'settings' || (inSettingsShell && hasSearch);
  const showingConnection = page === 'settings' && !hasSearch && activeTab === 'connection';

  const settingsDraftIdentity = () => ({ kind: 'form', formId: 'settings', scopeId: ui.settingsScope });

  const captureSettingsDraft = (overrides = {}) => {
    if (!ui.settingsLoaded) return;
    const f = { ...formStateRef.current, ...overrides };
    const identity = settingsDraftIdentity();
    const s = getState();
    const saved = ui.settingsScope === 'unconfigured' ? null : s?.settings;
    const dirty = saved
      ? f.baseUrl.trim() !== (saved.baseUrl ?? '')
        || f.model.trim() !== (saved.model ?? '')
        || f.workspace.trim() !== (saved.workspacePath ?? '')
        || f.executionMode !== savedExecutionMode(s)
      : Boolean(
          f.baseUrl.trim()
          || f.model.trim()
          || (f.workspace.trim() && f.workspace.trim() !== (s?.defaultWorkspace ?? ''))
          || f.executionMode !== 'project'
        );
    if (dirty) {
      storeFormDraft(identity, {
        baseUrl: f.baseUrl,
        model: f.model,
        workspace: f.workspace,
        executionMode: f.executionMode,
      });
    } else {
      clearFormDraft(identity);
    }
  };

  const loadSettingsFields = ({ restoreDraft = true, scope = getState()?.profileId ?? 'unconfigured' } = {}) => {
    const s = getState();
    if (!s) return;
    ui.settingsScope = scope;
    ui.settingsProfile = s.profileId;
    ui.settingsLoaded = true;
    const existing = scope === 'unconfigured' ? null : s.settings;
    let nextUrl = existing?.baseUrl ?? '';
    let nextModel = existing?.model ?? '';
    let nextWs = existing?.workspacePath ?? s.defaultWorkspace ?? '';
    let nextExec = scope === 'unconfigured' ? 'project' : savedExecutionMode(s);

    if (restoreDraft) {
      const draft = ui.formDrafts.get(formDraftKeyOf({ kind: 'form', formId: 'settings', scopeId: scope }));
      if (draft) {
        nextUrl = draft.baseUrl ?? nextUrl;
        nextModel = draft.model ?? nextModel;
        nextWs = draft.workspace ?? nextWs;
        if (['read-only', 'project', 'full'].includes(draft.executionMode)) nextExec = draft.executionMode;
      }
    }

    setBaseUrl(nextUrl);
    setModel(nextModel);
    setApiKey('');
    setWorkspace(nextWs);
    setExecutionMode(nextExec);
    if (s.profileId) setSelectedProfile(s.profileId);
    settingsErrorSignal.value = '';
    setThemeMode(hooks.appearanceUI?.themeMode ?? document.documentElement.dataset.themeMode ?? document.documentElement.dataset.theme ?? 'light');
    setReadingFontSize(hooks.appearanceUI?.fontSize ?? document.documentElement.dataset.fontSize ?? 'normal');
    requestAnimationFrame(() => hooks.settingsRelayField?.update(getState()?.harness?.relayCatalog));
  };

  const showSettingsSection = (id, { focus = true } = {}) => {
    const tab = normalizeSettingsTab(id);
    showSettings(tab, { focus });
  };

  useEffect(() => {
    hooks.loadSettingsFields = loadSettingsFields;
    hooks.showSettingsSection = showSettingsSection;
    hooks.openConnectionEngine = mode => {
      if (['codex', 'light-chat', 'acp'].includes(mode)) setEngineMode(mode);
    };
    hooks.openConnectionAdvanced = ({ profileId, workspacePath } = {}) => {
      setEngineMode('codex');
      setShowAdvancedConn(true);
      if (profileId) setSelectedProfile(profileId);
      if (workspacePath) {
        setWorkspace(workspacePath);
        settingsFeedbackSignal.value = '';
        captureSettingsDraft({ workspace: workspacePath });
      }
      requestAnimationFrame(() => {
        if (workspacePath) workspaceRef.current?.focus({ preventScroll: true });
      });
    };
    return () => {
      clearTimeout(forgetTimerRef.current);
      if (hooks.openConnectionAdvanced) hooks.openConnectionAdvanced = null;
      if (hooks.openConnectionEngine) hooks.openConnectionEngine = null;
    };
  }, []);

  // Sync themeMode & fontSize whenever appearance changes via command palette / titlebar / OS
  useEffect(() => {
    const nextMode = hooks.appearanceUI?.themeMode ?? document.documentElement.dataset.themeMode ?? document.documentElement.dataset.theme ?? 'light';
    const nextFont = hooks.appearanceUI?.fontSize ?? document.documentElement.dataset.fontSize ?? 'normal';
    setThemeMode(nextMode);
    setReadingFontSize(nextFont);
  }, [appearanceVersion, page, activeTab]);

  // Mount relay model helper whenever the Connection tab (Codex mode) is live in DOM
  useEffect(() => {
    if (!showingConnection || engineMode !== 'codex') return undefined;
    if (!modelRef.current || !baseUrlRef.current || !apiKeyRef.current || !modelOptionsRef.current || !modelsRefreshRef.current || !catalogStatusRef.current) {
      return undefined;
    }
    const relayField = mountRelayModelField({
      input: modelRef.current,
      baseInput: baseUrlRef.current,
      keyInput: apiKeyRef.current,
      options: modelOptionsRef.current,
      refresh: modelsRefreshRef.current,
      status: catalogStatusRef.current,
      getState,
      invoke: (method, params) => getBridge().invoke(method, params),
      isEnabled: () => channelOnlineSignal.value && !busySignal.value && !getState()?.activeTurn,
    });
    hooks.settingsRelayField = relayField;
    relayField.update(getState()?.harness?.relayCatalog);
    return () => {
      relayField.dispose();
      if (hooks.settingsRelayField === relayField) hooks.settingsRelayField = null;
    };
  }, [showingConnection, engineMode]);

  const refreshMultiEngines = async () => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    try {
      const res = await b.invoke('providerList', {});
      const list = Array.isArray(res?.providers) ? res.providers : (Array.isArray(res) ? res : []);
      setProvidersList(list);
      providersSummarySignal.value = {
        ...(providersSummarySignal.value && typeof providersSummarySignal.value === 'object' ? providersSummarySignal.value : {}),
        providers: list,
        activeProviderId: res?.activeProviderId ?? list.find(p => p.active)?.id ?? null,
      };
    } catch { /* backend may not expose providerList yet */ }
    try {
      const acpRes = await b.invoke('acpConfigList', {});
      const list = Array.isArray(acpRes?.configs) ? acpRes.configs : (Array.isArray(acpRes) ? acpRes : []);
      setAcpConfigsList(list);
    } catch { /* backend may not expose acpConfigList yet */ }
  };

  useEffect(() => {
    if (showingConnection && online) {
      void refreshMultiEngines();
    }
  }, [showingConnection, online]);

  const refreshComponentsState = async () => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    try {
      const snap = await b.invoke('componentsStatus', {});
      if (snap && typeof snap === 'object') {
        const prev = componentsStateSignal.value && typeof componentsStateSignal.value === 'object'
          ? componentsStateSignal.value
          : {};
        componentsStateSignal.value = {
          ...prev,
          ...snap,
          activeDownloads: prev.activeDownloads ?? snap.activeDownloads ?? {},
        };
      }
    } catch { /* ignore when preview bridge has no component installer */ }
  };

  useEffect(() => {
    if (page === 'settings' && !hasSearch && activeTab === 'data' && online) {
      void refreshComponentsState();
    }
  }, [page, hasSearch, activeTab, online]);

  const refreshPluginRuntime = async () => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    try {
      const runtimeSnap = await b.invoke('pluginRuntimeStatus', {});
      if (runtimeSnap && typeof runtimeSnap === 'object') pluginRuntimeSignal.value = runtimeSnap;
    } catch { /* ignore when unsupported */ }
    try {
      const isoSnap = await b.invoke('pluginIsolationStatus', {});
      if (isoSnap && typeof isoSnap === 'object') setPluginIsolation(isoSnap);
    } catch { /* ignore when unsupported */ }
  };

  useEffect(() => {
    if (page !== 'extensions' || hasSearch) {
      setExtPortalTarget(null);
      return undefined;
    }
    const extPage = document.getElementById('extensions-page');
    if (extPage) {
      const hostContainer = extPage.querySelector('.extensions-content') || extPage;
      let slot = hostContainer.querySelector('#plugin-runtime-slot');
      if (!slot) {
        slot = document.createElement('div');
        slot.id = 'plugin-runtime-slot';
        slot.className = 'plugin-runtime-slot';
        const heading = hostContainer.querySelector('.ext-heading');
        if (heading?.nextSibling) hostContainer.insertBefore(slot, heading.nextSibling);
        else hostContainer.prepend(slot);
      }
      setExtPortalTarget(slot);
    }
    if (online) void refreshPluginRuntime();
    return undefined;
  }, [page, hasSearch, online]);

  // 弹窗 Esc 拦截：create/edit/revoke 关闭弹窗（提交中锁住）；reveal 一次性明文态吞掉 Esc 防止误退回对话丢失明文
  useEffect(() => {
    if (!tokenModal) return undefined;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (tokenModal !== 'reveal' && !bridgeBusy) closeTokenModal();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [tokenModal, bridgeBusy]);

  // 切离本地接口分页、进入搜索态或本地接口被关闭时自动清理弹窗与一次性明文
  const bridgeEnabledNow = Boolean(state?.localBridge?.enabled);
  useEffect(() => {
    if (tokenModal && (page !== 'settings' || activeTab !== 'bridge' || hasSearch || (!bridgeEnabledNow && tokenModal !== 'reveal'))) {
      closeTokenModal({ force: true });
    }
  }, [tokenModal, page, activeTab, hasSearch, bridgeEnabledNow]);

  // 离开模型与连接分页或进入搜索态时复位清除密钥二次确认态
  useEffect(() => {
    if (forgetKeyArmed && !showingConnection) {
      setForgetKeyArmed(false);
      clearTimeout(forgetTimerRef.current);
    }
  }, [forgetKeyArmed, showingConnection]);

  const searchHits = useMemo(() => (hasSearch ? filterSettingsSearch(searchQuery) : []), [hasSearch, searchQuery]);

  const profiles = state?.profiles ?? [];
  const currentProject = state?.currentProject;
  const projectInvalid = Boolean(currentProject && currentProject.pathValid === false);
  const connStatus = state ? connectionStateOf(state) : null;
  const activeRunning = Boolean(state?.activeTurn);
  const fieldsDisabled = busy || activeRunning;
  const profilePickerDisabled = !online || busy || controlPending || composerTransition || draftTransition || activeRunning;
  const canChooseWorkspace = typeof getBridge()?.chooseWorkspace === 'function';
  const canOpenRoot = Boolean(state?.profileRoot) && typeof getBridge()?.openPath === 'function';

  const profileOptions = profiles.length
    ? profiles.map(p => ({
        value: p.id,
        label: `${p.settings.model} · ${p.settings.baseUrl.replace(/^https?:\/\//, '')}`,
      }))
    : [{ value: '', label: '暂无其他连接' }];

  const chosenProfile = profiles.find(p => p.id === selectedProfile) ?? profiles.find(p => p.id === state?.profileId) ?? null;

  const handleSettingsSubmit = async event => {
    event.preventDefault();
    const urlField = baseUrlRef.current;
    urlField?.setCustomValidity('');
    let urlValid = false;
    try { urlValid = Boolean(new URL(baseUrl.trim())); } catch { urlValid = false; }
    if (!urlValid) {
      urlField?.setCustomValidity('请填写有效的中转 API 地址');
      urlField?.reportValidity();
      return;
    }
    if (!model.trim()) {
      modelRef.current?.setCustomValidity('请填写模型 ID');
      modelRef.current?.reportValidity();
      return;
    }
    modelRef.current?.setCustomValidity('');
    if (!workspace.trim()) {
      setShowAdvancedConn(true);
      requestAnimationFrame(() => {
        workspaceRef.current?.setCustomValidity('请填写工作目录');
        workspaceRef.current?.reportValidity();
      });
      return;
    }
    workspaceRef.current?.setCustomValidity('');

    const curState = getState();
    if (curState?.activeTurn) {
      settingsErrorSignal.value = '当前有任务正在执行，请等任务结束后再保存连接设置';
      return;
    }
    const wasConnected = curState?.phase === 'ready' || curState?.phase === 'connecting';
    if (wasConnected) {
      const disconnected = await action('disconnect', {});
      if (!disconnected) return;
    }
    const latestState = getState();
    const curProject = latestState?.currentProject;
    const isNewConn = ui.settingsScope === 'unconfigured';
    const saved = isNewConn ? null : latestState?.settings;
    const savedRemember = Boolean(latestState?.keyStorage?.remembered);
    const nextRemember = Boolean(latestState?.keyStorage?.available);
    const plan = planSettingsSubmit({
      profileId: latestState?.profileId,
      saved,
      currentProject: curProject,
      projects: latestState?.projects ?? [],
      workspacePath: workspace.trim(),
      newConnection: isNewConn,
    });
    const hasOtherChanges = !saved || settingsOtherChanges({
      form: {
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey,
        executionMode,
        rememberKey: nextRemember,
        contextWindow: null,
        autoCompactTokenLimit: null,
      },
      saved: {
        baseUrl: saved.baseUrl ?? '',
        model: saved.model ?? '',
        executionMode: savedExecutionMode(latestState),
        rememberKey: savedRemember,
      },
      savedPreferences: { contextWindow: null, autoCompactTokenLimit: null },
    });
    const draftIdentity = settingsDraftIdentity();
    const outcome = await submitSettingsSave({
      action,
      configureParams: {
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        workspacePath: workspace.trim(),
        apiKey,
        executionMode,
        rememberKey: Boolean(latestState?.keyStorage?.available),
      },
      currentProject: curProject,
      shouldRepoint: plan.shouldRepoint,
      hasOtherChanges,
    });
    if (!outcome.ok) {
      if (outcome.repointed) {
        ui.projectFocus = projectFocusAfterResume({
          resumedProjectPath: getState()?.currentProject?.path,
          workspacePath: getState()?.settings?.workspacePath,
        });
        render(getState());
      }
      return;
    }
    const result = outcome.result;
    const afterSave = getState();
    ui.projectFocus = projectFocusAfterResume({
      resumedProjectPath: result?.currentProject?.path ?? afterSave?.currentProject?.path,
      workspacePath: afterSave?.settings?.workspacePath,
    });
    render(afterSave);
    clearFormDraft(draftIdentity);
    loadSettingsFields();
    if (afterSave?.hasKey && afterSave.phase !== 'ready') {
      const connected = await action('connect', {});
      settingsFeedbackSignal.value = connected?.phase === 'ready' ? '设置已保存并自动重连' : '设置已保存';
    } else {
      settingsFeedbackSignal.value = '设置已保存';
    }
    renderControls();
  };

  const handleSwitchProfile = async () => {
    const result = await action('selectProfile', { profileId: selectedProfile }, { success: '已切换连接' });
    if (result) {
      ui.projectFocus = projectFocusAfterResume({
        resumedProjectPath: result.currentProject?.path ?? getState()?.currentProject?.path,
        workspacePath: getState()?.settings?.workspacePath,
      });
      render(getState());
      loadSettingsFields();
    }
  };

  const handleNewConnection = () => {
    loadSettingsFields({ restoreDraft: true, scope: 'unconfigured' });
    settingsFeedbackSignal.value = '填写新的服务信息并保存即可新增连接';
    baseUrlRef.current?.focus();
  };

  const handleRepointProject = async () => {
    const curState = getState();
    const proj = curState?.currentProject;
    if (!proj) return;
    if (curState.activeTurn) {
      settingsErrorSignal.value = '任务执行中，请等任务结束后再重新定位目录';
      return;
    }
    let directory = null;
    if (getBridge()?.chooseWorkspace) {
      directory = await getBridge().chooseWorkspace();
    } else {
      directory = workspace.trim();
      if (!directory || directory === proj.path) {
        workspaceRef.current?.focus();
        settingsFeedbackSignal.value = '请先在默认工作目录栏粘贴新路径，再点击重新定位';
        return;
      }
    }
    if (!directory) return;
    if (curState.phase !== 'disconnected') await action('disconnect', {});
    const result = await action('projectRepoint', { projectId: proj.id, path: directory });
    if (result) {
      ui.projectFocus = projectFocusAfterRepoint({
        focusPath: ui.projectFocus,
        oldPath: proj.path,
        newPath: result.currentProject?.path ?? directory,
      });
      render(getState());
      loadSettingsFields({ restoreDraft: false });
      renderControls();
      settingsFeedbackSignal.value = '项目目录已更新';
      if (getState()?.hasKey) void action('connect', {});
    }
  };

  const handleForgetKey = () => {
    if (!forgetKeyArmed) {
      setForgetKeyArmed(true);
      clearTimeout(forgetTimerRef.current);
      forgetTimerRef.current = setTimeout(() => setForgetKeyArmed(false), 3000);
      return;
    }
    setForgetKeyArmed(false);
    clearTimeout(forgetTimerRef.current);
    void action('forgetKey', {}, { success: '已清除本机保存的密钥' });
  };

  const handleThemeModeChange = nextMode => {
    hooks.appearanceUI?.change({ theme: nextMode });
    setThemeMode(hooks.appearanceUI?.themeMode ?? nextMode);
    bumpAppearanceVersion();
    toast(
      nextMode === 'system'
        ? '已切换为跟随系统外观'
        : nextMode === 'dark'
          ? '已切换为深色 · 温润炭灰'
          : '已切换为浅色 · 极微暖'
    );
  };

  const handleFontSizeChange = nextSize => {
    hooks.appearanceUI?.change({ fontSize: nextSize });
    setReadingFontSize(hooks.appearanceUI?.fontSize ?? nextSize);
    bumpAppearanceVersion();
    toast(nextSize === 'comfort' ? '会话正文阅读字号已设为舒展（16px）' : '会话正文阅读字号已设为标准（15px）');
  };

  // --- 多引擎（轻聊天直连 / ACP）与组件/插件控制 ---
  const handleFetchLightChatModels = async () => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    const url = lcBaseUrl.trim();
    if (!url) { setLcError('请先填写接口地址'); return; }
    setLcError('');
    setLcFeedback('');
    setLcModelsLoading(true);
    try {
      const res = await b.invoke('relayModels', {
        baseUrl: url,
        ...(lcApiKey.trim() ? { apiKey: lcApiKey.trim() } : {}),
        wireApi: lcWireApi,
      });
      const list = Array.isArray(res?.models)
        ? res.models.map(item => (typeof item === 'string' ? item : (item?.id || item?.model || ''))).filter(Boolean)
        : [];
      setLcModels(list);
      if (list.length && !lcModel.trim()) setLcModel(list[0]);
      setLcFeedback(list.length ? `已获取 ${list.length} 个可用模型` : '未发现模型，可手动输入模型 ID');
    } catch (error) {
      setLcError(error?.message || '获取模型列表失败');
    } finally {
      setLcModelsLoading(false);
    }
  };

  const handleSaveLightChat = async event => {
    event.preventDefault();
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online || engineActionBusy) return;
    const url = lcBaseUrl.trim();
    const chosenModel = lcModel.trim();
    const isLocal = isLocalEndpoint(url);
    if (!url) { setLcError('请填写接口地址'); return; }
    if (!chosenModel) { setLcError('请填写或选择默认模型'); return; }
    if (!isLocal && !lcApiKey.trim()) { setLcError('非本地端点请填写 API 密钥'); return; }
    setLcError('');
    setLcFeedback('');
    setEngineActionBusy(true);
    try {
      const protoLabel = LIGHT_CHAT_PROTOCOLS.find(p => p.value === lcWireApi)?.label ?? lcWireApi;
      const displayName = lcName.trim() || (isLocal ? '本地 Ollama' : protoLabel);
      const result = await b.invoke('providerUpsert', {
        kind: 'light-chat',
        engineKind: 'light-chat',
        name: displayName,
        wireApi: lcWireApi,
        baseUrl: url,
        model: chosenModel,
        ...(lcApiKey.trim() ? { apiKey: lcApiKey.trim() } : {}),
        active: true,
      });
      if (result?.product) render(result);
      await refreshMultiEngines();
      setLcApiKey('');
      setLcFeedback('轻聊天直连已保存并启用');
      toast(`已启用轻聊天直连：${displayName}`);
    } catch (error) {
      setLcError(error?.message || '保存轻聊天配置失败');
    } finally {
      setEngineActionBusy(false);
    }
  };

  const handleSaveAcp = async event => {
    event.preventDefault();
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online || engineActionBusy) return;
    const presetMeta = ACP_PRESETS.find(item => item.value === acpPreset) ?? ACP_PRESETS[0];
    const cmd = acpPreset === 'custom-acp' ? acpCommand.trim() : presetMeta.command;
    const argsList = acpPreset === 'custom-acp'
      ? acpArgs.trim().split(/\s+/).filter(Boolean)
      : presetMeta.args;
    if (!cmd) { setAcpError('请填写 ACP 启动命令'); return; }
    const displayName = acpName.trim() || presetMeta.displayName;
    setAcpError('');
    setAcpFeedback('');
    setEngineActionBusy(true);
    try {
      const acpRes = await b.invoke('acpConfigUpsert', {
        preset: acpPreset,
        name: displayName,
        command: cmd,
        args: argsList,
      });
      const providerRes = await b.invoke('providerUpsert', {
        kind: 'acp',
        engineKind: 'acp',
        preset: acpPreset,
        acpConfigId: acpRes?.id ?? acpRes?.config?.id ?? acpPreset,
        name: displayName,
        command: cmd,
        args: argsList,
        active: true,
      });
      if (providerRes?.product) render(providerRes);
      await refreshMultiEngines();
      setAcpFeedback('ACP 代理已保存并启用');
      toast(`已启用 ACP 代理：${displayName}`);
    } catch (error) {
      setAcpError(error?.message || '保存 ACP 代理配置失败');
    } finally {
      setEngineActionBusy(false);
    }
  };

  const handleActivateProvider = async item => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online || engineActionBusy) return;
    setEngineActionBusy(true);
    try {
      const res = await b.invoke('providerUpsert', { ...item, active: true });
      if (res?.product) render(res);
      await refreshMultiEngines();
      toast(`已切换引擎：${item.name || item.model || item.kind}`);
    } catch (error) {
      toast(error?.message || '切换引擎失败');
    } finally {
      setEngineActionBusy(false);
    }
  };

  const handleDeleteProvider = async item => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online || engineActionBusy) return;
    setEngineActionBusy(true);
    try {
      if (item.source === 'acpConfig' || item.acpOnly) {
        await b.invoke('acpConfigDelete', { id: item.id });
      } else {
        await b.invoke('providerDelete', { id: item.id });
      }
      await refreshMultiEngines();
      toast(`已删除连接：${item.name || item.id}`);
    } catch (error) {
      toast(error?.message || '删除连接失败');
    } finally {
      setEngineActionBusy(false);
    }
  };

  const handleInstallComponent = async kind => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    setComponentBusyKind(kind);
    setComponentErrors(prev => {
      const next = { ...prev };
      delete next[kind];
      return next;
    });
    try {
      const res = await b.invoke('componentInstall', {
        kind,
        ...(checksumsFile ? { checksumsFile } : {}),
      });
      if (res?.ok === false) {
        setComponentErrors(prev => ({
          ...prev,
          [kind]: { message: res.error || res.message || '安装失败', code: res.errorCode || res.code || '' },
        }));
      } else {
        toast(`组件 ${kind} 已安装`);
      }
      await refreshComponentsState();
    } catch (error) {
      const message = error?.message || '下载组件失败';
      const code = error?.code || error?.errorCode
        || (message.includes('COMPONENT_CHECKSUM_REQUIRED') ? 'COMPONENT_CHECKSUM_REQUIRED' : '');
      setComponentErrors(prev => ({ ...prev, [kind]: { message, code } }));
    } finally {
      setComponentBusyKind('');
    }
  };

  const handleCancelComponent = async kind => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function') return;
    try {
      await b.invoke('componentCancel', { kind });
      setComponentBusyKind('');
      toast(`已取消下载 ${kind}`);
    } catch (error) {
      toast(error?.message || '取消下载失败');
    }
  };

  const handleVerifyComponent = async kind => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    setComponentBusyKind(kind);
    try {
      const res = await b.invoke('componentVerify', { kind });
      if (res?.ok === false || res?.status === 'corrupted') {
        setComponentErrors(prev => ({
          ...prev,
          [kind]: { message: res?.reason || res?.error || '校验未通过', code: res?.errorCode || '' },
        }));
      } else {
        setComponentErrors(prev => {
          const next = { ...prev };
          delete next[kind];
          return next;
        });
        toast(`组件 ${kind} 校验通过`);
      }
      await refreshComponentsState();
    } catch (error) {
      setComponentErrors(prev => ({
        ...prev,
        [kind]: { message: error?.message || '校验失败', code: error?.code || '' },
      }));
    } finally {
      setComponentBusyKind('');
    }
  };

  const handlePickChecksumsFile = async () => {
    const b = getBridge();
    if (typeof b?.chooseChecksumsFile !== 'function') {
      toast('当前预览环境不支持选择本地校验清单文件');
      return;
    }
    try {
      const chosen = await b.chooseChecksumsFile();
      if (chosen) {
        setChecksumsFile(chosen);
        toast('已选择校验清单 JSON');
      }
    } catch (error) {
      toast(error?.message || '选择校验清单失败');
    }
  };

  const handlePluginStart = async pluginId => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    setPluginBusyId(pluginId);
    try {
      await b.invoke('pluginRuntimeStart', { id: pluginId });
      await refreshPluginRuntime();
    } catch (error) {
      toast(error?.message || `启动插件 ${pluginId} 失败`);
    } finally {
      setPluginBusyId('');
    }
  };

  const handlePluginStop = async pluginId => {
    const b = getBridge();
    if (typeof b?.invoke !== 'function' || !online) return;
    setPluginBusyId(pluginId);
    try {
      await b.invoke('pluginRuntimeStop', { id: pluginId });
      await refreshPluginRuntime();
    } catch (error) {
      toast(error?.message || `停止插件 ${pluginId} 失败`);
    } finally {
      setPluginBusyId('');
    }
  };

  const handleCloseActionChange = async nextAction => {
    const previous = closeActionSignal.value;
    closeActionSignal.value = nextAction;
    const b = getBridge();
    if (typeof b?.setCloseAction === 'function') {
      try {
        await b.setCloseAction(nextAction);
        toast(nextAction === 'tray' ? '关闭主窗口时将收进托盘' : '关闭主窗口时将直接退出');
      } catch (error) {
        closeActionSignal.value = previous;
        toast(`保存失败：${error.message}`);
      }
    } else {
      toast(nextAction === 'tray' ? '关闭主窗口时收进托盘' : '关闭主窗口时直接退出');
    }
  };

  const handleAutoSnapshotToggle = async nextOn => {
    const policy = nextOn ? 'writable' : 'off';
    const ok = await changeConversationDefault('autoSnapshot', policy);
    if (ok) toast(nextOn ? '已开启写改动前自动建恢复点' : '已关闭自动恢复点');
  };

  const handleCopyText = async (value, message) => {
    try {
      await copyText(value);
      toast(message || '已复制');
    } catch (error) {
      toast(`复制失败：${error.message}`);
    }
  };

  const handleCheckUpdate = async () => {
    const b = getBridge();
    if (typeof b?.checkUpdate !== 'function') {
      setUpdateStatus({ text: '当前预览模式不支持检查更新', links: [] });
      return;
    }
    setUpdateStatus({ text: '正在检查更新…', links: [] });
    try {
      const result = await b.checkUpdate();
      const links = [];
      const notesUrl = result.notesUrl ?? result.releaseNotesUrl;
      if (result.downloadUrl) links.push(['打开下载页', result.downloadUrl]);
      if (notesUrl) links.push(['更新说明', notesUrl]);
      if (!links.length && result.publishUrl) links.push(['查看发布地址', result.publishUrl]);
      setUpdateStatus({ text: result.message || '已完成检查', links });
    } catch (error) {
      setUpdateStatus({ text: `检查更新失败：${error.message}`, links: [] });
    }
  };

  const handleCopyVersionInfo = async () => {
    const s = getState();
    const b = s?.build;
    const text = [
      `The Code ${b?.display ?? s?.version ?? '未知'}`,
      `构建号：${b?.buildId ?? '开发模式'}`,
      `源码提交：${b?.git?.commit ?? '未知'}`,
      `数据目录：${s?.installation?.runtimeRoot ?? '未知'}`,
    ].join('\n');
    await handleCopyText(text, '已复制诊断信息');
  };

  // --- 本地接口控制 ---
  const localBridge = state?.localBridge ?? null;
  const bridgeEnabled = Boolean(localBridge?.enabled);
  const bridgeListening = Boolean(localBridge?.listening);
  const bridgeBaseUrl = localBridge?.baseUrl || `http://127.0.0.1:${localBridge?.port ?? 47891}`;
  const bridgeScriptPath = localBridge?.mcpScriptPath || '<data-root>/bridge/local-bridge-mcp.mjs';
  const allTokens = localBridge?.tokens ?? [];
  const activeTokens = allTokens.filter(t => !t.revokedAt);
  const revokedTokens = allTokens.filter(t => Boolean(t.revokedAt));
  const bridgeLogs = localBridge?.logs ?? [];

  const refreshBridgeClients = async () => {
    const b = getBridge();
    if (!b || !online) return;
    try {
      const res = await b.invoke('localBridgeListClients');
      setBridgeClients(Array.isArray(res?.clients) ? res.clients : []);
    } catch {
      // 仅在预览/无宿主时静默忽略
    }
  };

  useEffect(() => {
    if (page === 'settings' && !hasSearch && activeTab === 'bridge' && online) {
      void refreshBridgeClients();
    }
  }, [page, hasSearch, activeTab, online, bridgeEnabled, bridgeListening]);

  const handleConnectClient = async client => {
    if (bridgeBusy || bridgeClientsBusy || !online) return;
    setBridgeClientsBusy(client.id);
    try {
      const res = await getBridge().invoke('localBridgeConnectClient', { clientId: client.id, scope: 'project', dailyLimit: 500 });
      await refreshBridgeClients();
      toast(`已一键接入 ${client.name}，${res?.restartHint || '刷新或重启对应客户端即可生效。'}`);
    } catch (error) {
      toast(error?.message || `接入 ${client.name} 失败`);
    } finally {
      setBridgeClientsBusy('');
    }
  };

  const handleDisconnectClient = async client => {
    if (bridgeBusy || bridgeClientsBusy || !online) return;
    setBridgeClientsBusy(client.id);
    try {
      await getBridge().invoke('localBridgeDisconnectClient', { clientId: client.id });
      await refreshBridgeClients();
      toast(`已断开 ${client.name} 并吊销其一键令牌`);
    } catch (error) {
      toast(error?.message || `断开 ${client.name} 失败`);
    } finally {
      setBridgeClientsBusy('');
    }
  };

  const handleToggleLocalBridge = async nextEnabled => {
    if (bridgeBusy || !online) return;
    setBridgeBusy(true);
    try {
      const view = await getBridge().invoke('localBridgeSetEnabled', { enabled: nextEnabled });
      toast(nextEnabled ? `已开启本地接口（127.0.0.1:${view?.port ?? 47891}）` : '已关闭本地接口');
    } catch (error) {
      toast(error?.message || '切换本地接口状态失败');
    } finally {
      setBridgeBusy(false);
    }
  };

  const openCreateTokenModal = () => {
    setEditingTokenId(null);
    setNewTokenName('MCP Client');
    setNewTokenScope('project');
    setNewTokenAllowAll(true);
    setNewTokenAdvancedOpen(false);
    setNewTokenModel(state?.settings?.model || 'gpt-6.2-sol');
    setNewTokenEffort('xhigh');
    setNewTokenLimit('50');
    setTokenModalError('');
    setTokenModal('create');
  };

  const openEditTokenModal = token => {
    setEditingTokenId(token.id);
    setNewTokenName(token.name || '');
    setNewTokenScope(TOKEN_SCOPES.some(scope => scope.value === token.scope) ? token.scope : 'readonly');
    const allowAll = Boolean(token.allowAllModels);
    setNewTokenAllowAll(allowAll);
    setNewTokenAdvancedOpen(!allowAll);
    setNewTokenModel((token.allowedModels ?? []).join(', ') || state?.settings?.model || 'gpt-6.2-sol');
    setNewTokenEffort(token.reasoningEffort || 'xhigh');
    setNewTokenLimit(String(token.dailyLimit ?? 50));
    setTokenModalError('');
    setTokenModal('edit');
  };

  const closeTokenModal = ({ force = false } = {}) => {
    if (bridgeBusy && !force) return;
    setTokenModal(null);
    setEditingTokenId(null);
    setJustCreated(null);
    setPendingRevoke(null);
    setTokenModalError('');
  };

  const parseModelAllowlistInput = raw => String(raw ?? '')
    .split(/[,，\s]+/)
    .map(item => item.trim())
    .filter(Boolean);

  const handleCreateTokenSubmit = async event => {
    event.preventDefault();
    if (bridgeBusy) return;
    const name = newTokenName.trim();
    const dailyLimit = Number.parseInt(newTokenLimit, 10);
    if (!name) { setTokenModalError('请填写令牌名称'); return; }
    if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000) {
      setTokenModalError('每日调用上限须为 1 到 1000 之间的整数');
      return;
    }
    const modelList = newTokenAllowAll ? [] : parseModelAllowlistInput(newTokenModel);
    if (!newTokenAllowAll && !modelList.length) {
      setTokenModalError('限制指定模型时至少填写 1 个模型 ID');
      return;
    }
    setBridgeBusy(true);
    setTokenModalError('');
    try {
      if (tokenModal === 'edit' && editingTokenId) {
        await getBridge().invoke('localBridgeUpdateToken', {
          tokenId: editingTokenId,
          name,
          scope: newTokenScope,
          allowAllModels: newTokenAllowAll,
          allowedModels: modelList,
          reasoningEffort: newTokenEffort,
          dailyLimit,
        });
        toast(`已更新访问令牌「${name}」`);
        closeTokenModal({ force: true });
      } else {
        const result = await getBridge().invoke('localBridgeCreateToken', {
          name,
          scope: newTokenScope,
          allowAllModels: newTokenAllowAll,
          allowDynamicEffort: true,
          ...(newTokenAllowAll ? {} : { allowedModels: modelList }),
          reasoningEffort: newTokenEffort,
          dailyLimit,
        });
        setJustCreated({ token: result.token, rawToken: result.rawToken });
        setTokenModal('reveal');
      }
    } catch (error) {
      setTokenModalError(error?.message || (tokenModal === 'edit' ? '更新访问令牌失败' : '创建访问令牌失败'));
    } finally {
      setBridgeBusy(false);
    }
  };

  const openRevokeTokenModal = token => {
    setPendingRevoke(token);
    setTokenModal('revoke');
  };

  const handleConfirmRevoke = async () => {
    if (!pendingRevoke || bridgeBusy) return;
    setBridgeBusy(true);
    try {
      await getBridge().invoke('localBridgeRevokeToken', { tokenId: pendingRevoke.id });
      toast(`已吊销访问令牌「${pendingRevoke.name}」`);
      closeTokenModal({ force: true });
    } catch (error) {
      toast(error?.message || '吊销失败');
    } finally {
      setBridgeBusy(false);
    }
  };

  const handleClearBridgeLogs = async () => {
    if (bridgeBusy || !bridgeLogs.length) return;
    setBridgeBusy(true);
    try {
      await getBridge().invoke('localBridgeClearLogs', {});
      toast('已清空调用记录');
    } catch (error) {
      toast(error?.message || '清空失败');
    } finally {
      setBridgeBusy(false);
    }
  };

  const notifySupported = 'Notification' in window;
  const notifyDesc = notifyStorageFailed
    ? '通知偏好未能保存到本机，重启后可能恢复默认'
    : !notifySupported
      ? '当前环境不支持系统通知'
      : Notification.permission === 'denied'
        ? '系统已阻止通知，请在 Windows 通知设置中允许'
        : notifyEnabled
          ? '任务完成或等待审批时提醒'
          : '当前未开启；若被拦截请在 Windows 通知设置中允许';

  const archivedRows = hooks.workflowUI ? hooks.workflowUI.archivedRows() : [];
  const build = state?.build;
  const installation = state?.installation;
  const { shortLabel: badgeShortLabel } = formatBuildBadge(state);
  const aboutVersion = badgeShortLabel || `v${build?.version ?? state?.version ?? '0.2.0'}`;
  const aboutBuildId = build?.buildId ?? '开发模式';
  const aboutCommit = build?.git?.commit ? build.git.commit.slice(0, 7) : '本地源码';
  const rawEffort = conversationDefault('effort');
  const currentEffort = rawEffort === undefined ? null : rawEffort;
  const autoSnapshotRaw = conversationDefault('autoSnapshot');
  const autoSnapshotOn = autoSnapshotRaw !== 'off';
  const advancedExpanded = showAdvancedConn || projectInvalid;

  return (
    <section
      ref={pageRef}
      id="settings-page"
      class="page-panel page-scroll settings-v2 settings-v27"
      aria-labelledby="settings-title"
      hidden={!isVisible}
    >
      <div class="s-canvas-inner">
        {/* ===== 实时搜索结果态 ===== */}
        {hasSearch ? (
          <div id="settings-search-results" class="s-page page-enter" key={`search:${searchQuery.trim()}`}>
            <div class="s-page-head-stack">
              <h1 class="s-page-title" tabIndex={-1}>{`搜索「${searchQuery.trim()}」`}</h1>
              <div class="s-page-sub">{`找到 ${searchHits.length} 项匹配设置`}</div>
            </div>

            {searchHits.length > 0 ? (
              <div class="s-card">
                {searchHits.map(hit => (
                  <button
                    key={hit.id}
                    type="button"
                    class="s-search-hit"
                    data-search-target={hit.page}
                    onClick={e => {
                      if (hit.page === 'knowledge' && !e.isTrusted) return;
                      settingsSearchSignal.value = '';
                      if (hit.page === 'knowledge') {
                        showKnowledge({ memories: hit.id === 'memory' });
                      } else {
                        showSettings(hit.page);
                      }
                    }}
                  >
                    <div class="s-row-text">
                      <div class="s-row-label">{hit.title}</div>
                      <div class="s-row-desc">{hit.desc}</div>
                    </div>
                    <span class="s-search-hit-go">
                      {`${SETTINGS_TAB_LABELS[hit.page] ?? ''} · 前往 →`}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <div class="s-card">
                <div class="s-empty-row">未找到相关设置，试试搜「主题」「密钥」「归档」「令牌」</div>
              </div>
            )}
          </div>
        ) : null}

        {/* ===== 分页 1：偏好 · 常规 ===== */}
        {!hasSearch && activeTab === 'general' ? (
          <div id="general-settings" class="s-page page-enter" key="tab:general" data-settings-section="general">
            <h1 id="settings-h-general" class="s-page-title" tabIndex={-1}>常规</h1>

            <SettingsGroup title="任务与安全">
              <SettingsRow
                icon="spark"
                label="默认推理强度"
                control={(
                  <div class="s-seg" role="group" aria-label="默认推理强度">
                    {GENERAL_EFFORT_CHOICES.map(item => (
                      <button
                        key={item.attr}
                        type="button"
                        class={`s-seg-btn${currentEffort === item.value ? ' is-active' : ''}`}
                        data-effort-choice={item.attr}
                        aria-pressed={String(currentEffort === item.value)}
                        disabled={!online || !state?.profileId}
                        onClick={() => void changeConversationDefault('effort', item.value)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              />
              {state?.writeConcurrency ? (
                <WriterSettings capacity={state.writeConcurrency} disabled={!online || busy || controlPending} />
              ) : null}
              <SettingsRow
                icon="shield"
                label="写改动前自动建恢复点"
                labelId="auto-snapshot-label"
                labelFor="auto-snapshot-toggle"
                desc="仅写入权限时自动保存，随时可回滚"
                control={(
                  <Switch
                    id="auto-snapshot-toggle"
                    checked={autoSnapshotOn}
                    disabled={!online || !state?.profileId}
                    labelledBy="auto-snapshot-label"
                    onChange={(val, { programmatic } = {}) => {
                      if (!programmatic) void handleAutoSnapshotToggle(val);
                    }}
                  />
                )}
              />
            </SettingsGroup>

            <SettingsGroup title="窗口与提醒">
              <SettingsRow
                icon="window"
                label="关闭主窗口时"
                control={(
                  <div class="s-seg" role="group" aria-label="关闭主窗口时">
                    <button
                      type="button"
                      class={`s-seg-btn${closeAction === 'tray' ? ' is-active' : ''}`}
                      data-close-action="tray"
                      aria-pressed={String(closeAction === 'tray')}
                      onClick={() => void handleCloseActionChange('tray')}
                    >
                      收进托盘
                    </button>
                    <button
                      type="button"
                      class={`s-seg-btn${closeAction === 'quit' ? ' is-active' : ''}`}
                      data-close-action="quit"
                      aria-pressed={String(closeAction === 'quit')}
                      onClick={() => void handleCloseActionChange('quit')}
                    >
                      直接退出
                    </button>
                  </div>
                )}
              />
              <SettingsRow
                icon="shield"
                label="在权限菜单中显示只读审批档位"
                labelId="show-readonly-permission-label"
                labelFor="show-readonly-permission"
                control={(
                  <Switch
                    id="show-readonly-permission"
                    checked={showReadOnlyPermissionSignal.value}
                    labelledBy="show-readonly-permission-label"
                    onChange={(checked, { programmatic }) => { if (!programmatic) setShowReadOnlyPermission(checked); }}
                  />
                )}
              />
              <SettingsRow
                icon="bell"
                label="系统通知"
                labelId="notify-enabled-label"
                labelFor="notify-enabled"
                desc={notifyDesc}
                descId="notify-note"
                control={(
                  <Switch
                    id="notify-enabled"
                    checked={notifyEnabled}
                    labelledBy="notify-enabled-label"
                    onChange={(val, { programmatic } = {}) => {
                      if (!programmatic) setNotifyPreference(val);
                    }}
                  />
                )}
              />
            </SettingsGroup>
          </div>
        ) : null}

        {/* ===== 分页 2：偏好 · 外观 ===== */}
        {!hasSearch && activeTab === 'appearance' ? (
          <div id="appearance-settings" class="s-page page-enter" key="tab:appearance" data-settings-section="appearance">
            <h1 id="settings-h-appearance" class="s-page-title" tabIndex={-1}>外观</h1>

            <div class="s-group">
              <div class="s-group-head">
                <div class="s-group-title">界面主题</div>
              </div>
              <div class="s-theme-grid" role="group" aria-label="界面主题">
                {THEME_CARDS.map(card => {
                  const isActive = themeMode === card.id;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      class={`s-theme-card${isActive ? ' is-active' : ''}`}
                      data-theme-choice={card.id}
                      aria-pressed={String(isActive)}
                      onClick={() => handleThemeModeChange(card.id)}
                    >
                      <div
                        class="s-theme-thumb"
                        style={{
                          borderColor: card.split ? '#d6d4ce' : card.line,
                          background: card.split ? '#f8f8f6' : card.bg,
                        }}
                      >
                        {card.split ? (
                          <>
                            <div class="s-theme-half" style={{ background: '#f8f8f6' }}>
                              <div class="s-theme-half-rail" style={{ borderColor: '#eae9e4' }} />
                              <div class="s-theme-half-pane" style={{ background: '#ffffff', borderColor: '#eae9e4' }} />
                            </div>
                            <div class="s-theme-half" style={{ background: '#131312' }}>
                              <div class="s-theme-half-pane is-right" style={{ background: '#191918', borderColor: '#2a2927' }} />
                            </div>
                          </>
                        ) : (
                          <>
                            <div class="s-theme-mini-side">
                              <span class="s-theme-bar w-6" style={{ background: card.bar }} />
                              <span class="s-theme-bar w-5" style={{ background: card.bar, opacity: 0.6 }} />
                              <span class="s-theme-bar w-6" style={{ background: card.bar, opacity: 0.4 }} />
                            </div>
                            <div class="s-theme-mini-pane" style={{ background: card.pane, borderColor: card.line }}>
                              <div class="s-theme-mini-lines">
                                <span class="s-theme-bar w-14 ml-auto" style={{ background: card.bar, opacity: 0.8 }} />
                                <span class="s-theme-bar w-20" style={{ background: card.bar, opacity: 0.45 }} />
                              </div>
                              <div class="s-theme-mini-input" style={{ borderColor: card.line }}>
                                <span class="s-theme-mini-dot" style={{ background: card.accent }} />
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                      <div class="s-theme-card-foot">
                        <span class="s-theme-card-label">{card.title}</span>
                        {isActive ? <span class="s-theme-active-dot" aria-hidden="true" /> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <SettingsGroup title="排版舒适度">
              <SettingsRow
                icon="type"
                label="会话正文阅读字号"
                control={(
                  <div class="s-seg" role="group" aria-label="会话正文阅读字号">
                    {FONT_SIZE_CHOICES.map(item => (
                      <button
                        key={item.value}
                        type="button"
                        class={`s-seg-btn${readingFontSize === item.value ? ' is-active' : ''}`}
                        data-font-size-choice={item.value}
                        aria-pressed={String(readingFontSize === item.value)}
                        onClick={() => handleFontSizeChange(item.value)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              />
            </SettingsGroup>
          </div>
        ) : null}

        {/* ===== 分页 3：模型与能力 · 模型与连接（真多引擎：Codex / 轻聊天直连 / ACP） ===== */}
        {!hasSearch && activeTab === 'connection' ? (
          <div class="s-page page-enter" key="tab:connection" data-settings-section="connection">
            <div class="s-page-head-row" id="settings-connection">
              <h1 id="settings-h-connection" class="s-page-title" tabIndex={-1}>模型与连接</h1>
              {connStatus ? (
                <span
                  id="settings-engine-status"
                  class={`s-status-pill ${connStatus.key === 'ready' ? 'is-ok' : state?.lastError ? 'is-err' : connStatus.key === 'connecting' ? 'is-info' : ''}`}
                  title={connStatus.detail}
                >
                  <span class="s-status-dot" />
                  <span>{connStatus.top}</span>
                </span>
              ) : null}
            </div>

            <div class="engine-mode-bar">
              <div class="s-seg" id="engine-mode-seg" role="group" aria-label="引擎模式">
                {ENGINE_MODE_CHOICES.map(item => (
                  <button
                    key={item.value}
                    type="button"
                    class={`s-seg-btn${engineMode === item.value ? ' is-active' : ''}`}
                    data-engine-mode={item.value}
                    aria-pressed={String(engineMode === item.value)}
                    onClick={() => setEngineMode(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {state?.lastError ? (
              <div class="settings-inline-alert" role="status">
                <span class="settings-status-dot is-err" />
                <span>{state.lastError}</span>
              </div>
            ) : null}

            {activeRunning ? (
              <p class="settings-inline-hint">当前有任务正在执行，结束后可修改连接设置</p>
            ) : null}

            {engineMode === 'codex' ? (
              <form
                id="settings-form"
                class="s-card s-form-card"
                noValidate
                onSubmit={handleSettingsSubmit}
              >
                <div class="s-field-block">
                  <div class="settings-field-head">
                    <label for="base-url" class="s-field-label">中转 / 官方 API 地址</label>
                    <div class="engine-quick-links">
                      <button
                        type="button"
                        class="settings-link-btn"
                        disabled={fieldsDisabled}
                        onClick={() => {
                          const v = 'https://api.openai.com/v1';
                          setBaseUrl(v);
                          settingsFeedbackSignal.value = '';
                          captureSettingsDraft({ baseUrl: v });
                        }}
                      >
                        官方 OpenAI
                      </button>
                      <button
                        type="button"
                        class="settings-link-btn"
                        disabled={fieldsDisabled}
                        onClick={() => {
                          const v = 'http://localhost:11434/v1';
                          setBaseUrl(v);
                          settingsFeedbackSignal.value = '';
                          captureSettingsDraft({ baseUrl: v });
                        }}
                      >
                        本地 Ollama
                      </button>
                    </div>
                  </div>
                  <input
                    ref={baseUrlRef}
                    id="base-url"
                    type="url"
                    class="settings-input t-mono"
                    placeholder="https://api.openai.com/v1 或中转 / 本地地址"
                    required
                    autocomplete="off"
                    disabled={fieldsDisabled}
                    value={baseUrl}
                    onInput={e => {
                      const v = e.currentTarget.value;
                      setBaseUrl(v);
                      settingsFeedbackSignal.value = '';
                      captureSettingsDraft({ baseUrl: v });
                    }}
                  />
                </div>

                <div class="settings-field-grid">
                  <div class="s-field-block">
                    <div class="settings-field-head">
                      <label for="model" class="s-field-label">默认模型</label>
                      <button ref={modelsRefreshRef} id="models-refresh" type="button" class="settings-link-btn">获取列表</button>
                    </div>
                    <input
                      ref={modelRef}
                      id="model"
                      class="settings-input t-mono"
                      list="engine-model-options"
                      placeholder="选择或输入模型 ID"
                      required
                      autocomplete="off"
                      disabled={fieldsDisabled}
                      value={model}
                      onInput={e => {
                        const v = e.currentTarget.value;
                        setModel(v);
                        settingsFeedbackSignal.value = '';
                        captureSettingsDraft({ model: v });
                      }}
                    />
                    <datalist ref={modelOptionsRef} id="engine-model-options" />
                    {model.trim() && formatModelDisplayName(model.trim()) !== model.trim() ? (
                      <p class="settings-field-note">{`显示为 ${formatModelDisplayName(model.trim())}（底层传原 ID）`}</p>
                    ) : null}
                    <p ref={catalogStatusRef} id="model-catalog-status" class="settings-field-note" role="status" />
                  </div>

                  <div class="s-field-block">
                    <div class="settings-field-head">
                      <label for="api-key" class="s-field-label">
                        {isLocalEndpoint(baseUrl) ? 'API 密钥（本地可留空）' : 'API 密钥'}
                      </label>
                      {state?.hasKey ? (
                        <button
                          id="forget-key"
                          type="button"
                          class="settings-link-btn is-danger"
                          data-armed={String(forgetKeyArmed)}
                          disabled={!online || controlPending}
                          onClick={handleForgetKey}
                        >
                          {forgetKeyArmed ? '再次点击确认清除' : '清除'}
                        </button>
                      ) : null}
                    </div>
                    <input
                      ref={apiKeyRef}
                      id="api-key"
                      type="password"
                      class="settings-input t-mono"
                      placeholder={
                        isLocalEndpoint(baseUrl)
                          ? '本地 Ollama 可留空'
                          : state?.hasKey
                            ? '已由本机系统加密保存，留空继续使用'
                            : '输入官方或中转密钥'
                      }
                      autocomplete="off"
                      spellcheck={false}
                      disabled={fieldsDisabled}
                      value={apiKey}
                      onInput={e => {
                        setApiKey(e.currentTarget.value);
                        settingsFeedbackSignal.value = '';
                        captureSettingsDraft();
                      }}
                    />
                    {state?.hasKey ? (
                      <p class="settings-field-note">
                        <span id="key-status">{state.keyStorage?.remembered ? '本机加密存储' : '仅本次运行有效'}</span>
                      </p>
                    ) : null}
                  </div>
                </div>

                <div class="s-form-divider-row">
                  <div class="s-row-text">
                    <div class="s-row-label">默认执行权限</div>
                    <div id="execution-note" class="s-row-desc">
                      {EXECUTION_NOTES[executionMode] ?? EXECUTION_NOTES['read-only']}
                    </div>
                  </div>
                  <div class="s-seg" id="execution-mode" role="group" aria-label="默认执行权限">
                    {EXECUTION_MODE_CHOICES.map(item => (
                      <button
                        key={item.value}
                        type="button"
                        class={`s-seg-btn${executionMode === item.value ? ' is-active' : ''}`}
                        data-execution-mode={item.value}
                        aria-pressed={String(executionMode === item.value)}
                        disabled={fieldsDisabled}
                        onClick={() => {
                          setExecutionMode(item.value);
                          settingsFeedbackSignal.value = '';
                          captureSettingsDraft({ executionMode: item.value });
                        }}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="s-form-footer" role="region" aria-label="保存连接">
                  <button
                    id="conn-advanced-toggle"
                    type="button"
                    class="s-disclosure-btn"
                    aria-expanded={String(advancedExpanded)}
                    onClick={() => setShowAdvancedConn(prev => !prev)}
                  >
                    <span>{advancedExpanded ? '收起多连接与高级选项' : '展开多连接与高级选项'}</span>
                  </button>
                  <div class="s-form-footer-right">
                    <div class="settings-save-status">
                      <p id="settings-feedback" class="settings-feedback-ok" role="status" hidden={!feedback}>{feedback}</p>
                      <div id="settings-error" class="settings-feedback-err" role="alert" hidden={!errorText}>{errorText}</div>
                    </div>
                    <button
                      type="submit"
                      class="s-primary-btn"
                      id="save-settings"
                      disabled={!online || fieldsDisabled}
                    >
                      保存并重连
                    </button>
                  </div>
                </div>

                {advancedExpanded ? (
                  <div id="conn-advanced-panel" class="s-advanced-panel">
                    {profiles.length > 0 ? (
                      <div class="s-field-block">
                        <span class="s-field-label">{`已保存连接（${profiles.length}）`}</span>
                        <div class="profile-picker">
                          <CustomSelect
                            id="saved-profile"
                            listboxLabel="已保存连接"
                            value={selectedProfile}
                            options={profileOptions}
                            disabled={profilePickerDisabled}
                            onChange={val => setSelectedProfile(val)}
                          />
                          <button
                            id="switch-profile"
                            type="button"
                            class="button small"
                            disabled={profilePickerDisabled || !chosenProfile || (chosenProfile.id === state?.profileId && ui.settingsScope !== 'unconfigured')}
                            onClick={() => void handleSwitchProfile()}
                          >
                            切换
                          </button>
                          <button
                            id="new-connection"
                            type="button"
                            class="button small"
                            disabled={profilePickerDisabled}
                            onClick={handleNewConnection}
                          >
                            新增连接
                          </button>
                        </div>
                      </div>
                    ) : null}

                    <div class="s-field-block">
                      <label for="workspace" class="s-field-label">默认工作目录</label>
                      <div class="settings-input-row">
                        <input
                          ref={workspaceRef}
                          id="workspace"
                          class="settings-input t-mono"
                          required
                          autocomplete="off"
                          disabled={fieldsDisabled}
                          value={workspace}
                          onInput={e => {
                            const v = e.currentTarget.value;
                            setWorkspace(v);
                            settingsFeedbackSignal.value = '';
                            captureSettingsDraft({ workspace: v });
                          }}
                        />
                        {canChooseWorkspace ? (
                          <button
                            type="button"
                            id="choose-workspace"
                            class="button small"
                            disabled={fieldsDisabled}
                            onClick={async () => {
                              const selected = await getBridge()?.chooseWorkspace?.();
                              if (selected) {
                                setWorkspace(selected);
                                settingsFeedbackSignal.value = '';
                                captureSettingsDraft({ workspace: selected });
                              }
                            }}
                          >
                            选择
                          </button>
                        ) : null}
                      </div>
                      {projectInvalid ? (
                        <div id="project-path-warning" class="settings-inline-alert" role="alert">
                          <span class="settings-status-dot is-warn" />
                          <span class="t-mono">{`目录不存在：${currentProject.path}`}</span>
                          <button id="repoint-project" type="button" class="button small" disabled={fieldsDisabled} onClick={() => void handleRepointProject()}>
                            重新定位
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </form>
            ) : null}

            {engineMode === 'light-chat' ? (
              <form id="light-chat-form" class="s-card s-form-card" noValidate onSubmit={handleSaveLightChat}>
                <div class="settings-field-grid">
                  <div class="s-field-block">
                    <span class="s-field-label">协议类型</span>
                    <CustomSelect
                      id="light-chat-protocol"
                      listboxLabel="轻聊天协议类型"
                      value={lcWireApi}
                      options={LIGHT_CHAT_PROTOCOLS}
                      disabled={engineActionBusy}
                      onChange={val => {
                        setLcWireApi(val);
                        setLcError('');
                      }}
                    />
                  </div>
                  <div class="s-field-block">
                    <label for="light-chat-name" class="s-field-label">连接名称</label>
                    <input
                      id="light-chat-name"
                      type="text"
                      class="settings-input"
                      placeholder="例如：本地 Ollama / Anthropic 直连"
                      autocomplete="off"
                      disabled={engineActionBusy}
                      value={lcName}
                      onInput={e => setLcName(e.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="s-field-block">
                  <div class="settings-field-head">
                    <label for="light-chat-url" class="s-field-label">接口地址</label>
                    <button
                      id="light-chat-fill-ollama"
                      type="button"
                      class="settings-link-btn"
                      disabled={engineActionBusy}
                      onClick={() => {
                        setLcWireApi('openai-chat');
                        setLcBaseUrl('http://localhost:11434/v1');
                        if (!lcName.trim()) setLcName('本地 Ollama');
                        setLcError('');
                      }}
                    >
                      一键填本地 Ollama
                    </button>
                  </div>
                  <input
                    id="light-chat-url"
                    type="url"
                    class="settings-input t-mono"
                    placeholder="http://localhost:11434/v1 或 https://api.anthropic.com"
                    autocomplete="off"
                    disabled={engineActionBusy}
                    value={lcBaseUrl}
                    onInput={e => {
                      setLcBaseUrl(e.currentTarget.value);
                      setLcError('');
                    }}
                  />
                </div>

                <div class="settings-field-grid">
                  <div class="s-field-block">
                    <div class="settings-field-head">
                      <label for="light-chat-model" class="s-field-label">默认模型</label>
                      <button
                        id="light-chat-fetch-models"
                        type="button"
                        class="settings-link-btn"
                        disabled={!online || lcModelsLoading || engineActionBusy}
                        onClick={() => void handleFetchLightChatModels()}
                      >
                        {lcModelsLoading ? '获取中…' : '获取模型列表'}
                      </button>
                    </div>
                    <input
                      id="light-chat-model"
                      type="text"
                      class="settings-input t-mono"
                      placeholder="例如：qwen2.5:14b / claude-sonnet-4"
                      autocomplete="off"
                      disabled={engineActionBusy}
                      value={lcModel}
                      onInput={e => {
                        setLcModel(e.currentTarget.value);
                        setLcError('');
                      }}
                    />
                    {lcModels.length > 0 ? (
                      <div class="engine-model-chips">
                        {lcModels.slice(0, 8).map(m => (
                          <button
                            key={m}
                            type="button"
                            class={`settings-chip${lcModel === m ? ' is-teal' : ''}`}
                            onClick={() => setLcModel(m)}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div class="s-field-block">
                    <label for="light-chat-key" class="s-field-label">
                      {isLocalEndpoint(lcBaseUrl) ? '本地 Ollama 可留空' : 'API 密钥'}
                    </label>
                    <input
                      id="light-chat-key"
                      type="password"
                      class="settings-input t-mono"
                      placeholder={isLocalEndpoint(lcBaseUrl) ? '本地 Ollama 可留空' : '输入 API 密钥'}
                      autocomplete="off"
                      spellcheck={false}
                      disabled={engineActionBusy}
                      value={lcApiKey}
                      onInput={e => {
                        setLcApiKey(e.currentTarget.value);
                        setLcError('');
                      }}
                    />
                  </div>
                </div>

                <div class="s-form-footer" role="region" aria-label="保存轻聊天直连">
                  <div class="settings-save-status">
                    <p class="settings-feedback-ok" role="status" hidden={!lcFeedback}>{lcFeedback}</p>
                    <div class="settings-feedback-err" role="alert" hidden={!lcError}>{lcError}</div>
                  </div>
                  <button
                    id="light-chat-save"
                    type="submit"
                    class="s-primary-btn"
                    disabled={!online || engineActionBusy}
                  >
                    {engineActionBusy ? '保存中…' : '保存并启用'}
                  </button>
                </div>
              </form>
            ) : null}

            {engineMode === 'acp' ? (
              <form id="acp-engine-form" class="s-card s-form-card" noValidate onSubmit={handleSaveAcp}>
                <div class="settings-field-grid">
                  <div class="s-field-block">
                    <span class="s-field-label">ACP 预设</span>
                    <CustomSelect
                      id="acp-preset-select"
                      listboxLabel="ACP 代理预设"
                      value={acpPreset}
                      options={ACP_PRESETS.map(p => ({ value: p.value, label: p.label }))}
                      disabled={engineActionBusy}
                      onChange={val => {
                        setAcpPreset(val);
                        setAcpError('');
                      }}
                    />
                  </div>
                  <div class="s-field-block">
                    <label for="acp-name" class="s-field-label">显示名称</label>
                    <input
                      id="acp-name"
                      type="text"
                      class="settings-input"
                      placeholder={ACP_PRESETS.find(p => p.value === acpPreset)?.displayName || 'ACP 代理'}
                      autocomplete="off"
                      disabled={engineActionBusy}
                      value={acpName}
                      onInput={e => setAcpName(e.currentTarget.value)}
                    />
                  </div>
                </div>

                {acpPreset === 'custom-acp' ? (
                  <div class="settings-field-grid">
                    <div class="s-field-block">
                      <label for="acp-command" class="s-field-label">启动命令</label>
                      <input
                        id="acp-command"
                        type="text"
                        class="settings-input t-mono"
                        placeholder="例如：my-agent-acp"
                        autocomplete="off"
                        disabled={engineActionBusy}
                        value={acpCommand}
                        onInput={e => {
                          setAcpCommand(e.currentTarget.value);
                          setAcpError('');
                        }}
                      />
                    </div>
                    <div class="s-field-block">
                      <label for="acp-args" class="s-field-label">命令参数（空格分隔）</label>
                      <input
                        id="acp-args"
                        type="text"
                        class="settings-input t-mono"
                        placeholder="例如：acp --stdio"
                        autocomplete="off"
                        disabled={engineActionBusy}
                        value={acpArgs}
                        onInput={e => setAcpArgs(e.currentTarget.value)}
                      />
                    </div>
                  </div>
                ) : null}

                <div class="s-form-footer" role="region" aria-label="保存 ACP 代理">
                  <div class="settings-save-status">
                    <p class="settings-feedback-ok" role="status" hidden={!acpFeedback}>{acpFeedback}</p>
                    <div class="settings-feedback-err" role="alert" hidden={!acpError}>{acpError}</div>
                  </div>
                  <button
                    id="acp-save"
                    type="submit"
                    class="s-primary-btn"
                    disabled={!online || engineActionBusy}
                  >
                    {engineActionBusy ? '保存中…' : '保存并启用'}
                  </button>
                </div>
              </form>
            ) : null}

            {(() => {
              const mergedProviders = [];
              const seenIds = new Set();
              const sourceProviders = providersList.length
                ? providersList
                : (Array.isArray(providersSummary?.providers) ? providersSummary.providers : []);
              for (const p of sourceProviders) {
                if (!p || !p.id || seenIds.has(p.id)) continue;
                seenIds.add(p.id);
                mergedProviders.push(p);
              }
              for (const cfg of acpConfigsList) {
                if (!cfg || !cfg.id || seenIds.has(cfg.id)) continue;
                seenIds.add(cfg.id);
                mergedProviders.push({ ...cfg, kind: 'acp', engineKind: 'acp', acpOnly: true });
              }
              const activeProvId = providersSummary?.activeProviderId ?? state?.activeProvider?.id ?? null;
              const healthMap = state?.relayHealth?.relays ?? {};
              const findHealthForItem = item => {
                if (!item?.id) return null;
                const directKey = `provider:${item.id}`;
                if (Object.hasOwn(healthMap, directKey)) return healthMap[directKey];
                const entries = Object.values(healthMap);
                const byProvId = entries.find(e => e && e.providerId && e.providerId === item.id);
                return byProvId ?? null;
              };
              const runRelayProbeAll = async mode => {
                if (relayProbeBusy) return;
                setRelayProbeBusy(`all:${mode}`);
                try {
                  await action('probeAllRelaysHealth', { mode }, { success: mode === 'balance' ? '已完成中转站只读余额刷新。' : '已完成已配置站点连通延迟测速。' });
                } finally {
                  setRelayProbeBusy('');
                }
              };
              const runRelayProbeOne = async item => {
                if (relayProbeBusy) return;
                setRelayProbeBusy(item.id);
                try {
                  await action('probeRelayHealth', { providerId: item.id, mode: 'all' }, { silentSuccess: true });
                } finally {
                  setRelayProbeBusy('');
                }
              };
              if (!mergedProviders.length) return null;
              return (
                <SettingsGroup
                  title="已配置的引擎连接"
                  id="configured-engines-section"
                  actionNode={(
                    <div class="settings-inline-actions">
                      <button
                        id="relay-probe-all-speed"
                        type="button"
                        class="s-outline-btn"
                        disabled={!online || Boolean(relayProbeBusy)}
                        onClick={() => void runRelayProbeAll('latency')}
                      >
                        {relayProbeBusy === 'all:latency' ? '测速中…' : '全部测速'}
                      </button>
                      <button
                        id="relay-probe-all-balance"
                        type="button"
                        class="s-outline-btn"
                        disabled={!online || Boolean(relayProbeBusy)}
                        onClick={() => void runRelayProbeAll('balance')}
                      >
                        {relayProbeBusy === 'all:balance' ? '查余中…' : '刷新余额'}
                      </button>
                    </div>
                  )}
                >
                  {mergedProviders.map(item => {
                    const brand = resolveEngineBrand(item);
                    const isActive = Boolean(item.active || (activeProvId && item.id === activeProvId));
                    const isAcpItem = item.engineKind === 'acp' || item.kind === 'acp';
                    const health = findHealthForItem(item);
                    const latency = health?.latency ?? null;
                    const balance = health?.balance ?? null;
                    const acpCmdText = [item.command || item.acpCommand, ...(Array.isArray(item.args || item.acpArgs) ? (item.args || item.acpArgs) : [])]
                      .filter(Boolean)
                      .join(' ');
                    const metaText = isAcpItem
                      ? [item.preset || item.acpPreset || 'acp', acpCmdText || item.model].filter(Boolean).join(' · ')
                      : [item.wireApi || item.engineKind || item.kind, item.model, item.baseUrl].filter(Boolean).join(' · ');
                    return (
                      <div key={item.id} class="s-row engine-provider-row" data-provider-id={item.id}>
                        <div class="s-row-main">
                          <span class={`engine-brand-icon ${brand.isRelay ? 'is-relay' : 'is-official'}`} aria-hidden="true">
                            <Icon id={brand.iconId} />
                          </span>
                          <div class="s-row-text">
                            <div class="settings-token-title-line">
                              <span class="s-row-label">{item.name || brand.engineLabel}</span>
                              {isActive ? <span class="settings-chip is-teal">当前启用</span> : null}
                            </div>
                            {metaText ? <div class="s-row-desc t-mono truncate">{metaText}</div> : null}
                          </div>
                        </div>
                        <div class="s-row-ctrl settings-inline-actions">
                          {latency ? (
                            <span
                              class={`w5-health-pill is-${latency.tone || 'neutral'}`}
                              title="只读连通延迟（不消耗生成额度）"
                            >
                              <span class={`w5-health-dot is-${latency.tone || 'neutral'}`} />
                              <span>{latency.label}</span>
                            </span>
                          ) : null}
                          {balance ? (
                            <span
                              class={`w5-health-pill ${balance.supported ? 'is-teal' : 'is-neutral'}`}
                              title="仅使用当前 API Key 只读查询，绝不虚报"
                            >
                              {balance.label}
                            </span>
                          ) : null}
                          {!isAcpItem ? (
                            <button
                              type="button"
                              class="s-outline-btn"
                              disabled={!online || Boolean(relayProbeBusy)}
                              onClick={() => void runRelayProbeOne(item)}
                            >
                              {relayProbeBusy === item.id ? '探测中…' : '测速'}
                            </button>
                          ) : null}
                          {!isActive ? (
                            <button
                              type="button"
                              class="s-outline-btn"
                              disabled={!online || engineActionBusy}
                              onClick={() => void handleActivateProvider(item)}
                            >
                              切换
                            </button>
                          ) : null}
                          <button
                            type="button"
                            class="s-danger-soft-btn"
                            disabled={!online || engineActionBusy}
                            onClick={() => void handleDeleteProvider(item)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </SettingsGroup>
              );
            })()}

            <SettingsGroup title="模型列表显示">
              <SettingsRow
                icon="plug"
                label="在模型列表中显示同引擎的多个中转站"
                labelId="show-multi-relay-models-label"
                labelFor="show-multi-relay-models"
                control={(
                  <Switch
                    id="show-multi-relay-models"
                    checked={showMultiRelayModelsSignal.value}
                    labelledBy="show-multi-relay-models-label"
                    onChange={(checked, { programmatic }) => { if (!programmatic) setShowMultiRelayModels(checked); }}
                  />
                )}
              />
            </SettingsGroup>
          </div>
        ) : null}

        {/* ===== 分页 4：模型与能力 · 本地接口 ===== */}
        {!hasSearch && activeTab === 'bridge' ? (
          <div id="local-bridge-section" class="s-page page-enter" key="tab:bridge" data-settings-section="bridge">
            <div class="s-page-head-row">
              <h1 id="settings-h-local-bridge" class="s-page-title" tabIndex={-1}>本地接口</h1>
              <span
                id="local-bridge-status-pill"
                class={`s-status-pill ${bridgeEnabled && bridgeListening ? 'is-ok' : bridgeEnabled && localBridge?.lastError ? 'is-err' : ''}`}
              >
                <span class="s-status-dot" />
                <span>{bridgeEnabled ? (bridgeListening ? '本机监听中' : '启动中') : '已关闭'}</span>
              </span>
            </div>

            <SettingsGroup>
              <SettingsRow
                icon="bridge"
                label="启用本地接口"
                labelId="local-bridge-enabled-label"
                labelFor="local-bridge-enabled"
                desc={
                  bridgeEnabled
                    ? bridgeListening
                      ? `监听 127.0.0.1:${localBridge?.port ?? 47891} · 仅本机 · 拒绝跨站请求`
                      : (localBridge?.lastError || '正在启动本机监听…')
                    : '仅监听 127.0.0.1，按令牌作用域开放只读调用和项目派单'
                }
                control={(
                  <Switch
                    id="local-bridge-enabled"
                    checked={bridgeEnabled}
                    disabled={!online || bridgeBusy}
                    labelledBy="local-bridge-enabled-label"
                    onChange={(val, { programmatic } = {}) => {
                      if (!programmatic) void handleToggleLocalBridge(val);
                    }}
                  />
                )}
              />
            </SettingsGroup>

            <SettingsGroup title="一键接入 AI 客户端">
              {bridgeClients.length > 0 ? bridgeClients.map(client => {
                const acting = bridgeClientsBusy === client.id;
                return (
                  <div key={client.id} class="s-row" data-bridge-client={client.id}>
                    <div class="s-row-text">
                      <div class="settings-token-title-line">
                        <span class="s-row-label">{client.name}</span>
                        {client.configError ? (
                          <span class="settings-chip">配置异常</span>
                        ) : client.connected && !client.needsSync ? (
                          <span class="settings-chip is-teal">已接入</span>
                        ) : client.connected && client.needsSync ? (
                          <span class="settings-chip">需同步路径</span>
                        ) : client.installed ? (
                          <span class="settings-chip">已检测到</span>
                        ) : (
                          <span class="settings-chip">未检测到</span>
                        )}
                      </div>
                      <div class="s-row-desc t-mono" style="word-break: break-all;">
                        {client.configError || client.configPath}
                      </div>
                    </div>
                    <div class="s-row-ctrl settings-inline-actions">
                      {client.connected ? (
                        <>
                          <button
                            type="button"
                            class="s-outline-btn"
                            disabled={!online || bridgeBusy || Boolean(bridgeClientsBusy) || Boolean(client.configError)}
                            onClick={() => void handleConnectClient(client)}
                          >
                            {acting ? '同步中…' : client.needsSync ? '同步配置' : '重新接入'}
                          </button>
                          <button
                            type="button"
                            class="s-danger-soft-btn"
                            disabled={!online || bridgeBusy || Boolean(bridgeClientsBusy) || Boolean(client.configError)}
                            onClick={() => void handleDisconnectClient(client)}
                          >
                            断开
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="s-primary-btn s-primary-btn-sm"
                          disabled={!online || bridgeBusy || Boolean(bridgeClientsBusy) || Boolean(client.configError)}
                          onClick={() => void handleConnectClient(client)}
                        >
                          {acting ? '接入中…' : '一键接入'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              }) : (
                <div class="s-empty-row">正在探测本机 AI 客户端…</div>
              )}
            </SettingsGroup>

            {bridgeEnabled ? (
              <>
                <SettingsGroup title="访问令牌">
                  {activeTokens.length > 0 ? activeTokens.map(tk => (
                    <div key={tk.id} class="s-row" data-token-id={tk.id}>
                      <div class="s-row-text">
                        <div class="settings-token-title-line">
                          <span class="s-row-label">{tk.name}</span>
                          <span class="t-mono settings-muted-sm">{tk.prefix}</span>
                          {tk.allowAllModels ? (
                            <span class="settings-chip is-teal">
                              {tk.allowDynamicEffort !== false ? '不限模型 · 动态推理' : '不限模型'}
                            </span>
                          ) : (
                            <>
                              {(tk.allowedModels ?? []).map(m => (
                                <span key={m} class="settings-chip t-mono">{m}</span>
                              ))}
                              {tk.allowDynamicEffort !== false ? (
                                <span class="settings-chip">动态推理</span>
                              ) : null}
                            </>
                          )}
                          <span class="settings-chip">{scopeLabel(tk.scope)}</span>
                          <span class="settings-chip">{`默认${EFFORT_LABELS[tk.reasoningEffort] || tk.reasoningEffort}`}</span>
                        </div>
                        <div class="s-row-desc t-mono t-num">
                          {`今日 ${tk.usedToday} / ${tk.dailyLimit} · ${formatRelativeUsed(tk.lastUsedAt)}`}
                        </div>
                      </div>
                      <div class="s-row-ctrl settings-inline-actions">
                        <button
                          type="button"
                          class="s-outline-btn"
                          disabled={bridgeBusy}
                          onClick={() => openEditTokenModal(tk)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          class="s-outline-btn"
                          onClick={() => void handleCopyText(buildMcpConfigJson({
                            scriptPath: bridgeScriptPath,
                            baseUrl: bridgeBaseUrl,
                            tokenValue: '<填入创建时保存的令牌>',
                          }), '已复制 MCP 配置')}
                        >
                          复制配置
                        </button>
                        <button
                          type="button"
                          class="s-danger-soft-btn"
                          disabled={bridgeBusy}
                          onClick={() => openRevokeTokenModal(tk)}
                        >
                          吊销
                        </button>
                      </div>
                    </div>
                  )) : (
                    <div class="s-empty-row">暂无有效访问令牌</div>
                  )}

                  <div class="s-row s-bridge-bar">
                    <div class="s-bridge-addr">
                      <span id="local-bridge-url" class="t-mono settings-muted-sm">{bridgeBaseUrl}</span>
                      <button
                        type="button"
                        class="settings-ghost-btn"
                        onClick={() => void handleCopyText(bridgeBaseUrl, '已复制接口地址')}
                      >
                        复制地址
                      </button>
                    </div>
                    <button
                      id="local-bridge-create-token"
                      type="button"
                      class="s-primary-btn s-primary-btn-sm"
                      disabled={bridgeBusy}
                      onClick={openCreateTokenModal}
                    >
                      + 创建令牌
                    </button>
                  </div>
                </SettingsGroup>

                {revokedTokens.length > 0 ? (
                  <div class="settings-revoked-wrap">
                    <button
                      id="local-bridge-toggle-revoked"
                      type="button"
                      class="settings-revoked-toggle"
                      onClick={() => setShowRevoked(prev => !prev)}
                    >
                      {`${showRevoked ? '▾' : '▸'} 已吊销（${revokedTokens.length}）`}
                    </button>
                    {showRevoked ? (
                      <div class="settings-revoked-list">
                        {revokedTokens.map(tk => (
                          <div key={tk.id} class="settings-revoked-row">
                            <span class="settings-revoked-name">
                              {tk.name}{' '}
                              <span class="t-mono">{tk.prefix}</span>
                            </span>
                            <span>已失效</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <SettingsGroup
                  title="调用记录"
                  actionNode={bridgeLogs.length > 0 ? (
                    <button
                      id="local-bridge-clear-logs"
                      type="button"
                      class="settings-ghost-btn"
                      disabled={bridgeBusy}
                      onClick={() => void handleClearBridgeLogs()}
                    >
                      清空
                    </button>
                  ) : null}
                >
                  <div id="local-bridge-logs" class="s-log-list">
                    {bridgeLogs.length > 0 ? bridgeLogs.slice(0, 8).map(log => (
                      <div key={log.id} class="s-log-row">
                        <div class="settings-log-left">
                          <span class={`settings-status-dot ${log.ok ? 'is-ok' : 'is-err'}`} />
                          <span class="t-mono settings-muted-sm">{log.time}</span>
                          <span class="settings-log-caller truncate">{log.caller}</span>
                          <span class="t-mono settings-muted-sm settings-log-model">
                            {log.reasoningEffort ? `${log.model} · ${log.reasoningEffort}` : log.model}
                          </span>
                        </div>
                        <div class="settings-log-right t-mono">
                          <span class="settings-muted-sm">{log.durationLabel || `${log.durationMs}ms`}</span>
                          <span class={log.ok ? 'settings-muted-sm' : 'settings-text-danger'}>{log.detail}</span>
                        </div>
                      </div>
                    )) : (
                      <div class="s-empty-row">暂无调用记录</div>
                    )}
                  </div>
                </SettingsGroup>
              </>
            ) : null}

            <RemoteNodeSection remoteNode={state?.remoteNode} online={online} />
          </div>
        ) : null}

        {/* ===== 分页 7：数据与系统 · 数据与归档 ===== */}
        {!hasSearch && activeTab === 'data' ? (
          <div id="data-settings" class="s-page page-enter" key="tab:data" data-settings-section="data">
            <h1 id="settings-h-data" class="s-page-title" tabIndex={-1}>数据与归档</h1>

            <SettingsGroup title="本地存储">
              <SettingsRow
                icon="folder"
                label="本地数据位置"
                desc={installation?.runtimeRoot ?? '—'}
                descId="about-data-root"
                control={(
                  <div class="settings-inline-actions">
                    {canOpenRoot ? (
                      <button
                        id="open-profile-root"
                        type="button"
                        class="s-outline-btn"
                        onClick={async () => {
                          try { await getBridge().openPath(state.profileRoot); }
                          catch (error) { toast(`打开目录失败：${error.message}`); }
                        }}
                      >
                        打开目录
                      </button>
                    ) : null}
                    {installation?.runtimeRoot ? (
                      <button
                        type="button"
                        class="s-outline-btn"
                        onClick={() => void handleCopyText(installation.runtimeRoot, '已复制目录路径')}
                      >
                        复制
                      </button>
                    ) : null}
                  </div>
                )}
              />
            </SettingsGroup>

            <ComponentsManagerGroup
              componentsState={componentsState}
              runtimeRoot={installation?.runtimeRoot ?? ''}
              online={online}
              busyKind={componentBusyKind}
              localErrors={componentErrors}
              checksumsFile={checksumsFile}
              onOpenCacheDir={
                typeof getBridge()?.openPath === 'function'
                  ? async dir => {
                      try { await getBridge().openPath(dir); }
                      catch (error) { toast(`打开目录失败：${error.message}`); }
                    }
                  : null
              }
              onPickChecksums={() => void handlePickChecksumsFile()}
              onInstall={kind => void handleInstallComponent(kind)}
              onCancel={kind => void handleCancelComponent(kind)}
              onVerify={kind => void handleVerifyComponent(kind)}
            />

            <SettingsGroup title="诊断与排障" id="diagnostic-bundle-section">
              <div class="s-row">
                <div class="s-row-main">
                  <div class="s-row-text">
                    <div class="s-row-label">导出脱敏诊断包</div>
                    <div class="s-row-desc" id="diagnostic-bundle-status">
                      {diagExportNote || '包含版本与构建溯源、系统环境、组件状态与脱敏日志尾部；经自动扫描零密钥、零个人路径、零对话正文后保存'}
                    </div>
                  </div>
                </div>
                <div class="s-row-ctrl">
                  <button
                    id="export-diagnostic-bundle"
                    type="button"
                    class="s-outline-btn"
                    disabled={!online || diagExportBusy}
                    onClick={async () => {
                      if (diagExportBusy) return;
                      setDiagExportBusy(true);
                      setDiagExportNote('');
                      try {
                        const bridge = getBridge();
                        if (window.independentAgent && typeof bridge?.exportDiagnosticBundle === 'function') {
                          const res = await bridge.exportDiagnosticBundle();
                          if (res && !res.canceled) {
                            setDiagExportNote(`已保存脱敏诊断包（${Math.max(1, Math.round((res.bytes || 0) / 1024))} KB）`);
                            toast('已导出脱敏诊断包。');
                          }
                        } else {
                          const generated = await bridge.invoke('generateDiagnosticBundle', {});
                          const blob = new Blob([generated.json], { type: 'application/json;charset=utf-8' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = generated.filename || 'the-code-diagnostic.json';
                          document.body.appendChild(a);
                          a.click();
                          a.remove();
                          setTimeout(() => URL.revokeObjectURL(url), 1000);
                          setDiagExportNote(`已生成脱敏诊断包（${Math.max(1, Math.round((generated.bytes || 0) / 1024))} KB）`);
                          toast('已下载脱敏诊断包。');
                        }
                      } catch (err) {
                        setDiagExportNote(err?.message || '导出诊断包失败。');
                      } finally {
                        setDiagExportBusy(false);
                      }
                    }}
                  >
                    {diagExportBusy ? '生成中…' : '导出脱敏诊断包'}
                  </button>
                </div>
              </div>
            </SettingsGroup>

            <SettingsGroup title="已归档会话" id="archive-settings">
              <div id="archived-list" class="s-archived-list">
                {archivedRows.map(row => (
                  <div key={`${row.profileId}/${row.threadId}`} class="s-row archived-row">
                    <div class="s-row-main">
                      <span class="s-row-icon">
                        <SettingsIcon name="archive" size={15} />
                      </span>
                      <div class="s-row-text">
                        <div class="s-row-label truncate">{row.title}</div>
                        <div class="s-row-desc t-mono truncate">{row.workspacePath}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="s-outline-btn"
                      onClick={() => void hooks.workflowUI?.unarchiveRow(row)}
                    >
                      恢复会话
                    </button>
                  </div>
                ))}
              </div>
              <div id="archived-empty" class="s-empty-row" hidden={archivedRows.length > 0}>
                当前没有已归档的会话
              </div>
            </SettingsGroup>
          </div>
        ) : null}

        {/* ===== 分页 8：数据与系统 · 关于 ===== */}
        {!hasSearch && activeTab === 'about' ? (
          <div id="about-settings" class="s-page page-enter" key="tab:about" data-settings-section="about">
            <h1 id="settings-h-about" class="s-page-title" tabIndex={-1}>关于</h1>

            <div class="s-card s-about-card">
              <div class="s-about-head">
                <div class="s-about-brand">
                  <div class="s-brand-tile" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 18 18" fill="none">
                      <rect x="2" y="3.2" width="14" height="2.4" rx="1.2" fill="currentColor" stroke="none" />
                      <rect x="2" y="7.8" width="9.8" height="2.4" rx="1.2" fill="currentColor" stroke="none" opacity="0.86" />
                      <rect x="2" y="12.4" width="6.2" height="2.4" rx="1.2" fill="#0d9488" stroke="none" />
                    </svg>
                  </div>
                  <div>
                    <div class="s-about-name">The Code</div>
                    <div class="s-about-meta t-mono">
                      <span id="about-version">{aboutVersion}</span>
                      {'（'}
                      <span id="about-commit">{aboutCommit}</span>
                      {'）'}
                    </div>
                  </div>
                </div>

                <div class="settings-inline-actions">
                  <button id="check-update" type="button" class="s-outline-btn" onClick={() => void handleCheckUpdate()}>
                    检查更新
                  </button>
                  <button id="copy-version-info" type="button" class="s-outline-btn" onClick={() => void handleCopyVersionInfo()}>
                    复制诊断信息
                  </button>
                </div>
              </div>

              {updateStatus.text ? (
                <div class="s-about-update">
                  <p id="update-status" class="s-row-desc" role="status">
                    {updateStatus.text}
                    {updateStatus.links.map(([label, url]) => (
                      <span key={url}>
                        {' '}
                        <a
                          href={url}
                          class="settings-link-btn"
                          onClick={event => {
                            event.preventDefault();
                            void getBridge()?.openExternal?.(url);
                          }}
                        >
                          {label}
                        </a>
                      </span>
                    ))}
                  </p>
                </div>
              ) : (
                <p id="update-status" class="field-note" role="status" hidden />
              )}
            </div>

            <details class="s-card s-fold-card">
              <summary class="s-fold-summary">程序目录与构建详情</summary>
              <dl class="about-list s-about-details">
                <div><dt>构建号</dt><dd id="about-build" class="t-mono">{aboutBuildId}</dd></div>
                <div><dt>程序目录</dt><dd><code id="about-app-root" class="t-mono">{installation?.applicationRoot ?? '—'}</code></dd></div>
                <div><dt>MCP 脚本</dt><dd><code class="t-mono">{bridgeScriptPath}</code></dd></div>
              </dl>
            </details>
          </div>
        ) : null}
      </div>

      {/* ===== 本地接口统一三态弹窗：创建 / 一次性明文 / 吊销确认 ===== */}
      {tokenModal ? (
        <div
          id="local-bridge-modal-backdrop"
          class="settings-modal-backdrop"
          role="presentation"
          onClick={() => { if (tokenModal !== 'reveal' && !bridgeBusy) closeTokenModal(); }}
        >
          <div
            ref={bridgeModalRef}
            id="local-bridge-modal"
            class="settings-modal-card"
            role="dialog"
            aria-modal="true"
            onClick={e => e.stopPropagation()}
          >
            {tokenModal === 'create' || tokenModal === 'edit' ? (
              <form class="settings-modal-body" onSubmit={handleCreateTokenSubmit}>
                <div class="settings-modal-head">
                  <span class="settings-modal-title">{tokenModal === 'edit' ? '编辑访问令牌' : '创建访问令牌'}</span>
                  <button type="button" class="settings-ghost-btn" aria-label="关闭" disabled={bridgeBusy} onClick={() => closeTokenModal()}>✕</button>
                </div>

                <label class="settings-modal-field">
                  <span class="settings-field-caption">名称</span>
                  <input
                    id="bridge-token-name"
                    type="text"
                    class="settings-input"
                    value={newTokenName}
                    maxLength={64}
                    onInput={e => setNewTokenName(e.currentTarget.value)}
                  />
                </label>

                <div class="settings-bridge-policy-box">
                  <div class="settings-bridge-policy-head">
                    <span class="settings-bridge-policy-badge">{newTokenAllowAll ? '不限模型 · 动态推理' : '指定模型白名单'}</span>
                    <span class="settings-bridge-policy-scope">{scopeLabel(newTokenScope)}</span>
                  </div>
                  <p class="settings-row-desc">
                    {newTokenAllowAll
                      ? '允许调用当前中转站任意可用模型，并可按每次请求动态切换推理强度。'
                      : '仅允许调用下方白名单内的指定模型；推理强度仍可按需动态传递。'}
                  </p>
                </div>

                <fieldset class="bridge-token-scopes">
                  <legend>令牌作用域</legend>
                  {TOKEN_SCOPES.map(scope => (
                    <label key={scope.value}>
                      <input type="radio" name="bridge-token-scope" value={scope.value} checked={newTokenScope === scope.value} onChange={() => setNewTokenScope(scope.value)} />
                      {scope.label}
                    </label>
                  ))}
                  {newTokenScope === 'full' && <p class="settings-feedback-err">高权限：持有令牌的本机工具可派发完全访问的会话。</p>}
                </fieldset>

                <div class="settings-field-grid">
                  <div class="settings-modal-field">
                    <span class="settings-field-caption">默认推理强度</span>
                    <div class="s-seg" role="group" aria-label="令牌默认推理强度">
                      {REASONING_EFFORT_CHOICES.map(item => (
                        <button
                          key={item.value}
                          type="button"
                          class={`s-seg-btn${newTokenEffort === item.value ? ' is-active' : ''}`}
                          aria-pressed={String(newTokenEffort === item.value)}
                          onClick={() => setNewTokenEffort(item.value)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <label class="settings-modal-field">
                    <span class="settings-field-caption">每日调用上限</span>
                    <input
                      id="bridge-token-limit"
                      type="number"
                      min="1"
                      max="1000"
                      class="settings-input t-mono"
                      value={newTokenLimit}
                      onInput={e => setNewTokenLimit(e.currentTarget.value)}
                    />
                  </label>
                </div>

                <div class="settings-bridge-adv">
                  <button
                    id="bridge-token-adv-toggle"
                    type="button"
                    class="s-disclosure-btn"
                    aria-expanded={String(newTokenAdvancedOpen)}
                    onClick={() => setNewTokenAdvancedOpen(prev => !prev)}
                  >
                    <span>{newTokenAdvancedOpen ? '▾ 高级：仅限指定模型白名单' : '▸ 高级：仅限指定模型白名单'}</span>
                  </button>
                  {newTokenAdvancedOpen ? (
                    <div id="bridge-token-adv-body" class="settings-bridge-adv-body">
                      <label class="settings-bridge-check-row">
                        <input
                          id="bridge-token-restrict-models"
                          type="checkbox"
                          checked={!newTokenAllowAll}
                          onChange={e => setNewTokenAllowAll(!e.currentTarget.checked)}
                        />
                        <span>仅限调用以下白名单模型（取消勾选即放开全部模型）</span>
                      </label>
                      {!newTokenAllowAll ? (
                        <label class="settings-modal-field">
                          <span class="settings-field-caption">允许模型 ID（多个用逗号分隔）</span>
                          <input
                            id="bridge-token-model"
                            type="text"
                            class="settings-input t-mono"
                            placeholder="gpt-6.2-sol, gpt-6.2-astra"
                            value={newTokenModel}
                            onInput={e => setNewTokenModel(e.currentTarget.value)}
                          />
                        </label>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {tokenModalError ? <p class="settings-feedback-err" role="alert">{tokenModalError}</p> : null}

                <div class="settings-modal-actions">
                  <button id="bridge-token-cancel" type="button" class="button small" disabled={bridgeBusy} onClick={() => closeTokenModal()}>取消</button>
                  <button id="bridge-token-submit" type="submit" class="button primary small" disabled={bridgeBusy}>
                    {tokenModal === 'edit' ? '保存' : '创建'}
                  </button>
                </div>
              </form>
            ) : null}

            {tokenModal === 'reveal' && justCreated ? (
              <div class="settings-modal-body">
                <div class="settings-modal-head">
                  <span class="settings-modal-title">访问令牌已创建</span>
                </div>
                <p class="settings-row-desc">令牌明文仅在此时显示一次，关闭后不再展示</p>
                <div id="bridge-token-raw" class="settings-token-reveal t-mono">{justCreated.rawToken}</div>
                <div class="settings-modal-copy-row">
                  <button
                    id="bridge-copy-raw-token"
                    type="button"
                    class="button primary small"
                    onClick={() => void handleCopyText(justCreated.rawToken, '已复制访问令牌')}
                  >
                    复制令牌
                  </button>
                  <button
                    id="bridge-copy-mcp-config"
                    type="button"
                    class="button small"
                    onClick={() => void handleCopyText(buildMcpConfigJson({
                      scriptPath: bridgeScriptPath,
                      baseUrl: bridgeBaseUrl,
                      tokenValue: justCreated.rawToken,
                    }), '已复制 MCP 配置')}
                  >
                    复制 MCP 配置
                  </button>
                </div>
                <div class="settings-modal-actions settings-modal-actions-sep">
                  <button id="bridge-token-done" type="button" class="button small" onClick={closeTokenModal}>完成</button>
                </div>
              </div>
            ) : null}

            {tokenModal === 'revoke' && pendingRevoke ? (
              <div class="settings-modal-body">
                <div class="settings-modal-head">
                  <span class="settings-modal-title">{`吊销「${pendingRevoke.name}」？`}</span>
                </div>
                <p class="settings-row-desc">该访问令牌将立即失效，不影响 The Code 自身的服务连接</p>
                <div class="settings-modal-actions">
                  <button id="bridge-revoke-cancel" type="button" class="button small" disabled={bridgeBusy} onClick={() => closeTokenModal()}>取消</button>
                  <button
                    id="bridge-revoke-confirm"
                    type="button"
                    class="button danger small"
                    disabled={bridgeBusy}
                    onClick={() => void handleConfirmRevoke()}
                  >
                    吊销
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {/* ===== 扩展页插件运行隔离状态条（无侵入 Portal 到 #extensions-page） ===== */}
      {extPortalTarget && page === 'extensions' && !hasSearch
        ? createPortal(
            <PluginRuntimePanel
              runtime={pluginRuntime}
              isolation={pluginIsolation}
              online={online}
              busyPluginId={pluginBusyId}
              onStart={id => void handlePluginStart(id)}
              onStop={id => void handlePluginStop(id)}
            />,
            extPortalTarget,
          )
        : null}
    </section>
  );
}
