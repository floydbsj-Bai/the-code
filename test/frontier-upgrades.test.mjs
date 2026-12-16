import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { testHost, waitFor } from './helpers.mjs';

test('autoSnapshot policy skips scanning in read-only (writable mode) and when off, while preserving writable snapshots', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'read-only' });
  await host.invoke('connect');
  await host.invoke('newThread');
  const { activeThread: threadId, currentProject, profileId } = host.state();
  await fs.writeFile(path.join(settings.workspacePath, 'demo.txt'), 'v1');

  await host.invoke('conversationDefaults', { profileId, autoSnapshot: 'writable' });
  const roSend = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'read-only fast send' });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(roSend.projectSnapshotId, undefined);
  assert.equal((await host.invoke('projectSnapshotList', { projectId: currentProject.id })).snapshots.length, 0);

  await host.invoke('conversationDefaults', { profileId, permission: 'project' });
  const writeSend = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'writable snapshot send' });
  await waitFor(() => !host.state().activeTurn);
  assert.ok(writeSend.projectSnapshotId);
  assert.equal((await host.invoke('projectSnapshotList', { projectId: currentProject.id })).snapshots.length, 1);

  await host.invoke('conversationDefaults', { profileId, autoSnapshot: 'off' });
  const offSend = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'off mode fast send' });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(offSend.projectSnapshotId, undefined);
  assert.equal((await host.invoke('projectSnapshotList', { projectId: currentProject.id })).snapshots.length, 1);
});

test('selective per-file restore rolls back only chosen files and preserves untouched concurrent edits', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('newThread');
  const { activeThread: threadId, currentProject } = host.state();
  const fileA = path.join(settings.workspacePath, 'a.txt');
  const fileB = path.join(settings.workspacePath, 'b.txt');
  await fs.writeFile(fileA, 'a-original');
  await fs.writeFile(fileB, 'b-original');

  const first = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'capture baseline' });
  await waitFor(() => !host.state().activeTurn);

  await fs.writeFile(fileA, 'a-modified-by-ai');
  await fs.writeFile(fileB, 'b-manual-edit');
  const preview = await host.invoke('projectSnapshotPreview', { projectId: currentProject.id, id: first.projectSnapshotId });
  const restored = await host.invoke('projectSnapshotRestore', {
    projectId: currentProject.id, id: first.projectSnapshotId, token: preview.token, paths: ['a.txt'],
  });
  assert.equal(restored.partial, true);
  assert.deepEqual(restored.restoredPaths, ['a.txt']);
  assert.equal(await fs.readFile(fileA, 'utf8'), 'a-original');
  assert.equal(await fs.readFile(fileB, 'utf8'), 'b-manual-edit');
  // Partial restore keeps the idle engine connected.
  assert.equal(host.state().phase, 'ready');
});

test('interrupt during starting queues a pre-cancel and aborts the turn as soon as turn/start resolves without disconnecting', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('newThread');
  const threadId = host.state().activeThread;

  const origRequest = host.rpc.request.bind(host.rpc);
  const startGate = Promise.withResolvers();
  const interrupts = [];
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') {
      return startGate.promise.then(() => origRequest(method, params));
    }
    if (method === 'turn/interrupt') interrupts.push(params);
    return origRequest(method, params);
  };

  const sendPromise = host.invoke('send', { threadId, requestId: randomUUID(), text: 'wait-for-stop' });
  await waitFor(() => host.state().activeTurn === 'starting');
  assert.equal(host.state().activeTurnStopping, false);

  await host.invoke('interrupt', { threadId, expectedTurnId: 'starting' });
  assert.equal(host.state().activeTurnStopping, true);
  assert.equal(host.state().phase, 'ready');

  startGate.resolve();
  await sendPromise;
  await waitFor(() => interrupts.length === 1);
  assert.equal(interrupts[0].threadId, threadId);
  assert.ok(interrupts[0].turnId && interrupts[0].turnId !== 'starting');
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().phase, 'ready');
});
