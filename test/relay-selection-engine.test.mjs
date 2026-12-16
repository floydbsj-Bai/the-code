import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { enginePackageDirectory, OFFICIAL_ENTRY } from '../src/engine-support.mjs';
import { CodexAppServerDriver } from '../src/host/engine-driver.mjs';
import { PROVIDER, renderConfig } from '../src/policy.mjs';
import { mockRelay, runTurn } from '../scripts/bench-engine.mjs';
import { testDirectory } from './helpers.mjs';

const binary = path.join(enginePackageDirectory(CLIENT_ROOT), OFFICIAL_ENTRY);
const available = process.platform === 'win32' && await fs.stat(binary).then(info => info.isFile(), () => false);

test('official app-server uses the selected relay for A → B → A with distinct fixture keys, one history and unchanged config', {
  skip: !available && 'Windows official engine cache is unavailable', timeout: 120000,
}, async t => {
  const root = await testDirectory(t);
  const received = [];
  const model = 'gpt-5.4';
  const targets = {};
  for (const name of ['A', 'B']) {
    const fixtureKey = 'local-benchmark-only-' + name;
    const relay = await mockRelay({
      fixtureKey, observe: payload => received.push({
        name, model: payload.model, previous: JSON.stringify(payload.input).includes('synthetic-first'),
      }),
    });
    targets[name] = { relay, fixtureKey };
  }
  const profile = { workspacePath: root, baseUrl: targets.A.relay.baseUrl, model, executionMode: 'read-only' };
  const config = renderConfig(profile);
  const options = { cwd: root, model, modelProvider: PROVIDER, approvalPolicy: 'never', sandbox: 'read-only',
    config: { 'features.default_mode_request_user_input': true } };
  let threadId;
  try {
    await fs.writeFile(path.join(root, 'config.toml'), config);
    for (const [turn, name] of ['A', 'B', 'A'].entries()) {
      const { relay, fixtureKey } = targets[name];
      const driver = new CodexAppServerDriver({ binary });
      try {
        await driver.connect({
          profileRoot: root, settings: { ...profile, baseUrl: relay.baseUrl }, apiKey: fixtureKey,
          secrets: [fixtureKey], routed: true,
        });
        const { thread } = threadId ? await driver.resumeThread({ ...options, threadId }) : await driver.startThread(options);
        threadId ??= thread.id;
        assert.equal(thread.id, threadId);
        assert.equal(thread.turns.length, turn);
        assert.equal(received.length, turn, 'opening and switching never send a message');
        await runTurn(driver, threadId, () => driver.startTurn({
          threadId, model, input: [{ type: 'text', text: turn ? 'synthetic-next-' + turn : 'synthetic-first', text_elements: [] }],
        }));
        assert.equal(await fs.readFile(path.join(root, 'config.toml'), 'utf8'), config);
      } finally { await driver.disconnect(); }
    }
    assert.deepEqual(received, ['A', 'B', 'A'].map(name => ({ name, model, previous: true })));
    assert.equal(targets.A.relay.requests.length, 2);
    assert.equal(targets.B.relay.requests.length, 1);
  } finally {
    await Promise.all(Object.values(targets).map(({ relay }) => relay.close()));
  }
});
