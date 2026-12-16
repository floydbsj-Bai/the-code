import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { detectKeyChanges } from '../ui-src/lib/change-notice.js';
import { projectApprovalAllowed } from '../src/host/project-approval.mjs';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { enginePackageDirectory, OFFICIAL_ENTRY } from '../src/engine-support.mjs';
import { CodexAppServerDriver } from '../src/host/engine-driver.mjs';
import { PROVIDER, renderConfig } from '../src/policy.mjs';
import { testDirectory } from './helpers.mjs';

test('2.19 detectKeyChanges stays silent when unchanged and flags permission upgrade, effort downgrade, and model switch with unique fingerprints', () => {
  const base = { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' };

  assert.equal(detectKeyChanges({ profileId: 'p1', threadId: 't1', baseline: base, next: { ...base } }), null);
  assert.equal(detectKeyChanges({ profileId: 'p1', threadId: 't1', baseline: null, next: { ...base } }), null);

  // Effort upgrade & permission downgrade do not nag.
  assert.equal(detectKeyChanges({
    profileId: 'p1',
    threadId: 't1',
    baseline: { model: 'gpt-6.3-astra', effort: 'low', permission: 'full' },
    next: { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' },
  }), null);

  const downgrade = detectKeyChanges({
    profileId: 'p1',
    threadId: 't1',
    baseline: base,
    next: { ...base, effort: 'low' },
  });
  assert.ok(downgrade);
  assert.equal(downgrade.tone, 'warning');
  assert.match(downgrade.summaryText, /思考档位将由 高思考 降至 低思考/);

  // Extended effort levels (none / minimal / max / ultra) are also detected on downgrade.
  assert.ok(detectKeyChanges({ profileId: 'p1', threadId: 't1', baseline: base, next: { ...base, effort: 'minimal' } }));
  assert.ok(detectKeyChanges({ profileId: 'p1', threadId: 't1', baseline: base, next: { ...base, effort: 'none' } }));
  assert.ok(detectKeyChanges({ profileId: 'p1', threadId: 't1', baseline: { ...base, effort: 'max' }, next: { ...base, effort: 'high' } }));

  const permUpgrade = detectKeyChanges({
    profileId: 'p1',
    threadId: 't1',
    baseline: base,
    next: { ...base, permission: 'full' },
  });
  assert.ok(permUpgrade);
  assert.equal(permUpgrade.tone, 'warning');
  assert.match(permUpgrade.summaryText, /完全访问/);

  const modelSwitch = detectKeyChanges({
    profileId: 'p1',
    threadId: 't1',
    baseline: base,
    next: { ...base, model: 'gpt-6.1-sol' },
  });
  assert.ok(modelSwitch);
  assert.equal(modelSwitch.tone, 'neutral');
  assert.notEqual(modelSwitch.fingerprint, downgrade.fingerprint);
  assert.notEqual(
    modelSwitch.fingerprint,
    detectKeyChanges({ profileId: 'p1', threadId: 't2', baseline: base, next: { ...base, model: 'gpt-6.1-sol' } }).fingerprint,
  );
});

test('2.19 projectApprovalAllowed supports verified full-path PowerShell argv and unquoted forms while rejecting short names, injection and sensitive files', async t => {
  const projectRoot = await testDirectory(t);
  const runtimeRoot = await testDirectory(t);
  await fs.writeFile(path.join(projectRoot, 'package.json'), '{"version":"0.2.0"}\n', 'utf8');
  await fs.writeFile(path.join(projectRoot, '.env'), 'SECRET=1\n', 'utf8');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const fullShell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  const okCases = [
    [fullShell, '-NoProfile', '-Command', 'Get-Content -LiteralPath package.json -TotalCount 5'],
    [fullShell, '-NoProfile', '-NoLogo', '-Command', 'Get-Content -LiteralPath package.json'],
    `${fullShell} -NoProfile -Command Get-Content -LiteralPath package.json -TotalCount 5`,
    `"${fullShell}" -NoLogo -NoProfile -Command "Get-Content -LiteralPath package.json"`,
    `"${fullShell}" -NoProfile -NonInteractive -Command 'Get-Content -LiteralPath package.json'`,
  ];
  for (const command of okCases) {
    const allowed = await projectApprovalAllowed({
      method: 'item/commandExecution/requestApproval',
      params: { cwd: projectRoot, command },
      root: projectRoot,
      runtime: runtimeRoot,
      readOnly: true,
    });
    assert.equal(allowed, true, `expected allowed for ${JSON.stringify(command)}`);
  }

  const badCases = [
    ['powershell.exe', '-NoProfile', '-Command', 'Get-Content -LiteralPath package.json'],
    'powershell.exe -NoProfile -Command Get-Content -LiteralPath package.json',
    ['cmd.exe', '/c', 'type package.json'],
    [fullShell, '-NoProfile', '-Command', 'Get-Content .env'],
    [fullShell, '-NoProfile', '-Command', 'Get-Content package.json; whoami'],
    `"${fullShell}" -NoProfile -Command Get-Content package.json | Select-Object -First 1`,
    'pwsh.exe -Command Get-Content package.json',
  ];
  for (const command of badCases) {
    const allowed = await projectApprovalAllowed({
      method: 'item/commandExecution/requestApproval',
      params: { cwd: projectRoot, command },
      root: projectRoot,
      runtime: runtimeRoot,
      readOnly: true,
    });
    assert.equal(allowed, false, `expected denied for ${JSON.stringify(command)}`);
  }
});

test('2.19 real codex-app-server 0.177.4 read-only background approval reads package.json with proposedExecpolicyAmendment and preserves multi-turn synthetic constants', {
  timeout: 60000,
}, async t => {
  const binary = path.join(enginePackageDirectory(CLIENT_ROOT), OFFICIAL_ENTRY);
  const available = process.platform === 'win32' && await fs.stat(binary).then(i => i.isFile(), () => false);
  if (!available) { t.skip('Windows official engine binary unavailable'); return; }

  const projectRoot = await testDirectory(t);
  const runtimeRoot = await testDirectory(t);
  await fs.writeFile(path.join(projectRoot, 'package.json'), '{"name":"probe","version":"0.2.0"}\n', 'utf8');

  let calls = 0;
  let capturedToolOutput = '';
  let secondTurnPayload = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      calls++;
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (calls === 1) {
        const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'Get-Content -LiteralPath package.json -TotalCount 5' }) };
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } })}\n\n`);
      } else if (calls === 2) {
        capturedToolOutput = JSON.stringify(parsed.input?.slice(-1) ?? []);
        const item = { type: 'message', id: 'msg_2', role: 'assistant', content: [{ type: 'output_text', text: '0.2.0' }] };
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_2', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [item] } })}\n\n`);
      } else {
        secondTurnPayload = JSON.stringify(parsed.input ?? []);
        const item = { type: 'message', id: 'msg_3', role: 'assistant', content: [{ type: 'output_text', text: '8 MiB' }] };
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_3', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_3', status: 'completed', output: [item] } })}\n\n`);
      }
      res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = { workspacePath: projectRoot, baseUrl, model: 'gpt-5.4', executionMode: 'read-only' };
  await fs.writeFile(path.join(projectRoot, 'config.toml'), renderConfig(profile));

  const driver = new CodexAppServerDriver({ binary });
  try {
    await driver.connect({ profileRoot: projectRoot, settings: profile, apiKey: 'test-key-1234', secrets: ['test-key-1234'], routed: true });

    let approvalCount = 0;
    let approvalAllowed = false;
    let sawAmendment = false;
    driver.on('serverRequest', async msg => {
      approvalCount++;
      if (Array.isArray(msg.params?.proposedExecpolicyAmendment) && msg.params.proposedExecpolicyAmendment.length > 0) {
        sawAmendment = true;
      }
      approvalAllowed = await projectApprovalAllowed({
        method: msg.method,
        params: msg.params,
        root: projectRoot,
        runtime: runtimeRoot,
        readOnly: true,
      });
      driver.respondApproval(msg.id, { decision: approvalAllowed ? 'accept' : 'decline' });
    });

    const waitTurn = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`turn timeout (calls=${calls}, approvalCount=${approvalCount}, approvalAllowed=${approvalAllowed})`)), 15000);
      const handler = msg => {
        if (msg.method === 'turn/completed') {
          clearTimeout(timer);
          driver.transport?.off?.('notification', handler);
          resolve();
        }
      };
      driver.on('notification', handler);
    });

    const { thread } = await driver.startThread({ cwd: projectRoot, model: 'gpt-5.4', modelProvider: PROVIDER, approvalPolicy: 'on-request', sandbox: 'read-only' });
    const t1 = waitTurn();
    await driver.startTurn({
      threadId: thread.id,
      model: 'gpt-5.4',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      input: [{ type: 'text', text: 'read package.json; SYNTH_MAX_RES_BYTES = 8 * 1024 * 1024', text_elements: [] }],
    });
    await t1;

    assert.equal(approvalCount, 1);
    assert.equal(sawAmendment, true, 'real 0.177.4 must emit proposedExecpolicyAmendment on normal command');
    assert.equal(approvalAllowed, true, 'real 0.177.4 Get-Content with proposedExecpolicyAmendment must be allowed');
    assert.match(capturedToolOutput, /0\.2\.0/, 'real 0.177.4 must actually read package.json contents');

    const t2 = waitTurn();
    await driver.startTurn({
      threadId: thread.id,
      model: 'gpt-5.4',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      input: [{ type: 'text', text: 'convert SYNTH_MAX_RES_BYTES from turn 1 to MiB', text_elements: [] }],
    });
    await t2;

    assert.match(secondTurnPayload, /SYNTH_MAX_RES_BYTES = 8 \* 1024 \* 1024/, 'turn 2 upstream payload must preserve turn 1 synthetic constant intact');
  } finally {
    await driver.disconnect().catch(() => {});
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});
