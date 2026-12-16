import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  NATIVE_READONLY_TOOLS,
  runNativeReadOnlyTool,
  nativeReadFile,
  nativeListDir,
  nativeSearchCode,
  nativeGitStatus,
  nativeGitDiff,
  redactSensitiveDiffSections,
} from '../src/v3/native-tools.mjs';
import { projectApprovalAllowed } from '../src/host/project-approval.mjs';
import {
  ensureProcessGuard,
  spawnManaged,
  isolateManagedChild,
  spawnExternalDetached,
  isProcessAlive,
  reapProcessTree,
  reapAllManagedProcesses,
  getTrackedManagedPids,
  trackManagedPid,
  untrackManagedPid,
  parseTaskkillPids,
  registerNativeJobHelper,
  getNativeJobHelper,
} from '../src/process-guard.mjs';
import { AppServerRpc } from '../src/rpc.mjs';
import {
  resolveTerminalShell,
  buildTerminalEnvironment,
  WorkspaceTerminal,
} from '../src/workspace-terminal.mjs';
import {
  assertBrowserInstallation,
  browserPaths,
  hashFileStreaming,
  verifyExecutableHashCached,
  clearBrowserVerificationCache,
  getBrowserVerificationCacheStats,
  BROWSER_MCP_VERSION,
  PLAYWRIGHT_VERSION,
  BROWSER_REVISION,
} from '../src/builtin-browser.mjs';
import { testDirectory, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

function runGit(cwd, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=nonexistent-hooks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      LC_ALL: 'C',
      LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

test('M4-1: native read-only tools read/list/search/git-status/git-diff cleanly (including >1MiB pagination, deleted diff, C-quoted/fail-closed redaction)', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'workspace');
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.mkdir(path.join(ws, 'docs'), { recursive: true });

  await fs.writeFile(path.join(ws, 'package.json'), '{\n  "name": "m4-demo",\n  "version": "3.0.0"\n}\n', 'utf8');
  await fs.writeFile(path.join(ws, 'src', 'app.mjs'), 'export const greeting = "hello M4";\nexport function sum(a, b) {\n  return a + b;\n}\n', 'utf8');
  await fs.writeFile(path.join(ws, 'docs', 'guide.md'), '# Guide\n中文内容测试\nLine 3\n', 'utf8');
  await fs.writeFile(path.join(ws, 'longline.txt'), `${'a'.repeat(500)}NEEDLE_CENTER${'b'.repeat(500)}\n`, 'utf8');
  await fs.writeFile(path.join(ws, 'binary.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  // Create a >1.2 MiB file to verify streaming pagination past 1 MiB without UTF-8 corruption (P1-4)
  const bigLines = [];
  for (let i = 1; i <= 15_000; i++) {
    bigLines.push(`line-${String(i).padStart(5, '0')}: 中文内容填充_${'x'.repeat(65)}`);
  }
  await fs.writeFile(path.join(ws, 'big.txt'), bigLines.join('\n') + '\n', 'utf8');

  // Sensitive files that must never appear in list/search/read/diff
  await fs.writeFile(path.join(ws, '.env'), 'API_KEY=SHOULD_NEVER_LEAK_ENV\n', 'utf8');
  await fs.writeFile(path.join(ws, 'private.key'), 'PRIVATE_KEY_NEVER_LEAK\n', 'utf8');
  await fs.writeFile(path.join(ws, 'credentials.json'), '{"secret":"NEVER_LEAK_CRED"}\n', 'utf8');

  // Verify tool descriptors
  assert.equal(NATIVE_READONLY_TOOLS.length, 5);
  assert.deepEqual(NATIVE_READONLY_TOOLS.map(item => item.name), ['read_file', 'list_dir', 'search_code', 'git_status', 'git_diff']);
  assert.ok(NATIVE_READONLY_TOOLS.every(item => item.readOnly === true));

  // 1. nativeReadFile: full read, line slice, exact endLine on maxBytes truncation, >1MiB streaming pagination, binary rejection
  const pkg = await nativeReadFile({ workspacePath: ws, filePath: 'package.json' });
  assert.equal(pkg.path, 'package.json');
  assert.match(pkg.content, /"version": "3\.0\.0"/);
  assert.equal(pkg.truncated, false);

  const sliced = await runNativeReadOnlyTool('read_file', {
    workspacePath: ws,
    filePath: 'src/app.mjs',
    startLine: 2,
    endLine: 3,
  });
  assert.equal(sliced.startLine, 2);
  assert.equal(sliced.endLine, 3);
  assert.equal(sliced.content, 'export function sum(a, b) {\n  return a + b;');

  const truncated = await nativeReadFile({ workspacePath: ws, filePath: 'docs/guide.md', maxBytes: 12 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.endLine, 2, 'endLine must reflect actual truncated content lines, not total lines');
  assert.ok(Buffer.byteLength(truncated.content, 'utf8') <= 12);

  const pastOneMib = await nativeReadFile({ workspacePath: ws, filePath: 'big.txt', startLine: 14998, endLine: 15000 });
  assert.equal(pastOneMib.startLine, 14998);
  assert.equal(pastOneMib.endLine, 15000);
  assert.equal(pastOneMib.truncated, false);
  assert.match(pastOneMib.content, /line-14998: 中文内容填充_/);
  assert.match(pastOneMib.content, /line-15000: 中文内容填充_/);

  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: 'binary.dat' }), { code: 'ERR_BINARY_FILE' });

  // 2. nativeListDir: flat sorts BEFORE truncating (directories first), recursive omits sensitive files
  const flatOne = await nativeListDir({ workspacePath: ws, maxEntries: 1 });
  assert.equal(flatOne.truncated, true);
  assert.equal(flatOne.entries.length, 1);
  assert.equal(flatOne.entries[0].type, 'directory', 'nativeListDir must sort directories first before truncating');
  assert.equal(flatOne.entries[0].name, 'docs');

  const flat = await nativeListDir({ workspacePath: ws });
  const flatNames = flat.entries.map(e => e.name);
  assert.ok(flatNames.includes('package.json'));
  assert.ok(flatNames.includes('src'));
  assert.ok(!flatNames.includes('.env'));
  assert.ok(!flatNames.includes('private.key'));
  assert.ok(!flatNames.includes('credentials.json'));

  const rec = await runNativeReadOnlyTool('list_dir', { workspacePath: ws, recursive: true });
  assert.ok(rec.entries.some(e => e.path === 'src/app.mjs'));
  assert.ok(rec.entries.some(e => e.path === 'docs/guide.md'));
  assert.ok(!rec.entries.some(e => e.name === '.env' || e.name === 'private.key' || e.name === 'credentials.json'));

  // 3. nativeSearchCode: literal, regex, glob, exact truncated flag, centered snippet, ReDoS guard, zero secret leakage
  const literal = await nativeSearchCode({ workspacePath: ws, query: 'hello M4', maxResults: 1 });
  assert.equal(literal.totalMatches, 1);
  assert.equal(literal.truncated, false, 'exact-limit match with no extra matches must report truncated: false');
  assert.equal(literal.matches[0].path, 'src/app.mjs');
  assert.equal(literal.matches[0].line, 1);

  const centered = await nativeSearchCode({ workspacePath: ws, query: 'NEEDLE_CENTER' });
  assert.equal(centered.totalMatches, 1);
  assert.match(centered.matches[0].text, /NEEDLE_CENTER/, 'long-line snippet must center around match column');

  const regexHit = await runNativeReadOnlyTool('search_code', {
    workspacePath: ws,
    query: 'function\\s+sum\\(',
    isRegex: true,
    glob: '*.mjs',
  });
  assert.equal(regexHit.totalMatches, 1);
  assert.equal(regexHit.matches[0].path, 'src/app.mjs');

  await assert.rejects(
    nativeSearchCode({ workspacePath: ws, query: '(a+)+$', isRegex: true }),
    { code: 'ERR_UNSAFE_REGEX' },
  );
  await assert.rejects(
    nativeSearchCode({ workspacePath: ws, query: '(a?)+$', isRegex: true }),
    { code: 'ERR_UNSAFE_REGEX' },
  );
  await assert.rejects(
    nativeSearchCode({ workspacePath: ws, query: '\\w+\\w+\\w+\\w+$', isRegex: true }),
    { code: 'ERR_UNSAFE_REGEX' },
  );
  await assert.rejects(
    nativeSearchCode({ workspacePath: ws, query: '(a)\\1', isRegex: true }),
    { code: 'ERR_UNSAFE_REGEX' },
  );
  await assert.rejects(
    nativeSearchCode({ workspacePath: ws, query: 'x', glob: '*/*/*/*/*/*/*/*/*' }),
    { code: 'ERR_INVALID_PARAM' },
  );
  await assert.rejects(
    nativeReadFile({ workspacePath: ws, filePath: 'COM¹' }),
    { code: 'ERR_INVALID_PATH' },
  );

  const secretSearch = await nativeSearchCode({ workspacePath: ws, query: 'NEVER_LEAK' });
  assert.equal(secretSearch.totalMatches, 0, 'search_code must never read or leak sensitive files');

  // Non-git directory returns isGitRepo: false cleanly
  const nonGit = await nativeGitStatus({ workspacePath: ws });
  assert.equal(nonGit.isGitRepo, false);

  // 4 & 5. nativeGitStatus & nativeGitDiff on a real temp Git repo (porcelain v2 + deleted file diff)
  runGit(ws, ['init', '-b', 'main']);
  await fs.writeFile(path.join(ws, 'removed.txt'), 'will be deleted\n', 'utf8');
  runGit(ws, ['add', 'package.json', 'src/app.mjs', 'docs/guide.md', 'removed.txt']);
  runGit(ws, ['commit', '-m', 'initial']);

  await fs.writeFile(path.join(ws, 'src', 'app.mjs'), 'export const greeting = "hello M4 updated";\nexport function sum(a, b) {\n  return a + b;\n}\n', 'utf8');
  await fs.writeFile(path.join(ws, 'docs', 'guide.md'), '# Guide\n中文内容已更新\nLine 3\n', 'utf8');
  runGit(ws, ['add', 'docs/guide.md']);
  await fs.unlink(path.join(ws, 'removed.txt'));
  await fs.writeFile(path.join(ws, 'notes.txt'), 'untracked note\n', 'utf8');

  const status = await runNativeReadOnlyTool('git_status', { workspacePath: ws });
  assert.equal(status.isGitRepo, true);
  assert.equal(status.branch, 'main');
  assert.equal(status.clean, false);
  assert.ok(status.staged.includes('docs/guide.md'));
  assert.ok(status.unstaged.includes('src/app.mjs'));
  assert.ok(status.unstaged.includes('removed.txt'));
  assert.ok(status.untracked.includes('notes.txt'));

  const unstagedDiff = await nativeGitDiff({ workspacePath: ws });
  assert.match(unstagedDiff.diff, /hello M4 updated/);
  assert.doesNotMatch(unstagedDiff.diff, /中文内容已更新/);

  // Deleted tracked file diff succeeds via allowMissingLeaf (P2)
  const deletedDiff = await nativeGitDiff({ workspacePath: ws, filePath: 'removed.txt' });
  assert.match(deletedDiff.diff, /-will be deleted/);

  const stagedDiff = await runNativeReadOnlyTool('git_diff', { workspacePath: ws, staged: true, filePath: 'docs/guide.md' });
  assert.equal(stagedDiff.staged, true);
  assert.equal(stagedDiff.filePath, 'docs/guide.md');
  assert.match(stagedDiff.diff, /中文内容已更新/);

  // Even if a sensitive file is accidentally tracked/staged in git, nativeGitDiff never leaks its contents
  runGit(ws, ['add', '-f', '.env']);
  const stagedAllDiff = await nativeGitDiff({ workspacePath: ws, staged: true });
  assert.doesNotMatch(stagedAllDiff.diff, /SHOULD_NEVER_LEAK_ENV/);
  assert.ok(stagedAllDiff.redactedFiles.includes('.env'));
  await assert.rejects(nativeGitDiff({ workspacePath: ws, staged: true, filePath: '.env' }), { code: 'ERR_SENSITIVE_FILE' });

  // C-quoted & malformed/noprefix diff headers fail closed (P0-5)
  const quotedRedacted = redactSensitiveDiffSections(
    'diff --git "a/dir/.env" "b/dir/.env"\n+SECRET=1\ndiff --git "a/ok file.txt" "b/ok file.txt"\n+safe\n',
  );
  assert.doesNotMatch(quotedRedacted.diff, /SECRET=1/);
  assert.match(quotedRedacted.diff, /\+safe/);
  assert.deepEqual(quotedRedacted.redactedFiles, ['dir/.env']);

  const malformedRedacted = redactSensitiveDiffSections('diff --git .env .env\n+LEAK_NOPREFIX=1\n');
  assert.equal(malformedRedacted.diff, '', 'unparseable diff header must fail closed and never leak');
  assert.deepEqual(malformedRedacted.redactedFiles, ['[unparsed-diff-section]']);

  // Unknown tool rejected cleanly
  await assert.rejects(runNativeReadOnlyTool('delete_everything', { workspacePath: ws }), { code: 'ERR_UNKNOWN_TOOL' });
});

test('M4-2: native read-only tools fail closed on symlink/junction escapes, hardlinks, backup sensitive files, and malicious .git/config or gitdir', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await fs.mkdir(path.join(ws, 'sub'), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'outside-data.txt'), 'OUTSIDE_DATA', 'utf8');
  await fs.writeFile(path.join(ws, 'safe.txt'), 'ok\n', 'utf8');

  // Escaping directory junction/symlink at top & nested level
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(outside, path.join(ws, 'escape-dir'), linkType);
  await fs.symlink(outside, path.join(ws, 'sub', 'nested-escape'), linkType);

  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: 'escape-dir/outside-data.txt' }), { code: 'ERR_SYMLINK_ESCAPE' });
  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: 'sub/nested-escape/outside-data.txt' }), { code: 'ERR_SYMLINK_ESCAPE' });
  await assert.rejects(nativeListDir({ workspacePath: ws, dirPath: 'escape-dir' }), { code: 'ERR_SYMLINK_ESCAPE' });
  await assert.rejects(nativeSearchCode({ workspacePath: ws, query: 'OUTSIDE', dirPath: 'escape-dir' }), { code: 'ERR_SYMLINK_ESCAPE' });

  // Direct lexical traversal & absolute escape outside workspace
  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: '../outside/outside-data.txt' }), { code: 'ERR_PATH_ESCAPE' });
  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: path.join(outside, 'outside-data.txt') }), { code: 'ERR_PATH_ESCAPE' });

  // Hardlink escape blocked in nativeReadFile and skipped in nativeSearchCode (P1-2)
  await fs.link(path.join(outside, 'outside-data.txt'), path.join(ws, 'hardlink-escape.txt'));
  await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: 'hardlink-escape.txt' }), { code: 'ERR_HARDLINK' });
  const searchedHardlink = await nativeSearchCode({ workspacePath: ws, query: 'OUTSIDE_DATA' });
  assert.equal(searchedHardlink.totalMatches, 0, 'search_code must skip hardlinked files and symlinks');

  const listed = await nativeListDir({ workspacePath: ws, recursive: true });
  assert.ok(!listed.entries.some(e => e.path.includes('escape-dir') || e.path.includes('nested-escape')));

  // Sensitive credential/key/token/secret files AND backup/dot variants must ALL fail closed (P1-1)
  const sensitiveFiles = [
    '.env',
    '.env.local',
    '.env.production',
    'prod.env',
    'server.pem',
    'server.pem.bak',
    'private.key',
    'private.key.bak',
    'id_rsa',
    'id_ed25519',
    'relay-credentials.json',
    'credentials.json',
    'app-secret.yaml',
    'api_token.json',
    'daemon.json',
    'daemon.json.bak',
    'local-bridge.json',
    'local-bridge.json.bak',
    'auth.json.bak',
    '.thecode-json-1234.tmp',
    'thecode-json-5678.tmp',
  ];
  for (const name of sensitiveFiles) {
    await fs.writeFile(path.join(ws, name), 'SENSITIVE_PAYLOAD\n', 'utf8');
    await assert.rejects(
      nativeReadFile({ workspacePath: ws, filePath: name }),
      { code: 'ERR_SENSITIVE_FILE' },
      `${name} must be blocked by nativeReadFile`,
    );
  }

  // Symlink pointing to .env inside workspace must also fail closed (when OS allows file symlinks)
  try {
    await fs.symlink(path.join(ws, '.env'), path.join(ws, 'innocent.txt'), 'file');
    await assert.rejects(nativeReadFile({ workspacePath: ws, filePath: 'innocent.txt' }), { code: 'ERR_SENSITIVE_FILE' });
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
  }

  // P0-4 & R2 P0-1: Malicious `.git/config` (including BOM, same-line `[core] key = val`, dotted `[filter.x]`, `extensions.worktreeConfig`, `config.worktree`) & external `.git` file fail closed
  const evilRepo = path.join(root, 'evil-config-repo');
  await fs.mkdir(evilRepo, { recursive: true });
  runGit(evilRepo, ['init', '-b', 'main']);
  const cfgPath = path.join(evilRepo, '.git', 'config');
  const origCfg = await fs.readFile(cfgPath, 'utf8');
  for (const badConfig of [
    origCfg + '\n[core]\n\tfsmonitor = evil.exe\n',
    origCfg + '\n[diff]\n\texternal = evil.exe\n',
    origCfg + '\n[filter "pwn"]\n\tclean = evil.exe\n',
    origCfg + '\n[include]\n\tpath = ../outside/outside-data.txt\n',
    origCfg + '\n[pager]\n\tdiff = evil.exe\n',
    // R2 P0-1 bypass regressions: UTF-8 BOM, same-line key after `]`, legacy dotted sections, extensions.worktreeConfig
    '\uFEFF[core] fsmonitor = evil.exe\n',
    origCfg + '\n[diff] external = evil.exe\n',
    origCfg + '\n[core] worktree = ../outside\n',
    origCfg + '\n[filter.evil]\n\tclean = evil.exe\n',
    origCfg + '\n[diff.evil]\n\texternal = evil.exe\n',
    origCfg + '\n[credential.x]\n\thelper = evil.exe\n',
    origCfg + '\n[extensions]\n\tworktreeConfig = true\n',
  ]) {
    await fs.writeFile(cfgPath, badConfig, 'utf8');
    await assert.rejects(nativeGitStatus({ workspacePath: evilRepo }), { code: 'ERR_UNSAFE_GIT_CONFIG' });
    await assert.rejects(nativeGitDiff({ workspacePath: evilRepo }), { code: 'ERR_UNSAFE_GIT_CONFIG' });
  }
  await fs.writeFile(cfgPath, origCfg, 'utf8');
  const wtConfigPath = path.join(evilRepo, '.git', 'config.worktree');
  await fs.writeFile(wtConfigPath, '[core]\n\tfsmonitor = evil.exe\n', 'utf8');
  await assert.rejects(nativeGitStatus({ workspacePath: evilRepo }), { code: 'ERR_UNSAFE_GIT_CONFIG' });
  await fs.unlink(wtConfigPath);

  // `.git` file redirecting `gitdir:` to an arbitrary external directory fails closed
  const fakeWorktree = path.join(root, 'fake-worktree');
  await fs.mkdir(fakeWorktree, { recursive: true });
  await fs.writeFile(path.join(fakeWorktree, '.git'), `gitdir: ${outside}\n`, 'utf8');
  await assert.rejects(nativeGitStatus({ workspacePath: fakeWorktree }), { code: 'ERR_UNSAFE_GIT_METADATA' });

  // Legitimate Git worktree created with `git worktree add` works cleanly!
  await fs.writeFile(cfgPath, origCfg, 'utf8');
  await fs.writeFile(path.join(evilRepo, 'readme.txt'), 'hello\n', 'utf8');
  runGit(evilRepo, ['add', 'readme.txt']);
  runGit(evilRepo, ['commit', '-m', 'init']);
  const legitWorktree = path.join(root, 'legit-worktree');
  runGit(evilRepo, ['worktree', 'add', '-b', 'wt-branch', legitWorktree]);
  const wtStatus = await nativeGitStatus({ workspacePath: legitWorktree });
  assert.equal(wtStatus.isGitRepo, true);
  assert.equal(wtStatus.branch, 'wt-branch');
});

test('M4-3: projectApprovalAllowed enforces strict cross-platform read-only contract and blocks all P0/P1 bypasses', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'project');
  const runtime = path.join(root, 'runtime');
  const outside = path.join(root, 'outside');
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.mkdir(runtime, { recursive: true });
  await fs.mkdir(outside, { recursive: true });

  await fs.writeFile(path.join(ws, 'package.json'), '{"name":"demo","version":"3.0.0"}\n', 'utf8');
  await fs.writeFile(path.join(ws, 'src', 'index.mjs'), 'export const v = 3;\n', 'utf8');
  await fs.writeFile(path.join(ws, '.env'), 'SECRET=1\n', 'utf8');
  await fs.writeFile(path.join(ws, 'prod.env'), 'SECRET=2\n', 'utf8');
  await fs.writeFile(path.join(ws, 'private.key'), 'KEY=1\n', 'utf8');
  await fs.writeFile(path.join(ws, 'private.key.bak'), 'KEY=2\n', 'utf8');
  await fs.writeFile(path.join(ws, 'daemon.json.bak'), '{"token":"secret"}\n', 'utf8');
  await fs.writeFile(path.join(ws, 'local-bridge.json.bak'), '{"token":"secret"}\n', 'utf8');
  await fs.writeFile(path.join(ws, '.thecode-json-1.tmp'), '{"tmp":1}\n', 'utf8');
  await fs.writeFile(path.join(outside, 'leak.txt'), 'LEAK\n', 'utf8');
  await fs.symlink(outside, path.join(ws, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
  // Initialize workspace as a real Git repository (R2 P0-1: non-git workspaces reject git repo queries to avoid parent discovery)
  runGit(ws, ['init', '-b', 'main']);

  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const fullPs = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  const check = (command, readOnly = true, targetRoot = ws) => projectApprovalAllowed({
    method: 'item/commandExecution/requestApproval',
    params: { cwd: targetRoot, command },
    root: targetRoot,
    runtime,
    readOnly,
  });

  const allowedCommands = [
    'Get-Content -LiteralPath package.json',
    `"${fullPs}" -NoProfile -Command 'Get-Content -LiteralPath package.json -TotalCount 20'`,
    [fullPs, '-NoProfile', '-Command', 'git status -s'],
    'cat package.json',
    'cat -n package.json src/index.mjs',
    ['cat', 'package.json'],
    "/bin/bash -c 'cat package.json'",
    ['/bin/zsh', '-c', 'head -n 10 package.json'],
    'head -n 20 package.json',
    'tail -n 10 package.json',
    'ls',
    'ls -la src',
    'dir',
    ...(process.platform === 'win32' ? ['dir /b src'] : []),
    // Non-recursive file-scoped rg/grep/findstr (P0-5)
    'rg "version" package.json',
    'rg -n "export" src/index.mjs',
    ['rg', '-n', 'export', 'src/index.mjs'],
    ['rg', '--', '-flag', 'src/index.mjs'],
    'grep -n "export" src/index.mjs',
    'findstr /n "version" package.json',
    'findstr /n /c:version package.json',
    // Safe read-only git queries (metadata-only or explicit safe file targets)
    'git status',
    'git status --short -b',
    'git diff --stat',
    'git diff --staged --name-only',
    'git diff package.json',
    'git diff --staged -- package.json',
    'git diff main:package.json HEAD:package.json',
    'git log --oneline -n 5',
    'git show HEAD --stat',
    'git show HEAD --no-patch',
    'git show HEAD:package.json',
    'git branch',
    'git branch --show-current',
    'git rev-parse --abbrev-ref HEAD',
    'node -v',
    'git --version',
  ];

  for (const cmd of allowedCommands) {
    assert.equal(await check(cmd, true), true, `expected allowed in readOnly mode: ${JSON.stringify(cmd)}`);
  }

  const deniedCommands = [
    // P0-1: POSIX shell backslash escape bypass & pattern starting with `\` or `-`
    "/bin/bash -c 'cat package\\.json'",
    ['/bin/sh', '-c', 'cat "a\\" b"'],
    'rg "\\w+" package.json',
    'rg "-e" package.json',
    'grep "\\w+" package.json',
    'grep "-foo" package.json',
    // P0-2: String commands with unquoted wildcards (`*`/`?`) must be treated as wrapped and rejected
    'rg * package.json',
    'rg * .',
    'grep * package.json',
    'grep * .',
    'findstr * package.json',
    // P0-3: findstr `-` switch bypasses
    'findstr -s version package.json',
    'findstr -f:list.txt version package.json',
    'findstr -d:src version package.json',
    'findstr -g:pat.txt package.json',
    'findstr /n -foo package.json',
    // P0-5: Recursive directory rg/grep, unscoped git diff/show patch dumps, git index stage `:0:` sensitive refs
    'rg -n "export" src',
    'rg "export"',
    'rg --files',
    'rg -g "*.mjs" export src',
    'grep -rn "export" src',
    'grep -r "export" src',
    'git diff',
    'git diff --staged',
    'git diff --raw',
    'git diff --stat -U3',
    'git diff 0123456789abcdef0123456789abcdef01234567 HEAD:package.json',
    'git show HEAD',
    'git show HEAD:package.json HEAD',
    'git show --no-patch 0123456789abcdef0123456789abcdef01234567',
    'git show --stat 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    'git show :0:daemon.json',
    'git show :0:.ssh/config',
    'git show :.env',
    'git show HEAD:0:daemon.json',
    // P1-1: Backup & leading-dot sensitive files
    'cat local-bridge.json.bak',
    'cat daemon.json.bak',
    'cat private.key.bak',
    'cat prod.env',
    'cat .thecode-json-1.tmp',
    // Writes, redirection, pipelines, chaining
    'cat package.json > leak.txt',
    'cat package.json >> leak.txt',
    'cat package.json | head -n 1',
    'cat package.json && whoami',
    'cat package.json; rm -rf src',
    'rm -rf src',
    'echo hi > out.txt',
    'tail -f package.json',
    'node -e "console.log(1)"',
    'curl https://example.com',
    // Sensitive files
    'cat .env',
    'cat private.key',
    'head -n 5 .env',
    'rg SECRET .env',
    'git diff .env',
    'git show HEAD:.env',
    // Workspace escapes & symlink escapes
    'cat ../outside/leak.txt',
    `cat "${path.join(outside, 'leak.txt')}"`,
    'ls ..',
    'ls escape-link',
    'cat escape-link/leak.txt',
    'rg LEAK ../outside/leak.txt',
    // Dangerous git / rg / grep / shell flags
    'git reset --hard',
    'git commit -m evil',
    'git branch -D main',
    'git branch sneaky-new-branch',
    'git -c core.pager=evil log',
    'git -C .. status',
    'git diff --no-index package.json ../outside/leak.txt',
    'git diff --output=dump.txt package.json',
    'rg --hidden SECRET package.json',
    'rg --pre cat package.json',
    'rg -L export package.json',
    'grep -R export src',
    'powershell.exe -NoProfile -Command Get-Content package.json',
    ['cmd.exe', '/c', 'type package.json'],
    'bash -c "cat package.json"',
  ];

  for (const cmd of deniedCommands) {
    assert.equal(await check(cmd, true), false, `expected denied in readOnly mode: ${JSON.stringify(cmd)}`);
  }

  // R2 P0-1: Non-git workspace rejects git repo queries (prevents upward discovery of enclosing parent repo) while allowing `git --version`
  const nonGitWs = path.join(root, 'non-git-project');
  await fs.mkdir(nonGitWs, { recursive: true });
  assert.equal(await check('git status', true, nonGitWs), false, 'non-git workspace must deny git status');
  assert.equal(await check('git diff --stat', true, nonGitWs), false, 'non-git workspace must deny git diff');
  assert.equal(await check('git --version', true, nonGitWs), true, 'git --version does not require a git repo');

  // P0-4 & R2 P0-1: Git commands inside a repo whose `.git/config` has dangerous keys (including same-line & BOM) must fail closed!
  const evilGitWs = path.join(root, 'evil-git-project');
  await fs.mkdir(evilGitWs, { recursive: true });
  runGit(evilGitWs, ['init', '-b', 'main']);
  const evilCfg = path.join(evilGitWs, '.git', 'config');
  await fs.writeFile(evilCfg, '\uFEFF[core] fsmonitor = evil.exe\n', 'utf8');
  assert.equal(await check('git status', true, evilGitWs), false, 'unsafe same-line/BOM .git/config must deny git approval');

  // fileChange strictly blocked when readOnly: true, allowed in project mode (readOnly: false)
  const fileChange = {
    method: 'item/fileChange/requestApproval',
    params: { grantRoot: ws },
    item: { changes: [{ path: path.join(ws, 'package.json'), kind: { type: 'update' } }] },
    root: ws,
    runtime,
  };
  assert.equal(await projectApprovalAllowed({ ...fileChange, readOnly: true }), false);
  assert.equal(await projectApprovalAllowed({ ...fileChange, readOnly: false }), true);
});

test('M4-4: process-guard & rpc have ZERO PowerShell/C#, handle GBK taskkill, rollback enrollChild errors, idempotent rpc.stop, and reap trees with 0 zombies', { timeout: 25_000 }, async t => {
  const source = await fs.readFile(path.join(CLIENT_ROOT, 'src', 'process-guard.mjs'), 'utf8');
  assert.doesNotMatch(source, /powershell\.exe|EncodedCommand|Add-Type|CreateJobObject/i);

  // P1-6: parseTaskkillPids parses English and localized Chinese GBK output (without `\b` breakage)
  const gbkLine = Buffer.concat([
    Buffer.from([0xb3, 0xc9, 0xb9, 0xa6, 0x3a, 0x20, 0xd2, 0xd1, 0xd6, 0xd5, 0xd6, 0xb9]),
    Buffer.from('PID'),
    Buffer.from([0x20, 0xce, 0xaa, 0x20]),
    Buffer.from(`43210 (child of PID ${process.pid})\r\n`),
  ]);
  assert.deepEqual(parseTaskkillPids(gbkLine), [43210]);
  assert.deepEqual(parseTaskkillPids(`SUCCESS: The process with PID 54321 (child process of PID ${process.pid}) has been terminated.`), [54321]);

  // Verify optional pre-compiled native job helper hook point
  const events = [];
  registerNativeJobHelper({
    enrollSelf(pid) { events.push(`self:${pid}`); },
    enrollChild(pid) { events.push(`child:${pid}`); },
    isolateChild(pid) { events.push(`isolate:${pid}`); },
  });
  assert.ok(getNativeJobHelper());
  t.after(() => { registerNativeJobHelper(null); });

  await ensureProcessGuard();
  assert.ok(events.includes(`self:${process.pid}`));

  // Spawn real child that spawns a persistent grandchild and prints both PIDs
  const grandchildScript = 'setInterval(() => {}, 1000);';
  const childScript = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
      stdio: 'ignore',
      windowsHide: true,
    });
    console.log(JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
    setInterval(() => {}, 1000);
  `;

  let childPid = null;
  let grandPid = null;
  let externalPid = null;

  t.after(async () => {
    await reapAllManagedProcesses({ graceMs: 0 });
    for (const pid of [childPid, grandPid, externalPid].filter(Boolean)) {
      if (isProcessAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });

  const child = await spawnManaged(process.execPath, ['-e', childScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await isolateManagedChild(child);

  let buf = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl !== -1 && !grandPid) {
      const parsed = JSON.parse(buf.slice(0, nl));
      childPid = parsed.childPid;
      grandPid = parsed.grandPid;
    }
  });

  await waitFor(() => Boolean(childPid && grandPid), 8000);
  assert.equal(isProcessAlive(childPid), true, 'child must be alive before reap');
  assert.equal(isProcessAlive(grandPid), true, 'grandchild must be alive before reap');
  assert.ok(getTrackedManagedPids().includes(childPid));
  assert.ok(events.includes(`child:${childPid}`));
  assert.ok(events.includes(`isolate:${childPid}`));

  // Spawn an independent detached external process to confirm reap does NOT kill external apps
  const cwd = await testDirectory(t);
  externalPid = await spawnExternalDetached(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    cwd,
    windowsHide: true,
  });
  assert.equal(isProcessAlive(externalPid), true);

  // Reap managed tree -> BOTH child AND grandchild must die with 0 zombies, external process stays alive!
  const result = await reapProcessTree(child, { graceMs: 100 });
  assert.equal(result.exited, true);
  await waitFor(() => !isProcessAlive(childPid) && !isProcessAlive(grandPid), 5000);
  assert.equal(isProcessAlive(childPid), false, 'child must not survive reap');
  assert.equal(isProcessAlive(grandPid), false, 'grandchild must not survive as zombie after reap');
  assert.equal(isProcessAlive(externalPid), true, 'detached external app must remain unaffected');

  // P1-6: trackManagedPid / untrackManagedPid lifecycle
  assert.equal(trackManagedPid(externalPid, { isolated: true }), true);
  assert.ok(getTrackedManagedPids().includes(externalPid));
  assert.equal(untrackManagedPid(externalPid), true);
  assert.ok(!getTrackedManagedPids().includes(externalPid));

  // P1-6: spawnManaged rolls back (reaps child) when enrollChild throws!
  let failedChildPid = null;
  registerNativeJobHelper({
    enrollChild(pid) {
      failedChildPid = pid;
      throw new Error('simulated enroll failure');
    },
  });
  await assert.rejects(
    spawnManaged(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true }),
    /simulated enroll failure/,
  );
  assert.ok(failedChildPid);
  await waitFor(() => !isProcessAlive(failedChildPid), 3000);
  assert.equal(isProcessAlive(failedChildPid), false, 'child must be reaped immediately if enrollChild fails');
  registerNativeJobHelper(null);

  // P1-7: AppServerRpc.stop() is idempotent across concurrent calls & protocol error reaps child + grandchild tree!
  let rpcChildPid = null;
  let rpcGrandPid = null;
  const rpcBadChildScript = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore', windowsHide: true });
    process.stderr.write(JSON.stringify({ childPid: process.pid, grandPid: grand.pid }) + '\\n');
    setTimeout(() => process.stdout.write('{not-valid-json\\n'), 150);
    setInterval(() => {}, 1000);
  `;
  const rpcChild = await spawnManaged(process.execPath, ['-e', rpcBadChildScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => {
    for (const pid of [rpcChildPid, rpcGrandPid].filter(Boolean)) {
      if (isProcessAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  });
  const rpc = new AppServerRpc(rpcChild);
  rpc.on('diagnostic', text => {
    try {
      const m = /\{[^\n]+\}/.exec(text);
      if (m && !rpcGrandPid) {
        const p = JSON.parse(m[0]);
        rpcChildPid = p.childPid;
        rpcGrandPid = p.grandPid;
      }
    } catch {}
  });
  const closedMsg = await new Promise(resolve => rpc.once('closed', resolve));
  assert.match(closedMsg, /无效协议数据/);
  const s1 = rpc.stop();
  const s2 = rpc.stop();
  assert.equal(s1, s2, 'concurrent rpc.stop() calls must share the same promise');
  await s1;
  await waitFor(() => Boolean(rpcChildPid && rpcGrandPid), 3000);
  await waitFor(() => !isProcessAlive(rpcChildPid) && !isProcessAlive(rpcGrandPid), 5000);
  assert.equal(isProcessAlive(rpcChildPid), false);
  assert.equal(isProcessAlive(rpcGrandPid), false);

  // Verify Windows failure-then-retry contract + UNC SystemRoot rejection on ensureProcessGuard
  if (process.platform === 'win32') {
    registerNativeJobHelper(null);
    const savedSystemRoot = process.env.SystemRoot;
    try {
      process.env.SystemRoot = '\\\\evil-server\\share';
      await assert.rejects(ensureProcessGuard(), /Windows 进程树托管失败/);
      process.env.SystemRoot = path.join(cwd, 'missing-system-root');
      const p1 = ensureProcessGuard();
      const p2 = ensureProcessGuard();
      assert.equal(p1, p2, 'concurrent ensureProcessGuard calls must share in-flight promise');
      await assert.rejects(p1, /Windows 进程树托管失败/);
    } finally {
      if (savedSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = savedSystemRoot;
    }
    await ensureProcessGuard();
  }
});

test('M4-5: workspace-terminal resolves shells safely across win32/darwin/linux (cmd /D, ComSpec pinning, direct parent check) and tracks PTY PID', async t => {
  const source = await fs.readFile(path.join(CLIENT_ROOT, 'src', 'workspace-terminal.mjs'), 'utf8');
  assert.doesNotMatch(source, /当前交互终端仅支持 Windows ConPTY/);

  // Windows: powershell.exe -> pwsh.exe -> cmd.exe /D (ComSpec pinned strictly to SystemRoot\System32\cmd.exe)
  const winDefault = resolveTerminalShell('win32', { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' }, {
    exists: p => p.toLowerCase().endsWith('powershell.exe'),
  });
  assert.equal(winDefault.name, 'powershell');
  assert.match(winDefault.shell, /powershell\.exe$/i);
  assert.deepEqual(winDefault.args, ['-NoLogo', '-NoProfile']);

  const winPwsh = resolveTerminalShell('win32', { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' }, {
    exists: p => p.toLowerCase().endsWith('pwsh.exe'),
  });
  assert.equal(winPwsh.name, 'pwsh');
  assert.match(winPwsh.shell, /pwsh\.exe$/i);

  const winCmd = resolveTerminalShell('win32', {
    SystemRoot: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    ComSpec: '\\\\evil\\share\\cmd.exe',
  }, {
    exists: p => p.toLowerCase().endsWith('cmd.exe'),
  });
  assert.equal(winCmd.name, 'cmd');
  assert.equal(winCmd.shell.toLowerCase(), 'c:\\windows\\system32\\cmd.exe');
  assert.deepEqual(winCmd.args, ['/D'], 'Windows cmd.exe fallback must pass /D to disable AutoRun');

  const winCmdForeign = resolveTerminalShell('win32', {
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Temp\\cmd.exe',
  }, {
    exists: p => p.toLowerCase() === 'c:\\windows\\system32\\cmd.exe',
  });
  assert.equal(winCmdForeign.shell.toLowerCase(), 'c:\\windows\\system32\\cmd.exe');

  // macOS (darwin): respects safe $SHELL, rejects unsafe & nested-subdir $SHELL, falls back /bin/zsh -> /bin/bash -> /bin/sh
  const macEnv = resolveTerminalShell('darwin', { SHELL: '/opt/homebrew/bin/zsh' }, { exists: () => true });
  assert.equal(macEnv.shell, '/opt/homebrew/bin/zsh');
  assert.equal(macEnv.name, 'zsh');

  const macUnsafe = resolveTerminalShell('darwin', { SHELL: '/tmp/evil-shell' }, {
    exists: p => p === '/bin/zsh' || p === '/bin/sh',
  });
  assert.equal(macUnsafe.shell, '/bin/zsh');

  const macNested = resolveTerminalShell('darwin', { SHELL: '/usr/bin/subdir/sh' }, {
    exists: p => p === '/bin/zsh' || p === '/bin/sh',
  });
  assert.equal(macNested.shell, '/bin/zsh', 'nested subdirectory under /usr/bin must be rejected');

  const macFallback = resolveTerminalShell('darwin', {}, { exists: p => p === '/bin/sh' });
  assert.equal(macFallback.shell, '/bin/sh');

  // Linux: respects safe $SHELL, falls back /bin/bash -> /usr/bin/bash -> /bin/zsh -> /bin/sh
  const linuxDefault = resolveTerminalShell('linux', {}, { exists: p => p === '/bin/bash' || p === '/bin/sh' });
  assert.equal(linuxDefault.shell, '/bin/bash');
  assert.deepEqual(linuxDefault.args, ['--noprofile', '--norc']);

  const linuxZsh = resolveTerminalShell('linux', { SHELL: '/usr/bin/zsh' }, { exists: p => p === '/usr/bin/zsh' });
  assert.equal(linuxZsh.shell, '/usr/bin/zsh');

  const linuxFallback = resolveTerminalShell('linux', { SHELL: '/bin/nonexistent' }, { exists: p => p === '/bin/sh' });
  assert.equal(linuxFallback.shell, '/bin/sh');

  // POSIX buildTerminalEnvironment scrubs secrets and isolates HOME/CODEX_HOME
  const posixEnv = buildTerminalEnvironment({
    profileRoot: '/opt/thecode/runtime',
    executablePath: '/usr/local/bin/node',
    platform: 'linux',
    parentEnv: {
      SHELL: '/bin/bash',
      LANG: 'en_US.UTF-8',
      OPENAI_API_KEY: 'never-inherit',
      HTTP_PROXY: 'http://evil.invalid',
      NODE_OPTIONS: '--require=evil.js',
    },
  });
  assert.equal(posixEnv.HOME, '/opt/thecode/runtime/terminal-profile');
  assert.equal(posixEnv.CODEX_HOME, '/opt/thecode/runtime/terminal-profile/codex');
  assert.equal(posixEnv.SHELL, '/bin/bash');
  assert.equal(posixEnv.OPENAI_API_KEY, undefined);
  assert.equal(posixEnv.HTTP_PROXY, undefined);
  assert.equal(posixEnv.NODE_OPTIONS, undefined);
  assert.equal(posixEnv.GIT_CONFIG_NOSYSTEM, '1');

  // Verify live WorkspaceTerminal registers PTY PID in process-guard and untracks on close (P1-8)
  if (process.platform === 'win32') {
    const root = await testDirectory(t);
    const term = new WorkspaceTerminal({ root, profileRoot: root });
    t.after(() => term.close());
    const snap = await term.start({ cols: 100, rows: 24 });
    await waitFor(() => term.snapshot()?.pid > 0, 8000);
    const ptyPid = term.snapshot().pid;
    assert.ok(snap.id);
    assert.ok(getTrackedManagedPids().includes(ptyPid), 'WorkspaceTerminal must track PTY PID in process-guard');
    await term.close();
    assert.ok(!getTrackedManagedPids().includes(ptyPid), 'WorkspaceTerminal must untrack PTY PID after exit');
  }
});

test('M4-6: builtin-browser uses FD-bound O_NOFOLLOW streaming SHA-256, single-flight dedup, 2s mtime guard, and fail-closed post-check', async t => {
  const source = await fs.readFile(path.join(CLIENT_ROOT, 'src', 'builtin-browser.mjs'), 'utf8');
  assert.match(source, /createReadStream/);
  assert.match(source, /O_NOFOLLOW/);
  assert.doesNotMatch(source, /fs\.readFile\(\s*executable\s*\)/);
  assert.doesNotMatch(source, /readFileSync/);

  const root = await testDirectory(t);
  const locations = browserPaths(root, path.join(root, 'profile'));
  for (const [name, version] of [
    ['@playwright/mcp', BROWSER_MCP_VERSION],
    ['playwright', PLAYWRIGHT_VERSION],
    ['playwright-core', PLAYWRIGHT_VERSION],
  ]) {
    const dir = path.join(root, 'node_modules', ...name.split('/'));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  }
  await fs.mkdir(locations.cache, { recursive: true });
  await fs.mkdir(path.dirname(locations.wrapper), { recursive: true });
  await fs.writeFile(locations.wrapper, 'fixture');
  await fs.writeFile(locations.cli, 'fixture');

  // Create a 1.5 MiB fake binary (> multiple 256 KiB stream chunks) to verify streaming hash exactness
  const payload = Buffer.alloc(1536 * 1024, 0x42);
  payload.write('THECODE_M4_STREAM_TEST', 0);
  const fakeExe = path.join(locations.cache, 'chrome.exe');
  await fs.writeFile(fakeExe, payload);

  const expectedHash = createHash('sha256').update(payload).digest('hex');
  assert.equal(await hashFileStreaming(fakeExe), expectedHash);

  const manifest = {
    schema: 1,
    mcpVersion: BROWSER_MCP_VERSION,
    playwrightVersion: PLAYWRIGHT_VERSION,
    revision: BROWSER_REVISION,
    platform: process.platform,
    arch: process.arch,
    executable: 'chrome.exe',
    sha256: expectedHash,
  };
  await fs.writeFile(locations.manifest, JSON.stringify(manifest));

  // P1-9: Freshly written (<2s) file is NOT memoized in cache to avoid coarse-timestamp race
  clearBrowserVerificationCache();
  await assertBrowserInstallation(root);
  assert.equal(getBrowserVerificationCacheStats().size, 0, 'file modified <2s ago must skip caching');
  assert.equal(getBrowserVerificationCacheStats().misses, 1);

  // Set mtime 10 seconds in the past -> now eligible for safe caching + single-flight deduplication
  const settledTime = new Date(Date.now() - 10_000);
  await fs.utimes(fakeExe, settledTime, settledTime);
  clearBrowserVerificationCache();

  // 3 concurrent calls share ONE single-flight streaming pass!
  await Promise.all([
    assertBrowserInstallation(root),
    assertBrowserInstallation(root),
    assertBrowserInstallation(root),
  ]);
  const afterConcurrent = getBrowserVerificationCacheStats();
  assert.equal(afterConcurrent.misses, 1, 'concurrent verification must single-flight deduplicate');
  assert.equal(afterConcurrent.size, 1);

  // Subsequent verification on unchanged settled binary -> fast stat cache hit!
  const t0 = performance.now();
  await assertBrowserInstallation(root);
  const elapsedMs = performance.now() - t0;
  const afterCached = getBrowserVerificationCacheStats();
  assert.equal(afterCached.misses, 1);
  assert.equal(afterCached.hits, 1);
  assert.ok(elapsedMs < 250, `cached verification should be near-instant, took ${elapsedMs.toFixed(2)}ms`);

  // Touching mtime invalidates cache and triggers streaming re-verification (still valid content)
  const olderTime = new Date(Date.now() - 20_000);
  await fs.utimes(fakeExe, olderTime, olderTime);
  await assertBrowserInstallation(root);
  const afterTouch = getBrowserVerificationCacheStats();
  assert.equal(afterTouch.misses, 2);
  assert.equal(afterTouch.hits, 1);

  // Fail-closed check: simulating TOCTOU mutation between lstat and open/hash MUST throw, NEVER return sha256!
  const staleStat = await fs.lstat(fakeExe, { bigint: true });
  const newerTime = new Date(Date.now() - 15_000);
  await fs.utimes(fakeExe, newerTime, newerTime);
  clearBrowserVerificationCache();
  await assert.rejects(verifyExecutableHashCached(fakeExe, staleStat), /发生变化|被替换/);

  // Modifying binary content/size invalidates cache and rejects mismatch
  await fs.writeFile(fakeExe, 'tampered-binary');
  await assert.rejects(assertBrowserInstallation(root), /摘要/);
  const afterTamper = getBrowserVerificationCacheStats();
  assert.equal(afterTamper.misses, 2);
});
