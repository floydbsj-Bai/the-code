import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { restoreWindowState, readWindowState, saveWindowState } from '../desktop/window-state.mjs';

const primary = { x: 0, y: 0, width: 1920, height: 1040 };
test('restore keeps a negative-coordinate monitor and recovers a removed monitor', () => {
  const saved = { bounds: { x: -1600, y: 70, width: 1200, height: 800 }, maximized: true };
  assert.deepEqual(restoreWindowState(saved, [primary, { x: -1920, y: 0, width: 1920, height: 1080 }]), saved);
  const restored = restoreWindowState(saved, [primary]);
  assert.equal(restored.bounds.x, 360);
  assert.equal(restored.bounds.y, 120);
  assert.equal(restored.maximized, true);
});

test('restore fits small displays, clamped edges and malformed geometry', () => {
  assert.deepEqual(restoreWindowState({ bounds: { x: 900, y: 500, width: 1600, height: 1200 } }, [{ x: 0, y: 0, width: 1024, height: 600 }]).bounds, { x: 0, y: 0, width: 1024, height: 600 });
  assert.deepEqual(restoreWindowState({ bounds: { x: 50, y: NaN, width: -1, height: 900 } }, [primary]).bounds, { x: 320, y: 95, width: 1280, height: 850 });
  assert.deepEqual(restoreWindowState({ bounds: { x: 1880, y: 1000, width: 200, height: 100 } }, [primary]).bounds, { x: 1060, y: 400, width: 860, height: 640 });
});

test('window preference survives save/reload and corrupt preferences recover without auth data', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-window-'));
  try {
    const file = path.join(root, 'desktop', 'window-state.json');
    const value = { bounds: { x: 80, y: 90, width: 1100, height: 750 }, maximized: false, apiKey: 'must-not-save' };
    await saveWindowState(file, value);
    assert.deepEqual(await readWindowState(file, [primary]), { bounds: value.bounds, maximized: false });
    assert.equal((await fs.readFile(file, 'utf8')).includes('must-not-save'), false);
    await fs.writeFile(file, '{broken');
    assert.equal((await readWindowState(file, [primary])).bounds.width, 1280);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
