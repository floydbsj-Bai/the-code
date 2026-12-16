import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPreviewServer } from '../src/http-preview.mjs';
import { testHost } from './helpers.mjs';

test('local API requires its capability token, exact Origin and Host', async t => {
  const { host } = await testHost(t);
  const preview = await createPreviewServer(host);
  t.after(() => preview.close());
  const call = (extraHeaders = {}) => fetch(preview.origin + '/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify({ method: 'state' }) });
  assert.equal((await call()).status, 401);
  assert.equal((await call({ 'X-Agent-Token': preview.token, Origin: 'https://foreign.example' })).status, 403);
  const allowed = await call({ 'X-Agent-Token': preview.token, Origin: preview.origin });
  assert.equal(allowed.status, 200); assert.equal((await allowed.json()).result.product, '独立 Agent');
  const code = await new Promise((resolve, reject) => {
    http.get(preview.origin + '/', { headers: { Host: 'foreign.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(code, 403);
  const page = await fetch(preview.origin);
  assert.ok(page.headers.get('content-security-policy').includes("default-src 'none'"));
  assert.ok((await page.text()).includes('The Code'));
  const invalidMethod = await fetch(preview.origin + '/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Token': preview.token }, body: JSON.stringify({ method: 'account/login/start' }) });
  assert.equal(invalidMethod.status, 400);
});

test('local JSON requests preserve Chinese characters split across network chunks', async t => {
  let received;
  const host = { async invoke(method, params) { received = params.text; return { method }; } };
  const preview = await createPreviewServer(host); t.after(() => preview.close());
  const raw = Buffer.from(JSON.stringify({ method: 'fixture-only', params: { text: '中文路径与任务' } }));
  const cut = raw.indexOf(Buffer.from('中文')) + 1;
  const response = await new Promise((resolve, reject) => {
    const req = http.request(preview.origin + '/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Token': preview.token } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.write(raw.subarray(0, cut)); setTimeout(() => req.end(raw.subarray(cut)), 15);
  });
  assert.equal(response, 200); assert.equal(received, '中文路径与任务');
});
