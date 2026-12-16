import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { WriterLimits, writerCapacity, MAX_WRITERS } from '../src/host/writer-limits.mjs';
import { testHost, testDirectory } from './helpers.mjs';

const GiB = 1024 ** 3;
const device = (cores, ram, free = ram / 2) => ({
  parallelism: () => cores, total: () => ram * GiB, free: () => free * GiB,
});

test('automatic admission scales with CPU and RAM, with an absolute ceiling and a reserve for additional work', () => {
  for (const [cores, ram, expected] of [[1, 4, 1], [16, 16, 1], [8, 32, 3], [4, 128, 2], [32, 64, 7], [256, 1024, MAX_WRITERS]]) {
    assert.equal(writerCapacity('auto', 0, device(cores, ram)).limit, expected);
    assert.equal(writerCapacity('auto', expected, device(cores, ram)).blocked, 'limit');
  }
  assert.equal(writerCapacity(8, 0, device(8, 32, 0.25)).blocked, 'memory');
  assert.equal(writerCapacity(8, 0, device(8, 32, 1)).blocked, null);
  assert.equal(writerCapacity(8, 1, device(8, 32, 1)).blocked, 'memory');
  assert.equal(writerCapacity(8, 1, device(8, 32, 3)).blocked, null);
  assert.equal(writerCapacity(8, 1, device(8, 32, NaN)).blocked, 'memory');
});

test('machine-local preferences are persisted only on request, invalid values cannot raise the limit', async t => {
  const { host, root } = await testHost(t, { memoryBudget: device(12, 64) });
  const file = path.join(root, 'write-concurrency.json');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(host.state().writeConcurrency.limit, 1);
  for (const setting of [0, -1, 1.5, '4', null, MAX_WRITERS + 1, {}, true]) {
    await assert.rejects(host.invoke('setWriteConcurrency', { setting }), /整数/);
  }
  assert.equal((await host.invoke('setWriteConcurrency', { setting: 'auto' })).limit, 6);
  const restored = new WriterLimits(root, undefined, device(4, 32));
  await restored.init();
  assert.equal(restored.view(0).limit, 2);
  await host.invoke('setWriteConcurrency', { setting: 5 });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { setting: 5 });
  await restored.init();
  assert.equal(restored.view(0).limit, 5);
  const pinned = new WriterLimits(root, 2, device(8, 64));
  await pinned.init();
  assert.equal(pinned.view(0).limit, 2);
  await assert.rejects(pinned.save({ setting: 4 }), /启动参数/);
});

test('unreadable capacity file keeps automatic startup conservative and preserves the original', async t => {
  const root = await testDirectory(t);
  const file = path.join(root, 'write-concurrency.json');
  await fs.writeFile(file, '{');
  const limits = new WriterLimits(root);
  await limits.init();
  assert.equal(limits.view(0).limit, 1);
  assert.match(limits.view(0).issue, /未能读取/);
  await assert.rejects(limits.save({ setting: 4 }), /未能读取/);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
});
