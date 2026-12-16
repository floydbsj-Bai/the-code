/**
 * Inline 3-step zero-jargon onboarding guide rendered strictly on the empty
 * unconfigured workspace canvas (never a modal overlay, never shown to configured users).
 * @module ui-src/components/OnboardingGuide
 */
import { useRef, useState } from 'preact/hooks';
import { action, getBridge, showSettings, toast } from '../store/app-store.js';

const PRESETS = Object.freeze([
  {
    id: 'openai-relay',
    label: 'OpenAI / 兼容中转站（推荐）',
    name: '默认中转站',
    wireApi: 'responses',
    defaultUrl: '',
    placeholderUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-5.4',
    needsKey: true,
    isAcp: false,
  },
  {
    id: 'anthropic-gemini',
    label: 'Anthropic / Gemini 官方直连',
    name: 'Anthropic 直连',
    wireApi: 'anthropic',
    defaultUrl: 'https://api.anthropic.com/v1',
    placeholderUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-6',
    needsKey: true,
    isAcp: false,
  },
  {
    id: 'ollama',
    label: '本机 Ollama（免密钥离线）',
    name: '本地 Ollama',
    wireApi: 'openai-chat',
    defaultUrl: 'http://127.0.0.1:11434/v1',
    placeholderUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    needsKey: false,
    isAcp: false,
  },
  {
    id: 'acp',
    label: 'ACP 本地 Agent（Codex / Claude）',
    name: 'ACP 本地 Agent',
    wireApi: 'acp',
    defaultUrl: '',
    placeholderUrl: '',
    defaultModel: '',
    needsKey: false,
    isAcp: true,
  },
]);

export function OnboardingGuide({ online, onDismiss }) {
  const [presetId, setPresetId] = useState('openai-relay');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('gpt-5.4');
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState(null);
  const [error, setError] = useState('');
  const probeEpochRef = useRef(0);

  const preset = PRESETS.find(item => item.id === presetId) ?? PRESETS[0];

  const invalidateProbe = () => {
    probeEpochRef.current += 1;
    setProbeResult(null);
  };

  const selectPreset = next => {
    setPresetId(next.id);
    setBaseUrl(next.defaultUrl);
    setModel(next.defaultModel);
    invalidateProbe();
    setError('');
  };

  const handleProbe = async () => {
    if (probing || !online) return;
    const url = baseUrl.trim();
    if (!url) {
      setError('请先填写接口地址。');
      return;
    }
    const epoch = ++probeEpochRef.current;
    setError('');
    setProbing(true);
    try {
      const bridge = getBridge();
      const res = await bridge.invoke('probeRelayHealth', {
        baseUrl: url,
        apiKey: apiKey.trim(),
        wireApi: preset.wireApi,
        kind: preset.id === 'ollama' ? 'ollama' : preset.wireApi,
        mode: 'latency',
      });
      if (probeEpochRef.current === epoch) {
        setProbeResult(res?.latency ?? null);
      }
    } catch (err) {
      if (probeEpochRef.current === epoch) {
        setError(err?.message || '测速失败，请核对地址与网络。');
      }
    } finally {
      if (probeEpochRef.current === epoch) {
        setProbing(false);
      }
    }
  };

  const handleComplete = async () => {
    if (saving || !online) return;
    if (preset.isAcp) {
      showSettings('connection');
      return;
    }
    const url = baseUrl.trim();
    const key = apiKey.trim();
    const targetModel = model.trim() || preset.defaultModel || 'gpt-5.4';
    if (!url) {
      setError('请先填写接口地址。');
      return;
    }
    if (preset.needsKey && !key) {
      setError('请填写 API 密钥（仅保存于本机系统保险箱）。');
      return;
    }
    setError('');
    setSaving(true);
    try {
      const saved = await action('providerUpsert', {
        kind: 'light-chat',
        engineKind: 'light-chat',
        name: preset.name,
        wireApi: preset.wireApi === 'responses' ? 'openai-responses' : preset.wireApi,
        baseUrl: url,
        model: targetModel,
        ...(key ? { apiKey: key } : {}),
        active: true,
      }, { success: `已连接 ${preset.name}，现在可以直接开始对话。` });
      if (saved) {
        toast('已完成首启配置，欢迎使用 The Code。');
      }
    } catch (err) {
      setError(err?.message || '保存连接失败，请核对填写内容。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div id="onboarding-guide" class="w5-onboarding" aria-label="首次使用 3 步开箱引导">
      <div class="w5-onboarding-head">
        <h1 class="w5-onboarding-title">欢迎使用 The Code</h1>
        <p class="w5-onboarding-sub">选一个模型入口，填好地址和密钥即可开始对话。密钥仅保存在本机系统保险箱，不上传任何服务器。</p>
      </div>

      <div class="w5-onboarding-grid">
        <div class="w5-step-card is-active">
          <div class="w5-step-title">
            <span class="w5-step-num">1</span>
            <span>选一种连接方式</span>
          </div>
          <div class="w5-preset-list" role="radiogroup" aria-label="选择连接方式">
            {PRESETS.map(item => {
              const selected = item.id === preset.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={String(selected)}
                  class={`w5-preset-btn${selected ? ' is-selected' : ''}`}
                  data-onboarding-preset={item.id}
                  onClick={() => selectPreset(item)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div class="w5-step-card">
          <div class="w5-step-title">
            <span class="w5-step-num">2</span>
            <span>{preset.isAcp ? '前往设置绑定本地 Agent' : '填地址、密钥与模型'}</span>
          </div>
          {preset.isAcp ? (
            <p class="w5-step-desc">ACP 引擎直接调用本机已安装的 Codex / Claude Code / OpenCode CLI，无需中转密钥。</p>
          ) : (
            <div class="w5-step-fields">
              <input
                id="onboarding-base-url"
                type="url"
                class="settings-input t-mono"
                placeholder={preset.placeholderUrl}
                value={baseUrl}
                onInput={e => { setBaseUrl(e.currentTarget.value); invalidateProbe(); }}
              />
              {preset.needsKey ? (
                <input
                  id="onboarding-api-key"
                  type="password"
                  class="settings-input t-mono"
                  placeholder="输入 API 密钥（sk-…）"
                  autocomplete="off"
                  value={apiKey}
                  onInput={e => { setApiKey(e.currentTarget.value); invalidateProbe(); }}
                />
              ) : null}
              <input
                id="onboarding-model"
                type="text"
                class="settings-input t-mono"
                placeholder="默认模型 ID"
                value={model}
                onInput={e => { setModel(e.currentTarget.value); invalidateProbe(); }}
              />
              <div class="w5-step-probe-row">
                <button
                  id="onboarding-probe-btn"
                  type="button"
                  class="s-outline-btn"
                  disabled={!online || probing}
                  onClick={() => void handleProbe()}
                >
                  {probing ? '测速中…' : '测速连通性'}
                </button>
                {probeResult ? (
                  <span class={`w5-health-pill is-${probeResult.tone || 'neutral'}`}>
                    <span class={`w5-health-dot is-${probeResult.tone || 'neutral'}`} />
                    <span>{probeResult.label}</span>
                  </span>
                ) : null}
              </div>
            </div>
          )}
        </div>

        <div class="w5-step-card">
          <div class="w5-step-title">
            <span class="w5-step-num">3</span>
            <span>开始对话</span>
          </div>
          <p class="w5-step-desc">
            可先直接纯聊天；需要读写代码时，随时在左侧绑定本地项目目录，或按需下载 Codex 引擎。
          </p>
          {error ? <p class="w5-onboarding-err" role="alert">{error}</p> : null}
          <div class="w5-step-footer">
            <button
              id="onboarding-finish"
              type="button"
              class="s-primary-btn"
              disabled={!online || saving}
              onClick={() => void handleComplete()}
            >
              {saving ? '保存中…' : (preset.isAcp ? '打开 ACP 设置' : '完成并开始对话')}
            </button>
            <button
              id="onboarding-skip"
              type="button"
              class="s-outline-btn"
              onClick={onDismiss}
            >
              先逛逛
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
