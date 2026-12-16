import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createLiveRequestGate } from '../scripts/live-request-gate.mjs';

test('live request meter counts HTTP requests, caps before forwarding and never saves key/body', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'bai-live-gate-test-')), root = path.join(parent, 'gate');
  let forwarded = 0, observed;
  const key = 'fake-disposable-live-meter-key';
  const gate = await createLiveRequestGate({ root, endpoint: 'https://relay.example', key, maxRequests: 2, serverCapCny: 20,
    upstreamRequest(options, callback) {
      assert.equal(options.hostname, 'relay.example'); assert.equal(options.path, '/responses');
      assert.equal(options.headers.authorization, `Bearer ${key}`);
      const req = new EventEmitter(); req.setTimeout = () => {}; req.destroy = () => req.emit('close');
      req.end = body => { forwarded++; observed = JSON.parse(body); queueMicrotask(() => {
        const response = Readable.from(['event: response.completed\ndata: {}\n\n']); response.statusCode = 200; response.headers = { 'content-type': 'text/event-stream' }; callback(response);
      }); }; return req;
    } });
  const ca = await fs.readFile(gate.certificate);
  const send = (url = '/responses', auth = key) => new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: gate.meterPort, servername: 'relay.example', ca, method: 'POST', path: url, headers: { host: 'relay.example', authorization: `Bearer ${auth}`, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(JSON.stringify({ model: 'fake', input: 'PRIVATE-BODY-NEVER-LOG' }));
  });
  try {
    assert.equal(await send('/wrong'), 429); assert.equal(await send('/responses', 'wrong'), 429); assert.equal(forwarded, 0);
    assert.equal(await send(), 200); assert.equal(await send(), 200); assert.equal(await send(), 429);
    assert.equal(forwarded, 2); assert.equal(observed.max_output_tokens, 2048); assert.equal(gate.report().callsUsed, 2);
    const ledger = await fs.readFile(path.join(root, 'request-ledger.json'), 'utf8');
    assert.ok(!ledger.includes(key)); assert.ok(!ledger.includes('PRIVATE-BODY-NEVER-LOG'));
  } finally { await gate.close(); }
  await assert.rejects(createLiveRequestGate({ root, endpoint: 'https://relay.example', key, serverCapCny: 20 }), /EEXIST/);
  await fs.rm(parent, { recursive: true }); // Exact test-owned directory; no junctions created.
});

test('live acceptance cannot start without confirmed server cap', async () => {
  await assert.rejects(createLiveRequestGate({ root: 'unused', endpoint: 'https://relay.example', key: 'fake-test-key', maxRequests: 10 }), /20 CNY/);
});
