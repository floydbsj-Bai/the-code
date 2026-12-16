import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectApprovalAllowed } from '../src/host/project-approval.mjs';
import { testDirectory, testHost } from './helpers.mjs';

test('2.18 projectApprovalAllowed accepts 0.177.4 single-quoted PowerShell read commands and enforces readOnly mode', async t => {
  const projectRoot = await testDirectory(t);
  const runtimeRoot = await testDirectory(t);
  const readme = path.join(projectRoot, 'README.md');
  const secret = path.join(projectRoot, '.env');
  const certP12 = path.join(projectRoot, 'client.p12');
  const keystore = path.join(projectRoot, 'release.keystore');
  await fs.writeFile(readme, 'hello\n', 'utf8');
  await fs.writeFile(secret, 'API_KEY=123\n', 'utf8');
  await fs.writeFile(certP12, 'pkcs12\n', 'utf8');
  await fs.writeFile(keystore, 'ks\n', 'utf8');

  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const shell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  // Single-quoted -Command '...' used by codex-app-server 0.177.4 is allowed for safe project files.
  const okSingleQuote = await projectApprovalAllowed({
    method: 'item/commandExecution/requestApproval',
    params: { cwd: projectRoot, command: `"${shell}" -Command 'Get-Content -LiteralPath README.md'` },
    root: projectRoot,
    runtime: runtimeRoot,
    readOnly: true,
  });
  assert.equal(okSingleQuote, true);

  // Sensitive files (.env, .p12, .keystore) are strictly denied.
  for (const sensitiveName of ['.env', 'client.p12', 'release.keystore']) {
    const blockedSecret = await projectApprovalAllowed({
      method: 'item/commandExecution/requestApproval',
      params: { cwd: projectRoot, command: `"${shell}" -Command 'Get-Content -LiteralPath ${sensitiveName}'` },
      root: projectRoot,
      runtime: runtimeRoot,
      readOnly: true,
    });
    assert.equal(blockedSecret, false, `${sensitiveName} must be denied`);
  }

  // Shell injection characters remain strictly denied.
  const blockedChain = await projectApprovalAllowed({
    method: 'item/commandExecution/requestApproval',
    params: { cwd: projectRoot, command: `"${shell}" -Command 'Get-Content README.md; Remove-Item README.md'` },
    root: projectRoot,
    runtime: runtimeRoot,
    readOnly: true,
  });
  assert.equal(blockedChain, false);

  // readOnly: true strictly rejects file changes while project mode (readOnly: false) allows safe project file changes.
  const fileChangeArgs = {
    method: 'item/fileChange/requestApproval',
    params: { grantRoot: projectRoot },
    item: { changes: [{ path: readme, kind: { type: 'update' } }] },
    root: projectRoot,
    runtime: runtimeRoot,
  };
  assert.equal(await projectApprovalAllowed({ ...fileChangeArgs, readOnly: true }), false);
  assert.equal(await projectApprovalAllowed({ ...fileChangeArgs, readOnly: false }), true);
});

test('2.18 AgentHost runs with both enableRelaySelection and enableUserQuestions enabled cleanly', async t => {
  const { host, settings } = await testHost(t, {
    enableRelaySelection: true,
    enableUserQuestions: true,
  });
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const created = await host.invoke('newThread', {});
  const threadId = created.activeThread;
  assert.ok(threadId);
  assert.ok(created.modelSelection);
  assert.equal(created.modelSelection.pinned, false);
  assert.ok(Array.isArray(created.userQuestions));

  // Pinning a choice on this thread marks pinned: true, and resetting with choice: null restores follow-default.
  const { choice } = created.modelSelection;
  const pinned = await host.invoke('setModelChoice', {
    profileId: created.profileId,
    scope: 'thread',
    threadId,
    choice,
  });
  assert.equal(pinned.pinned, true);

  const restored = await host.invoke('setModelChoice', {
    profileId: created.profileId,
    scope: 'thread',
    threadId,
    choice: null,
  });
  assert.equal(restored.pinned, false);
});
