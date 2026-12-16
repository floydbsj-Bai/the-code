import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AgentHost } from '../src/agent-host.mjs';

async function localTransport(t, handler) {
  const counters = { requests: 0, redirected: 0, fetchCalls: 0 };
  const server = http.createServer((request, response) => {
    counters.requests++;
    if (request.url === '/sink') counters.redirected++;
    handler(request, response);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    assert.equal(url, 'https://relay.example/v1/responses');
    counters.fetchCalls++;
    // Only the transport is mapped; the production method supplies redirect,
    // timeout and authentication behavior. There is no external connection.
    return realFetch(origin + '/v1/responses', options);
  };
  t.after(async () => { globalThis.fetch = realFetch; server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const host = Object.create(AgentHost.prototype);
  host.store = { selected: { id: 'fake-profile', settings: { baseUrl: 'https://relay.example/v1', model: 'fake-model' } } };
  host.keyProfile = 'fake-profile'; host.apiKey = 'fake-extraction-key-never-real';
  return { host, counters };
}

test('production memory request rejects redirect without forwarding its prompt or key', async t => {
  const { host, counters } = await localTransport(t, (request, response) => {
    if (request.url === '/v1/responses') response.writeHead(307, { location: '/sink' }).end();
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ output_text: 'must not be reached' }));
  });
  await assert.rejects(host.callExtractionModel('Controlled non-personal prompt'));
  assert.equal(counters.fetchCalls, 1); assert.equal(counters.requests, 1); assert.equal(counters.redirected, 0);
});

test('production memory HTTP errors retain status but redact an echoed credential before truncation', async t => {
  const { host, counters } = await localTransport(t, (_request, response) => response.writeHead(401).end('key=fake-extraction-key-never-real denied'));
  await assert.rejects(host.callExtractionModel('No personal content'), error => {
    assert.equal(error.status, 401); assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /fake-extraction-key-never-real/); assert.match(error.message, /已隐藏密钥/); return true;
  });
  assert.equal(counters.requests, 1);
});

test('production memory deadline aborts a stalled response body', { timeout: 2000 }, async t => {
  const realTimeout = AbortSignal.timeout;
  let requestedDeadline;
  const deadline = new AbortController();
  AbortSignal.timeout = milliseconds => { requestedDeadline = milliseconds; return deadline.signal; };
  t.after(() => { AbortSignal.timeout = realTimeout; });
  const { host, counters } = await localTransport(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }); response.write('{');
    setTimeout(() => deadline.abort(new DOMException('Controlled deadline', 'TimeoutError')), 20);
  });
  await assert.rejects(host.callExtractionModel('No personal content'), error => ['TimeoutError', 'AbortError'].includes(error.name));
  assert.equal(requestedDeadline, 30_000); assert.equal(counters.fetchCalls, 1);
});
