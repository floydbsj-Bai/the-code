import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readBuildIdentity, normalizeBuildIdentity, readGitHead, describeBuild } from '../src/build-identity.mjs';
import { createBuildInfo, parseBuildArguments, preflightInputs } from '../scripts/build-portable.mjs';
import { listBuilds, formatBuildTable } from '../scripts/list-builds.mjs';

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-build-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const COMMIT = 'a'.repeat(40);

test('packaged build-info is read back as a distinguishable identity for the About page', async t => {
  const root = await directory(t);
  const info = createBuildInfo({ appPackage: { version: '0.2.0', theCodeBuild: { channel: 'candidate', tag: 'claude-c1' } },
    git: { commit: COMMIT, branch: 'main', dirty: false, source: 'git' }, now: new Date('2026-11-10T18:34:56Z'), electronVersion: '44.8.0' });
  assert.equal(info.buildId, 'claude-c1.20261110-1834');
  assert.equal(info.channel, 'candidate');
  assert.equal(info.display, '0.2.0 候选版 · claude-c1.20261110-1834 · 源码 aaaaaaa');
  await fs.writeFile(path.join(root, 'build-info.json'), JSON.stringify(info));
  const identity = readBuildIdentity({ clientRoot: root, fallbackVersion: '0.1.0' });
  assert.equal(identity.source, 'package');
  assert.equal(identity.version, '0.2.0');
  assert.equal(identity.channelLabel, '候选版');
  assert.equal(identity.git.shortCommit, 'aaaaaaa');
  assert.equal(identity.builtAt, '2026-11-10T18:34:56.000Z');
  assert.ok(Object.isFrozen(identity));
});

test('development mode falls back to the source commit and never claims a published build', async t => {
  const root = await directory(t);
  await fs.mkdir(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
  await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(root, '.git', 'packed-refs'), `# pack-refs\n${COMMIT} refs/heads/main\n`);
  const identity = readBuildIdentity({ clientRoot: root, fallbackVersion: '0.2.0' });
  assert.equal(identity.source, 'development');
  assert.equal(identity.channel, 'development');
  assert.equal(identity.buildId, null);
  assert.equal(identity.git.commit, COMMIT);
  assert.equal(identity.git.branch, 'main');
  assert.equal(identity.display, '0.2.0 开发版 · 源码直接运行 · 源码 aaaaaaa');
  const loose = 'b'.repeat(40);
  await fs.writeFile(path.join(root, '.git', 'refs', 'heads', 'main'), loose + '\n');
  assert.equal(readGitHead(root).commit, loose);
  // 没有 .git（例如从归档离线重建）也能正常给出身份。
  await fs.rm(path.join(root, '.git'), { recursive: true });
  assert.equal(readBuildIdentity({ clientRoot: root, fallbackVersion: '0.2.0' }).git.commit, null);
});

test('malformed build info cannot inject text and degrades to safe defaults', () => {
  const identity = normalizeBuildIdentity({ version: '<b>1</b>', channel: 'nightly', buildId: 'x y<script>', git: { commit: 'zz', dirty: 'yes' } }, { fallbackVersion: '0.2.0' });
  assert.equal(identity.version, '0.2.0');
  assert.equal(identity.channel, 'stable');
  assert.equal(identity.buildId, null);
  assert.equal(identity.git.commit, null);
  assert.equal(identity.git.dirty, null);
  assert.equal(describeBuild({ ...identity, git: { shortCommit: 'abcdef1', dirty: true } }), '0.2.0 正式版 · 源码 abcdef1（含未提交修改）');
});

test('build info rejects unknown channels and unsafe tags; package version 0.2.0 is the candidate identity', async () => {
  assert.throws(() => createBuildInfo({ appPackage: { version: '0.2.0' }, channel: 'beta' }), /stable 或 candidate/);
  assert.throws(() => createBuildInfo({ appPackage: { version: '0.2.0' }, tag: '../evil' }), /构建标识/);
  assert.throws(() => createBuildInfo({ appPackage: { version: 'latest' } }), /version/);
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.2.0');
  assert.deepEqual(pkg.theCodeBuild, { channel: 'candidate', tag: 'claude-c1' });
  assert.match(createBuildInfo({ appPackage: pkg, git: null }).buildId, /^claude-c1\.\d{8}-\d{4}$/);
});

test('builder arguments are explicit and errors say what to do', () => {
  assert.deepEqual(parseBuildArguments([]), {});
  const destination = path.join(os.tmpdir(), 'x');
  assert.deepEqual(parseBuildArguments(['--destination', destination, '--channel', 'candidate']), { destination, channel: 'candidate' });
  assert.throws(() => parseBuildArguments(['--destination', 'relative']), /绝对路径/);
  assert.throws(() => parseBuildArguments(['--force']), /不认识的参数/);
  assert.throws(() => parseBuildArguments(['--tag']), /需要一个值/);
  assert.throws(() => parseBuildArguments(['--tag', 'a', '--tag', 'b']), /参数重复/);
  assert.match(parseBuildArguments(['--help']).help, /用法/);
});

test('preflight lists every missing offline input at once', async t => {
  const root = await directory(t), client = path.join(root, 'independent-client');
  await fs.mkdir(client);
  await fs.writeFile(path.join(client, 'package.json'), '{}');
  await assert.rejects(preflightInputs(client), error => {
    assert.match(error.message, /打包输入不完整/);
    assert.match(error.message, /bai-agent\.exe/);
    assert.match(error.message, /Electron 运行时/);
    assert.match(error.message, /不要联网下载或重新编译/);
    assert.doesNotMatch(error.message, /应用 package\.json/);
    return true;
  });
});

test('list-builds reports version, channel, size and runtime data without deleting anything', async t => {
  const root = await directory(t);
  const write = async (relative, value) => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  await write('TheCode-old/manifest.json', { version: '0.1.0', builtAt: '2026-10-01T00:00:00.000Z', files: [{ path: 'a', size: 1024 }] });
  await write('TheCode-old/data/profiles.json', 'x'.repeat(10));
  await write('claude-c1/manifest.json', { version: '0.2.0', builtAt: '2026-11-10T18:00:00.000Z', build: { channel: 'candidate', buildId: 'claude-c1.20261110-1800' }, files: [{ path: 'a', size: 2048 }] });
  await write('claude-c1/resources/app/build-info.json', { version: '0.2.0', channel: 'candidate', buildId: 'claude-c1.20261110-1800', builtAt: '2026-11-10T18:00:00.000Z', git: { commit: COMMIT } });
  await write('broken/BUILD-INCOMPLETE.json', '{}');
  await write('broken/IndependentAgent.exe', 'MZ');
  await write('not-a-build/readme.txt', 'hello');
  const before = await fs.readdir(root);
  const report = await listBuilds(root);
  assert.deepEqual(report.builds.map(build => [build.name, build.version, build.channel, build.state]), [
    ['TheCode-old', '0.1.0', null, 'complete'],
    ['claude-c1', '0.2.0', 'candidate', 'complete'],
    ['broken', null, null, 'incomplete'],
  ]);
  assert.equal(report.builds[0].hasData, true);
  assert.equal(report.builds[0].dataBytes, 10);
  assert.equal(report.builds[1].commit, COMMIT);
  assert.match(formatBuildTable(report), /含 data/);
  assert.deepEqual(await fs.readdir(root), before);
  await assert.rejects(listBuilds('relative'), /绝对路径/);
});
