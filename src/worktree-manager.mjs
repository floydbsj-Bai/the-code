import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireDiskBudget } from './resource-guard.mjs';
import { assertNoLinks, validWorktreeMetadata } from './profile-store.mjs';
import { WorkspaceGit, runWorkspaceGit, updateReviewedHead } from './workspace-git.mjs';
import { checked, integrate, previewIntegration, requireFreeAdditions, restoreShortcut } from './worktree-integration.mjs';

export const WORKTREE_METHODS = new Set([
  'worktreeList', 'worktreeCreate', 'worktreePreviewMerge', 'worktreeMerge', 'worktreeRemove',
  'worktreePrepareMerge', 'setWriteConcurrency',
]);

const fail = (code, message) => Object.assign(new Error(message), { code });
const same = (a, b) => path.relative(a, b) === '';

async function branch(repo) {
  return checked(repo, ['symbolic-ref', '--quiet', 'HEAD'], '请先切换到要合并回的主仓分支。');
}

async function dirty(repo) {
  const result = await runWorkspaceGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (result.code !== 0 && !result.truncated) throw fail('WORKTREE_GIT', '无法核验 Git 工作区是否干净。');
  return result.truncated || result.output.length > 0;
}

async function requireClean(repo, label) {
  if (await dirty(repo)) {
    throw fail('WORKTREE_DIRTY', `${label}有未提交的改动或新文件。请先核对并提交要保留的改动，再重新预览。`);
  }
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock']) {
    const exists = await fs.lstat(path.join(repo.admin, marker)).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (exists) throw fail('WORKTREE_DIRTY', `请先完成${label}正在进行的 Git 操作。`);
  }
}

async function requireLocalMergePolicy(main) {
  const policy = await runWorkspaceGit(main, ['config', '--bool', '--get-regexp', '^(merge\\.verifysignatures|commit\\.gpgsign)$']);
  if (policy.truncated || ![0, 1].includes(policy.code)) throw fail('WORKTREE_GIT', '无法核对项目的签名要求。');
  if (policy.output.toString('utf8').split(/\r?\n/).some(line => line.endsWith(' true'))) {
    throw fail('WORKTREE_SIGNATURE', '项目要求签名或验签，请使用已配置签名的 Git 工具完成合并。');
  }
}

async function requireDestination(main, head, targetBranch) {
  // Re-read branch, commit and worktree state together after all source checks.
  // An external checkout can change the destination without changing its hash.
  const status = await checked(main, ['status', '--porcelain=v2', '--branch', '-z', '--no-ahead-behind',
    '--untracked-files=all', '--ignore-submodules=none'], '无法核对主项目的最终状态。');
  const rows = status.split('\0').filter(Boolean);
  if (!rows.includes(`# branch.oid ${head}`) || !rows.includes(`# branch.head ${targetBranch}`)) {
    throw fail('WORKTREE_CHANGED', '合并目标已改变，请重新预览并确认。');
  }
  if (rows.some(row => !row.startsWith('# '))) throw fail('WORKTREE_DIRTY', '主项目出现了新改动，请核对后再合并。');
}

export class WorktreeManager {
  constructor({ runtimeRoot, diskBudget, isActive, listProjects }) {
    this.base = path.join(runtimeRoot, 'chat-workspaces');
    this.diskBudget = diskBudget;
    this.isActive = isActive;
    this.listProjects = listProjects;
  }

  async create(origin, register) {
    const repo = await new WorkspaceGit(origin).repository();
    if (!repo) throw fail('WORKTREE_GIT', '此目录无法创建 Git 工作区，请另选目录。');
    const main = repo.main ? await new WorkspaceGit(repo.main).repository() : repo;
    const targetBranch = await branch(main);
    const commit = await checked(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], '此目录无法创建 Git 工作区，请先创建初始提交。');
    return this.addCheckout(main, targetBranch, commit, path.basename(origin).slice(0, 50), register);
  }

  async addCheckout(main, targetBranch, commit, label, register, trial) {
    await requireDiskBudget(path.dirname(this.base), this.diskBudget);
    await assertNoLinks(this.base);
    await fs.mkdir(this.base, { recursive: true });
    const id = randomUUID();
    const destination = path.join(this.base, id);
    const worktree = { main: main.root, branch: `thecode/${id}`, targetBranch, ...(trial && { trial }) };
    await checked(main, ['worktree', 'add', '-b', worktree.branch, destination, commit], '创建 Git 工作区失败，请检查磁盘与仓库状态。');
    try {
      const name = `${label} · ${id.slice(0, 8)}`;
      return await register({ name, path: destination, worktree });
    } catch (error) {
      await runWorkspaceGit(main, ['worktree', 'remove', '--', destination]).catch(() => {});
      throw error;
    }
  }

  async repositories(project) {
    const { worktree, path: destination } = project ?? {};
    if (!validWorktreeMetadata(worktree) || typeof destination !== 'string' || !same(path.join(this.base, worktree.branch.slice(8)), destination)) {
      throw fail('WORKTREE_UNKNOWN', '所选项目不是受管 Git 工作树。');
    }
    const linked = await new WorkspaceGit(destination).repository();
    if (!linked?.main || !same(linked.main, worktree.main) || await branch(linked) !== `refs/heads/${worktree.branch}`) {
      throw fail('GIT_BOUNDARY', '受管工作树的主仓或分支已改变。');
    }
    const main = await new WorkspaceGit(linked.main).repository();
    if (!main || main.main) throw fail('GIT_BOUNDARY', '无法核验工作树的主仓库。');
    return { main, linked, worktree };
  }

  async mergeInputs(projects, checkingSources = false) {
    const sources = [];
    let main, targetBranch;
    for (const project of projects) {
      const next = await this.repositories(project);
      const { linked, worktree } = next;
      if (worktree.trial && (checkingSources || projects.length !== 1)) {
        throw fail('WORKTREE_INPUT', '验证副本请单独审阅，不能与其他任务再次组合。');
      }
      if (!main) {
        main = next.main;
        targetBranch = worktree.targetBranch;
        if (main.drivers.size) throw fail('WORKTREE_GIT', '主项目配置了自定义合并驱动，无法安全执行自动合并。');
      }
      if (!same(main.root, next.main.root) || worktree.targetBranch !== targetBranch) {
        throw fail('WORKTREE_TARGET', '只能一起合并属于同一主项目和目标分支的独立工作区。');
      }
      const label = project.name ? `「${project.name}」` : '独立工作区';
      if (this.isActive(linked.root, { writersOnly: true })) throw fail('WORKTREE_ACTIVE', `${label}还在写入，请等任务结束后再合并。`);
      await requireClean(linked, label);
      const tip = await checked(linked, ['rev-parse', 'HEAD'], '无法读取工作树提交。');
      sources.push({ projectId: project.id, branch: worktree.branch, tip });
    }
    if (this.isActive(main.root, { writersOnly: true })) throw fail('WORKTREE_ACTIVE', '主项目还在写入，请等任务结束后再合并。');
    if (await branch(main) !== targetBranch) {
      throw fail('WORKTREE_TARGET', `请先在主项目切换到 ${targetBranch.slice(11)} 分支。`);
    }
    await requireClean(main, '主项目');
    const head = await checked(main, ['rev-parse', 'HEAD'], '无法读取主分支提交。');
    const trial = projects[0].worktree.trial;
    if (trial && head !== sources[0].tip) {
      const available = new Map(this.listProjects().map(project => [project.id, project]));
      const originals = trial.sources.map(item => available.get(item.projectId));
      const stale = () => fail('WORKTREE_CHANGED', '原任务或主项目已改变，请保留此副本并重新验证最新的组合。');
      if (head !== trial.head || originals.some(project => !project)) throw stale();
      const current = await this.mergeInputs(originals, true);
      if (!same(main.root, current.main.root) || current.head !== head
        || current.sources.some((source, i) => source.tip !== trial.sources[i].tip)) throw stale();
      const contains = await runWorkspaceGit(main, ['merge-base', '--is-ancestor', trial.commit, sources[0].tip]);
      if (contains.code !== 0) throw stale();
    }
    return { main, head, sources, targetBranch: targetBranch.slice(11) };
  }

  async previewMerge(projects, file) {
    const inputs = await this.mergeInputs(projects);
    await requireDiskBudget(this.base, this.diskBudget);
    return previewIntegration(this.base, inputs, { file });
  }

  async reviewedResult(projects, expected, { preparing = false } = {}) {
    const inputs = await this.mergeInputs(projects);
    const { main, head, sources } = inputs;
    const tips = sources.map(source => source.tip);
    const confirmed = expected.tips ?? [expected.tip];
    const changed = () => fail('WORKTREE_CHANGED', '主项目或任务的版本已改变，请重新预览并确认。');
    const conflict = () => fail('WORKTREE_CONFLICT', '合并存在冲突。请先在独立工作区解决，主项目保持原状。');
    const match = (a, b) => Array.isArray(a) && a.length === b.length && b.every((tip, i) => tip === a[i]);
    if ((expected.head !== undefined && expected.head !== head)
      || ((expected.tips !== undefined || expected.tip !== undefined) && !match(confirmed, tips))) throw changed();

    // Preflight *all* requested tasks before writing even the first one to the
    // destination. The same checks run on direct IPC and on the review pane.
    await requireDiskBudget(this.base, this.diskBudget);
    const side = expected.resolution;
    const keep = expected.keepShortcutFor;
    if ((side !== undefined && (!preparing || !['left', 'right'].includes(side))) ||
        (keep !== undefined && (!preparing || side || typeof keep !== 'string'))) {
      throw fail('WORKTREE_INPUT', '冲突方案只能用于创建验证副本。');
    }
    const review = await previewIntegration(this.base, inputs, { includeDiff: Boolean(side) || keep !== undefined });
    if (keep !== undefined && !review.shortcuts?.some(binding => binding.projectId === keep)) throw changed();
    const choice = side && review.choices.find(item => item.side === side);
    if (review.conflict && !choice) throw conflict();
    if (side && !choice) throw changed();
    const tree = choice?.tree ?? review.tree;
    if (expected.head !== head || !match(confirmed, tips)
      || ((side || sources.length > 1 || expected.tree !== undefined) && expected.tree !== tree)) throw changed();
    if (!review.commitCount) return { ...inputs, result: null };

    await requireLocalMergePolicy(main);
    await requireDiskBudget(main.root, this.diskBudget);
    let result = await integrate(inputs, {}, side);
    if (result.conflict) throw conflict();
    if (result.tree !== tree) throw changed();
    let bindings;
    if (keep !== undefined) {
      const restore = review.shortcuts.find(binding => binding.projectId !== keep);
      result = await restoreShortcut(this.base, main, head, result, restore);
      bindings = review.shortcuts.map(({ projectId, key, previous }) => ({ projectId, key: projectId === keep ? key : previous }));
    }
    const latest = await this.mergeInputs(projects);
    if (latest.head !== head || latest.targetBranch !== inputs.targetBranch
      || !match(tips, latest.sources.map(source => source.tip))) throw changed();
    return { ...inputs, result, bindings };
  }

  // Materialize only on explicit request. This is a normal managed worktree:
  // the caller can run project-specific checks there under existing permissions.
  // Creation alone never asserts those checks passed or runs arbitrary scripts.
  async prepareMerge(projects, expected, register) {
    if (projects.some(project => project?.worktree?.trial)) throw fail('WORKTREE_INPUT', '请从原任务创建验证副本。');
    const { main, head, targetBranch, result, sources, bindings } = await this.reviewedResult(projects, expected, { preparing: true });
    if (!result) throw fail('WORKTREE_EMPTY', '没有需要验证的提交。');
    return this.addCheckout(main, `refs/heads/${targetBranch}`, result.commit, '合并验证', register, {
      head, commit: result.commit, sources: sources.map(({ projectId, tip }) => ({ projectId, tip })),
      ...(bindings && { bindings }),
      ...(expected.resolution && { resolution: expected.resolution }),
    });
  }

  async merge(projects, expected) {
    const { main, head, targetBranch, result } = await this.reviewedResult(projects, expected);
    if (!result) return { targetBranch, head, changed: false };
    const fastForward = await runWorkspaceGit(main, ['merge-base', '--is-ancestor', head, result.commit]);
    if (fastForward.code !== 0) throw fail('WORKTREE_CHANGED', '主分支无法安全快进，请重新审阅。');
    await updateReviewedHead(main, head, result.commit, async () => {
      await requireDestination(main, head, targetBranch);
      await requireFreeAdditions(main, head, result.tree);
      await checked(main, ['read-tree', '-m', '-u', head, result.commit],
        '无法安全更新主项目，已停止更新分支。请检查工作目录和暂存区。');
      const staged = await runWorkspaceGit(main, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', result.tree, '--']);
      if (staged.code !== 0) throw fail('WORKTREE_VERIFY', '暂存区与已审阅的版本不符，已停止更新分支。请核对本地改动。');
      const disk = await runWorkspaceGit(main, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--']);
      if (disk.code !== 0) throw fail('WORKTREE_VERIFY', '写入后发现本地文件还有变化，未更新分支。请核对工作区和暂存区。');
    });
    const actual = await checked(main, ['rev-parse', 'HEAD'], '已执行合并，但无法核对最终提交。');
    if (actual !== result.commit || await branch(main) !== `refs/heads/${targetBranch}`) {
      throw fail('WORKTREE_VERIFY', '合并后目标分支又有变化，请保留工作区并核对最终结果。');
    }
    return { targetBranch, head: actual, previousHead: head, tree: result.tree, changed: true };
  }

  async remove(project, force = false, releaseDirectory = async () => {}) {
    if (typeof force !== 'boolean') throw fail('WORKTREE_INPUT', '强制移除参数必须是布尔值。');
    const { main, linked, worktree } = await this.repositories(project);
    if (this.isActive(linked.root)) throw fail('WORKTREE_ACTIVE', '工作树有运行中的会话，请等任务结束后再移除。');
    if (!force) {
      if (await dirty(linked)) throw fail('WORKTREE_DIRTY', '工作树有未提交改动，请先提交或清理后再移除。');
      // "Clean" Git status omits local ignored files, which worktree remove
      // could otherwise delete along with a fully merged checkout.
      const ignored = await runWorkspaceGit(linked, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']);
      if (ignored.code !== 0 || ignored.truncated || ignored.output.length) {
        throw fail('WORKTREE_DIRTY', '工作区还有 Git 忽略的本地文件，或无法确认这些文件是否存在。请先核对，目录已保留。');
      }
      const count = await checked(main, ['rev-list', '--count', `${worktree.targetBranch}..refs/heads/${worktree.branch}`], '无法核验工作树是否已合并。');
      if (count !== '0') throw fail('WORKTREE_UNMERGED', '工作树有未合并提交，请先合并回主分支。');
    }
    await releaseDirectory();
    if (this.isActive(linked.root)) throw fail('WORKTREE_ACTIVE', '工作树有运行中的会话，请等任务结束后再移除。');
    await checked(main, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', linked.root], 'Git 拒绝移除工作树，请检查目录是否被占用、锁定或仍有未提交文件。');
  }
}
