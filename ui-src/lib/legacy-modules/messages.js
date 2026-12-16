/**
 * Bundled ES module migrated from legacy ui/messages.mjs.
 * @module ui-src/lib/legacy-modules/messages
 */
import { renderMarkdown, externalUrl, diffLines } from './markdown.js';

const node = (tag, className, text) => {
  const el = document.createElement(tag); if (className) el.className = className;
  if (text !== undefined) el.textContent = text; return el;
};
const copies = new WeakMap(), diffMounts = new WeakMap();
function openImagePreview(src) {
  const dialog = node('dialog', 'message-image-preview');
  dialog.setAttribute('aria-label', '图片预览');
  const close = node('button', 'text-button', '关闭');
  close.type = 'button';
  close.autofocus = true;
  close.addEventListener('click', () => dialog.close());
  const image = node('img');
  image.alt = '发送的图片';
  image.src = src;
  dialog.append(close, image);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
// Engine item IDs can repeat in later turns. Keep the raw ID for protocols,
// and use this scoped identity for rendered nodes and message actions.
export function messageKey(item) {
  return typeof item.turnId === 'string' && item.turnId
    ? JSON.stringify([item.turnId, item.id]) : item.id;
}
const copyButton = (label, text) => { const button = node('button', 'copy-button', label); button.type = 'button'; button.setAttribute('aria-live', 'polite'); button.dataset.copyText = ''; copies.set(button, text ?? ''); return button; };
// S4-24: the regenerate button's two titles live in one place -- the
// full render and the lightweight action-state sync must word the
// enabled/disabled states identically.
const REGENERATE_TITLES = {
  enabled: '把这条消息再发送一次，让 Agent 重新回答',
  disabled: '当前状态下不能重新生成（任务进行中或有待处理事项）；它会重发最后一条你发的消息。',
};
const icons = {
  command: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  file: '<path d="M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 12h8m-8 4h5"/>',
  plan: '<path d="m3 6 2 2 4-4m3 2h9M3 13h4m5 0h9M3 20h4m5 0h9"/>',
  activity: '<path d="M4 12h4l3-7 3 14 3-7h3"/>',
};
function icon(name) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('aria-hidden', 'true'); el.innerHTML = icons[name] ?? icons.activity; return el;
}
export function statusInfo(status, exitCode) {
  if (status === 'completed' && typeof exitCode === 'number' && exitCode !== 0) return { label: '执行失败', tone: 'error' };
  const statuses = { inProgress: { label: '执行中', tone: 'running' }, completed: { label: '已完成', tone: 'success' },
    failed: { label: '执行失败', tone: 'error' }, declined: { label: '已拒绝', tone: 'muted' },
    interrupted: { label: '已停止', tone: 'muted' }, stopped: { label: '已停止', tone: 'muted' },
    disconnected: { label: '连接中断', tone: 'muted' },
    unconfirmed: { label: '执行出错', tone: 'muted' },
    cancelled: { label: '已取消', tone: 'muted' } };
  return Object.hasOwn(statuses, status) ? statuses[status] : { label: '状态未确认', tone: 'muted' };
}
function statusBadge(item) {
  const status = statusInfo(item.status, item.exitCode);
  const badge = node('span', `execution-status ${status.tone}`, status.label); badge.setAttribute('role', 'status'); return badge;
}
function warnTruncated(container, item) {
  if (item.truncated && Object.values(item.truncated).some(Boolean)) container.append(node('p', 'content-note', '内容较长，当前保留的是部分记录。'));
}
// 长输出默认折叠到前若干行，点“展开全部”再看完整内容；折叠只是显示高度，内容与复制不变。
const OUTPUT_FOLD_LINES = 14;
function outputPanel(text, label = '命令输出') {
  const panel = node('div', 'execution-output');
  const lineCount = String(text ?? '').split('\n').length;
  const toolbar = node('div', 'code-toolbar'); toolbar.append(node('span', '', lineCount > 1 ? `${label} · ${lineCount} 行` : label), copyButton('复制输出', text));
  const pre = node('pre', '', text); pre.tabIndex = 0; pre.setAttribute('aria-label', label); pre.dataset.scrollKey = label;
  panel.append(toolbar, pre);
  if (lineCount > OUTPUT_FOLD_LINES) {
    pre.classList.add('folded');
    const more = node('button', 'show-more', `展开全部 ${lineCount} 行`); more.type = 'button'; more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => { const folded = pre.classList.toggle('folded'); more.textContent = folded ? `展开全部 ${lineCount} 行` : '收起输出'; more.setAttribute('aria-expanded', String(!folded)); });
    panel.append(more);
  }
  return panel;
}
function disclosure(title, key, open = false) {
  const details = node('details', 'execution-card'); details.dataset.disclosure = key; details.open = open;
  const summary = node('summary', 'execution-summary'); summary.append(title); details.append(summary); return { details, summary };
}
export function renderDiff(diff, key = 'diff', initialLimit = 500, onExpand = () => {}) {
  const container = node('div', 'diff-view');
  let limit = initialLimit;
  const draw = () => {
    const previous = container.querySelector('.diff-lines');
    const top = previous?.scrollTop ?? 0, left = previous?.scrollLeft ?? 0;
    const { rows, remaining } = diffLines(diff, limit); container.replaceChildren();
    const pre = node('pre', 'diff-lines'); pre.tabIndex = 0; pre.setAttribute('aria-label', '统一差异'); pre.dataset.scrollKey = key;
    for (const row of rows) {
      const line = node('span', `diff-line diff-${row.type}`);
      for (const number of [row.old, row.next]) { const gutter = node('span', 'diff-number', String(number)); gutter.setAttribute('aria-hidden', 'true'); line.append(gutter); }
      line.append(node('span', 'diff-code', row.text)); pre.append(line);
    }
    container.append(pre); pre.scrollTop = top; pre.scrollLeft = left;
    if (remaining) {
      const more = node('button', 'show-more', `还有 ${remaining} 行 · 继续展开`); more.type = 'button';
      more.addEventListener('click', () => { limit += 500; onExpand(limit); draw(); container.querySelector('.show-more')?.focus({ preventScroll: true }); }); container.append(more);
    }
  };
  draw(); return container;
}
function lazyDiff(details, diff, key) {
  const slot = node('div', 'diff-slot'); details.append(slot);
  const mount = () => {
    if (!details.open || slot.childElementCount) return;
    const limit = Number(details.dataset.diffLimit) || 500;
    slot.append(renderDiff(diff, key, limit, value => { details.dataset.diffLimit = String(value); }));
  };
  diffMounts.set(details, mount); details.addEventListener('toggle', mount); mount();
}
// 差异统计：只在 hunk 内计数，跳过统一 diff 的 +++ / --- 文件头，避免误杀 Markdown 分割线 ---。
export function diffCounts(diff) {
  let add = 0, del = 0, seenHunk = false;
  for (const raw of String(diff ?? '').split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('@@')) { seenHunk = true; continue; }
    if (line.startsWith('diff --git ')) { seenHunk = false; continue; }
    if (!seenHunk && (/^(?:\+\+\+|---)\s/.test(line) || line === '+++' || line === '---')) continue;
    if (line.startsWith('+')) add += 1;
    else if (line.startsWith('-')) del += 1;
  }
  return { add, del };
}
function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next) && /^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3; continue;
      }
      const map = { n: 10, r: 13, t: 9, '\\': 92, '"': 34 };
      if (next in map) { bytes.push(map[next]); i += 1; continue; }
    }
    const encoded = new TextEncoder().encode(inner[i]);
    for (const byte of encoded) bytes.push(byte);
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}
function stripGitPrefix(raw) {
  const unquoted = unquoteGitPath(raw.trim());
  return unquoted.replace(/^[ab]\//, '');
}
// 把引擎给出的整轮 unified diff 拆成按文件的段落，兼容带空格或 Git 引号转义的中文路径。
export function splitDiffFiles(diff) {
  const text = String(diff ?? '');
  if (!text.trim()) return [];
  const files = [];
  const pattern = /^diff --git (?:"a\/(?:\\.|[^"\\])*"|a\/.*?) ("b\/(?:\\.|[^"\\])*"|b\/.*)$/gm;
  let match, previous = null;
  const push = (header, body) => {
    const raw = header ? `${header[0]}\n${body}` : body;
    const kind = /^--- \/dev\/null/m.test(body) ? 'add' : /^\+\+\+ \/dev\/null/m.test(body) ? 'delete' : 'update';
    const pathText = header ? stripGitPrefix(header[1]) : '本轮差异';
    files.push({ path: pathText, kind, diff: raw.replace(/\s+$/, '') });
  };
  while ((match = pattern.exec(text))) {
    if (previous) push(previous.match, text.slice(previous.end, match.index));
    previous = { match, end: pattern.lastIndex };
  }
  if (previous) push(previous.match, text.slice(previous.end));
  else if (text.trim()) files.push({ path: '本轮差异', kind: 'update', diff: text.replace(/\s+$/, '') });
  return files;
}
function normalizePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
}
function pathBasename(value) {
  const norm = normalizePath(value);
  return norm.split('/').filter(Boolean).at(-1) || '';
}
// 项目内的路径显示为相对路径（完整路径保留在 title 与复制按钮里）。
function displayPath(value, basePath) {
  const text = String(value ?? '');
  if (!basePath || !text) return text;
  const base = normalizePath(basePath), full = normalizePath(text);
  if (full.toLowerCase() === base.toLowerCase()) return '.';
  const prefix = `${base}/`;
  return full.toLowerCase().startsWith(prefix.toLowerCase()) ? full.slice(prefix.length) : text;
}
// 审批卡里的目录/写入范围说人话：避免把当前项目根显示成晦涩的 "."。
function displayScope(value, basePath) {
  const rel = displayPath(value, basePath);
  if (rel === '.') {
    const name = pathBasename(basePath || value);
    return name ? `当前项目（${name}）` : '当前项目';
  }
  return rel;
}
function renderCountsBadge(add, del) {
  const wrap = node('span', 'file-counts');
  wrap.append(node('span', 'count-add', `+${add}`), node('span', 'count-del', `−${del}`));
  return wrap;
}
export function renderChanges(changes = [], { open = false, openFirst = false, basePath = '' } = {}) {
  const list = node('div', 'file-change-list');
  for (const [index, change] of changes.entries()) {
    const heading = node('span', 'file-heading');
    const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type;
    const kindName = change.kind?.move_path ? '移动' : (({ add: '新增', delete: '删除', update: '修改' })[kind] ?? '变更');
    const pathText = displayPath(change.path, basePath) || '未知文件';
    const pathEl = node('span', 'file-path', pathText);
    if (pathText !== change.path) pathEl.title = change.path;
    heading.append(icon('file'), pathEl, node('span', 'file-kind', kindName));
    if (typeof change.diff === 'string' && change.diff.trim()) {
      const { add, del } = diffCounts(change.diff);
      if (add || del) heading.append(renderCountsBadge(add, del));
    }
    const shouldOpen = open || (openFirst && index === 0);
    const { details } = disclosure(heading, `file-${change.path}`, shouldOpen);
    const tools = node('div', 'file-toolbar'); tools.append(copyButton('复制路径', change.path));
    if (change.diff) tools.append(copyButton('复制补丁', change.diff)); details.append(tools);
    if (change.kind?.move_path) details.append(node('p', 'content-note', `移动至：${displayPath(change.kind.move_path, basePath)}`));
    if (change.diff) lazyDiff(details, change.diff, `file-${change.path}`);
    else details.append(node('p', 'content-note', '引擎未返回文本差异。'));
    list.append(details);
  }
  return list;
}

// 审批卡：只在对话行动点出现一次；多文件时只默认展开首文件并限高，操作按钮常驻底部不离屏。
function approvalCard(approval, changes, ctx = {}) {
  const card = node('div', 'approval-card');
  const isFile = approval.method.includes('fileChange');
  const head = node('div', 'approval-head');
  const titleGroup = node('div', 'approval-title-group');
  const dot = node('span', 'waiting-dot'); dot.setAttribute('aria-hidden', 'true');
  const titleText = isFile ? (changes?.length ? `请求修改 ${changes.length} 个文件` : '请求修改文件') : '请求执行操作';
  titleGroup.append(dot, node('strong', 'approval-title', titleText), node('span', 'execution-status running', '等待审批'));
  head.append(titleGroup);
  if (approval.grantRoot) head.append(node('span', 'approval-scope', `写入范围：${displayScope(approval.grantRoot, ctx.basePath)}`));
  else if (approval.cwd) head.append(node('span', 'approval-scope', `目录：${displayScope(approval.cwd, ctx.basePath)}`));
  card.append(head);

  const description = node('div', 'approval-description');
  const details = [approval.command, approval.grantRoot && approval.cwd ? `目录：${displayScope(approval.cwd, ctx.basePath)}` : null, approval.reason].filter(Boolean);
  if (details.length) { const code = node('pre', '', details.join('\n')); code.tabIndex = 0; description.append(code); }
  const missingDiff = isFile && !changes?.some(change => typeof change.diff === 'string' && change.diff.trim());
  if (isFile) {
    if (changes?.length) description.append(renderChanges(changes, { open: changes.length === 1, openFirst: true, basePath: ctx.basePath }));
    if (missingDiff) description.append(node('p', 'approval-note', '本次未提供文本差异，无法在此核对变更内容。'));
  }
  if (description.childElementCount) card.append(description);

  const footer = node('div', 'approval-footer');
  const hint = node('span', 'approval-hint', isFile && changes?.length > 1 ? '点击任意文件行可展开或收起详细变更' : '确认后再继续执行');
  const actions = node('div', 'approval-actions');
  for (const [decision, text] of [['decline', '拒绝'], ['acceptForSession', '本会话始终允许'], ['accept', '允许本次']]) {
    const cls = decision === 'accept' && !missingDiff ? 'button primary' : decision === 'decline' ? 'button ghost' : 'button';
    const button = node('button', cls, text);
    button.type = 'button';
    button.disabled = Boolean(ctx.busy) || ctx.channelOnline === false;
    button.addEventListener('click', () => ctx.onApprove?.(approval.token, decision));
    actions.append(button);
  }
  footer.append(hint, actions);
  const note = node('p', 'approval-note approval-state-note'); note.hidden = true;
  card.append(footer, note);
  return card;
}

function renderActivity(item, approvals, ctx = {}) {
  const fragment = document.createDocumentFragment();
  if (item.type === 'dirSwitch') {
    const anchor = node('div', 'dir-switch-anchor');
    const lineL = node('span', 'dir-switch-line');
    const pill = node('span', 'dir-switch-pill', item.text || '已切换工作目录');
    if (item.cwd) pill.title = item.cwd;
    const lineR = node('span', 'dir-switch-line');
    anchor.append(lineL, pill, lineR);
    fragment.append(anchor);
    return fragment;
  }
  if (item.type === 'commandExecution') {
    const heading = node('span', 'execution-heading'); heading.append(icon('command'), node('span', 'command-preview', '命令执行'), statusBadge(item));
    const { details } = disclosure(heading, 'command', item.status === 'inProgress' || item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0));
    const meta = node('div', 'execution-meta');
    if (item.cwd) meta.append(node('span', 'execution-cwd', `目录：${displayScope(item.cwd, ctx.basePath)}`));
    if (typeof item.exitCode === 'number') meta.append(node('span', '', `退出码 ${item.exitCode}`));
    if (typeof item.durationMs === 'number') meta.append(node('span', '', `耗时 ${item.durationMs < 1000 ? `${item.durationMs} ms` : `${(item.durationMs / 1000).toFixed(1)} s`}`));
    meta.append(copyButton('复制命令', item.command || item.text)); details.append(meta);
    const command = node('pre', 'command-full', item.command || item.text); command.tabIndex = 0; command.dataset.scrollKey = 'command'; details.append(command);
    if (item.output) details.append(outputPanel(item.output)); else details.append(node('p', 'content-note', item.status === 'inProgress' ? '等待命令输出…' : '没有命令输出。'));
    fragment.append(details);
    for (const approval of approvals) fragment.append(approvalCard(approval, null, ctx));
  } else if (item.type === 'fileChange') {
    if (approvals.length) {
      for (const approval of approvals) fragment.append(approvalCard(approval, item.changes, ctx));
    } else {
      const header = node('div', 'change-summary');
      header.append(icon('file'), node('strong', '', `文件变更 · ${item.changes?.length ?? 0}`), statusBadge(item));
      fragment.append(header);
      if (item.changes?.length) fragment.append(renderChanges(item.changes, { open: item.status === 'inProgress' || item.status === 'failed', basePath: ctx.basePath }));
      else fragment.append(node('p', 'content-note', item.text || '等待文件变更详情…'));
    }
    if (item.output) fragment.append(outputPanel(item.output, '修改输出'));
  } else if (item.type === 'turnDiff') {
    const files = splitDiffFiles(item.output);
    const totals = files.reduce((sum, file) => { const { add, del } = diffCounts(file.diff); return { add: sum.add + add, del: sum.del + del }; }, { add: 0, del: 0 });
    const heading = node('span', 'execution-heading');
    heading.append(icon('file'), node('span', '', files.length ? `本轮累计差异 · ${files.length} 个文件` : '本轮累计差异'));
    if (totals.add || totals.del) heading.append(renderCountsBadge(totals.add, totals.del));
    const { details } = disclosure(heading, 'turn-diff', item.status === 'inProgress' || item.status === 'failed');
    details.append(copyButton('复制补丁', item.output));
    if (files.length) details.append(renderChanges(files, { basePath: ctx.basePath }));
    else lazyDiff(details, item.output, 'turn-diff');
    fragment.append(details);
  } else if (item.type === 'turnPlan') {
    const heading = node('span', 'execution-heading'); heading.append(node('span', 'execution-title', '任务计划'), statusBadge(item));
    const { details } = disclosure(heading, 'plan', item.status === 'inProgress' || item.status === 'failed');
    if (item.explanation) details.append(node('p', 'content-note', item.explanation));
    const list = node('ol', 'plan-steps');
    for (const step of item.plan ?? []) { const li = node('li', `plan-step ${step.status}`); const unfinished = step.status === 'inProgress' && item.status !== 'inProgress'; const label = unfinished ? '未完成' : (({ completed: '完成', inProgress: '进行中', pending: '待处理' })[step.status] ?? '未确认'); li.append(node('span', 'plan-status', label), node('span', '', step.step)); list.append(li); }
    details.append(list); fragment.append(details);
  } else if (item.type === 'reasoning') {
    const { details } = disclosure(node('span', '', '过程摘要'), 'reasoning', item.status === 'inProgress' || item.status === 'failed');
    const body = node('div', 'markdown-body'); body.innerHTML = renderMarkdown(item.text); details.append(body); fragment.append(details);
  } else if (item.type === 'contextCompaction') {
    const title = node('div', 'activity-title'); title.append(icon('activity'), node('span', '', '上下文整理'), statusBadge(item));
    fragment.append(title, node('p', 'content-note', item.status === 'inProgress' ? '正在压缩较早的上下文，保留继续任务所需的信息。' : item.status === 'completed' ? '上下文已整理，可以继续当前会话。' : '上下文整理未完成，请查看任务状态。'));
  } else {
    const title = node('div', 'activity-title'); title.append(icon('activity'), node('span', '', item.type === 'plan' ? '任务计划' : '工具活动'));
    fragment.append(title, node('pre', 'unknown-activity', item.text || item.type));
    if (item.output) fragment.append(outputPanel(item.output, '工具输出'));
    if (item.status) fragment.append(statusBadge(item));
  }
  warnTruncated(fragment, item); return fragment;
}

export async function copyText(value) {
  try { await navigator.clipboard.writeText(value); return; } catch { /* file:// and older clipboard permissions */ }
  const input = node('textarea', 'clipboard-fallback'); input.value = value; input.setAttribute('aria-label', '复制内容');
  const previous = document.activeElement; document.body.append(input); input.select();
  try { if (!document.execCommand('copy')) throw Error('复制失败，请选中文字手动复制。'); }
  finally { input.remove(); previous?.focus({ preventScroll: true }); }
}

export function bindContentActions(container, { saveMemory, toast, openExternal, openLocalFile, copy = copyText, onEditResend, onRegenerate, onBranch } = {}) {
  container.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (button?.classList.contains('local-file-link')) {
      event.preventDefault();
      event.stopPropagation();
      const localPath = button.dataset.localPath;
      const line = button.dataset.localLine ? Number(button.dataset.localLine) : null;
      if (localPath && openLocalFile) {
        try { await openLocalFile({ path: localPath, line }); }
        catch (error) { toast?.(error?.message || '无法打开该本地文件。'); }
      } else if (localPath) {
        try { await copy(localPath); toast?.(`已复制路径：${localPath}`); }
        catch { toast?.('无法打开本地文件。'); }
      }
      return;
    }
    if (button?.matches('[data-copy-code],[data-copy-text]')) {
      if (button.dataset.copied) return;
      try {
        await copy(button.hasAttribute('data-copy-code') ? button.closest('.code-block').querySelector('code').textContent : copies.get(button));
        // 就地反馈：按钮短暂变成“已复制 ✓”，宽度不变（见 style.css .copy-button），按钮自身 aria-live 播报，不再另弹 toast。
        const original = button.textContent; button.dataset.copied = 'true'; button.textContent = '已复制';
        setTimeout(() => { button.textContent = original; delete button.dataset.copied; }, 1400);
      }
      catch (error) { toast?.(error.message || '复制失败，请手动选择内容。', { tone: 'error' }); } return;
    }
    const message = button?.closest('[data-key],[data-id]');
    const key = message?.dataset.key ?? message?.dataset.id;
    if (button?.hasAttribute('data-save-memory')) { if (event.isTrusted) saveMemory?.(key); return; }
    if (button?.hasAttribute('data-edit-resend')) { onEditResend?.(key); return; }
    if (button?.hasAttribute('data-regenerate')) { onRegenerate?.(key); return; }
    if (button?.hasAttribute('data-branch')) { onBranch?.(key); return; }
    const link = event.target.closest('a[href]');
    if (link) { event.preventDefault(); const url = externalUrl(link.getAttribute('href')); if (url) { try { await openExternal?.(url); } catch { toast?.('暂时无法打开链接，可以复制地址后打开。'); } } else { toast?.('这个地址无法直接打开，可以复制地址后处理。'); } }
  });
}

function artifactCardMeta(rawPath) {
  const clean = String(rawPath ?? '').replace(/\\/g, '/');
  const name = clean.split('/').filter(Boolean).pop() || clean;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  if (ext === '.md' || ext === '.markdown') return { name, badge: 'MD', tone: 'md', hint: '点击在右侧渲染阅读' };
  if (ext === '.html' || ext === '.htm' || ext === '.svg') return { name, badge: ext.slice(1).toUpperCase(), tone: 'web', hint: '点击在右侧实时预览' };
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp'].includes(ext)) return { name, badge: ext.slice(1).toUpperCase().slice(0, 4), tone: 'img', hint: '点击在右侧预览图片' };
  const label = ext ? ext.slice(1).toUpperCase().slice(0, 4) : 'FILE';
  return { name, badge: label, tone: 'code', hint: '点击在右侧查看代码' };
}

function buildArtifactCards(contentEl, openLocalFile) {
  if (!contentEl) return null;
  const seen = new Set();
  const files = [];
  for (const btn of contentEl.querySelectorAll('button.local-file-link[data-local-path]')) {
    const rawPath = btn.dataset.localPath;
    if (!rawPath) continue;
    const key = rawPath.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const line = btn.dataset.localLine ? Number(btn.dataset.localLine) : null;
    files.push({ path: rawPath, line, ...artifactCardMeta(rawPath) });
    if (files.length >= 4) break;
  }
  if (!files.length) return null;
  const wrap = node('div', 'chat-artifact-cards');
  for (const file of files) {
    const card = node('button', 'chat-artifact-card');
    card.type = 'button';
    card.dataset.artifactPath = file.path;
    card.title = file.path;
    const iconBox = node('span', `chat-artifact-badge tone-${file.tone} mono`, file.badge);
    const info = node('span', 'chat-artifact-info');
    info.append(
      node('span', 'chat-artifact-name truncate', file.name),
      node('span', 'chat-artifact-hint', file.hint)
    );
    card.append(iconBox, info);
    card.addEventListener('click', () => {
      if (openLocalFile) void openLocalFile({ path: file.path, line: file.line });
    });
    wrap.append(card);
  }
  return wrap;
}

// 轮末聚合卡：呈现「已编辑 N 个文件 +a -d [审阅]」并与右侧改动审阅/文件预览无缝联动。
function summaryCard(summary, ctx = {}) {
  const card = node('article', 'message activity execution-message turn-summary');
  card.dataset.key = 'turn-summary';
  const body = node('div', 'message-body turn-summary-card');
  const head = node('div', 'turn-summary-head');
  const meta = node('div', 'turn-summary-meta');
  const hasFiles = Boolean(summary.files?.length);
  const collapseFiles = summary.files?.length > 3;
  if (collapseFiles) body.classList.add('turn-summary-many-files');
  const totals = hasFiles
    ? summary.files.reduce((sum, file) => { const { add, del } = diffCounts(file.diff); return { add: sum.add + add, del: sum.del + del }; }, { add: 0, del: 0 })
    : { add: 0, del: 0 };

  const titleWrap = node('div', 'turn-summary-title-group');
  titleWrap.append(node('strong', 'turn-summary-title', hasFiles ? `已编辑 ${summary.files.length} 个文件` : '本轮结果'));
  const subRow = node('div', 'turn-summary-sub');
  if (hasFiles && (totals.add || totals.del)) {
    subRow.append(renderCountsBadge(totals.add, totals.del));
  }
  if (summary.commands) {
    const cmdText = `执行 ${summary.commands} 条命令${summary.failedCommands ? `（${summary.failedCommands} 条失败）` : ''}`;
    subRow.append(node('span', 'turn-summary-fact', cmdText));
  }
  if (subRow.childElementCount) titleWrap.append(subRow);
  meta.append(titleWrap);

  const actions = node('div', 'turn-summary-actions');
  const toggle = collapseFiles && !ctx.showActivity
    ? node('button', 'button small ghost', '展开列表 ▾')
    : null;
  if (toggle) {
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    actions.append(toggle);
  }
  if (hasFiles && ctx.onOpenDiffReview) {
    const reviewBtn = node('button', 'button small turn-summary-review-btn', '审阅');
    reviewBtn.type = 'button';
    reviewBtn.title = '在右侧改动审阅面板查看全部文件差异';
    reviewBtn.addEventListener('click', () => ctx.onOpenDiffReview());
    actions.append(reviewBtn);
  } else if (summary.hasDiff && ctx.onViewChanges) {
    const view = node('button', 'button small ghost', '定位累计差异');
    view.type = 'button';
    view.addEventListener('click', () => ctx.onViewChanges(summary.turnId));
    actions.append(view);
  }
  if (hasFiles && summary.canRestore !== false && ctx.onRestore) {
    const restore = node('button', 'button small ghost', collapseFiles ? '回滚' : '回滚到任务前…');
    restore.type = 'button';
    restore.title = '打开任务恢复点，选择本轮开始前的快照恢复';
    restore.addEventListener('click', () => ctx.onRestore());
    actions.append(restore);
  }
  head.append(meta);
  if (actions.childElementCount) head.append(actions);
  body.append(head);
  if (summary.interrupted && !collapseFiles) body.append(node('p', 'content-note turn-summary-note', '本轮被停止，以下是已经产生的改动。'));
  // 执行详情已开启时，避免在同屏把相同文件清单再重复画第三遍。
  if (hasFiles && !ctx.showActivity) {
    const listWrap = node('div', 'file-change-list turn-summary-file-rows');
    if (toggle) {
      listWrap.hidden = true;
      toggle.addEventListener('click', () => {
        listWrap.hidden = !listWrap.hidden;
        toggle.setAttribute('aria-expanded', String(!listWrap.hidden));
        toggle.textContent = listWrap.hidden ? '展开列表 ▾' : '收起列表 ▴';
      });
    }
    if (summary.interrupted && collapseFiles) listWrap.append(node('p', 'content-note turn-summary-note', '本轮被停止，以下是已经产生的改动。'));
    for (const file of summary.files) {
      const row = node('button', 'turn-summary-file-row');
      row.type = 'button';
      const rel = displayPath(file.path, ctx.basePath) || file.path || '未知文件';
      row.title = file.path || rel;
      row.dataset.summaryFile = rel;
      const pathSpan = node('span', 'turn-summary-file-path mono truncate', rel);
      const rightSpan = node('span', 'turn-summary-file-stat mono');
      const { add, del } = typeof file.diff === 'string' && file.diff.trim() ? diffCounts(file.diff) : { add: 0, del: 0 };
      if (add || del) {
        rightSpan.append(renderCountsBadge(add, del));
      } else {
        const kind = typeof file.kind === 'string' ? file.kind : file.kind?.type;
        const kindName = file.kind?.move_path ? '已移动' : (({ add: '新增', delete: '删除', update: '已修改' })[kind] ?? '已变更');
        rightSpan.append(node('span', 'muted', kindName));
      }
      row.append(pathSpan, rightSpan);
      const fileKind = typeof file.kind === 'string' ? file.kind : file.kind?.type;
      row.addEventListener('click', () => {
        if (fileKind === 'delete' && ctx.onOpenDiffReview) ctx.onOpenDiffReview(rel);
        else if (ctx.openLocalFile) void ctx.openLocalFile({ path: file.path });
        else if (ctx.onOpenDiffReview) ctx.onOpenDiffReview(rel);
      });
      listWrap.append(row);
    }
    body.append(listWrap);
  }
  card.append(body);
  return card;
}

export function createMessageRenderer(container, options = {}) {
  const nodes = new Map();
  let activeKey, summaryNode = null, summarySig = null;
  const standaloneNodes = new Map();
  bindContentActions(container, options);
  return {
    render(items, { key, activeTurn, approvals = [], hasQuestion = false, phase, lastUserId = null, canRegenerate = true, basePath = '', busy = false, channelOnline = true, runningLabel = '', summary = null, showActivity = false } = {}) {
      if (activeKey !== key) { nodes.clear(); standaloneNodes.clear(); summaryNode = null; summarySig = null; container.replaceChildren(); activeKey = key; }
      container.querySelectorAll(':scope > .thread-placeholder,:scope > .running-line').forEach(el => el.remove());
      const ctx = {
        basePath,
        busy,
        channelOnline,
        showActivity,
        onApprove: options.onApprove,
        onViewChanges: options.onViewChanges,
        onOpenDiffReview: options.onOpenDiffReview,
        openLocalFile: options.openLocalFile,
        onRestore: options.onRestore,
      };
      const matchedTokens = new Set();
      const keys = new Set();
      for (const item of items) {
        const itemKey = messageKey(item);
        keys.add(itemKey);
        let entry = nodes.get(itemKey);
        if (!entry) {
          const article = node('article', 'message'); article.dataset.id = item.id; article.dataset.key = itemKey;
          entry = { article }; nodes.set(itemKey, entry); container.append(article);
        }
        const inactive = !activeTurn || (item.turnId && item.turnId !== activeTurn);
        const displayItem = item.status === 'inProgress' && inactive ? { ...item, status: phase === 'ready' ? 'unconfirmed' : 'disconnected' } : item;
        const itemApprovals = approvals.filter(a => messageKey({ id: a.itemId, turnId: a.turnId }) === itemKey);
        for (const approval of itemApprovals) matchedTokens.add(approval.token);
        const signature = JSON.stringify([displayItem, itemApprovals.map(a => a.token), itemKey === lastUserId, canRegenerate, basePath]);
        if (entry.signature === signature) continue;
        const open = new Map([...entry.article.querySelectorAll('details')].map(el => [el.dataset.disclosure, { open: el.open, limit: el.dataset.diffLimit }]));
        const scrolls = new Map([...entry.article.querySelectorAll('pre')].map((el, index) => [el.dataset.scrollKey || `pre-${index}`, [el.scrollTop, el.scrollLeft]]));
        entry.article.replaceChildren(); entry.article.className = `message ${item.role}`;
        if (item.role === 'activity') {
          entry.article.classList.add('execution-message');
          if (item.type === 'dirSwitch') entry.article.classList.add('dir-switch-message');
        }
        const body = node('div', 'message-body');
        if (item.role === 'activity') body.append(renderActivity(displayItem, itemApprovals, ctx));
        else {
          const name = node('div', 'message-name', item.role === 'user' ? '你' : '助手');
          name.hidden = true;
          entry.article.setAttribute('aria-label', name.textContent);
          body.append(name);
          const content = node('div', item.role === 'user' ? 'message-text' : 'message-text markdown-body');
          if (item.role === 'user') content.textContent = item.text;
          else content.innerHTML = renderMarkdown(item.text);
          body.append(content);
          if (item.role === 'assistant') {
            const artifactCards = buildArtifactCards(content, options.openLocalFile);
            if (artifactCards) body.append(artifactCards);
          }
          if (item.role === 'user' && item.images?.length) {
            const gallery = node('div', 'message-images');
            for (const image of item.images) {
              if (!image.url || !/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/.test(image.url)) {
                gallery.append(node('span', 'content-note', '图片预览暂不可用'));
                continue;
              }
              const picture = node('img', 'message-image');
              picture.alt = '';
              picture.loading = 'lazy';
              picture.src = image.url;
              const thumbnail = node('button', 'message-image-thumbnail');
              thumbnail.type = 'button';
              thumbnail.setAttribute('aria-label', `查看图片 ${gallery.childElementCount + 1}`);
              thumbnail.addEventListener('click', () => openImagePreview(image.url));
              thumbnail.append(picture);
              gallery.append(thumbnail);
            }
            body.append(gallery);
          }
          const actions = node('div', 'message-actions'); actions.append(copyButton('复制', item.text));
          if (item.role === 'user' && options.onEditResend) { const edit = node('button', 'text-button edit-resend', '修改并重发'); edit.type = 'button'; edit.dataset.editResend = ''; edit.title = '在本条消息处修改后，作为新消息继续当前会话'; actions.append(edit); }
          if (item.role === 'user' && options.onRegenerate && itemKey === lastUserId) { const again = node('button', 'text-button regenerate', '重新生成'); again.type = 'button'; again.dataset.regenerate = ''; again.disabled = canRegenerate === false; again.title = REGENERATE_TITLES[again.disabled ? 'disabled' : 'enabled']; actions.append(again); }
          if (item.type === 'questionReply' && options.onQuestionFollowup) {
            const followup = node('button', 'text-button', '补充');
            followup.type = 'button';
            followup.addEventListener('click', () => options.onQuestionFollowup(item));
            actions.append(followup);
          } else if (options.saveMemory) { const memory = node('button', 'text-button save-as-memory', '存为记忆'); memory.type = 'button'; memory.dataset.saveMemory = ''; memory.title = '静默存入记忆，可随时撤销或编辑'; actions.append(memory); }
          if (options.onBranch) {
            const branch = node('button', 'text-button', '从此处新建…');
            branch.type = 'button'; branch.dataset.branch = '';
            actions.append(branch);
          }
          entry.article.append(body, actions);
          warnTruncated(body, item);
        }
        if (!body.parentNode) entry.article.append(body);
        for (const el of entry.article.querySelectorAll('details')) {
          const saved = open.get(el.dataset.disclosure);
          if (saved) { el.open = saved.open; if (saved.limit) el.dataset.diffLimit = saved.limit; }
          diffMounts.get(el)?.();
        }
        [...entry.article.querySelectorAll('pre')].forEach((el, index) => { const position = scrolls.get(el.dataset.scrollKey || `pre-${index}`); if (position) { el.scrollTop = position[0]; el.scrollLeft = position[1]; } });
        entry.signature = signature;
      }
      for (const [id, entry] of nodes) if (!keys.has(id)) { entry.article.remove(); nodes.delete(id); }
      // Preserve the engine's item order, including synthetic plan/diff snapshots.
      let previous = null;
      for (const item of items) { const article = nodes.get(messageKey(item)).article; if (article.previousElementSibling !== previous) container.insertBefore(article, previous ? previous.nextSibling : container.firstChild); previous = article; }
      if (!items.length && !approvals.length) container.append(node('p', 'thread-placeholder', '还没有消息。在下方输入第一条任务，开始工作。'));
      // 兜底独立审批卡按 token 复用 DOM，避免刷新丢焦点。
      const activeStandalone = new Set();
      for (const approval of approvals) {
        if (matchedTokens.has(approval.token)) continue;
        activeStandalone.add(approval.token);
        const sig = JSON.stringify([approval, basePath]);
        let entry = standaloneNodes.get(approval.token);
        if (!entry || entry.sig !== sig) {
          const standalone = node('article', 'message activity execution-message approval-standalone');
          standalone.dataset.key = `approval/${approval.token}`;
          const body = node('div', 'message-body');
          body.append(approvalCard(approval, approval.changes, ctx));
          standalone.append(body);
          if (entry) entry.el.replaceWith(standalone); else container.append(standalone);
          entry = { el: standalone, sig };
          standaloneNodes.set(approval.token, entry);
        }
        container.append(entry.el);
      }
      for (const [token, entry] of standaloneNodes) if (!activeStandalone.has(token)) { entry.el.remove(); standaloneNodes.delete(token); }

      if (activeTurn) {
        if (summaryNode) { summaryNode.remove(); summaryNode = null; summarySig = null; }
        if (hasQuestion && !approvals.length && !runningLabel) return;
        const running = node('p', 'running-line running-line-delayed');
        const indicator = node('span', approvals.length ? 'waiting-dot' : 'running-arc-spinner');
        indicator.setAttribute('aria-hidden', 'true');
        const textSpan = node('span', approvals.length ? '' : 'running-shimmer-text', approvals.length ? '等待你的审批…' : (runningLabel || '正在思考…'));
        running.append(indicator, textSpan);
        running.setAttribute('role', 'status');
        container.append(running);
      } else if (summary && (summary.files?.length || summary.commands)) {
        const nextSig = JSON.stringify([summary, basePath, showActivity]);
        if (!summaryNode || summarySig !== nextSig) {
          const prevOpen = summaryNode ? new Map([...summaryNode.querySelectorAll('details')].map(el => [el.dataset.disclosure, { open: el.open, limit: el.dataset.diffLimit }])) : new Map();
          const card = summaryCard(summary, ctx);
          for (const el of card.querySelectorAll('details')) {
            const saved = prevOpen.get(el.dataset.disclosure);
            if (saved) { el.open = saved.open; if (saved.limit) el.dataset.diffLimit = saved.limit; }
            diffMounts.get(el)?.();
          }
          if (summaryNode) summaryNode.replaceWith(card); else container.append(card);
          summaryNode = card; summarySig = nextSig;
        } else {
          container.append(summaryNode);
        }
      } else if (summaryNode) {
        summaryNode.remove(); summaryNode = null; summarySig = null;
      }
    },
    // S4-24（第四轮）：busy/control/phase 等门在两次消息渲染之间
    // 变化时（典型：action() 只调 renderControls、不重绘消息），
    // 动作按钮的 disabled 必须当场跟上，而不是停在上一次渲染的
    // 状态——忙碌期仍可点、门解除后反而禁用都是这条缝。只同步已
    // 渲染按钮的 disabled/title，不碰正文节点：滚动、折叠与草稿
    // 状态原样保留；哪条消息带按钮仍由 render 的 lastUserId 决定，
    // 这里对非最后一条用户消息的残留按钮一律置禁用。
    updateActionStates({ canRegenerate = true, lastUserId = null } = {}) {
      for (const [id, entry] of nodes) {
        const button = entry.article.querySelector('[data-regenerate]');
        if (!button) continue;
        button.disabled = canRegenerate === false || id !== lastUserId;
        button.title = REGENERATE_TITLES[button.disabled ? 'disabled' : 'enabled'];
      }
    },
  };
}
