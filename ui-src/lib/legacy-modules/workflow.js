/**
 * Bundled ES module migrated from legacy ui/workflow.mjs.
 * @module ui-src/lib/legacy-modules/workflow
 */
// Browsing state belongs to the UI. These callbacks never change engine state implicitly.
import { copyText, createMessageRenderer, messageKey } from './messages.js';

let lastReadItems = [];

const conversationReferencePattern = /(?:^thecode:|(?:^| )thecode:conversation\/)(p-[a-f0-9]{24})\/([a-zA-Z0-9_-]{1,128})$/;

function formatConversationReference({ profileId, threadId }) {
  return `thecode:${profileId}/${threadId}`;
}

export async function copyConversationReference(row, toast) {
  try {
    await copyText(formatConversationReference(row));
    toast?.('会话引用已复制，可粘贴给 Agent。');
  } catch (error) {
    toast?.(`复制会话引用失败：${error.message}`, { tone: 'error' });
  }
}

export function readingMessageTarget(container, hit) {
  if (!container || !hit) return null;
  const messages = typeof container.querySelectorAll === 'function'
    ? [...container.querySelectorAll('article.message[data-key], article.message')]
    : [...(container.children ?? [])];
  if (typeof hit.turnId === 'string' && hit.turnId) {
    const key = messageKey({ id: hit.itemId, turnId: hit.turnId });
    return messages.find(el => el.dataset?.key === key) ?? null;
  }
  if (typeof hit.key === 'string' && hit.key) {
    const exact = messages.find(el => el.dataset?.key === hit.key);
    if (exact) return exact;
    const prefixMatches = messages.filter(el => typeof el.dataset?.key === 'string' && el.dataset.key.startsWith(hit.key));
    if (prefixMatches.length === 1) return prefixMatches[0];
  }
  // Older search hits have no turn ID. Only an unambiguous raw ID is safe.
  if (typeof hit.itemId === 'string' && hit.itemId) {
    const matches = messages.filter(el => el.dataset?.id === hit.itemId);
    return matches.length === 1 ? matches[0] : null;
  }
  if (Number.isInteger(hit.index) && hit.index >= 0 && hit.index < messages.length) {
    return messages[hit.index];
  }
  return null;
}

export function filterConversations(rows, project, query = '') {
  const needle = query.trim().toLocaleLowerCase();
  return rows.filter(row => (!project || row.workspacePath === project) && (!needle ||
    [row.title, row.model, row.host, row.workspacePath].join(' ').toLocaleLowerCase().includes(needle)));
}

export function knowledgeSyncAction({ loadedProjectId = null, loadedWorkspace = null, currentProjectId = null, currentWorkspace = null, dirty = false } = {}) {
  const sameProject = loadedProjectId !== null || currentProjectId !== null
    ? loadedProjectId === currentProjectId
    : loadedWorkspace === currentWorkspace;
  if (sameProject) return loadedWorkspace === currentWorkspace ? 'none' : 'relabel';
  return dirty ? 'conflict' : 'reload';
}

// 设置表单提交的判定与执行顺序（B3）。判定与执行拆成纯函数，是为了能对
// 「实际提交处理器」做宿主语义级测试，而不是只查 UI 源码里的调用次序。
export function planSettingsSubmit({ profileId, saved, currentProject, projects, workspacePath, newConnection = false }) {
  const targetIsAnotherProject = (projects ?? []).some(project => project.path === workspacePath && project.id !== currentProject?.id);
  const shouldRepoint = Boolean(!newConnection && profileId && saved && currentProject
    && workspacePath !== saved.workspacePath && !targetIsAnotherProject);
  return { newConnection, targetIsAnotherProject, shouldRepoint };
}

// S1-27（第三轮）：发送被禁用时的首要原因。渲染侧每次都按当前状态
// 重算，不再以「note 旧文本是否为空」决定是否更新——未连→就绪→待
// 核对的状态变化必须当刻反映；可发送时返回空串，由渲染侧清空残留。
// 第四轮补门：renderControls 里 send.disabled 的实际赋值还包含
// composerTransition/draftTransition 两门（建/切会话与发送前草稿
// flush 阶段）——原因与禁用必须用同一份门清单，两门各有对应分支，
// 优先级与 disabled 赋值顺序一致（busy/控制中在前、切换门在后）。
export function draftSendBlockReason({ connectionBlock = '', maintenance = false, composingNew = false, controlPending = false, busy = false, composerTransition = false, draftTransition = false }) {
  if (connectionBlock) return connectionBlock;
  if (maintenance && !composingNew) return '正在压缩当前会话上下文，可能调用模型并使用中转额度。草稿会保留。';
  if (controlPending || busy) return '当前操作进行中，稍候可发送。';
  if (composerTransition || draftTransition) return '正在切换会话或迁移草稿，结束后可发送。';
  return '';
}

// S2-05（第三轮）：模型偏好保存被禁用时的首要原因，与 renderHarness
// 里 disabled 的计算同源——available 的每一个门（离线/busy/控制中/
// 任务中/composerTransition/draftTransition）在原因链里都必须有对应
// 项，最后的「没有改动」只在偏好确实无改动时才成立。
export function harnessSaveBlocker({ online = true, busy = false, controlPending = false, composerTransition = false, draftTransition = false, idle = true, stablePhase = true, hasProfile = true, identityDirty = false, dirty = true } = {}) {
  if (!online) return '界面离线，恢复连接后可保存。';
  if (busy || controlPending) return '当前操作进行中，结束后再保存。';
  if (composerTransition || draftTransition) return '正在切换会话或迁移草稿，结束后再保存。';
  if (!idle) return '任务运行中，结束后再保存。';
  if (!stablePhase) return '引擎状态正在切换，稍后再保存。';
  if (!hasProfile) return '先保存连接，再保存偏好。';
  if (identityDirty) return '连接内容有未保存的修改，先保存连接，再保存偏好。';
  if (!dirty) return '偏好没有改动。';
  return '';
}

// S2-03（第三轮）：保存前副作用预告，与实际提交计划同源。plan 必须
// 来自 planSettingsSubmit 对同一组表单值的判定，hasOtherChanges 必须
// 来自 settingsOtherChanges——预告不得再凭「工作目录变了」自行推断
// 分支：目标是已登记项目时执行走 configure 切换、不是 repoint；
// 卸载当前会话是 configure 的后果（repoint 且无其他变化时 configure
// 不执行，不得预告卸载）。
export function settingsSaveConsequences({ fields, plan, hasOtherChanges, hasActiveThread, reasoningDiffers }) {
  const lines = [];
  const configureRuns = !plan.shouldRepoint || hasOtherChanges;
  if (fields.includes('工作目录')) {
    if (plan.newConnection) lines.push('保存后，此连接将使用填写的工作目录。');
    else if (plan.shouldRepoint) lines.push('副作用：当前项目将重新指向到新目录。');
    else if (plan.targetIsAnotherProject) lines.push('副作用：该目录已是另一个已登记项目，保存后将切换到已登记的项目；当前项目不会被重新指向。');
  }
  if (fields.includes('中转地址') || fields.includes('模型')) lines.push('副作用：保存后将切换到对应连接，会话列表与项目随之切换。');
  if (configureRuns && hasActiveThread) lines.push('副作用：保存后当前会话会被卸载，需要时从会话列表重新打开。');
  if (reasoningDiffers) lines.push('不会保存：推理强度改动（请用「模型偏好」里的「保存模型偏好」提交）；保存连接后它会还原为已保存值。');
  return lines;
}

// 「其他设置变化」按与已保存值的实际差异判定：表单总是带着已保存的
// contextWindow 等偏好提交，未改动不算变化；reasoningEffort 不归本表单
// 携带（另有两个写入方），不计入。
export function settingsOtherChanges({ form, saved, savedPreferences }) {
  return form.baseUrl !== saved.baseUrl
    || form.model !== saved.model
    || form.apiKey !== ''
    || form.executionMode !== saved.executionMode
    || form.rememberKey !== saved.rememberKey
    || form.contextWindow !== savedPreferences.contextWindow
    || form.autoCompactTokenLimit !== savedPreferences.autoCompactTokenLimit;
}

// S2-03（第四轮）：03 两个数值的整组归一化——保存前预告
// （currentSettingsPlan）与实际提交处理器共用同一份结果。任一数字
// 无效（词法不合、非安全整数、小于 1）或阈值大于窗口时，两个数值
// 一起回退已保存值（提交处理器既有的整组回退语义）；预告据此推导
// hasOtherChanges、提交据此组装 configure 参数，两边不得再各自解析
// ——第三轮正是预览把 0 当有效数字、只回退单字段，与提交的整组回退
// 分叉，预告 configure/卸载而实际仅 repoint。raw 为表单原始字符串
// （空串＝留空、用默认值）；DOM 侧 type=number 的坏输入由 app.mjs
// 的 settingsNumericRaw 转成必然不合词法的字符串传入，与留空区分。
export function normalizeSettingsNumbers({ contextWindowRaw, autoCompactRaw, savedPreferences }) {
  const parse = raw => {
    const text = String(raw ?? '').trim();
    if (text === '') return { ok: true, value: null };
    if (!/^\d+$/.test(text)) return { ok: false };
    const value = Number(text);
    return Number.isSafeInteger(value) && value >= 1 ? { ok: true, value } : { ok: false };
  };
  const contextWindow = parse(contextWindowRaw), autoCompact = parse(autoCompactRaw);
  const fellBack = issue => ({ contextWindow: savedPreferences.contextWindow ?? null,
    autoCompactTokenLimit: savedPreferences.autoCompactTokenLimit ?? null, fellBack: true, issue });
  if (!contextWindow.ok || !autoCompact.ok) return fellBack('invalid');
  if (contextWindow.value && autoCompact.value > contextWindow.value) return fellBack('threshold');
  return { contextWindow: contextWindow.value, autoCompactTokenLimit: autoCompact.value, fellBack: false, issue: null };
}

// 执行顺序：需要重新指向时先 repoint（宿主只改挂载、不校验旧路径），
// 再以新目录保存其他改动；这样旧目录已消失时保存仍能完成恢复，项目 ID
// 由 configure 的同路径匹配保持不变。repoint 失败则 configure 绝不调用；
// configure 在 repoint 之后失败时不回滚目录恢复（旧目录已不存在）。
export async function submitSettingsSave({ action, configureParams, currentProject, shouldRepoint, hasOtherChanges }) {
  if (shouldRepoint) {
    let result = await action('projectRepoint', {
      projectId: currentProject.id,
      path: configureParams.workspacePath,
    });
    if (!result) return { ok: false, stage: 'repoint', repointed: false };
    if (hasOtherChanges) {
      result = await action('configure', configureParams, { success: '连接和执行偏好已保存。' });
      if (!result) return { ok: false, stage: 'configure', repointed: true };
    }
    return {
      ok: true,
      stage: hasOtherChanges ? 'repoint-configure' : 'repoint',
      repointed: true,
      result,
    };
  }
  const result = await action('configure', configureParams, { success: '连接和执行偏好已保存。' });
  return result
    ? { ok: true, stage: 'configure', repointed: false, result }
    : { ok: false, stage: 'configure', repointed: false };
}

// 恢复会话后的显示项目（B1 残留）。跨项目直接恢复时宿主已把连接对齐到
// 会话所属项目，但侧栏早先选项目留下的 projectFocus 不会被宿主改动，
// 顶栏与项目 chip 经 displayProjectPath 仍读到过期焦点。恢复成功后显示
// 必须以恢复结果为准：优先恢复后当前项目的路径，其次最新执行目录；
// 两者都缺失时清空焦点，让显示层回退到「尚未选择」，而不是继续显示旧项目。
export function projectFocusAfterResume({ resumedProjectPath, workspacePath }) {
  return resumedProjectPath ?? workspacePath ?? null;
}

// 路径跟随（B1 同机制补充）：重新指向、移除登记这类入口不换「当前项目」
// 本身，只改某个项目的路径或让其登记消失。焦点只有恰好指着旧路径时才
// 过期——跟随到新路径（移除时由调用方给当前项目路径作落点）；焦点在
// 浏览其他项目时与本次改动无关，原样保留。
export function projectFocusAfterRepoint({ focusPath, oldPath, newPath }) {
  if (focusPath == null || oldPath == null) return focusPath ?? null;
  return focusPath === oldPath ? (newPath ?? null) : focusPath;
}

export function mountWorkflow({ invoke, go, resume, getPage, toast, openExternal, exportConversation, onProjectSelect, onOpenConversation, onNewInProject, onAddProject, getFocusPath, onSaveMemory, onCatalogChanged }) {
  const $ = id => document.getElementById(id);
  lastReadItems = [];
  let state, online = true, busy = false, rows = [], signature = '', request = 0, reading = null, readRequest = 0;
  const entries = new Map(), readPositions = new Map(), groupHeaders = new Map();
  const collapsedProjects = new Set();
  function buildGroupHeader(project) {
    const header = document.createElement('div'); header.className = 'section-label thread-group-header';
    const selectProject = document.createElement('button'); selectProject.type = 'button'; selectProject.className = 'thread-group-select';
    selectProject.setAttribute('aria-label', `切换项目：${project}`);
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-folder');
    icon.append(use);
    const name = document.createElement('span'); name.className = 'thread-group-name'; name.textContent = project.split(/[\\/]/).filter(Boolean).at(-1) ?? project;
    selectProject.append(name);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'thread-group-toggle';
    const chevron = icon.cloneNode(true);
    chevron.querySelector('use').setAttribute('href', '#i-chevron');
    icon.classList.add('thread-group-folder');
    chevron.classList.add('thread-group-chevron');
    toggle.append(icon, chevron);
    toggle.addEventListener('click', () => {
      if (collapsedProjects.has(project)) collapsedProjects.delete(project);
      else collapsedProjects.add(project);
      closeMenus();
      draw();
    });
    const create = document.createElement('button'); create.type = 'button'; create.className = 'thread-group-new';
    create.title = '在此项目下新建会话'; create.setAttribute('aria-label', create.title);
    const edit = icon.cloneNode(true);
    edit.classList.remove('thread-group-folder');
    edit.querySelector('use').setAttribute('href', '#i-edit');
    create.append(edit);
    create.addEventListener('click', event => {
      event.stopPropagation();
      const projectId = state?.projects?.find(item => item.path === project)?.id ?? null;
      onNewInProject?.(project, projectId);
    });
    header.append(toggle, selectProject, create);
    header.dataset.group = project ?? '';
    header.title = project;
    selectProject.addEventListener('click', () => {
      if (collapsedProjects.has(project)) collapsedProjects.delete(project);
      else collapsedProjects.add(project);
      closeMenus();
      draw();
    });
    return header;
  }
  const rowKey = row => `${row.profileId}/${row.threadId}`;
  function controls() {}
  function closeMenus(except = null) {
    for (const entry of entries.values()) if (entry !== except) {
      entry.menu.hidden = true;
      entry.menuButton.setAttribute('aria-expanded', 'false');
    }
  }
  async function mutate(entry, method, params, successText) {
    if (busy || !online) { toast?.('当前状态下不能修改会话，请稍后再试。'); return; }
    try {
      await invoke(method, { profileId: entry.row.profileId, threadId: entry.row.threadId, ...params });
      if (successText) toast?.(successText);
      await refresh();
      onCatalogChanged?.();
    } catch (error) { toast?.(`操作未完成：${error.message}`); }
  }
  function fillMenu(entry) {
    const { menu, row } = entry; menu.replaceChildren();
    const add = (label, handler, danger = false, disabled = false) => {
      const item = document.createElement('button'); item.type = 'button'; item.textContent = label;
      if (danger) item.className = 'danger'; item.setAttribute('role', 'menuitem');
      item.disabled = disabled;
      item.addEventListener('click', event => {
        event.stopPropagation();
        if (!item.disabled) handler(item);
      });
      menu.append(item); return item;
    };
    add('重命名', () => { entry.armedAt = null; menu.hidden = true; startRename(entry); });
    add(row.pinned ? '取消置顶' : '置顶', () => { entry.armedAt = null; menu.hidden = true; void mutate(entry, 'conversationUpdate', { pinned: !row.pinned }, row.pinned ? '已取消置顶。' : '会话已置顶。'); });
    add(row.archived ? '取消归档' : '归档', () => { entry.armedAt = null; menu.hidden = true; void mutate(entry, 'conversationUpdate', { archived: !row.archived }, row.archived ? '已取消归档。' : '会话已归档，可在「设置 · 归档管理」中找回。'); });
    const exportItem = add('导出为 Markdown', () => {
      entry.armedAt = null; menu.hidden = true;
      void (async () => {
        try {
          const result = await exportConversation(row.profileId, row.threadId);
          if (result?.saved) toast?.(`已导出到 ${result.path}`);
          else toast?.(`未导出：${result?.reason ?? '已取消。'}`);
        } catch (error) { toast?.(`导出失败：${error.message}`); }
      })();
    }, false, !exportConversation);
    if (!exportConversation) exportItem.title = '当前环境不支持导出';
    add('删除', () => { entry.armedAt = null; menu.hidden = true; openDeleteConfirm(entry); }, true);
  }
  // S1-21: delete confirmation lives in its own fixed layer, not inside
  // the row menu (which closes on scroll, outside clicks and resize --
  // an armed button inside it could vanish or be fat-fingered). The
  // layer states the consequence, needs an explicit confirm click, and
  // closes on Escape or backdrop click.
  let deleteConfirm = null;
  function closeDeleteConfirm(restoreFocus = true) {
    if (!deleteConfirm) return;
    const { layer, entry } = deleteConfirm;
    deleteConfirm = null;
    layer.remove();
    if (restoreFocus) entry.menuButton.focus({ preventScroll: true });
  }
  function openDeleteConfirm(entry) {
    closeMenus();
    closeDeleteConfirm(false);
    const layer = document.createElement('div'); layer.className = 'thread-confirm-layer';
    const card = document.createElement('div'); card.className = 'thread-confirm';
    card.setAttribute('role', 'alertdialog'); card.setAttribute('aria-modal', 'true'); card.setAttribute('aria-label', '确认删除会话');
    const text = document.createElement('p');
    text.textContent = `删除会话「${entry.row.title}」？删除后不可恢复。`;
    const actions = document.createElement('div'); actions.className = 'thread-confirm-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'button'; cancel.textContent = '取消';
    cancel.addEventListener('click', () => closeDeleteConfirm());
    const confirm = document.createElement('button'); confirm.type = 'button'; confirm.className = 'button confirm-danger'; confirm.textContent = '确认删除';
    confirm.addEventListener('click', () => { closeDeleteConfirm(false); void mutate(entry, 'conversationDelete', {}, '会话已删除。'); });
    layer.addEventListener('pointerdown', event => { if (event.target === layer) closeDeleteConfirm(); });
    actions.append(cancel, confirm); card.append(text, actions); layer.append(card);
    document.body.append(layer);
    deleteConfirm = { layer, entry };
    cancel.focus();
  }
  function startRename(entry) {
    closeMenus();
    const { main, row } = entry, strong = main.children[0];
    const input = document.createElement('input');
    input.className = 'thread-rename-input'; input.value = row.title; input.maxLength = 120; input.setAttribute('aria-label', '会话名称');
    strong.replaceWith(input); main.disabled = true; input.focus(); input.select();
    let done = false;
    const finish = async commit => {
      if (done) return; done = true;
      const title = input.value.trim();
      input.replaceWith(strong); main.disabled = false;
      if (commit && title && title !== row.title) {
        const previousTitle = row.title;
        await mutate(entry, 'conversationUpdate', { title }, null);
        // S1-18: mutate() toasts failures itself; only when the
        // refreshed catalog actually carries the new title do we report
        // success -- with an undo that restores the previous title.
        if (rows.find(item => rowKey(item) === rowKey(entry.row))?.title === title) {
          toast?.('会话已重命名。', {
            actionLabel: '撤销',
            onAction: () => { void (async () => {
              if (busy || !online) { toast?.('当前状态下不能撤销改名，请稍后再试。'); return; }
              try {
                await invoke('conversationUpdate', { profileId: entry.row.profileId, threadId: entry.row.threadId, title: previousTitle });
                await refresh();
                onCatalogChanged?.();
                toast?.('已撤销改名。');
              } catch (error) { toast?.(`撤销未完成：${error.message}`); }
            })(); },
          });
        }
      }
      else draw();
    };
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); void finish(false); }
    });
    input.addEventListener('blur', () => void finish(false));
    input.addEventListener('click', event => event.stopPropagation());
  }
  function buildEntry(row) {
    const container = document.createElement('div'); container.className = 'thread-row'; container.dataset.conversationKey = rowKey(row);
    const main = document.createElement('button'); main.type = 'button'; main.className = 'thread-button';
    main.append(document.createElement('strong'), document.createElement('span'));
    const menuButton = document.createElement('button'); menuButton.type = 'button'; menuButton.className = 'thread-menu-button';
    menuButton.innerHTML = '<svg aria-hidden="true"><use href="#i-more"/></svg>'; menuButton.title = '会话操作'; menuButton.setAttribute('aria-label', '会话操作'); menuButton.setAttribute('aria-haspopup', 'menu');
    const menu = document.createElement('div'); menu.className = 'thread-menu'; menu.hidden = true; menu.setAttribute('role', 'menu');
    menuButton.setAttribute('aria-expanded', 'false');
    const entry = { container, main, menu, menuButton, row };
    main.addEventListener('click', async () => {
      closeMenus();
      await openConversation(entry.row);
    });
    menuButton.addEventListener('click', event => {
      event.stopPropagation();
      const willOpen = menu.hidden; closeMenus(); fillMenu(entry); menu.hidden = !willOpen;
      menuButton.setAttribute('aria-expanded', String(willOpen));
      if (willOpen) {
        const rect = menuButton.getBoundingClientRect();
        const width = menu.offsetWidth, height = menu.offsetHeight;
        menu.style.left = `${Math.max(12, Math.min(rect.right - width, innerWidth - width - 12))}px`;
        menu.style.top = `${Math.max(12, Math.min(rect.bottom + 4, innerHeight - height - 12))}px`;
        menu.querySelector('button')?.focus({ preventScroll: true });
      }
    });
    container.append(main, menuButton, menu);
    return entry;
  }
  function draw() {
    const projects = [...new Set([...(state?.projects ?? []).map(project => project.path), ...rows.map(row => row.workspacePath)])];
    const query = $('thread-filter')?.value ?? '';
    const visible = filterConversations(rows, '', query).filter(row => !row.archived);
    const keys = new Set(visible.map(rowKey));
    for (const [key, entry] of entries) if (!keys.has(key)) { entry.container.remove(); entries.delete(key); }
    // Registered projects lead the catalog, including projects with no conversations.
    const groupOrder = projects;
    for (const [project, header] of groupHeaders) if (!groupOrder.includes(project)) {
      header.remove();
      groupHeaders.delete(project);
      collapsedProjects.delete(project);
    }
    const focusPath = getFocusPath?.() ?? null;
    let previous = null;
    for (const project of groupOrder) {
      let header = groupHeaders.get(project);
      if (!header) { header = buildGroupHeader(project); groupHeaders.set(project, header); }
      if (header.previousElementSibling !== previous || header.parentNode !== $('threads')) $('threads').insertBefore(header, previous ? previous.nextSibling : $('threads').firstChild);
      header.title = project;
      header.classList.toggle('focused', (focusPath ?? '') === (project ?? ''));
      header.querySelector('.thread-group-select').setAttribute('aria-pressed', String((focusPath ?? '') === (project ?? '')));
      const projectRows = visible.filter(item => item.workspacePath === project);
      const collapsed = collapsedProjects.has(project);
      const toggle = header.querySelector('.thread-group-toggle');
      toggle.disabled = projectRows.length === 0;
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', (collapsed ? '展开会话：' : '收起会话：') + project);
      toggle.title = collapsed ? '展开会话' : '收起会话';
      previous = header;
      for (const row of projectRows.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))) {
      const key = rowKey(row); let entry = entries.get(key);
      if (!entry) { entry = buildEntry(row); entries.set(key, entry); }
      entry.row = row;
      const { main, menuButton, container } = entry;
      container.hidden = collapsed;
      main.children[0].textContent = row.title;
      const current = row.profileId === state?.profileId && row.threadId === state?.activeThread;
      const sameConnection = row.profileId === state?.profileId;
      const awaitingApproval = sameConnection && state?.approvalThreads?.includes(row.threadId);
      const running = sameConnection && state?.runningThreads?.some(turn => turn.threadId === row.threadId);
      const status = awaitingApproval ? '待审批' : running ? '进行中' : '';
      main.children[1].textContent = [status, row.pinned ? '已置顶' : '', row.archived ? '已归档' : ''].filter(Boolean).join(' · ');
      main.dataset.attention = String(Boolean(status));
      main.title = row.title;
      const selected = getPage() === 'reading' ? reading && rowKey(reading) === key : getPage() === 'conversation' && row.profileId === state?.profileId && row.threadId === state?.activeThread;
      main.classList.toggle('selected', Boolean(selected));
      main.setAttribute('aria-current', selected ? 'true' : 'false');
      main.disabled = false; menuButton.disabled = busy;
      if (container.previousElementSibling !== previous || container.parentNode !== $('threads')) $('threads').insertBefore(container, previous ? previous.nextSibling : $('threads').firstChild);
      previous = container;
      }
    }
    $('threads-empty').hidden = visible.length > 0;
    const filtered = Boolean($('thread-filter')?.value.trim());
    const allArchived = rows.length > 0 && rows.every(row => row.archived);
    $('threads-empty-text').textContent = !rows.length
      ? '还没有会话。可以先添加项目，或配置连接。'
      : filtered
        ? '没有匹配的会话。'
        : allArchived
          ? '已归档会话可在「设置 · 数据」中找回。'
          : '没有匹配的会话。';
    for (const button of $('threads-empty').querySelectorAll('[data-empty-action]')) {
      button.hidden = button.dataset.emptyAction === 'clear-filter'
        ? !rows.length || !filtered
        : rows.length > 0;
    }
  }
  async function refresh() {
    if (!online) return;
    const stamp = ++request;
    try {
      const result = await invoke('conversationCatalog', {});
      if (stamp !== request) return;
      rows = result.conversations; draw();
      if (conversationReferencePattern.test($('thread-filter').value.trim())) void runSearch();
      // S1-15: recovery clears the dedicated error line; draw() only
      // ever writes the scope line, so errors no longer overwrite it.
      $('sidebar-error').textContent = '';
      $('sidebar-error').hidden = true;
      onCatalogChanged?.();
    } catch (error) {
      if (stamp === request) {
        $('sidebar-error').textContent = `本地会话列表未能读取：${error.message}`;
        $('sidebar-error').hidden = false;
      }
    }
  }
  let searchTimer = 0, searchStamp = 0;
  async function runSearch() {
    const query = $('thread-filter').value.trim(), box = $('thread-search-results');
    const stamp = ++searchStamp;
    if (!query) { box.hidden = true; box.replaceChildren(); return; }
    const showUnavailable = text => {
      if (stamp !== searchStamp || $('thread-filter').value.trim() !== query) return;
      const heading = document.createElement('p'); heading.className = 'search-heading';
      heading.textContent = text;
      box.replaceChildren(heading); box.hidden = false;
    };
    const reference = conversationReferencePattern.exec(query);
    if (reference) {
      const [, profileId, threadId] = reference;
      const row = rows.find(item => item.profileId === profileId && item.threadId === threadId);
      showUnavailable(row ? '会话引用' : '本机未找到此会话引用。');
      if (row) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'thread-search-hit';
        const title = document.createElement('strong'); title.textContent = row.title;
        const detail = document.createElement('span'); detail.textContent = row.archived ? '已归档 · 点击查看' : row.workspacePath;
        button.append(title, detail);
        button.addEventListener('click', () => void openConversation(row));
        box.append(button);
      }
      return;
    }
    if (!online) {
      showUnavailable('内容搜索暂不可用：界面已离线，当前只按标题查找。');
      return;
    }
    try {
      const result = await invoke('conversationSearch', { query });
      if (stamp !== searchStamp || $('thread-filter').value.trim() !== query) return;
      if (!online) { showUnavailable('内容搜索暂不可用：界面已离线，当前只按标题查找。'); return; }
      box.replaceChildren();
      const heading = document.createElement('p'); heading.className = 'search-heading';
      const hits = result.matches.slice(0, 50);
      const total = result.total ?? hits.length;
      heading.textContent = hits.length ? `内容命中 · 本机副本（共 ${total} 条${total > hits.length ? '，显示前 50 条' : ''}）` : '本机副本中没有找到相关内容。';
      box.append(heading);
      for (const hit of hits) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'thread-search-hit';
        const title = document.createElement('strong'); title.textContent = hit.title;
        const snippet = document.createElement('span'); snippet.textContent = hit.snippet;
        button.append(title, snippet); button.title = `${hit.title}\n${hit.workspacePath}`;
        button.addEventListener('click', () => void openHit(hit));
        box.append(button);
      }
      box.hidden = false;
    } catch {
      showUnavailable('内容搜索暂不可用：本机副本读取失败，当前只按标题查找。');
    }
  }
  async function openHit(hit) {
    const row = rows.find(item => item.profileId === hit.profileId && item.threadId === hit.threadId)
      ?? { profileId: hit.profileId, threadId: hit.threadId, title: hit.title, model: hit.model, host: hit.host, workspacePath: hit.workspacePath };
    const opened = await openConversation(row);
    if (!opened) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (getPage() !== 'conversation') return;
      const target = readingMessageTarget($('messages'), hit);
      if (target) {
        target.scrollIntoView({ block: 'center' });
        target.classList.add('search-flash');
        setTimeout(() => target.classList.remove('search-flash'), 1600);
      }
    }));
  }
  async function openConversation(row) {
    if (await onOpenConversation?.(row)) return true;
    if (row.archived) toast?.('该会话已归档，请到「设置 · 数据」取消归档后继续。');
    else if (row.profileId && state?.profileId && row.profileId !== state.profileId) toast?.('该会话属于其他连接，请先在设置中切换连接。');
    else toast?.('暂时无法打开此会话，请稍后重试。');
    return false;
  }
  function captureReading() {}
  async function read(row) { await openConversation(row); }
  $('threads-empty').addEventListener('click', event => {
    const button = event.target.closest?.('[data-empty-action]');
    if (!button || !$('threads-empty').contains(button)) return;
    if (button.dataset.emptyAction === 'add-project') onAddProject?.();
    else if (button.dataset.emptyAction === 'settings') go('settings');
    else if (button.dataset.emptyAction === 'clear-filter') {
      $('thread-filter').value = '';
      $('thread-filter').dispatchEvent(new Event('input'));
    }
  });
  $('thread-filter').addEventListener('input', () => { ++searchStamp; $('thread-search-results').hidden = true; draw(); clearTimeout(searchTimer); searchTimer = setTimeout(() => void runSearch(), 250); });
  document.addEventListener('pointerdown', event => { if (!event.target.closest?.('.thread-row')) closeMenus(); });
  $('threads').addEventListener('scroll', () => closeMenus(), { passive: true });
  window.addEventListener('resize', () => closeMenus());
  document.addEventListener('keydown', event => {
    if (deleteConfirm) {
      if (event.key === 'Escape') { event.preventDefault(); closeDeleteConfirm(); }
      return;
    }
    const entry = [...entries.values()].find(item => !item.menu.hidden);
    if (!entry) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenus();
      entry.menuButton.focus({ preventScroll: true });
      return;
    }
    if (!entry.menu.contains(event.target)) return;
    const items = [...entry.menu.querySelectorAll('button:not(:disabled)')];
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  });
  return {
    update(next, options = {}) {
      state = next; online = options.online ?? online; busy = options.busy ?? false;
      const current = JSON.stringify([next.profiles, next.threads, next.localConversations?.revision]);
      if (current !== signature && online) { signature = current; void refresh(); }
      draw();
    },
    pageChanged() { draw(); }, captureReading,
    async openById(profileId, threadId) {
      const thread = profileId === state?.profileId && state.threads?.find(item => item.id === threadId);
      const row = rows.find(item => item.profileId === profileId && item.threadId === threadId)
        ?? (thread ? { profileId, threadId, title: thread.title, archived: thread.archived } : null);
      if (row) await openConversation(row);
    },
    async readById(profileId, threadId, options) { const row = rows.find(row => row.profileId === profileId && row.threadId === threadId); if (row) await read(row, options); },
    archivedRows: () => rows.filter(row => row.archived),
    unarchiveRow: row => mutate({ row }, 'conversationUpdate', { archived: false }, '已取消归档。'),
  };
}
