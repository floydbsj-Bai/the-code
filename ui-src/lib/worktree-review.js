// The host still checks canonical paths, ownership and commit IDs on every
// operation. UI grouping only decides which choices to put in front of a user.
function pathKey(value) {
  const path = String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(?:[A-Za-z]:|\/\/)/.test(path) ? path.toLowerCase() : path;
}

export function reviewScope(root, projects = [], threads = []) {
  const active = projects.find(p => p.pathValid !== false && pathKey(p.path) === pathKey(root));
  const current = active?.worktree ? active : null;
  const main = current?.worktree.main ?? root;
  const target = current?.worktree.targetBranch;
  const options = projects.filter(p => p.worktree && p.pathValid !== false && pathKey(p.worktree.main) === pathKey(main)
    && (!target || target === p.worktree.targetBranch));
  const names = new Map();
  for (const p of options) {
    const titles = threads.filter(t => t.projectId === p.id && t.title?.trim() && !t.archived);
    const generated = / · [0-9a-f]{8}$/.test(p.name);
    const name = generated && !p.worktree.trial && titles.length === 1 ? titles[0].title : p.name;
    names.set(p.id, name);
  }
  const labels = [...names.values()];
  const label = id => {
    const name = names.get(id);
    if (!name) return '原任务已不可用';
    return labels.indexOf(name) === labels.lastIndexOf(name) ? name : name + ' · ' + id.slice(-6);
  };
  return { options, current, main, label, destination: projects.find(p => pathKey(p.path) === pathKey(main))?.name || main };
}

export function canJoin(selected, option) {
  if (!selected.length) return true;
  return !option.worktree.trial && selected.length < 64 && !selected[0].worktree.trial &&
    option.worktree.targetBranch === selected[0].worktree.targetBranch;
}

export function reviewRequest(review, choice) {
  const { tasks, head, tips, tree } = review;
  return {
    projectIds: tasks.map(task => task.projectId), head, tips,
    tree: choice?.tree ?? tree,
    ...(choice?.side && { resolution: choice.side }),
    ...(choice?.projectId && { keepShortcutFor: choice.projectId }),
  };
}

export function sameReview(a, b) {
  if (!a || !b || a.targetBranch !== b.targetBranch || a.conflict !== b.conflict) return false;
  return JSON.stringify(reviewRequest(a)) === JSON.stringify(reviewRequest(b)) &&
    JSON.stringify(a.choices) === JSON.stringify(b.choices) &&
    JSON.stringify(a.shortcuts) === JSON.stringify(b.shortcuts);
}

export function reviewTasks(review, scope) {
  const ids = review.tasks.map(item => item.projectId);
  const copy = ids.length === 1 && scope.options.find(p => p.id === ids[0] && p.worktree.trial);
  const trial = copy && copy.worktree.trial.commit === review.tip ? copy.worktree.trial : null;
  const bindings = trial?.bindings ?? null;
  const rows = (copy ? copy.worktree.trial.sources : review.tasks).map(item => ({
    id: item.projectId, title: scope.label(item.projectId), files: item.files,
    key: bindings?.find(binding => binding.projectId === item.projectId)?.key,
  }));
  const preference = trial?.resolution === 'right' ? rows.at(-1).title
    : trial?.resolution === 'left' ? (rows.length > 1 ? '主项目和先选任务' : '主项目') : '';
  return { copy, rows, bindings, preference };
}

export function conflictSides(review, label) {
  const index = review.tasks.findIndex(item => item.projectId === review.conflictProjectId);
  const before = review.tasks.slice(0, index).filter(item => item.files.includes(review.selectedFile));
  const left = before.length === 0 ? '主项目' : before.length === 1 ? label(before[0].projectId) : '前面已组合的改动';
  return { left, right: label(review.conflictProjectId) };
}

// Keep opaque code folded. Only show a short, literal action when both
// documents consist of one plain-language value, without code or markup.
export function conflictActions(review) {
  if (!review.choices?.length || !/\.txt$/i.test(review.selectedFile) || review.truncated) return null;
  const pair = /\n@@ -1 \+1 @@\r?\n-([^\r\n]+)\r?\n\+([^\r\n]+)\r?\n?$/.exec(review.conflictDiff);
  if (!pair || !pair.slice(1).every(text => /^(打开|显示|隐藏|切换到|跳转到|启动)[\p{Script=Han}A-Za-z0-9 ]{1,25}$/u.test(text))) return null;
  return { left: pair[1], right: pair[2] };
}

export function taskCount(n) {
  return (['零', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十'][n] ?? String(n)) + '项改动';
}
