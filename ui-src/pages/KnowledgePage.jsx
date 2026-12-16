import { useEffect, useRef, useState } from 'preact/hooks';
import { knowledgeSyncAction } from '@ui/workflow.mjs';
import { CustomSelect } from '../components/CustomSelect.jsx';
import { Switch } from '../components/Switch.jsx';
import { SettingsIcon } from '../components/SettingsIcons.jsx';
import {
  action,
  busySignal,
  channelOnlineSignal,
  clearFormDraft,
  formDraftKeyOf,
  getBridge,
  getState,
  hooks,
  hostStateSignal,
  knowledgeErrorSignal,
  knowledgeTabSignal,
  pageSignal,
  settingsSearchSignal,
  storeFormDraft,
  ui,
} from '../store/app-store.js';

const CATEGORY_LABELS = { fact: '事实', preference: '偏好', project: '项目约定', delivery: '交付约定' };
const AUTO_STATUS_LABELS = {
  off: '未开启',
  ready: '就绪',
  backoff: '上次抽取失败，退避等待中',
  blocked: '抽取额度受限，今日已停止重试',
};

const rulesDraftIdentity = () => ({ kind: 'form', formId: 'rules', scopeId: 'shared' });
const memoryDraftIdentity = () => ({ kind: 'form', formId: 'memory', scopeId: 'shared' });

function MemorySourceLabel({ source, state, busy, suffix = '' }) {
  const conversation = source && (source.type === 'conversation' || source.type === 'auto' || source.threadId);
  const prefix = source?.type === 'auto' ? `自动记忆 · ${CATEGORY_LABELS[source.category] ?? '事实'} · ` : '';
  const sourceThreadId = conversation ? (source.threadId ?? source.origin?.threadId) : null;
  const thread = sourceThreadId ? (state?.threads ?? []).find(t => t.id === sourceThreadId) : null;
  const profileId = state?.profileId;
  return (
    <>
      {`来源：${prefix}`}
      {thread ? (
        <button
          type="button"
          class="text-button"
          disabled={busy}
          onClick={() => void hooks.workflowUI?.openById(profileId, sourceThreadId)}
        >
          {`会话消息 · ${thread.title}`}
        </button>
      ) : (
        conversation ? '会话消息' : '手动填写'
      )}
      {suffix}
    </>
  );
}

function MemoryCard({ memory, state, busy, onEdit, onToggle, onDelete }) {
  const [confirming, setConfirming] = useState(false);
  const timerRef = useRef(null);

  const disarm = () => {
    clearTimeout(timerRef.current);
    setConfirming(false);
  };

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const handleDeleteClick = () => {
    if (!confirming) {
      setConfirming(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(disarm, 5000);
      return;
    }
    disarm();
    void onDelete(memory);
  };

  return (
    <article class="memory-card">
      <p class="field-note">
        {`${memory.scope === 'global' ? '全局' : '当前项目'} · ${memory.enabled ? '已启用' : '已停用'} · `}
        <MemorySourceLabel source={memory.source} state={state} busy={busy} />
      </p>
      <p class="memory-content">{memory.text}</p>
      <div class="memory-actions">
        <button type="button" class="button small" disabled={busy} onClick={() => onEdit(memory)}>编辑</button>
        <button type="button" class="button small" disabled={busy} onClick={() => void onToggle(memory)}>
          {memory.enabled ? '停用' : '启用'}
        </button>
        <button
          type="button"
          class="button small danger-quiet"
          data-confirm={confirming ? 'yes' : undefined}
          disabled={busy}
          onClick={handleDeleteClick}
          onBlur={disarm}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              disarm();
            }
          }}
        >
          {confirming ? '确认删除？删除后不可恢复' : '删除'}
        </button>
      </div>
    </article>
  );
}

export function KnowledgePage() {
  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  const tab = knowledgeTabSignal.value;
  const errorText = knowledgeErrorSignal.value;

  const [, bumpBaselineTick] = useState(0);

  const [personalization, setPersonalization] = useState('');
  const [globalRules, setGlobalRules] = useState('');
  const [projectRules, setProjectRules] = useState('');
  const [knowledgeWorkspace, setKnowledgeWorkspace] = useState(null);
  const [knowledgeProjectId, setKnowledgeProjectId] = useState(null);
  const [knowledgeDirtyNote, setKnowledgeDirtyNote] = useState('');

  const [editingMemory, setEditingMemory] = useState(null);
  const [memoryText, setMemoryText] = useState('');
  const [memoryScope, setMemoryScope] = useState('project');
  const [memoryEnabled, setMemoryEnabled] = useState(true);
  const [memorySource, setMemorySource] = useState(null);
  const [memorySourceSuffix, setMemorySourceSuffix] = useState('');
  const [extPrefEditing, setExtPrefEditing] = useState(false);
  const [extPrefDraft, setExtPrefDraft] = useState('');

  const rulesRevisionRef = useRef(0);
  const memoryRevisionRef = useRef(0);
  const memoryTextRef = useRef(null);
  const rulesTabRef = useRef(null);
  const memoriesTabRef = useRef(null);

  const formRef = useRef({});
  formRef.current = {
    personalization, globalRules, projectRules, knowledgeWorkspace, knowledgeProjectId,
    editingMemory, memoryText, memoryScope, memoryEnabled, memorySource,
  };

  const rulesSignatureOf = (f = formRef.current) => JSON.stringify([f.personalization, f.globalRules, f.projectRules]);
  const memorySignatureOf = (f = formRef.current) => JSON.stringify([f.memoryText, f.memoryScope, f.memoryEnabled]);

  const captureRulesDraft = (overrides = {}) => {
    if (!ui.knowledgeLoaded) return;
    const f = { ...formRef.current, ...overrides };
    const identity = rulesDraftIdentity();
    if (rulesSignatureOf(f) === ui.rulesBaseline) clearFormDraft(identity);
    else storeFormDraft(identity, {
      personalization: f.personalization,
      globalRules: f.globalRules,
      projectRules: f.projectRules,
      workspace: getState()?.knowledge?.workspace ?? null,
    });
  };

  const captureMemoryDraft = (overrides = {}) => {
    if (!ui.knowledgeLoaded) return;
    const f = { ...formRef.current, ...overrides };
    const identity = memoryDraftIdentity();
    if (memorySignatureOf(f) === ui.memoryBaseline) clearFormDraft(identity);
    else storeFormDraft(identity, {
      text: f.memoryText,
      scope: f.memoryScope,
      enabled: f.memoryEnabled,
      editingId: f.editingMemory ?? null,
      memorySource: f.memorySource,
    });
  };

  const resetMemory = ({ clearDraft = true } = {}) => {
    const s = getState();
    const defaultScope = s?.knowledge?.workspace ? 'project' : 'global';
    memoryRevisionRef.current = s?.knowledge?.revision ?? 0;
    setEditingMemory(null);
    setMemorySource(null);
    setMemorySourceSuffix('');
    setMemoryText('');
    setMemoryEnabled(true);
    setMemoryScope(defaultScope);
    ui.memoryBaseline = JSON.stringify(['', defaultScope, true]);
    if (clearDraft) clearFormDraft(memoryDraftIdentity());
    bumpBaselineTick(v => v + 1);
  };

  const loadKnowledge = ({ restoreDrafts = true } = {}) => {
    const s = getState();
    if (!s?.knowledge) return;
    const k = s.knowledge;
    rulesRevisionRef.current = k.revision;
    memoryRevisionRef.current = k.revision;
    setKnowledgeWorkspace(k.workspace ?? null);
    setKnowledgeProjectId(s.currentProject?.id ?? null);
    setKnowledgeDirtyNote('');
    knowledgeErrorSignal.value = '';
    ui.knowledgeLoaded = true;

    let nextPers = '';
    const rawPers = (k.personalization ?? '').trim();
    const rawGlob = (k.globalRules ?? '').trim();
    let nextGlob = rawPers && rawGlob ? `${rawPers}\n\n${rawGlob}` : (rawGlob || rawPers);
    let nextProj = k.projectRules ?? '';
    ui.rulesBaseline = JSON.stringify([nextPers, nextGlob, nextProj]);

    if (restoreDrafts) {
      const rulesDraft = ui.formDrafts.get(formDraftKeyOf(rulesDraftIdentity()));
      if (rulesDraft) {
        nextPers = '';
        const dPers = (rulesDraft.personalization ?? '').trim();
        const dGlob = (rulesDraft.globalRules ?? '').trim();
        nextGlob = dPers && dGlob ? `${dPers}\n\n${dGlob}` : (dGlob || dPers);
        if (rulesDraft.workspace === (k.workspace ?? null)) nextProj = rulesDraft.projectRules ?? '';
      }
    }
    setPersonalization(nextPers);
    setGlobalRules(nextGlob);
    setProjectRules(nextProj);

    const defaultScope = k.workspace ? 'project' : 'global';
    let nextEditId = null;
    let nextMemSrc = null;
    let nextMemSuffix = '';
    let nextMemScope = defaultScope;
    let nextMemText = '';
    let nextMemEnabled = true;
    ui.memoryBaseline = JSON.stringify(['', defaultScope, true]);

    if (restoreDrafts) {
      const memDraft = ui.formDrafts.get(formDraftKeyOf(memoryDraftIdentity()));
      if (memDraft) {
        const target = memDraft.editingId ? k.memories.find(m => m.id === memDraft.editingId) : null;
        nextEditId = target ? target.id : null;
        nextMemSrc = target?.source ?? memDraft.memorySource ?? null;
        nextMemSuffix = ' · 草稿恢复 · 内容尚未保存';
        if (target) {
          ui.memoryBaseline = JSON.stringify([target.text, target.scope, target.enabled]);
          memoryRevisionRef.current = k.revision;
        }
        nextMemScope = target ? target.scope : (memDraft.scope ?? defaultScope);
        nextMemText = memDraft.text ?? '';
        nextMemEnabled = memDraft.enabled !== false;
      }
    }
    setEditingMemory(nextEditId);
    setMemorySource(nextMemSrc);
    setMemorySourceSuffix(nextMemSuffix);
    setMemoryScope(nextMemScope);
    setMemoryText(nextMemText);
    setMemoryEnabled(nextMemEnabled);
    bumpBaselineTick(v => v + 1);
  };

  const openMemoryForEdit = memory => {
    const s = getState();
    memoryRevisionRef.current = s?.knowledge?.revision ?? 0;
    setEditingMemory(memory.id);
    setMemorySource(memory.source ?? null);
    setMemorySourceSuffix('');
    setMemoryText(memory.text);
    setMemoryEnabled(memory.enabled);
    setMemoryScope(memory.scope);
    ui.memoryBaseline = JSON.stringify([memory.text, memory.scope, memory.enabled]);
    captureMemoryDraft({
      editingMemory: memory.id,
      memorySource: null,
      memoryText: memory.text,
      memoryScope: memory.scope,
      memoryEnabled: memory.enabled,
    });
    requestAnimationFrame(() => memoryTextRef.current?.focus());
  };

  const syncKnowledgeProject = () => {
    const s = getState();
    if (!ui.knowledgeLoaded || !s) return;
    const f = formRef.current;
    const decision = knowledgeSyncAction({
      loadedProjectId: f.knowledgeProjectId,
      loadedWorkspace: f.knowledgeWorkspace ?? null,
      currentProjectId: s.currentProject?.id ?? null,
      currentWorkspace: s.knowledge?.workspace ?? null,
      dirty: rulesSignatureOf(f) !== ui.rulesBaseline || memorySignatureOf(f) !== ui.memoryBaseline,
    });
    if (decision === 'relabel') {
      setKnowledgeWorkspace(s.knowledge?.workspace ?? null);
      if (knowledgeErrorSignal.value.startsWith('当前项目已改变')) knowledgeErrorSignal.value = '';
    } else if (decision === 'reload') {
      loadKnowledge();
    } else if (decision === 'conflict') {
      knowledgeErrorSignal.value = '当前项目已改变。草稿仍保留，请核对后重新载入当前项目内容。';
    } else if (knowledgeErrorSignal.value.startsWith('当前项目已改变')) {
      knowledgeErrorSignal.value = '';
    }
  };

  useEffect(() => {
    hooks.loadKnowledge = loadKnowledge;
    hooks.syncKnowledgeProject = syncKnowledgeProject;
    hooks.renderKnowledgeList = () => {};
    hooks.renderAutoMemory = () => {};
    hooks.updateKnowledgeCounters = () => {};
    hooks.openMemoryEditorForSaved = saved => openMemoryForEdit(saved);
    hooks.openMemoryEditorForItem = (item, sourceContext) => {
      const s = getState();
      const source = sourceContext ?? { threadId: s.activeThread, profileId: s.profileId };
      const nextSrc = {
        ...source,
        itemId: item.id,
        ...(typeof item.turnId === 'string' && item.turnId ? { turnId: item.turnId } : {}),
      };
      const sliced = item.text.slice(0, 800);
      setMemorySource(nextSrc);
      setMemorySourceSuffix(' · 请确认要长期保存的内容');
      setMemoryText(sliced);
      captureMemoryDraft({ memoryText: sliced, memorySource: nextSrc });
    };
  }, []);

  const knowledgeProjectMatches = () => {
    const s = getState();
    const currentProjectId = s?.currentProject?.id ?? null;
    if (knowledgeProjectId !== null || currentProjectId !== null) return knowledgeProjectId === currentProjectId;
    return knowledgeWorkspace === (s?.knowledge?.workspace ?? null);
  };

  const checkKnowledgeWorkspace = () => {
    syncKnowledgeProject();
    if (knowledgeProjectMatches()) return true;
    knowledgeErrorSignal.value = '当前项目已改变，请重新载入面板后再保存。';
    return false;
  };

  const rulesDirty = ui.knowledgeLoaded && rulesSignatureOf() !== ui.rulesBaseline;
  const memoryDirty = ui.knowledgeLoaded && memorySignatureOf() !== ui.memoryBaseline;
  const hasWorkspace = Boolean(state?.knowledge?.workspace);

  const memories = state?.knowledge?.memories ?? [];
  const autoMemories = memories.filter(m => m.source.type === 'auto');
  const manualMemories = memories.filter(m => m.source.type !== 'auto');
  const autoMem = state?.autoMemory;
  const autoBatches = autoMem?.batches ?? [];

  const scopeOptions = [
    { value: 'project', label: '当前项目', disabled: !hasWorkspace },
    { value: 'global', label: '全局' },
  ];

  const handleTabKeyDown = (isRules, event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const toMemories = event.key === 'End' || (event.key !== 'Home' && isRules);
    knowledgeTabSignal.value = toMemories ? 'memories' : 'rules';
    (toMemories ? memoriesTabRef.current : rulesTabRef.current)?.focus();
  };

  const handleReload = () => {
    if ((rulesDirty || memoryDirty) && !window.confirm('重新载入会替换当前未保存的规则和记忆编辑内容。继续吗？')) return;
    clearFormDraft(rulesDraftIdentity());
    clearFormDraft(memoryDraftIdentity());
    loadKnowledge({ restoreDrafts: false });
  };

  const handleCancelMemory = () => {
    if (memoryDirty && !window.confirm('取消编辑会替换当前未保存的记忆编辑内容。继续吗？')) return;
    resetMemory({ clearDraft: true });
  };

  const handleRulesSubmit = async event => {
    event.preventDefault();
    if (!checkKnowledgeWorkspace()) return;
    const result = await action(
      'saveRules',
      { revision: rulesRevisionRef.current, personalization, globalRules, projectRules },
      { success: '规则已保存，下一次任务生效。' }
    );
    if (result) {
      clearFormDraft(rulesDraftIdentity());
      const rev = getState().knowledge.revision;
      rulesRevisionRef.current = rev;
      memoryRevisionRef.current = rev;
      ui.rulesBaseline = rulesSignatureOf();
      setKnowledgeDirtyNote('');
      bumpBaselineTick(v => v + 1);
    }
  };

  const handleMemorySubmit = async event => {
    event.preventDefault();
    if (!checkKnowledgeWorkspace()) return;
    const params = {
      revision: memoryRevisionRef.current,
      scope: memoryScope,
      text: memoryText,
      enabled: memoryEnabled,
    };
    if (editingMemory) params.id = editingMemory;
    if (memorySource) params.source = memorySource;
    const result = await action('saveMemory', params, { success: '记忆已保存，下一次任务生效。' });
    if (result) {
      clearFormDraft(memoryDraftIdentity());
      rulesRevisionRef.current = getState().knowledge.revision;
      resetMemory();
    }
  };

  const handleToggleMemory = async memory => {
    const result = await action(
      'saveMemory',
      { revision: state.knowledge.revision, id: memory.id, scope: memory.scope, text: memory.text, enabled: !memory.enabled },
      { success: '记忆状态已更新，下一次任务生效。' }
    );
    if (result) {
      rulesRevisionRef.current = getState().knowledge.revision;
      resetMemory();
    }
  };

  const handleDeleteMemory = async memory => {
    const result = await action(
      'deleteMemory',
      { revision: state.knowledge.revision, id: memory.id, scope: memory.scope },
      { success: '已删除本地记忆，后续任务不再注入。' }
    );
    if (result) {
      rulesRevisionRef.current = getState().knowledge.revision;
      resetMemory();
    }
  };

  const handleChooseExternalPref = async () => {
    const bridge = getBridge();
    if (typeof bridge?.choosePreferenceFile === 'function') {
      const picked = await bridge.choosePreferenceFile();
      if (picked) {
        const result = await action(
          'setExternalPreferenceFile',
          { revision: state.knowledge.revision, filePath: picked },
          { success: '已挂载本机核心偏好文件（只读直连），下次任务生效。' }
        );
        if (result) {
          rulesRevisionRef.current = getState().knowledge.revision;
          setExtPrefEditing(false);
        }
        return;
      }
      if (window.independentAgent) return;
    }
    setExtPrefDraft(state?.knowledge?.externalPreferenceFile ?? '');
    setExtPrefEditing(true);
  };

  const handleSaveExternalPrefPath = async event => {
    event.preventDefault();
    const result = await action(
      'setExternalPreferenceFile',
      { revision: state.knowledge.revision, filePath: extPrefDraft.trim() || null },
      { success: extPrefDraft.trim() ? '已挂载本机核心偏好文件（只读直连）。' : '已解除本机偏好文件挂载。' }
    );
    if (result) {
      rulesRevisionRef.current = getState().knowledge.revision;
      setExtPrefEditing(false);
    }
  };

  const handleClearExternalPref = async () => {
    const result = await action(
      'setExternalPreferenceFile',
      { revision: state.knowledge.revision, filePath: null },
      { success: '已解除本机核心偏好文件挂载。' }
    );
    if (result) {
      rulesRevisionRef.current = getState().knowledge.revision;
      setExtPrefEditing(false);
    }
  };

  const formatKb = chars => `${(Math.max(0, Number(chars) || 0) / 1024).toFixed(1)} KB`;
  const budget = state?.knowledge?.budget ?? null;
  const checkpoint = state?.knowledge?.checkpoint ?? { enabled: true, totalCount: 0, latest: null };
  const budgetPct = budget && budget.hardCapChars > 0
    ? Math.min(100, Math.round((budget.totalChars / budget.hardCapChars) * 100))
    : 0;
  const budgetTone = budgetPct >= 90 ? 'is-danger' : budgetPct >= 75 ? 'is-warn' : 'is-ok';
  const extPrefPath = state?.knowledge?.externalPreferenceFile ?? null;
  const extPrefMeta = budget?.externalPref ?? { status: 'none', error: null, totalChars: 0, inlineChars: 0, sectionsCount: 0 };

  const isRulesTab = tab === 'rules';
  const hasSettingsSearch = Boolean(settingsSearchSignal.value.trim());
  const counterText = (val, max) => `${val.length.toLocaleString()} / ${max.toLocaleString()}`;
  const offlineOrBusy = !online || busy;

  return (
    <section
      id="knowledge-page"
      class="page-panel page-scroll settings-v2 settings-v27 settings-embedded-page"
      aria-labelledby="knowledge-title"
      hidden={page !== 'knowledge' || hasSettingsSearch}
    >
      <div class="s-canvas-inner knowledge-content">
        <div class="s-page page-enter">
          <div class="s-page-head-row">
            <h1 id="knowledge-title" class="s-page-title" tabIndex={-1}>规则与记忆</h1>
            <div class="s-seg knowledge-tabs" role="tablist" aria-label="规则与记忆">
              <button
                ref={rulesTabRef}
                id="rules-tab"
                type="button"
                role="tab"
                class={`s-seg-btn${isRulesTab ? ' is-active' : ''}`}
                aria-controls="rules-panel"
                aria-selected={String(isRulesTab)}
                tabIndex={isRulesTab ? 0 : -1}
                onClick={() => { knowledgeTabSignal.value = 'rules'; }}
                onKeyDown={e => handleTabKeyDown(true, e)}
              >
                规则
              </button>
              <button
                ref={memoriesTabRef}
                id="memories-tab"
                type="button"
                role="tab"
                class={`s-seg-btn${!isRulesTab ? ' is-active' : ''}`}
                aria-controls="memories-panel"
                aria-selected={String(!isRulesTab)}
                tabIndex={!isRulesTab ? 0 : -1}
                onClick={() => { knowledgeTabSignal.value = 'memories'; }}
                onKeyDown={e => handleTabKeyDown(false, e)}
              >
                记忆
              </button>
            </div>
          </div>

          <div id="knowledge-error" class="form-error" role="alert" hidden={!errorText}>{errorText}</div>

          <section id="rules-panel" class="knowledge-panel" role="tabpanel" aria-labelledby="rules-tab" hidden={!isRulesTab}>
            <div id="memory-budget-card" class="s-card w5-memory-budget-card">
              <div class="s-row w5-budget-row">
                <div class="w5-budget-head">
                  <div class="settings-token-title-line">
                    <span class="s-row-label">每轮常驻指令体积</span>
                    <span class="settings-chip is-teal">
                      {budget?.savedPercent > 0 ? `按需索引 · 已省 ${budget.savedPercent}%` : '按需索引模式'}
                    </span>
                  </div>
                  <span id="memory-budget-value" class="t-mono w5-budget-num">
                    {`${formatKb(budget?.totalChars ?? 0)} / ${formatKb(budget?.hardCapChars ?? 8000)} 硬帽`}
                  </span>
                </div>
                <div class="w5-budget-bar" aria-hidden="true">
                  <div class={`w5-budget-fill ${budgetTone}`} style={{ width: `${budgetPct}%` }} />
                </div>
                <div class="s-row-desc t-mono" id="memory-budget-breakdown">
                  {`规则 ${formatKb(budget?.breakdown?.rulesChars ?? 0)} · 本机偏好 ${formatKb(budget?.breakdown?.externalPrefChars ?? 0)} · ${budget?.enabledMemoriesCount ?? 0} 条记忆单层索引 ${formatKb(budget?.breakdown?.memoryIndexChars ?? 0)}（原文由 memory_search / memory_read 按需拉取）`}
                </div>
              </div>

              <div class="s-row" id="external-pref-row">
                <div class="s-row-main">
                  <div class="s-row-text">
                    <div class="settings-token-title-line">
                      <span class="s-row-label">本机核心偏好文件（只读直连）</span>
                      {extPrefPath ? (
                        <span class={`settings-chip ${extPrefMeta.status === 'ready' ? 'is-teal' : 'is-warn'}`}>
                          {extPrefMeta.status === 'ready' ? '已挂载' : extPrefMeta.status === 'missing' ? '文件缺失' : '读取受限'}
                        </span>
                      ) : (
                        <span class="settings-chip">未挂载</span>
                      )}
                    </div>
                    <div class="s-row-desc t-mono truncate" id="external-pref-path">
                      {extPrefPath
                        ? (extPrefMeta.error || `${extPrefPath} · 共 ${extPrefMeta.sectionsCount ?? 0} 节（前 4 KB 常驻，余节按需读取）`)
                        : '可只读挂载本机 CLAUDE.md / AGENTS.md 等偏好文档，绝不拷贝入库'}
                    </div>
                  </div>
                </div>
                <div class="s-row-ctrl settings-inline-actions">
                  <button
                    id="choose-external-pref"
                    type="button"
                    class="s-outline-btn"
                    disabled={offlineOrBusy}
                    onClick={() => void handleChooseExternalPref()}
                  >
                    {extPrefPath ? '更换文件' : '选择文件'}
                  </button>
                  {extPrefPath ? (
                    <button
                      id="clear-external-pref"
                      type="button"
                      class="s-outline-btn"
                      disabled={offlineOrBusy}
                      onClick={() => void handleClearExternalPref()}
                    >
                      解除挂载
                    </button>
                  ) : null}
                </div>
              </div>

              {extPrefEditing ? (
                <form class="s-row w5-ext-pref-form" onSubmit={handleSaveExternalPrefPath}>
                  <input
                    id="external-pref-input"
                    type="text"
                    class="s-input t-mono"
                    placeholder="输入绝对路径，例如 C:\Users\name\CLAUDE.md"
                    value={extPrefDraft}
                    onInput={e => setExtPrefDraft(e.currentTarget.value)}
                  />
                  <div class="settings-inline-actions">
                    <button type="submit" class="s-primary-btn" disabled={offlineOrBusy}>保存</button>
                    <button type="button" class="s-outline-btn" onClick={() => setExtPrefEditing(false)}>取消</button>
                  </div>
                </form>
              ) : null}

              <div class="s-row" id="pre-compact-checkpoint-row">
                <div class="s-row-main">
                  <div class="s-row-text">
                    <div class="settings-token-title-line">
                      <span class="s-row-label">压缩前自动 Checkpoint</span>
                      <span class="settings-chip is-teal">默认开启</span>
                    </div>
                    <div class="s-row-desc">
                      {checkpoint.totalCount > 0
                        ? `已累计在 SQLite 固化 ${checkpoint.totalCount} 次压缩前目标、约束与已改文件锚点`
                        : '上下文压缩前自动将目标、有效约束、已改文件与待办固化至 SQLite，防长会话失忆'}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <form id="rules-form" class="s-card s-form-card" onSubmit={handleRulesSubmit}>
              <div class="s-field-block">
                <div class="knowledge-field-head">
                  <label for="global-rules" class="s-field-label">全局规则</label>
                  <span class="s-field-hint" hidden={globalRules.length >= 4800}>所有会话自动生效</span>
                  <span class="field-counter" id="global-rules-counter" hidden={globalRules.length < 4800}>{counterText(globalRules, 6000)}</span>
                </div>
                <textarea
                  id="global-rules"
                  class="knowledge-input settings-textarea"
                  rows={5}
                  maxLength={6000}
                  placeholder="语言偏好、回复风格、所有项目通用的做事约定…"
                  value={globalRules}
                  onInput={e => {
                    const v = e.currentTarget.value;
                    setGlobalRules(v);
                    captureRulesDraft({ personalization: '', globalRules: v });
                  }}
                />
              </div>

              <div class="s-field-block">
                <div class="knowledge-field-head">
                  <label for="project-rules" class="s-field-label">项目规则</label>
                  <span class="field-counter" id="project-rules-counter" hidden={projectRules.length < 4800}>{counterText(projectRules, 6000)}</span>
                </div>
                <p class="s-row-desc t-mono" hidden={!knowledgeWorkspace}>
                  <span id="knowledge-workspace">{knowledgeWorkspace ? `当前项目：${knowledgeWorkspace}` : ''}</span>
                </p>
                <textarea
                  id="project-rules"
                  class="knowledge-input settings-textarea"
                  rows={4}
                  maxLength={6000}
                  placeholder={hasWorkspace ? '只在当前项目中生效的规则…' : '请先在左侧选择或添加项目'}
                  disabled={!hasWorkspace}
                  value={projectRules}
                  onInput={e => {
                    const v = e.currentTarget.value;
                    setProjectRules(v);
                    captureRulesDraft({ projectRules: v });
                  }}
                />
              </div>

              <div class="s-form-footer">
                <span id="rules-dirty" class="dirty-note" role="status">
                  {rulesDirty ? '有未保存修改' : ''}
                </span>
                <button id="save-rules" type="submit" class="s-primary-btn" disabled={offlineOrBusy}>
                  保存规则
                </button>
              </div>
            </form>
          </section>

          <section id="memories-panel" class="knowledge-panel s-memories-stack" role="tabpanel" aria-labelledby="memories-tab" hidden={isRulesTab}>
            <section class="s-group" aria-labelledby="saved-memory-title">
              <div class="s-group-head">
                <h2 id="saved-memory-title" class="s-group-title">我保存的记忆</h2>
              </div>
              <div class="s-card s-memory-card-wrap">
                <div id="manual-memory-list" class="memory-list">
                  {manualMemories.length ? (
                    manualMemories.map(memory => (
                      <MemoryCard
                        key={memory.id}
                        memory={memory}
                        state={state}
                        busy={busy}
                        onEdit={openMemoryForEdit}
                        onToggle={handleToggleMemory}
                        onDelete={handleDeleteMemory}
                      />
                    ))
                  ) : (
                    <div class="s-empty-row">还没有记忆。在会话中悬停任意消息可一键「存为记忆」。</div>
                  )}
                </div>
                <span id="memory-dirty" class="sr-only" role="status">
                  {memoryDirty ? '记忆有未保存修改' : ''}
                </span>
                <details class="s-memory-disclosure" open={Boolean(editingMemory || memoryText.trim())}>
                  <summary>{editingMemory ? '编辑记忆' : '+ 新增记忆'}</summary>
                  <form id="memory-form" class="memory-editor" onSubmit={handleMemorySubmit}>
                    <textarea
                      ref={memoryTextRef}
                      id="memory-text"
                      class="knowledge-input settings-textarea"
                      rows={3}
                      maxLength={800}
                      placeholder="之后的任务需要记住的背景、决定或偏好…"
                      required
                      value={memoryText}
                      onInput={e => {
                        const v = e.currentTarget.value;
                        setMemoryText(v);
                        captureMemoryDraft({ memoryText: v });
                      }}
                    />
                    <p id="memory-source" class="s-row-desc" hidden={!memorySource && !memorySourceSuffix}>
                      <MemorySourceLabel source={memorySource} state={state} busy={busy} suffix={memorySourceSuffix} />
                    </p>
                    <div class="memory-editor-options">
                      <div class="memory-scope-field">
                        <label for="memory-scope">范围</label>
                        <CustomSelect
                          id="memory-scope"
                          listboxLabel="保存范围"
                          value={memoryScope}
                          options={scopeOptions}
                          disabled={Boolean(editingMemory)}
                          onChange={(val, { programmatic } = {}) => {
                            setMemoryScope(val);
                            if (!programmatic) captureMemoryDraft({ memoryScope: val });
                          }}
                        />
                      </div>
                      <div class="field-switch memory-enable">
                        <label id="memory-enabled-label" for="memory-enabled">启用</label>
                        <Switch
                          id="memory-enabled"
                          checked={memoryEnabled}
                          labelledBy="memory-enabled-label"
                          onChange={(val, { programmatic } = {}) => {
                            setMemoryEnabled(val);
                            if (!programmatic) captureMemoryDraft({ memoryEnabled: val });
                          }}
                        />
                      </div>
                    </div>
                    <div class="form-actions">
                      <div class="action-spacer" />
                      <button type="button" id="cancel-memory" class="button ghost small" disabled={busy} onClick={handleCancelMemory}>
                        取消
                      </button>
                      <button id="save-memory" type="submit" class="s-primary-btn s-primary-btn-sm" disabled={offlineOrBusy}>
                        保存记忆
                      </button>
                    </div>
                  </form>
                </details>
              </div>
            </section>

            <section id="auto-memory-panel" class="s-group" aria-labelledby="auto-memory-title">
              <div class="s-group-head">
                <h2 id="auto-memory-title" class="s-group-title">自动记忆</h2>
              </div>
              <div class="s-card">
                <div class="s-row">
                  <div class="s-row-main">
                    <span class="s-row-icon">
                      <SettingsIcon name="brain" size={16} />
                    </span>
                    <div class="s-row-text">
                      <label id="auto-memory-enabled-label" for="auto-memory-enabled" class="s-row-label">
                        任务结束后自动提炼长期记忆
                      </label>
                      {autoMem?.lastError ? (
                        <div id="auto-memory-status" class="s-row-desc">{`上次提炼失败：${autoMem.lastError.message}`}</div>
                      ) : null}
                    </div>
                  </div>
                  <div class="s-row-ctrl">
                    <Switch
                      id="auto-memory-enabled"
                      checked={Boolean(autoMem?.enabled)}
                      labelledBy="auto-memory-enabled-label"
                      onChange={async (val, { programmatic } = {}) => {
                        if (programmatic) return;
                        await action(
                          'autoMemorySetEnabled',
                          { enabled: val },
                          { success: val ? '自动记忆已开启。' : '自动记忆已关闭。' }
                        );
                      }}
                    />
                  </div>
                </div>
                <div id="auto-memory-list" class="memory-list s-auto-memory-list">
                  {autoMemories.length ? (
                    autoMemories.map(memory => (
                      <MemoryCard
                        key={memory.id}
                        memory={memory}
                        state={state}
                        busy={busy}
                        onEdit={openMemoryForEdit}
                        onToggle={handleToggleMemory}
                        onDelete={handleDeleteMemory}
                      />
                    ))
                  ) : (
                    <div class="s-empty-row">暂无自动提炼的记忆</div>
                  )}
                </div>
              </div>
            </section>
          </section>

          <p class="field-note footer-note" hidden={!knowledgeDirtyNote}>
            <span id="knowledge-dirty" role="status">{knowledgeDirtyNote}</span>
          </p>
        </div>
      </div>
    </section>
  );
}
