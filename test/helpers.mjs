import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';
import { SqliteStore } from '../src/v3/sqlite-store.mjs';

const TEST_ROOT = path.join(CLIENT_ROOT, 'test-results');
const fixture = fileURLToPath(new URL('./fixtures/app-server.mjs', import.meta.url));

async function createTestDirectory() {
  await fs.mkdir(TEST_ROOT, { recursive: true });
  return fs.mkdtemp(path.join(TEST_ROOT, 'case-'));
}

async function removeTestDirectory(dir) {
  const relative = path.relative(TEST_ROOT, dir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe test cleanup path');
  SqliteStore.closeAllUnder(dir);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export async function testDirectory(t) {
  const dir = await createTestDirectory();
  t.after(async () => {
    await removeTestDirectory(dir);
  });
  return dir;
}

export async function testHost(t, options = {}) {
  // Register one teardown so Windows closes the child before removing its cwd.
  const root = await createTestDirectory();
  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: fixture,
    engineVerifier: async () => {},
    transportFactory: ({ env, cwd }) => spawn(process.execPath, [fixture], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
    ...options,
  }).init();
  t.after(async () => { await host.close(); await removeTestDirectory(root); });
  const settings = { baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace'), apiKey: 'fake-test-key-do-not-use' };
  return { host, root, settings };
}

export async function waitFor(predicate, timeout = 3000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Timed out waiting for test condition');
}
