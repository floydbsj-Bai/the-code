import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { describeIssue, projectTokenUsage } from '../src/connection-status.mjs';
import { testHost, waitFor } from './helpers.mjs';

const tokens = { totalTokens: 1500, inputTokens: 1200, outputTokens: 300, cachedInputTokens: 200, reasoningOutputTokens: 100 };
const usage = { total: tokens, last: tokens, modelContextWindow: 32000 };

test('usage rejects invalid counts, preserves unknown fields and never computes cost or balance', () => {
  const value = projectTokenUsage(usage, 'turn');
  assert.equal(value.total.cachedInputTokens, 200);
  assert.equal(value.last.cacheWriteInputTokens, null);
  assert.equal(value.modelContextWindow, 32000);
  for (const bad of [-1, NaN, Infinity, '1500', Number.MAX_SAFE_INTEGER + 1]) assert.equal(projectTokenUsage({ ...usage, total: { ...tokens, totalTokens: bad } }, 'turn'), null);
  assert.equal(projectTokenUsage(null, 'turn'), null);
  assert.equal(projectTokenUsage({ ...usage, modelContextWindow: 0 }, 'turn').modelContextWindow, null);
  assert.ok(!Object.hasOwn(value, 'cost') && !Object.hasOwn(value, 'balance'));
});

test('engine error variants and HTTP status yield actionable redacted diagnostics without automatic retry', () => {
  const cases = [
    ['unauthorized', 'auth'], ['usageLimitExceeded', 'quota'], ['contextWindowExceeded', 'context'],
    ['rateLimitExceeded', 'rate'], ['badRequest', 'request'], ['sandboxError', 'sandbox'],
    ['internalServerError', 'network'], ['serverOverloaded', 'network'],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, 'stream'],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, 'network'],
    [{ responseStreamConnectionFailed: { httpStatusCode: 401 } }, 'auth'],
  ];
  for (const [codexErrorInfo, category] of cases) {
    const issue = describeIssue({ message: 'fixture fake-private-key', additionalDetails: 'Bearer fake-private-key', codexErrorInfo }, { source: 'engine', secrets: ['fake-private-key'] });
    assert.equal(issue.category, category); assert.ok(issue.hint.length > 10);
    assert.ok(!JSON.stringify(issue).includes('fake-private-key')); assert.equal(issue.willRetry, false);
  }
  assert.equal(describeIssue({ message: 'unexpected status 429' }).category, 'rate');
  assert.equal(describeIssue({ message: 'HTTP 400: unsupported model' }).category, 'request');
  const untyped = describeIssue({ message: '{\\"error\\":{\\"code\\":\\"unsupported_model\\"}}', codexErrorInfo: 'other' }, { source: 'engine' });
  assert.equal(untyped.category, 'request'); assert.equal(untyped.httpStatusCode, null);
  const normalizedServerFailure = describeIssue({ message: 'Service temporarily unavailable', codexErrorInfo: 'internalServerError' }, { source: 'engine' });
  assert.equal(normalizedServerFailure.category, 'network');
  assert.equal(normalizedServerFailure.httpStatusCode, null, 'Do not invent a status removed by the engine');
  const idleTimeout = describeIssue({ message: 'stream disconnected before completion: idle timeout waiting for SSE', codexErrorInfo: 'other' }, { source: 'engine' });
  assert.equal(idleTimeout.category, 'stream'); assert.equal(idleTimeout.httpStatusCode, null);
  assert.equal(idleTimeout.willRetry, false);
  assert.equal(describeIssue({ message: 'Tool idle timeout', codexErrorInfo: 'other' }, { source: 'engine' }).category, 'engine');
  assert.equal(describeIssue({ message: 'insufficient_quota' }).category, 'quota');
});

test('saved connections restore their own threads, reuse same-endpoint keys and reject live or tampered selection', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const first = host.state().profileId, thread = host.state().activeThread;
  await assert.rejects(host.invoke('selectProfile', { profileId: first }), /断开/);
  await host.invoke('disconnect');
  await host.invoke('configure', { ...settings, model: 'other-model', apiKey: 'fake-second-key' });
  const second = host.state().profileId;
  assert.equal(host.state().profiles.length, 2);
  assert.ok(!JSON.stringify(host.state().profiles).includes(settings.apiKey));
  await host.invoke('selectProfile', { profileId: first });
  assert.equal(host.state().hasKey, true); assert.equal(host.state().activeThread, null);
  assert.equal(host.state().threads[0].id, thread);
  await host.invoke('connect'); await host.invoke('disconnect');
  await assert.rejects(host.invoke('selectProfile', { profileId: 'p-000000000000000000000000' }), /不存在/);
  await fs.appendFile(path.join(host.store.profileRoot(second), 'config.toml'), '\n# tamper');
  await assert.rejects(host.invoke('selectProfile', { profileId: second }), /外部修改/);
  assert.equal(host.state().profileId, first);
  const index = await fs.readFile(path.join(root, 'profiles.json'), 'utf8');
  assert.ok(!index.includes(settings.apiKey) && !index.includes('fake-second-key'));
});

test('usage and errors are scoped to current profile/thread, survive same-host resume and are unknown on restart', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const record = host.store.selected, threadId = host.state().activeThread;
  host.notification(record, { method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'usage-turn', tokenUsage: usage } });
  assert.equal(host.state().usage.total.totalTokens, 1500);
  const snapshot = host.state(); snapshot.usage.total.totalTokens = 7;
  assert.equal(host.state().usage.total.totalTokens, 1500);
  host.notification(record, { method: 'thread/tokenUsage/updated', params: { threadId: 'foreign', turnId: 'usage-turn', tokenUsage: usage } });
  await host.invoke('newThread'); assert.equal(host.state().usage, null);
  host.notification(record, { method: 'error', params: { threadId, turnId: 'old-turn', error: { message: 'old failure', codexErrorInfo: 'unauthorized' } } });
  assert.equal(host.state().lastError, null);
  await host.invoke('resumeThread', { threadId }); assert.equal(host.state().usage.total.totalTokens, 1500);
  await host.invoke('send', { threadId, text: 'fixture test', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().requestOutcome, 'completed');
  host.notification(record, { method: 'error', params: { threadId, turnId: 'error-turn', error: { message: 'HTTP 401 ' + settings.apiKey, codexErrorInfo: 'unauthorized' } } });
  assert.equal(host.state().issue.category, 'auth'); assert.ok(!host.state().lastError.includes(settings.apiKey));
  await host.close();
  const reopened = await new AgentHost({ runtimeRoot: root }).init(); t.after(() => reopened.close());
  assert.equal(reopened.state().usage, null); assert.equal(reopened.state().requestOutcome, null);
  assert.equal(reopened.state().hasKey, false);
});
