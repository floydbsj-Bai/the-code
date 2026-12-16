import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { testHost } from './helpers.mjs';

test('device identity uses the hostname until a device is registered', async t => {
  const { host, root } = await testHost(t);

  assert.equal(host.state().device.name, os.hostname());
  assert.equal(host.state().device.registered, false);

  const identity = { id: 'dev_f903a7022927c7d4a8c5', name: '墟昼' };
  await fs.writeFile(path.join(root, 'device-identity.json'), JSON.stringify(identity), 'utf8');

  assert.deepEqual(host.state().device, { ...identity, registered: true });
});
