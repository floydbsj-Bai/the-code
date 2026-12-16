// P 项测试：项目成为独立实体、连接身份与工作目录解耦、schema1 存量无损迁移。
// 对应验收意见001：P-01（项目独立实体、改名移位可重新指向、不再与地址＋模型焊死、存量迁移）、P-02（同名项目多挂载的数据结构）、P-05（路径属设备本地挂载）。
// 青所写测试（非产品代码）。运行：node --test test/projects.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { ProfileStore } from '../src/profile-store.mjs';
import { profileId } from '../src/policy.mjs';

const oldProfileId = (s) => 'p-' + createHash('sha256')
  .update(JSON.stringify([s.baseUrl, s.model, s.workspacePath])).digest('hex').slice(0, 24);

async function tmpRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-proj-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('P-01 身份解耦：profileId 只由地址＋模型决定', () => {
  const a = profileId({ baseUrl: 'https://r.example', model: 'm1', workspacePath: '/x/a' });
  const b = profileId({ baseUrl: 'https://r.example', model: 'm1', workspacePath: '/y/b' });
  const c = profileId({ baseUrl: 'https://r.example', model: 'm2', workspacePath: '/x/a' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^p-[a-f0-9]{24}$/);
});

test('P-01 新语义：同连接换目录不换身份、会话保留、项目随之切换', async (t) => {
  const root = await tmpRoot(t);
  const dirA = path.join(root, 'proj-alpha'); const dirB = path.join(root, 'proj-beta');
  await fs.mkdir(dirA); await fs.mkdir(dirB);
  const data = path.join(root, 'data');
  const store = await new ProfileStore(data).init();
  const s = { baseUrl: 'https://r.example', model: 'm1' };
  const r1 = await store.configure({ ...s, workspacePath: dirA });
  const id1 = r1.id; const proj1 = r1.projectId;    // 记录对象会被后续 configure 原地更新，先快照标量
  await store.addThread(r1, { id: 'thread-1', modelProvider: 'bai_relay' });
  const r2 = await store.configure({ ...s, workspacePath: dirB });
  assert.equal(r2.id, id1);                         // 身份不变
  assert.equal(r2.threads.length, 1);               // 会话不丢
  assert.equal(r2.threads[0].id, 'thread-1');
  assert.notEqual(r2.projectId, proj1);             // 项目切换
  const projects = store.listProjects();
  assert.equal(projects.length, 2);
  assert.deepEqual(projects.map(p => p.name).sort(), ['proj-alpha', 'proj-beta']);
});

test('P-01/P-02 项目操作：新建、改名、重新指向、引用中不可删', async (t) => {
  const root = await tmpRoot(t);
  const dirA = path.join(root, 'one'); const dirC = path.join(root, 'moved-here');
  await fs.mkdir(dirA); await fs.mkdir(dirC);
  const store = await new ProfileStore(path.join(root, 'data')).init();
  const rec = await store.configure({ baseUrl: 'https://r.example', model: 'm1', workspacePath: dirA });
  const pid = rec.projectId;
  await assert.rejects(() => store.removeProject(pid));        // 被连接引用，拒绝删
  await store.renameProject(pid, '我的项目');
  assert.equal(store.listProjects().find(p => p.id === pid).name, '我的项目');
  await store.repointProject(pid, dirC);                        // 文件夹移位后重新指向
  const after = store.listProjects().find(p => p.id === pid);
  assert.equal(after.mounts.local, await fs.realpath(dirC));
  assert.equal(store.selected.settings.workspacePath, await fs.realpath(dirC)); // 执行目录跟随挂载
  const extra = await store.createProject({ name: '闲置项目', path: dirA });
  await store.removeProject(extra.id);                          // 未被引用，可删
  assert.equal(store.listProjects().some(p => p.id === extra.id), false);
});

test('B2 移除项目查会话引用：连接已切走但会话仍引用时拒绝（含归档会话）', async (t) => {
  const root = await tmpRoot(t);
  const dirA = path.join(root, 'ref-a'); const dirB = path.join(root, 'ref-b');
  await fs.mkdir(dirA); await fs.mkdir(dirB);
  const store = await new ProfileStore(path.join(root, 'data')).init();
  const s = { baseUrl: 'https://r.example', model: 'm1' };
  const r1 = await store.configure({ ...s, workspacePath: dirA });
  const pidA = r1.projectId;
  await store.addThread(r1, { id: 'thread-ref', modelProvider: 'bai_relay' });
  assert.equal(r1.threads[0].projectId, pidA);
  await store.configure({ ...s, workspacePath: dirB });   // 连接切到 B，会话仍属 A
  assert.notEqual(store.selected.projectId, pidA);
  await assert.rejects(() => store.removeProject(pidA), /仍被 1 条会话引用/);
  assert.ok(store.listProjects().some(p => p.id === pidA), '被拒后项目登记必须保留');

  store.selected.threads.find(thread => thread.id === 'thread-ref').archived = true;
  await store.save();
  await assert.rejects(() => store.removeProject(pidA), /仍被 1 条会话引用/);
  assert.ok(store.listProjects().some(p => p.id === pidA));
});

test('P-01 存量迁移：schema1 两连接（同地址模型、不同目录）合并为一连接两项目，会话不丢、旧目录改名保留', async (t) => {
  const root = await tmpRoot(t);
  const dirA = path.join(root, 'legacy-a'); const dirB = path.join(root, 'legacy-b');
  await fs.mkdir(dirA); await fs.mkdir(dirB);
  const data = path.join(root, 'data');
  const sA = { baseUrl: 'https://r.example', model: 'm1', workspacePath: dirA };
  const sB = { baseUrl: 'https://r.example', model: 'm1', workspacePath: dirB };
  const idA = oldProfileId(sA); const idB = oldProfileId(sB);
  const recA = { id: idA, settings: sA, threads: [{ id: 't-a', title: '甲', createdAt: '2026-10-01T00:00:00.000Z' }], createdAt: '2026-10-01T00:00:00.000Z' };
  const recB = { id: idB, settings: sB, threads: [{ id: 't-b', title: '乙', createdAt: '2026-10-02T00:00:00.000Z' }], createdAt: '2026-10-02T00:00:00.000Z' };
  await fs.mkdir(path.join(data, 'profiles', idA), { recursive: true });
  await fs.mkdir(path.join(data, 'profiles', idB), { recursive: true });
  for (const [id, rec] of [[idA, recA], [idB, recB]]) {
    await fs.writeFile(path.join(data, 'profiles', id, 'bai-profile.json'),
      JSON.stringify({ schema: 1, product: 'bai-independent-agent', id, settings: rec.settings }, null, 2));
  }
  await fs.writeFile(path.join(data, 'profiles.json'),
    JSON.stringify({ schema: 1, profiles: { [idA]: recA, [idB]: recB }, selected: idA }, null, 2));

  const store = await new ProfileStore(data).init();
  assert.equal(store.index.schema, 2);
  const records = Object.values(store.index.profiles);
  assert.equal(records.length, 1);                              // 合并为一个连接
  const merged = records[0];
  assert.equal(merged.id, profileId(sA));                       // 新身份（不含路径）
  assert.deepEqual(merged.threads.map(x => x.id).sort(), ['t-a', 't-b']); // 会话全保留
  assert.equal(store.listProjects().length, 2);                 // 两目录各成一个项目
  assert.equal(merged.projectId, store.listProjects().find(p => p.mounts.local === dirA).id); // selected 取旧 selected 的项目
  const names = await fs.readdir(path.join(data, 'profiles'));
  assert.ok(names.includes(idA + '.legacy'));                   // 旧目录改名保留，没删
  assert.ok(names.includes(idB + '.legacy'));
  assert.ok(names.includes(merged.id));                         // 新目录已建
  const marker = JSON.parse(await fs.readFile(path.join(data, 'profiles', merged.id, 'bai-profile.json'), 'utf8'));
  assert.equal(marker.id, merged.id);
  // 迁移结果可被重新打开（二次 init 走 schema2 校验通过）
  const again = await new ProfileStore(data).init();
  assert.equal(Object.values(again.index.profiles).length, 1);
});
