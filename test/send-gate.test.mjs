import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearThreadSendBaselines,
  evaluateSendGate,
  getThreadSendBaseline,
  resolveEffectivePermission,
  setThreadSendBaseline,
} from '../ui-src/lib/send-gate.js';

test('send-gate resolves effective permission consistently across direct, queued, and analysis modes', () => {
  assert.equal(resolveEffectivePermission({ analysisDraft: true, settingsExecutionMode: 'full' }), 'read-only');
  assert.equal(resolveEffectivePermission({ thread: { analysisOnly: true }, settingsExecutionMode: 'full' }), 'read-only');
  assert.equal(resolveEffectivePermission({
    thread: { backgroundPermission: 'read-only', permission: 'full' },
    composingNew: false,
    conversationDefaultPermission: 'project',
  }), 'read-only');
  assert.equal(resolveEffectivePermission({
    thread: { permission: 'full' },
    composingNew: true,
    pendingPermission: 'read-only',
  }), 'read-only');
  assert.equal(resolveEffectivePermission({
    thread: { permission: 'project' },
    composingNew: false,
  }), 'project');
});

test('send-gate blocks unconfirmed relay handoff and key changes across direct and queued paths, and binds consent strictly', () => {
  clearThreadSendBaselines();
  const profileId = 'p1';
  const threadId = 't1';
  setThreadSendBaseline(profileId, threadId, { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' });

  const selectionChanged = {
    choice: { relayId: 'r-new', model: 'gpt-6.3-astra' },
    historyChangesRelay: true,
  };

  // Queued mode blocks unconfirmed relay handoff.
  const qRelay = evaluateSendGate({
    profileId,
    threadId,
    selection: selectionChanged,
    baseline: getThreadSendBaseline(profileId, threadId),
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' },
    mode: 'queued',
  });
  assert.equal(qRelay.allowed, false);
  assert.equal(qRelay.reason, 'relay_handoff');

  // Direct mode with relay handoff confirmed STILL blocks simultaneous permission upgrade until key change is also confirmed.
  const bothBlocked = evaluateSendGate({
    profileId,
    threadId,
    selection: selectionChanged,
    baseline: getThreadSendBaseline(profileId, threadId),
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'high', permission: 'full' },
    confirmedHandoff: { profileId, threadId, relayId: 'r-new' },
    mode: 'direct',
  });
  assert.equal(bothBlocked.allowed, false);
  assert.equal(bothBlocked.reason, 'key_change');
  assert.ok(bothBlocked.keyChange?.fingerprint);

  // Confirming both allows send, returns exact payloadFields, and marks both consents for consumption.
  const bothAllowed = evaluateSendGate({
    profileId,
    threadId,
    selection: selectionChanged,
    baseline: getThreadSendBaseline(profileId, threadId),
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'high', permission: 'full' },
    confirmedHandoff: { profileId, threadId, relayId: 'r-new' },
    confirmedChangeKey: bothBlocked.keyChange.fingerprint,
    mode: 'direct',
  });
  assert.equal(bothAllowed.allowed, true);
  assert.deepEqual(bothAllowed.payloadFields, {
    modelChoice: { relayId: 'r-new', model: 'gpt-6.3-astra' },
    shareHistoryWith: 'r-new',
  });
  assert.equal(bothAllowed.consumeHandoff, true);
  assert.equal(bothAllowed.consumeKeyChange, true);

  // Consent for t1 never authorizes t2.
  const wrongThread = evaluateSendGate({
    profileId,
    threadId: 't2',
    selection: selectionChanged,
    baseline: { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' },
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'high', permission: 'full' },
    confirmedHandoff: { profileId, threadId: 't1', relayId: 'r-new' },
    confirmedChangeKey: bothBlocked.keyChange.fingerprint,
    mode: 'direct',
  });
  assert.equal(wrongThread.allowed, false);
  assert.equal(wrongThread.reason, 'relay_handoff');
});

test('send-gate preserves pre-send snapshot so mid-flight downgrade cannot silently overwrite baseline', () => {
  clearThreadSendBaselines();
  setThreadSendBaseline('p1', 't1', { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' });
  const gate = evaluateSendGate({
    profileId: 'p1',
    threadId: 't1',
    baseline: getThreadSendBaseline('p1', 't1'),
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'high', permission: 'project' },
    mode: 'queued',
  });
  assert.equal(gate.allowed, true);
  // Even if user switches effort to low while awaiting ack, writing gate.snapshot keeps baseline at high.
  setThreadSendBaseline('p1', 't1', gate.snapshot);
  const nextCheck = evaluateSendGate({
    profileId: 'p1',
    threadId: 't1',
    baseline: getThreadSendBaseline('p1', 't1'),
    nextSnapshot: { model: 'gpt-6.3-astra', effort: 'low', permission: 'project' },
    mode: 'queued',
  });
  assert.equal(nextCheck.allowed, false);
  assert.equal(nextCheck.reason, 'key_change');
});
