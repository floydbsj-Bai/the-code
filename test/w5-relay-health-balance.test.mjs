import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  probeRelayLatency,
  queryRelayBalance,
  RelayHealthTracker,
  classifyLatencyTone,
} from '../src/relay-health.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { deriveQuotaSnapshot, shouldRequireRelaySwitchConfirmation } from '../ui-src/lib/quota-summary.js';
import { testDirectory } from './helpers.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('Wave 5: probeRelayLatency measures connectivity RTT honestly across protocols without billing tokens', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, init });
    if (url === 'https://relay.example/v1/models') return jsonResponse({ data: [] }, 200);
    if (url === 'http://127.0.0.1:11434/v1/models') return jsonResponse({}, 404);
    if (url === 'http://127.0.0.1:11434/api/tags') return jsonResponse({ models: [] }, 200);
    if (url === 'https://authfail.example/v1/models') return jsonResponse({ error: 'unauthorized' }, 401);
    if (url === 'https://down.example/v1/models') return jsonResponse({ error: 'bad gateway' }, 502);
    return jsonResponse({}, 404);
  };

  const ok = await probeRelayLatency({ baseUrl: 'https://relay.example/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.probeKind, 'connectivity');
  assert.ok(Number.isInteger(ok.latencyMs) && ok.latencyMs >= 1);
  assert.equal(seen[0].init.redirect, 'error');

  // Local Ollama falls back to /api/tags on 404
  const ollama = await probeRelayLatency({ baseUrl: 'http://127.0.0.1:11434/v1', kind: 'ollama', fetchImpl: mockFetch });
  assert.equal(ollama.ok, true);
  assert.equal(ollama.status, 'ok');

  const auth = await probeRelayLatency({ baseUrl: 'https://authfail.example/v1', apiKey: 'bad-key-1234', fetchImpl: mockFetch });
  assert.equal(auth.ok, false);
  assert.equal(auth.status, 'auth_error');
  assert.equal(auth.tone, 'danger');

  const down = await probeRelayLatency({ baseUrl: 'https://down.example/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(down.ok, false);
  assert.equal(down.status, 'error');
  assert.equal(down.httpStatus, 502);

  assert.equal(classifyLatencyTone(120, true), 'ok');
  assert.equal(classifyLatencyTone(900, true), 'warn');
  assert.equal(classifyLatencyTone(2400, true), 'danger');
});

test('Wave 5: queryRelayBalance parses key-accessible billing endpoints and honestly reports unsupported relays', async () => {
  const mockFetch = async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === 'https://openrouter.ai/api/v1/credits') {
      return jsonResponse({ data: { total_credits: 20, total_usage: 5.18 } }, 200);
    }
    if (url === 'https://api.deepseek.com/user/balance') {
      return jsonResponse({ balance_infos: [{ currency: 'CNY', total_balance: '42.50' }] }, 200);
    }
    if (url === 'https://newapi.example/v1/dashboard/billing/credit_grants') {
      return jsonResponse({}, 404);
    }
    if (url === 'https://newapi.example/v1/dashboard/billing/subscription') {
      return jsonResponse({ hard_limit_usd: 50 }, 200);
    }
    if (url.startsWith('https://newapi.example/v1/dashboard/billing/usage?')) {
      return jsonResponse({ total_usage: 1235 }, 200); // cents => $12.35
    }
    return jsonResponse({ error: 'not found' }, 404);
  };

  // Local Ollama never sends network requests
  const local = await queryRelayBalance({ baseUrl: 'http://localhost:11434/v1', kind: 'ollama', fetchImpl: () => { throw new Error('must not fetch'); } });
  assert.equal(local.supported, false);
  assert.equal(local.status, 'local');
  assert.equal(local.label, '本机免费');

  // Official Gemini/Anthropic honestly report unsupported
  const gemini = await queryRelayBalance({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key-1234', wireApi: 'gemini', fetchImpl: () => { throw new Error('must not fetch'); } });
  assert.equal(gemini.supported, false);
  assert.equal(gemini.status, 'unsupported');
  assert.equal(gemini.label, '未开放余额接口');

  const or = await queryRelayBalance({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(or.supported, true);
  assert.equal(or.formatted, '$14.82');
  assert.equal(or.remaining, 14.82);

  const ds = await queryRelayBalance({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(ds.supported, true);
  assert.equal(ds.formatted, '¥42.50');

  const newapi = await queryRelayBalance({ baseUrl: 'https://newapi.example/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(newapi.supported, true);
  assert.equal(newapi.status, 'limit_only');
  assert.equal(newapi.remaining, null);
  assert.equal(newapi.used, 12.35);
  assert.equal(newapi.limit, 50);
  assert.ok(newapi.label.includes('$12.35') && newapi.label.includes('$50.00'));

  // Known vendor returning 404 NEVER falls through to generic OpenAI billing endpoints
  let genericCalled = false;
  const ds404 = await queryRelayBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'test-key-1234',
    fetchImpl: async url => {
      if (url.includes('/dashboard/billing/')) genericCalled = true;
      return jsonResponse({}, 404);
    },
  });
  assert.equal(genericCalled, false, 'known vendor must not fall through to generic billing');
  assert.equal(ds404.status, 'unsupported');

  // Numeric balance of exact 0 is honestly reported as $0.00 (never treated as unknown)
  const zeroBal = await queryRelayBalance({
    baseUrl: 'https://zero.example/v1',
    apiKey: 'test-key-1234',
    fetchImpl: async url => url.endsWith('/credit_grants') ? jsonResponse({ total_available: 0, total_granted: 10, total_used: 10 }, 200) : jsonResponse({}, 404),
  });
  assert.equal(zeroBal.supported, true);
  assert.equal(zeroBal.remaining, 0);
  assert.equal(zeroBal.formatted, '$0.00');

  const hidden = await queryRelayBalance({ baseUrl: 'https://hidden-relay.example/v1', apiKey: 'test-key-1234', fetchImpl: mockFetch });
  assert.equal(hidden.supported, false);
  assert.equal(hidden.status, 'unsupported');
  assert.equal(hidden.remaining, null);
  assert.equal(hidden.label, '未开放余额接口');
});

test('Wave 5: RelayHealthTracker triggers gentle circuit breaker at >= 2 consecutive 5xx and recommends fastest healthy fallback', () => {
  const tracker = new RelayHealthTracker();
  const nowIso = new Date().toISOString();
  tracker.setProbeResult('r-primary', { name: '主站', latency: { ok: true, latencyMs: 320, label: '320 ms', checkedAt: nowIso } });
  tracker.setProbeResult('r-slow', { name: '慢备站', latency: { ok: true, latencyMs: 1200, label: '1200 ms', checkedAt: nowIso } });
  tracker.setProbeResult('r-fast', { name: '快备站', latency: { ok: true, latencyMs: 210, label: '210 ms', checkedAt: nowIso } });
  tracker.setProbeResult('r-auth-bad', { name: '鉴权失效站', latency: { ok: false, status: 'auth_error', latencyMs: 50, label: '鉴权拒绝 (401)', checkedAt: nowIso } });

  const candidates = [
    { relayId: 'r-primary', name: '主站', providerId: 'p1', available: true },
    { relayId: 'r-slow', name: '慢备站', providerId: 'p2', available: true },
    { relayId: 'r-fast', name: '快备站', providerId: 'p3', available: true },
    { relayId: 'r-auth-bad', name: '鉴权失效站', providerId: 'p4', available: true },
  ];

  // 500 -> 401 -> 500 must NOT falsely trigger consecutive 5xx
  tracker.recordOutcome('r-primary', { ok: false, status: 500 });
  tracker.recordOutcome('r-primary', { ok: false, status: 401 });
  tracker.recordOutcome('r-primary', { ok: false, status: 500 });
  assert.equal(tracker.activeWarning('r-primary', candidates), null);

  // Second consecutive 502 trips breaker and recommends fastest healthy fallback (excluding auth_error)
  tracker.recordOutcome('r-primary', { ok: false, status: 502 });
  const warn = tracker.activeWarning('r-primary', candidates);
  assert.ok(warn);
  assert.equal(warn.consecutive5xx, 2);
  assert.equal(warn.fallback.relayId, 'r-fast');
  assert.equal(warn.fallback.latencyMs, 210);
  assert.ok(!warn.fallbacks.some(f => f.relayId === 'r-auth-bad'));

  // Dismissing suppresses current count, but a 3rd error re-alerts
  tracker.dismissWarning('r-primary');
  assert.equal(tracker.activeWarning('r-primary', candidates), null);
  tracker.recordOutcome('r-primary', { ok: false, status: 504 });
  assert.equal(tracker.activeWarning('r-primary', candidates)?.consecutive5xx, 3);

  // 500 -> 500 -> dismiss -> success -> 500 -> 500 re-alerts in the new failure cycle
  tracker.dismissWarning('r-primary');
  tracker.recordOutcome('r-primary', { ok: true });
  assert.equal(tracker.activeWarning('r-primary', candidates), null);
  tracker.recordOutcome('r-primary', { ok: false, status: 502 });
  tracker.recordOutcome('r-primary', { ok: false, status: 503 });
  assert.equal(tracker.activeWarning('r-primary', candidates)?.consecutive5xx, 2);
});

test('Wave 5: AgentHost exposes probeRelayHealth, probeAllRelaysHealth, and keeps quota summary honest', async t => {
  const root = await testDirectory(t);
  const host = await new AgentHost({ runtimeRoot: root }).init();
  t.after(() => host.close());

  await host.invoke('configure', {
    baseUrl: 'https://relay-one.example/v1',
    model: 'gpt-5.4',
    workspacePath: path.join(root, 'workspace'),
    apiKey: 'fake-probe-key-1234',
  });

  host.relayHealthFetch = async url => {
    if (url.endsWith('/models')) return jsonResponse({ data: [{ id: 'gpt-5.4' }] }, 200);
    if (url.endsWith('/credit_grants')) return jsonResponse({ total_available: 12.34 }, 200);
    return jsonResponse({}, 404);
  };

  const res = await host.invoke('probeAllRelaysHealth', { mode: 'all' });
  const activeEntry = res.relayHealth.activeEntry;
  assert.ok(activeEntry);
  assert.equal(activeEntry.latency.ok, true);
  assert.equal(activeEntry.balance.supported, true);
  assert.equal(activeEntry.balance.formatted, '$12.34');

  // Verify deriveQuotaSnapshot carries real balance separately without conflating context ratio
  const snap = deriveQuotaSnapshot(host.state());
  assert.equal(snap.relayBalance.formatted, '$12.34');
  assert.equal(snap.relayLatency.ok, true);

  // Out-of-order probe race: an older slower probe never overwrites a newer faster probe for the same relay
  let releaseFirst;
  const firstPending = new Promise(resolve => { releaseFirst = resolve; });
  let callIndex = 0;
  host.relayHealthFetch = async url => {
    if (url.endsWith('/credit_grants')) {
      const idx = ++callIndex;
      if (idx === 1) {
        await firstPending;
        return jsonResponse({ total_available: 1.11 }, 200);
      }
      return jsonResponse({ total_available: 99.99 }, 200);
    }
    return jsonResponse({}, 404);
  };
  const p1 = host.invoke('probeRelayHealth', { mode: 'balance' });
  const p2 = host.invoke('probeRelayHealth', { mode: 'balance' });
  await p2;
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.stale, true);
  assert.equal(host.buildRelayHealthState().activeEntry.balance.formatted, '$99.99');
});

test('Wave 5 R2 P1-03 regression: cross-relay privacy guard fails closed on hydrating or unknown messageCount', () => {
  // 1. Fresh composing new session -> no confirmation needed
  assert.equal(shouldRequireRelaySwitchConfirmation({ composingNew: true, state: { hydrating: true }, liveState: {} }), false);
  // 2. No active thread while hydrating=true -> MUST require confirmation (fail closed)
  assert.equal(shouldRequireRelaySwitchConfirmation({ composingNew: false, state: { hydrating: true, activeThread: null }, liveState: { activeThread: null, items: [] } }), true);
  // 3. No active thread and NOT hydrating/loading -> provably empty
  assert.equal(shouldRequireRelaySwitchConfirmation({ composingNew: false, state: { hydrating: false, threadLoading: false }, liveState: { activeThread: null, items: [] } }), false);
  // 4. Existing active thread with items=[] but missing/unknown messageCount -> MUST require confirmation
  assert.equal(shouldRequireRelaySwitchConfirmation({
    composingNew: false,
    state: { hydrating: false, threadLoading: false, threads: [{ id: 't-1' }] },
    liveState: { activeThread: 't-1', items: [] },
  }), true);
  // 5. Existing active thread with explicit messageCount===0 AND items=[] AND synced -> provably empty
  assert.equal(shouldRequireRelaySwitchConfirmation({
    composingNew: false,
    state: { hydrating: false, threadLoading: false, threads: [{ id: 't-1', messageCount: 0 }] },
    liveState: { activeThread: 't-1', items: [] },
  }), false);
  // 6. Existing active thread with items present -> MUST require confirmation
  assert.equal(shouldRequireRelaySwitchConfirmation({
    composingNew: false,
    state: { hydrating: false, threadLoading: false, threads: [{ id: 't-1', messageCount: 2 }] },
    liveState: { activeThread: 't-1', items: [{ id: 'i1' }] },
  }), true);
});
