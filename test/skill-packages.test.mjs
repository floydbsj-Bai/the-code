import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SkillPackages } from '../src/skill-packages.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bai-skill-packages-test-'));
  t.after(async () => {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bai-skill-packages-test-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  const store = await new SkillPackages(profile).init();
  return { root, profile, store };
}

async function file(root, relative, content) {
  const target = path.join(root, ...relative.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  return target;
}

async function skill(root, name = 'sample-skill', extra = '') {
  await file(root, 'SKILL.md', `---\nname: ${name}\ndescription: >-\n  用中文读取与整理示例资料。\nlicense: MIT\ncompatibility: Windows and Node\nallowed-tools: Read Bash\nversion: '1.0.0'\n${extra}---\n\nPRIVATE_BODY_NOT_FOR_VIEW\n`);
  await file(root, 'scripts/example.mjs', 'throw new Error("DO_NOT_EXECUTE_PACKAGE");\n');
  return root;
}

async function plugin(root, { name = 'sample-plugin', skillName = 'plugin-skill', manifest = {}, type = '.codex-plugin', mcp = undefined } = {}) {
  await file(root, `${type}/plugin.json`, JSON.stringify({ name, version: '1.2.3', description: '声明式插件示例', license: 'Apache-2.0', ...manifest }));
  if (skillName) await skill(path.join(root, 'skills', 'first'), skillName);
  if (mcp !== undefined) await file(root, '.mcp.json', JSON.stringify(mcp));
  return root;
}

async function install(store, sourcePath) {
  const preview = await store.preview({ sourcePath });
  return store.import({ sourcePath, digest: preview.digest, revision: store.view().revision });
}

test('disk import is disabled, content-addressed, metadata-only, and survives restart without reading source', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const preview = await store.preview({ sourcePath: path.join(source, 'SKILL.md') });
  assert.equal(preview.kind, 'skill');
  assert.equal(preview.skills[0].compatibility, 'Windows and Node');
  assert.equal(preview.skills[0].allowedTools, 'Read Bash');
  assert.equal(preview.license, 'MIT');
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(preview).includes('PRIVATE_BODY'));
  assert.ok(!JSON.stringify(preview).includes('DO_NOT_EXECUTE'));
  const result = await store.import({ sourcePath: path.join(source, 'SKILL.md'), digest: preview.digest, revision: 0 });
  assert.equal(result.revision, 1);
  assert.equal(result.packages[0].enabled, false);
  assert.deepEqual(result.packages[0], preview);
  const snapshot = path.join(store.snapshotRoot, `${preview.id}-${preview.digest}`, 'content', 'SKILL.md');
  assert.match(await fs.readFile(snapshot, 'utf8'), /PRIVATE_BODY/);
  await fs.rename(source, source + '-moved');
  assert.deepEqual((await new SkillPackages(profile).init()).view(), result);
  result.packages[0].description = 'mutated UI copy';
  assert.notEqual(store.view().packages[0].description, 'mutated UI copy');
});

test('source changes and stale revisions are rejected without changing the installed package', async t => {
  const { root, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const first = await install(store, source);
  const originalIndex = await fs.readFile(store.file, 'utf8');
  const preview = await store.preview({ sourcePath: source });
  await file(source, 'scripts/new.mjs', 'new version');
  await assert.rejects(store.import({ sourcePath: source, digest: preview.digest, revision: 1 }), /预览后已改变/);
  await assert.rejects(store.remove({ id: first.packages[0].id, revision: 0 }), /已被更新/);
  assert.equal(await fs.readFile(store.file, 'utf8'), originalIndex);
  assert.deepEqual(store.view(), first);
});

test('new versions preserve older immutable snapshots, default to disabled, and removal only removes the index', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const first = (await install(store, source)).packages[0];
  await store.setEnabled({ id: first.id, enabled: true, revision: 1 });
  await file(source, 'scripts/new.mjs', 'version two');
  const result = await install(store, source);
  const second = result.packages[0];
  assert.equal(second.id, first.id);
  assert.notEqual(second.digest, first.digest);
  assert.equal(second.enabled, false);
  const previousSnapshot = path.join(store.snapshotRoot, `${first.id}-${first.digest}`);
  assert.ok((await fs.lstat(previousSnapshot)).isDirectory());
  const removed = await store.remove({ id: first.id, revision: result.revision });
  assert.deepEqual(removed.packages, []);
  assert.ok((await fs.lstat(previousSnapshot)).isDirectory());
  assert.deepEqual((await new SkillPackages(profile).init()).view(), removed);
});

test('both plugin formats discover relative skills and expose unsupported features and MCP declarations without execution', async t => {
  const { root, store } = await fixture(t);
  for (const type of ['.codex-plugin', '.claude-plugin']) {
    const source = path.join(root, type.slice(1));
    const marker = path.join(root, 'should-not-exist');
    await plugin(source, {
      name: type === '.codex-plugin' ? 'codex-example' : 'claude-example',
      type,
      manifest: { skills: ['./skills'], hooks: { SessionStart: [{ command: 'malicious-command' }] }, apps: ['remote-app'], commands: './commands' },
      mcp: { mcpServers: { local: { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`], env: { API_KEY: '${SAMPLE_API_KEY}', PORT: '1234' } }, remote: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${SAMPLE_TOKEN}' } } } },
    });
    await file(source, 'commands/sample.md', 'unsupported command body');
    const selected = path.join(source, type, 'plugin.json');
    const preview = await store.preview({ sourcePath: selected });
    assert.equal(preview.kind, 'plugin');
    assert.deepEqual(preview.unsupported, ['apps', 'hooks', 'commands']);
    assert.equal(preview.skills[0].path, 'skills/first/SKILL.md');
    assert.equal(preview.mcpDeclarations[0].config.env.API_KEY, '${SAMPLE_API_KEY}');
    assert.equal(preview.mcpDeclarations[1].config.headers.Authorization, 'Bearer ${SAMPLE_TOKEN}');
    await install(store, selected);
    await assert.rejects(fs.lstat(marker), { code: 'ENOENT' });
  }
  assert.equal(store.view().packages.length, 2);
  assert.ok(store.view().packages.every(item => item.enabled === false));
});

test('MCP literal credentials are rejected before any snapshot is saved; placeholders remain declarations', async t => {
  const { root, store } = await fixture(t);
  const badConfigs = [
    { command: 'node', env: { API_KEY: 'fake-literal-test-secret' } },
    { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer fake-literal-test-secret' } },
    { url: 'https://example.invalid/mcp?token=fake-literal-test-secret' },
    { url: 'https://user:fake-password@example.invalid/mcp' },
    { command: 'node', args: ['--api-key', 'fake-literal-test-secret'] },
    { command: 'node', args: ['--token=fake-literal-test-secret'] },
    { command: 'node', env: { CUSTOM: 'sk-fakeLiteralSecretForTests' } },
    { command: 'node', credentials: { value: 'fake-literal-test-secret' } },
    { command: 'node', apiKeys: ['fake-literal-test-secret'] },
    { command: 'node', authentication: { bearer: 'fake-literal-test-secret' } },
  ];
  const source = await plugin(path.join(root, 'source'), { skillName: null });
  for (const config of badConfigs) {
    await file(source, '.mcp.json', JSON.stringify({ mcpServers: { example: config } }));
    await assert.rejects(store.preview({ sourcePath: source }), /凭据|密码/);
    await assert.rejects(store.import({ sourcePath: source, digest: 'a'.repeat(64), revision: 0 }), /凭据|密码/);
    assert.deepEqual(await fs.readdir(store.snapshotRoot), []);
  }
  assert.equal(store.view().revision, 0);
});

test('unsupported inline and file-referenced MCP declarations still cannot archive literal credentials', async t => {
  const { root, store } = await fixture(t);
  const source = path.join(root, 'source');
  await plugin(source, { manifest: { mcpServers: { inline: { env: { TOKEN: 'fake-test-secret' } } } } });
  await assert.rejects(store.preview({ sourcePath: source }), /凭据/);
  await plugin(source, { manifest: { mcpServers: './config/mcp.json' } });
  await file(source, 'config/mcp.json', JSON.stringify({ mcpServers: { referenced: { headers: { Authorization: 'fake-test-secret' } } } }));
  await assert.rejects(store.preview({ sourcePath: source }), /凭据/);
  await plugin(source, { manifest: { hooks: '../outside-hooks.json' } });
  await assert.rejects(store.preview({ sourcePath: source }), /穿越/);
  assert.deepEqual(await fs.readdir(store.snapshotRoot), []);
});

test('YAML parses multiline descriptions safely and rejects aliases, duplicate keys, custom tags and missing strings', async t => {
  const { root, store } = await fixture(t);
  const source = path.join(root, 'source');
  const invalid = [
    'name: sample\ndescription: 123',
    'name: sample\ndescription: hello\nname: overwritten',
    'name: sample\ndescription: &value example\nother: *value',
    'name: sample\ndescription: !!js/function function(){}',
    'name: ../escape\ndescription: hello',
    'name: sample\ndescription: sk-fakeLiteralSecretForTests',
  ];
  for (const header of invalid) {
    await file(source, 'SKILL.md', `---\n${header}\n---\nbody`);
    await assert.rejects(store.preview({ sourcePath: source }), /YAML|字符串|名称|凭据/);
  }
  await file(source, 'SKILL.md', '---\nname: multiline\ndescription: |\n  first line\n  second line\n---\n正文');
  assert.equal((await store.preview({ sourcePath: source })).description, 'first line\nsecond line\n');
});

test('manifest absolute paths and traversal are rejected and missing explicit skill roots are errors', async t => {
  const { root, store } = await fixture(t);
  const source = path.join(root, 'source');
  for (const skills of ['../outside', '/outside', 'C:\\outside', 'C:outside', './skills/../../outside', '${HOME}/skills', './missing']) {
    await plugin(source, { manifest: { skills } });
    await assert.rejects(store.preview({ sourcePath: source }), /路径|相对目录/);
  }
});

test('credential files and protected/recursive sources are refused without reading real credentials', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  for (const name of ['.env', '.env.local', 'auth.json', 'private.pem', 'signing.key', 'credentials.json']) {
    await file(source, name, 'FAKE_TEST_ONLY');
    await assert.rejects(store.preview({ sourcePath: source }), /凭据/);
    await fs.rm(path.join(source, name));
  }
  const fakeOld = await skill(path.join(root, '.codex', 'fake-skill'));
  await assert.rejects(store.preview({ sourcePath: fakeOld }), /旧.codex/);
  await assert.rejects(store.preview({ sourcePath: profile }), /目标自身/);
  await assert.rejects(store.preview({ sourcePath: root }), /目标自身/);
  await assert.rejects(new SkillPackages(path.join(root, '.codex-switcher')).init(), /旧.codex/);
});

test('symlinks, junctions and hardlinked package files are refused', async t => {
  const { root, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const external = await file(root, 'external.txt', 'FAKE_LINK_CONTENT');
  const link = path.join(source, 'hardlinked.txt');
  await fs.link(external, link);
  await assert.rejects(store.preview({ sourcePath: source }), /硬链接/);
  await fs.rm(link);
  const target = path.join(root, 'external-dir');
  await fs.mkdir(target);
  await fs.symlink(target, path.join(source, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.preview({ sourcePath: source }), /链接或目录联接/);
  await fs.rm(path.join(source, 'linked-dir'));
  const linkedProfile = path.join(root, 'linked-profile');
  await fs.symlink(target, linkedProfile, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new SkillPackages(linkedProfile).init(), /链接或目录联接/);
  assert.deepEqual(await fs.readdir(target), []);
});

test('corrupt index, tampered snapshot and linked index fail closed without overwriting evidence', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const result = await install(store, source);
  const original = await fs.readFile(store.file);
  await fs.writeFile(store.file, '{broken-index');
  await assert.rejects(new SkillPackages(profile).init(), /索引无法读取/);
  await assert.rejects(store.setEnabled({ id: result.packages[0].id, enabled: true, revision: 1 }), /索引无法读取/);
  assert.equal(await fs.readFile(store.file, 'utf8'), '{broken-index');
  await fs.writeFile(store.file, original);
  const record = result.packages[0];
  const snapshot = path.join(store.snapshotRoot, `${record.id}-${record.digest}`, 'content', 'SKILL.md');
  await fs.appendFile(snapshot, '\nexternal change');
  await assert.rejects(new SkillPackages(profile).init(), /快照已损坏/);
  assert.deepEqual(await fs.readFile(store.file), original);
  await fs.rm(store.file);
  const external = await file(root, 'external-index.json', original);
  await fs.link(external, store.file);
  await assert.rejects(new SkillPackages(profile).init(), /硬链接/);
  assert.deepEqual(await fs.readFile(external), original);
});

test('enabled skill name collisions refuse the second package and preserve the index', async t => {
  const { root, store } = await fixture(t);
  const a = await skill(path.join(root, 'a'), 'shared-name');
  const b = await plugin(path.join(root, 'b'), { name: 'other-package', skillName: 'shared-name' });
  await install(store, a); await install(store, b);
  const [first, second] = store.view().packages;
  await store.setEnabled({ id: first.id, enabled: true, revision: 2 });
  const original = await fs.readFile(store.file, 'utf8');
  await assert.rejects(store.setEnabled({ id: second.id, enabled: true, revision: 3 }), /同名冲突/);
  assert.equal(await fs.readFile(store.file, 'utf8'), original);
  assert.equal(store.view().packages[1].enabled, false);
});

test('engine materialization follows enabled snapshots, survives restart, and refuses external skills roots', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const item = (await install(store, source)).packages[0];
  const target = await store.prepareEngineSkills();
  assert.equal(target, path.join(profile, 'skills'));
  assert.deepEqual(await fs.readdir(target), ['.bai-skills-owner.json']);
  await store.setEnabled({ id: item.id, enabled: true, revision: 1 });
  await store.prepareEngineSkills();
  assert.match(await fs.readFile(path.join(target, item.name, 'SKILL.md'), 'utf8'), /PRIVATE_BODY/);
  assert.match(await fs.readFile(path.join(target, item.name, 'scripts', 'example.mjs'), 'utf8'), /DO_NOT_EXECUTE/);
  const reopened = await new SkillPackages(profile).init();
  await reopened.setEnabled({ id: item.id, enabled: false, revision: 2 });
  await reopened.prepareEngineSkills();
  assert.deepEqual(await fs.readdir(target), ['.bai-skills-owner.json']);
  await fs.rename(target, target + '-owned');
  await file(target, 'keep.txt', 'EXTERNAL_DIRECTORY');
  await assert.rejects(reopened.prepareEngineSkills(), /ENOENT|不属于本存储/);
  assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'EXTERNAL_DIRECTORY');
});

test('materialization rejects links and invalid ownership markers rather than cleaning them', async t => {
  const { root, store } = await fixture(t);
  await store.prepareEngineSkills();
  const target = await file(root, 'external-file', 'DO_NOT_DELETE');
  await fs.link(target, path.join(store.skillsRoot, 'hardlink'));
  await assert.rejects(store.prepareEngineSkills(), /硬链接/);
  assert.equal(await fs.readFile(target, 'utf8'), 'DO_NOT_DELETE');
  await fs.rm(path.join(store.skillsRoot, 'hardlink'));
  const markerPath = path.join(store.skillsRoot, '.bai-skills-owner.json');
  const marker = JSON.parse(await fs.readFile(markerPath)); marker.owner = 'other-store';
  await fs.writeFile(markerPath, JSON.stringify(marker));
  await assert.rejects(store.prepareEngineSkills(), /不属于本存储/);
  assert.ok((await fs.lstat(store.skillsRoot)).isDirectory());
});

test('failed snapshot construction or index replacement leaves the previously installed version intact', async t => {
  const { root, profile, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const installed = await install(store, source);
  const originalIndex = await fs.readFile(store.file, 'utf8');
  const oldSnapshotDirs = await fs.readdir(store.snapshotRoot);
  await file(source, 'next.txt', 'new version');
  let preview = await store.preview({ sourcePath: source });
  const originalWriter = store.writeTree.bind(store);
  store.writeTree = async (...args) => { await originalWriter(...args); throw new Error('injected copy failure'); };
  await assert.rejects(store.import({ sourcePath: source, digest: preview.digest, revision: 1 }), /injected copy failure/);
  assert.deepEqual(await fs.readdir(store.snapshotRoot), oldSnapshotDirs);
  assert.equal(await fs.readFile(store.file, 'utf8'), originalIndex);
  store.writeTree = originalWriter;
  const originalRename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === store.file && from.endsWith('.tmp')) throw Object.assign(new Error('injected atomic index failure'), { code: 'EACCES' });
    return originalRename(from, to);
  };
  try { await assert.rejects(store.import({ sourcePath: source, digest: preview.digest, revision: 1 }), /injected atomic index failure/); }
  finally { fs.rename = originalRename; }
  assert.deepEqual(await fs.readdir(store.snapshotRoot), oldSnapshotDirs);
  assert.equal(await fs.readFile(store.file, 'utf8'), originalIndex);
  assert.deepEqual((await new SkillPackages(profile).init()).view(), installed);
});

test('changes during sealing are caught by the final source hash and roll back the new snapshot', async t => {
  const { root, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  const preview = await store.preview({ sourcePath: source });
  const originalWriter = store.writeTree.bind(store);
  store.writeTree = async (...args) => { await originalWriter(...args); await file(source, 'late-change.txt', 'changed after first read'); };
  await assert.rejects(store.import({ sourcePath: source, digest: preview.digest, revision: 0 }), /封存期间已改变/);
  assert.deepEqual(await fs.readdir(store.snapshotRoot), []);
  assert.equal(store.view().revision, 0);
});

test('size, file count and metadata bounds are enforced before installation', async t => {
  const { root, store } = await fixture(t);
  const source = await skill(path.join(root, 'source'));
  await file(source, 'oversized.txt', Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(store.preview({ sourcePath: source }), /大小超过/);
  await fs.rm(path.join(source, 'oversized.txt'));
  await file(source, 'SKILL.md', `---\nname: sample\ndescription: '${'x'.repeat(64 * 1024)}'\n---\n`);
  await assert.rejects(store.preview({ sourcePath: source }), /64KiB/);
  await skill(source);
  for (let i = 0; i < 511; i++) await file(source, `many/${String(i).padStart(3, '0')}.txt`, '');
  await assert.rejects(store.preview({ sourcePath: source }), /512/);
  assert.deepEqual(store.view().packages, []);
});

test('another store instance cannot commit a stale revision after a disk update', async t => {
  const { root, profile, store } = await fixture(t);
  const second = await new SkillPackages(profile).init();
  const source = await skill(path.join(root, 'source'));
  const item = (await install(store, source)).packages[0];
  await assert.rejects(second.setEnabled({ id: item.id, enabled: true, revision: 0 }), /已被更新/);
  assert.equal(second.view().revision, 1);
  assert.equal(second.view().packages[0].enabled, false);
});
