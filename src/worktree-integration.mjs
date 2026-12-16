import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeWorkspacePath, WORKSPACE_LIMITS } from './workspace-files.mjs';
import { runWorkspaceGit } from './workspace-git.mjs';
import { shortcutPair } from './worktree-shortcuts.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none'];
const previewBytes = 256 * 1024;

export async function checked(repo, args, message, options) {
  const result = await runWorkspaceGit(repo, args, options);
  if (result.code !== 0 || result.truncated) throw fail('WORKTREE_GIT', message);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(result.output).replace(/\r?\n$/, ''); }
  catch { throw fail('GIT_ENCODING', 'Git 输出的编码无法识别。'); }
}

function checkedPaths(names) {
  if (names.length > WORKSPACE_LIMITS.maxEntries) throw fail('WORKTREE_SIZE', '本次改动文件过多，请分批审阅。');
  return names.map(name => {
    if (normalizeWorkspacePath(name) !== name) throw fail('WORKTREE_INPUT', '文件名无法在工作区中准确显示。');
    return name;
  });
}

async function paths(main, revisions, options) {
  const names = await checked(main, ['diff', ...diffFlags, '--name-only', '-z', ...revisions, '--'], '无法列出本次改动。', options);
  return checkedPaths(names.split('\0').filter(Boolean));
}

// A two-tree checkout protects tracked edits but may overwrite ignored files.
// Check additions against the actual directory, including ignored occupants
// and non-directory ancestors. Never follow links or open their contents.
export async function requireFreeAdditions(main, head, tree) {
  const added = await paths(main, ['--diff-filter=A', head, tree]);
  for (const name of added) {
    const segments = name.split('/');
    let entry = main.root;
    for (const [i, part] of segments.entries()) {
      entry = path.join(entry, part);
      let stat;
      try { stat = await fs.lstat(entry); }
      catch (error) {
        if (error.code === 'ENOENT') break;
        throw fail('WORKTREE_DIRTY', '无法确认主项目中的新文件位置，请先核对本地文件。');
      }
      if (stat.isSymbolicLink() || !stat.isDirectory() || i === segments.length - 1) {
        throw fail('WORKTREE_DIRTY', `主项目里已有文件或目录占用「${name}」的位置，已停止合并并保留原内容。`);
      }
    }
  }
}

// Never read from a live working directory for this diff: it must describe
// the exact combined tree, including Git's automatic conflict-free merges.
async function reviewDiff(main, head, tree, options, file) {
  const result = await runWorkspaceGit(main, [
    '--literal-pathspecs', 'diff', ...diffFlags, '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short',
    head, tree, '--', ...(file ? [file] : []),
  ], { ...options, config: [...options.config, ['core.quotePath', 'false']], limit: previewBytes });
  if (result.code !== 0 && !result.truncated) throw fail('WORKTREE_GIT', '无法读取合并差异。');
  try {
    const diff = new TextDecoder('utf-8', { fatal: true }).decode(result.output, { stream: result.truncated });
    return { diff, truncated: result.truncated };
  } catch {
    return { diff: null, truncated: false, unavailable: '部分改动不是 UTF-8 文本，请在工作区中检查。' };
  }
}

async function mergePair(main, left, right, options, side) {
  const strategy = side === 'left' ? ['-Xours'] : side === 'right' ? ['-Xtheirs'] : [];
  const result = await runWorkspaceGit(main, ['merge-tree', '--write-tree', '-z', ...strategy, left, right], options);
  if (result.truncated || ![0, 1].includes(result.code)) throw fail('WORKTREE_GIT', '无法完成冲突预检，请检查 Git 版本与仓库历史。');
  const [tree, ...fields] = new TextDecoder('utf-8', { fatal: true }).decode(result.output).split('\0');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw fail('WORKTREE_GIT', '无法确认合并结果。');
  // A NUL separates the list of paths from the optional diagnostic records.
  const end = fields.indexOf('');
  const stages = (end < 0 ? fields : fields.slice(0, end)).map(entry => {
    const match = /^(\d+) [0-9a-f]+ ([123])\t([\s\S]+)$/.exec(entry);
    if (!match) throw fail('WORKTREE_GIT', '无法确认冲突文件，请在独立工作区核对。');
    return { mode: match[1], stage: match[2], file: match[3] };
  });
  const conflictFiles = checkedPaths([...new Set(stages.map(entry => entry.file))]);
  // A side preference is meaningful only for one ordinary file present on
  // both sides. Never turn deletion, mode or symlink changes into a radio.
  const canCompare = conflictFiles.length === 1 &&
    ['123', '23'].includes(stages.map(entry => entry.stage).join('')) &&
    stages.every(({ mode }) => mode === stages[0].mode && ['100644', '100755'].includes(mode));
  return { tree, conflict: result.code === 1, conflictFiles, canCompare };
}

// Only the last pair can get a preference, and only on a separate trial.
// Older Git versions may not support -X in merge-tree. Keep manual review
// available in that case. A candidate can never be the conflict-marker tree.
async function compareChoices(main, result, options, details) {
  if (!result.canCompare || details.truncated || !/^@@ -/m.test(details.conflictDiff ?? '')
      || details.conflictDiff.includes('\0')) return [];
  try {
    const choices = [];
    for (const side of ['left', 'right']) {
      const candidate = await mergePair(main, result.left, result.right, options, side);
      if (candidate.conflict || candidate.tree === result.tree) return [];
      choices.push({ side, tree: candidate.tree });
    }
    const changed = await paths(main, choices.map(choice => choice.tree), options);
    return changed.length === 1 && changed[0] === result.conflictFiles[0] ? choices : [];
  } catch (error) {
    if (error.code === 'WORKTREE_GIT') return [];
    throw error;
  }
}

export async function integrate({ main, head, sources }, options = {}, trialSide) {
  let commit = head, tree;
  for (const [index, source] of sources.entries()) {
    const { tip, projectId, branch } = source;
    const result = await mergePair(main, commit, tip, options, index === sources.length - 1 ? trialSide : undefined);
    tree = result.tree;
    if (result.conflict) return { ...result, conflictProjectId: projectId, left: commit, right: tip };
    // The final preview needs only the resulting tree. Intermediate merge
    // commits retain ancestry when another task depends on an earlier one.
    if (options.objects && index === sources.length - 1) break;
    const ahead = await runWorkspaceGit(main, ['merge-base', '--is-ancestor', commit, tip], options);
    if (![0, 1].includes(ahead.code)) throw fail('WORKTREE_GIT', '无法核验分支关系。');
    if (ahead.code === 0) {
      commit = tip;
      continue;
    }
    const included = await runWorkspaceGit(main, ['merge-base', '--is-ancestor', tip, commit], options);
    if (included.code === 0) continue;
    if (included.code !== 1) throw fail('WORKTREE_GIT', '无法核验已合并提交。');
    commit = await checked(main, [
      'commit-tree', '--no-gpg-sign', tree, '-p', commit, '-p', tip, '-m', `Merge ${branch}`,
    ], '无法创建合并提交，请检查主项目的 Git 提交身份配置。', options);
  }
  return { commit, tree, conflict: false, conflictFiles: [] };
}

async function withScratchDirectory(base, operation) {
  const objects = await fs.mkdtemp(path.join(base, 'merge-preview-'));
  try {
    return await operation(objects);
  } finally {
    const actual = await fs.realpath(objects);
    if (!path.relative(actual, objects) && !path.relative(path.dirname(actual), base)) {
      await fs.rm(actual, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// Preview objects (including conflict markers) never enter the project's
// object store. The temporary identity only applies to these throwaway commits.
export async function previewIntegration(base, inputs, { file, includeDiff = true } = {}) {
  const { main, head, sources, targetBranch } = inputs;
  return withScratchDirectory(base, async objects => {
    await fs.mkdir(path.join(objects, 'info'));
    await fs.writeFile(path.join(objects, 'info', 'alternates'), path.join(main.admin, 'objects').split(path.sep).join('/') + '\n');
    const options = { objects, config: [['user.name', 'Preview'], ['user.email', 'preview@example.invalid']] };
    const tasks = [], seen = new Set(), overlap = new Set();
    const tips = sources.map(source => source.tip);
    const commitCount = Number(await checked(main, ['rev-list', '--count', ...tips, '--not', head], '无法统计待合并提交。'));
    let total = 0;
    for (const { projectId, tip } of sources) {
      const files = await paths(main, [`${head}...${tip}`], options);
      total += files.length;
      if (total > WORKSPACE_LIMITS.maxEntries) throw fail('WORKTREE_SIZE', '本次改动文件过多，请分批审阅。');
      for (const file of files) {
        if (seen.has(file)) overlap.add(file);
        seen.add(file);
      }
      tasks.push({ projectId, tip, files });
    }
    const result = await integrate(inputs, options);
    const files = result.conflict ? [...seen] : await paths(main, [head, result.tree], options);
    const selected = file ?? (result.conflict ? result.conflictFiles[0] : undefined);
    if (selected !== undefined && !(result.conflict ? result.conflictFiles : files).includes(selected)) {
      throw fail('WORKTREE_INPUT', '所选文件不在本次审阅范围内，请刷新改动。');
    }
    const details = { diff: null, truncated: false };
    if (includeDiff && !result.conflict) {
      Object.assign(details, await reviewDiff(main, head, result.tree, options, selected));
    } else if (includeDiff && selected) {
      // Compare the two actual versions, never the synthetic conflict markers.
      const { diff, ...info } = await reviewDiff(main, result.left, result.right, options, selected);
      Object.assign(details, info, { conflictDiff: diff });
    }
    const choices = result.conflict && result.conflictProjectId === sources.at(-1).projectId
      ? await compareChoices(main, result, options, details) : [];
    const shortcuts = !result.conflict && includeDiff && sources.length === 2
      ? await shortcutPair({ tasks, ...(selected ? await reviewDiff(main, head, result.tree, options) : details) }, async oid => {
        const blob = await runWorkspaceGit(main, ['cat-file', 'blob', oid], { ...options, limit: 16 * 1024 });
        if (blob.truncated || blob.code !== 0) return null;
        try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob.output); }
        catch { return null; }
      }) : null;
    return {
      targetBranch, head, tips, ...(tips.length === 1 ? { tip: tips[0] } : {}),
      commitCount, tasks, overlap: [...overlap], fileCount: files.length, files,
      conflict: result.conflict, conflictFiles: result.conflictFiles, conflictProjectId: result.conflictProjectId ?? null,
      // A conflicting tree may contain conflict markers. Never offer it for application.
      tree: result.conflict ? null : result.tree,
      shortcuts, choices, selectedFile: selected ?? null, ...details,
    };
  });
}

// The exact one-value edit was rechecked against both blobs above. Build
// its inverse with a disposable index. Never stage in the user's checkout.
export async function restoreShortcut(base, main, head, result, binding) {
  return withScratchDirectory(base, async dir => {
    const opts = {
      scratchIndex: path.join(dir, 'index'),
      config: [['core.splitIndex', 'false'], ['core.sparseCheckout', 'false'], ['index.sparse', 'false']],
    };
    const message = '无法单独还原这个快捷键，已停止创建验证副本。';
    await checked(main, ['read-tree', result.tree], message, opts);
    await checked(main, ['--literal-pathspecs', 'restore', '--staged', '--source=' + head, '--', binding.file], message, opts);
    const tree = await checked(main, ['write-tree'], message, opts);
    const changed = await paths(main, [result.tree, tree], opts);
    const restored = await runWorkspaceGit(main, ['--literal-pathspecs', 'diff', ...diffFlags, '--quiet', head, tree, '--', binding.file], opts);
    if (changed.length !== 1 || changed[0] !== binding.file || restored.code !== 0) throw fail('WORKTREE_CHANGED', message);
    const commit = await checked(main, [
      'commit-tree', '--no-gpg-sign', tree, '-p', result.commit, '-m', 'Keep the previous shortcut for ' + binding.file,
    ], message, opts);
    return { tree, commit };
  });
}
