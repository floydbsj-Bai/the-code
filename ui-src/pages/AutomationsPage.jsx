import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../components/Icons.jsx';
import { useModalFocus } from '../lib/modal-focus.js';
import { formatModelDisplayName } from '../lib/model-display.js';
import { getBridge, hostStateSignal, openLocalConversation, permissionName, showReadOnlyPermissionSignal, toast } from '../store/app-store.js';
import '../styles/automations.css';

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const RESULTS = { running: '运行中', completed: '成功', blocked: '已拦截', error: '失败' };
const TEMPLATES = [
  { name: '每日项目变更速览', schedule: { kind: 'daily', time: '09:00' }, description: '每天 09:00 汇总昨日提交、未提交改动与待办事项（只读）', prompt: '检查最近 24 小时 Git 提交与未提交改动，总结核心进展与遗留待办；不要修改项目。' },
  { name: '防回退自检巡航', schedule: { kind: 'daily', time: '22:00' }, description: '每晚 22:00 运行核心单测，仅在失败时标红提醒（只读）', prompt: '运行项目核心守门单测；如有失败，定位到具体文件与行号。不要修改项目源码。' },
  { name: '状态与文档对账', schedule: { kind: 'weekly', day: 1, time: '10:00' }, description: '每周一 10:00 核对 STATE.md 与实际目录是否脱节（只读）', prompt: '对照 STATE.md 与仓库最新提交，列出任何滞后或不一致的条目；不要修改项目。' },
];
const ACTION_PATHS = {
  run: 'M7.5 5.8v12.4L18.2 12 7.5 5.8Z',
  edit: 'm4.5 19.5 4.5-1 10-10a2 2 0 0 0-2.8-2.8l-10 10-1.7 3.8Zm9.8-11.9 2.8 2.8',
  delete: 'M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M7.5 7l.9 12a1.8 1.8 0 0 0 1.8 1.7h3.6a1.8 1.8 0 0 0 1.8-1.7L16.5 7',
};

const timeLabel = time => time == null ? '—' : new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(time);

function scheduleLabel(schedule) {
  if (schedule.kind === 'daily') return `每天 ${schedule.time}`;
  if (schedule.kind === 'weekly') return `每${WEEK[schedule.day]} ${schedule.time}`;
  if (schedule.kind === 'interval') return `每 ${schedule.hours} 小时`;
  return '仅手动运行';
}

function ActionButton({ icon, label, disabled, onClick }) {
  return (
    <button type="button" class={`automation-icon${icon === 'delete' ? ' is-danger' : ''}`} title={label} aria-label={label} disabled={disabled} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d={ACTION_PATHS[icon]} stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
  );
}

export function AutomationsPage() {
  const state = hostStateSignal.value;
  const summary = state?.automations;
  const projects = state?.projects?.filter(project => project.pathValid && project.workspaceConfirmed) ?? [];
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('rules');
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const modal = useRef(null);
  const nameInput = useRef(null);
  const busyRef = useRef(false);
  useModalFocus(modal, Boolean(form), { initialFocusRef: nameInput });

  useEffect(() => {
    if (!form) return;
    const escape = event => {
      if (event.key !== 'Escape' || event.isComposing || !modal.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busyRef.current) setForm(null);
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [Boolean(form)]);

  function applyData(next) {
    if (next) setData(current => !current || current.revision <= next.revision ? next : current);
  }

  useEffect(() => {
    let active = true;
    getBridge()?.invoke('automationList').then(next => { if (active) applyData(next); })
      .catch(failure => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [summary?.revision]);

  async function change(method, params, { dialog = false, after } = {}) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    (dialog ? setFormError : setError)('');
    try {
      const next = await getBridge().invoke(method, params);
      applyData(next);
      await after?.();
    } catch (failure) {
      (dialog ? setFormError : setError)(failure.message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function edit(rule = {}) {
    setFormError('');
    setForm({
      id: rule.id, name: rule.name ?? '', prompt: rule.prompt ?? '',
      projectId: rule.projectId ?? projects.find(project => project.isCurrent)?.id ?? projects[0]?.id ?? '',
      permission: rule.permission ?? 'project', model: rule.model ?? '',
      schedule: rule.schedule ?? { kind: 'daily', time: '09:00' },
    });
  }

  const update = (key, value) => setForm(current => ({ ...current, [key]: value }));
  const rules = data?.rules ?? [];
  const inbox = data?.inbox ?? [];
  const unread = data?.unread ?? 0;
  const activeRules = new Set(inbox.filter(item => item.status === 'running').map(item => item.ruleId));
  const models = [...new Set([state?.settings?.model, ...(state?.models?.catalog?.models ?? []).map(item => item.id ?? item.model), form?.model].filter(Boolean))];
  const showReadOnly = showReadOnlyPermissionSignal.value || form?.permission === 'read-only';

  return (
    <section id="automations-page" class="automation-page workspace-view" aria-labelledby="automations-title">
      <div class="automation-scroll">
        <div class="automation-container">
          <header class="automation-head">
            <div>
              <h1 id="automations-title" tabIndex={-1}>自动化</h1>
              <p>按设定周期在本地自动运行巡检与例行任务，每次产出保存在独立会话中。</p>
            </div>
            <button type="button" class="automation-primary" disabled={busy || !summary?.running} onClick={() => edit()}><Icon id="i-plus" />新建自动化</button>
          </header>
          <div class="automation-tabs">
            <div class="automation-pills" role="group" aria-label="自动化视图">
              <button type="button" aria-pressed={tab === 'rules'} onClick={() => setTab('rules')}>定时任务 <span>{rules.length}</span></button>
              <button type="button" aria-pressed={tab === 'inbox'} onClick={() => setTab('inbox')}>执行收件箱 {unread > 0 && <span class="automation-unread">{unread}</span>}</button>
            </div>
            <span class={`automation-engine${summary?.running ? ' is-running' : ''}`}>
              {summary?.running ? '本机调度器运行中 · 关机漏跑自动跳过' : '本机调度器未运行'}
            </span>
          </div>
          {(error || summary?.error) && <p class="automation-error" role="alert">{error || summary.error}</p>}
          {tab === 'rules' ? (
            <div>
              <div class="automation-list">
                {!rules.length && <p class="automation-empty">{projects.length ? '暂无定时任务。可从快捷模板开始。' : '请先在侧栏登记一个本地项目。'}</p>}
                {rules.map(rule => (
                  <article key={rule.id} class={`automation-card${rule.enabled ? '' : ' is-paused'}`}>
                    <div class="automation-card-main">
                      <div class="automation-card-top">
                        <strong>{rule.name}</strong>
                        <span class="automation-chip">{scheduleLabel(rule.schedule)}</span>
                        <span class="automation-chip">{state?.projects?.find(project => project.id === rule.projectId)?.name ?? '项目已移除'}</span>
                        <span class={`automation-chip ${rule.permission === 'full' ? 'is-warn' : 'is-safe'}`}>{permissionName(rule.permission)}</span>
                      </div>
                      <p>{rule.prompt}</p>
                      <div class="automation-meta">
                        <span>上次：{rule.lastRun ? `${timeLabel(rule.lastRun.at)} · ${RESULTS[rule.lastRun.status]}` : '尚未运行'}</span>
                        <span>下次：{rule.enabled ? rule.nextRun ? timeLabel(rule.nextRun) : '仅手动运行' : '已暂停'}</span>
                      </div>
                    </div>
                    <div class="automation-actions">
                      <ActionButton icon="run" label="立即运行一次" disabled={busy || activeRules.has(rule.id)} onClick={() => void change('automationRunNow', { id: rule.id }, { after: () => toast('已提交运行，可在执行收件箱查看结果。') })} />
                      <ActionButton icon="edit" label="编辑任务" disabled={busy} onClick={() => edit(rule)} />
                      <ActionButton icon="delete" label="删除任务" disabled={busy} onClick={() => void change('automationDelete', { id: rule.id })} />
                      <button type="button" role="switch" aria-checked={rule.enabled} aria-label={`启用或暂停${rule.name}`} class="automation-switch" disabled={busy} onClick={() => void change('automationToggle', { id: rule.id, enabled: !rule.enabled })} />
                    </div>
                  </article>
                ))}
              </div>
              <div class="automation-templates">
                <span>快捷模板（点击一键填表）</span>
                <div class="automation-template-grid">
                  {TEMPLATES.map(template => (
                    <button type="button" key={template.name} disabled={busy || !summary?.running} onClick={() => edit(template)}>
                      <strong>{template.name}</strong><span>{template.description}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div class="automation-list">
              {!inbox.length && <p class="automation-empty">暂无运行结果。</p>}
              {inbox.map(item => (
                <button type="button" key={item.id} class="automation-result" data-unread={String(Boolean(item.unread))} onClick={() => void change('automationMarkRead', { id: item.id }, {
                  after: async () => {
                    if (!item.threadId) return;
                    if (!await openLocalConversation({ threadId: item.threadId, profileId: item.profileId })) toast('请切到该会话所属连接，或先取消归档。');
                  },
                })}>
                  <span class="automation-result-body">
                    <strong>{item.title}</strong>
                    <span>{item.summary}</span>
                  </span>
                  <span class="automation-result-meta">
                    <span class={`automation-chip ${item.status === 'error' || item.status === 'blocked' ? 'is-warn' : 'is-safe'}`}>{RESULTS[item.status]}</span>
                    <span>{timeLabel(item.finishedAt ?? item.startedAt)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {form && (
        <div class="automation-backdrop" onClick={event => { if (event.target === event.currentTarget && !busy) setForm(null); }}>
          <form
            class="automation-dialog" id="automation-dialog" role="dialog" aria-modal="true" aria-labelledby="automation-dialog-title" ref={modal}
            onSubmit={event => { event.preventDefault(); void change('automationSave', form, { dialog: true, after: () => { setForm(null); setTab('rules'); } }); }}
          >
            <header>
              <h2 id="automation-dialog-title">{form.id ? '编辑自动化' : '新建自动化'}</h2>
              <button type="button" class="automation-icon" aria-label="关闭" disabled={busy} onClick={() => setForm(null)}><Icon id="i-close" /></button>
            </header>
            <label>任务名称<input ref={nameInput} id="automation-name" required maxLength={100} value={form.name} placeholder="例如：每日项目变更速览" onInput={event => update('name', event.currentTarget.value)} /></label>
            <div class="automation-fields">
              <label>目标项目<select required value={form.projectId} onChange={event => update('projectId', event.currentTarget.value)}>
                <option value="" disabled>选择已登记项目</option>
                {projects.map(project => <option value={project.id} key={project.id}>{project.name}</option>)}
              </select></label>
              <label>执行频率<select value={form.schedule.kind} onChange={event => update('schedule', { kind: event.currentTarget.value, time: form.schedule.time ?? '09:00', day: 1, hours: 4 })}>
                <option value="daily">每天</option><option value="interval">每隔数小时</option><option value="weekly">每周</option><option value="manual">仅手动运行</option>
              </select></label>
            </div>
            {form.schedule.kind === 'interval' && <label>间隔<select value={form.schedule.hours} onChange={event => update('schedule', { ...form.schedule, hours: Number(event.currentTarget.value) })}>
              {[1, 2, 4, 6, 12].map(hours => <option key={hours} value={hours}>{`每 ${hours} 小时`}</option>)}
            </select></label>}
            {(form.schedule.kind === 'daily' || form.schedule.kind === 'weekly') && <div class="automation-fields">
              {form.schedule.kind === 'weekly' && <label>星期<select value={form.schedule.day} onChange={event => update('schedule', { ...form.schedule, day: Number(event.currentTarget.value) })}>
                {WEEK.map((name, day) => <option key={name} value={day}>{name}</option>)}
              </select></label>}
              <label>本机执行时间<input type="time" required value={form.schedule.time} onInput={event => update('schedule', { ...form.schedule, time: event.currentTarget.value })} /></label>
            </div>}
            <div class="automation-fields">
              <label>执行权限<select id="automation-permission" value={form.permission} onChange={event => update('permission', event.currentTarget.value)}>
                <option value="project">项目内自动</option>
                <option value="full">完全访问</option>
                {showReadOnly && <option value="read-only">只读审批</option>}
              </select></label>
              <label>使用模型<select value={form.model} onChange={event => update('model', event.currentTarget.value)}>
                <option value="">跟随全局默认</option>
                {models.map(model => <option value={model} key={model}>{formatModelDisplayName(model)}</option>)}
              </select></label>
            </div>
            <label>指令内容（到点自动发送）<textarea required maxLength={50000} value={form.prompt} placeholder="描述你想让它定期检查或汇总什么…" onInput={event => update('prompt', event.currentTarget.value)} /></label>
            {formError && <p class="automation-error" role="alert">{formError}</p>}
            <footer>
              <span>{form.permission === 'full' ? '完全访问按系统权限执行，无目录隔离' : '关机漏跑自动跳过，越界审批自动拒绝'}</span>
              <div class="automation-actions">
                <button type="button" class="automation-secondary" disabled={busy} onClick={() => setForm(null)}>取消</button>
                <button type="submit" class="automation-primary" disabled={busy || !form.projectId}>保存自动化</button>
              </div>
            </footer>
          </form>
        </div>
      )}
    </section>
  );
}
