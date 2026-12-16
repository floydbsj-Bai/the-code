import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { fetchRelayModels, reasoningBands } from '../src/relay-models.mjs';
import { testHost } from './helpers.mjs';

test('explicit reasoning lists compress to distinct levels with the highest declared effort', () => {
  assert.deepEqual(reasoningBands(['high', 'low', 'xhigh', 'minimal', 'none', 'medium', 'xhigh']).map(entry => [entry.level, entry.effort]), [
    ['low', 'minimal'], ['medium', 'medium'], ['high', 'xhigh'],
  ]);
  assert.deepEqual(reasoningBands(['medium', 'low']).map(entry => [entry.level, entry.effort]), [['low', 'low'], ['high', 'medium']]);
  assert.deepEqual(reasoningBands(['low']).map(entry => [entry.level, entry.effort]), [['high', 'low']]);
  assert.deepEqual(reasoningBands(['vendor-fast', 'none']), []);
});

test('directory uses only the entered HTTPS base path, never follows redirects and never returns server error content', async t => {
  const requests = [];
  let mode = 'ready';
  const key = 'fake-catalog-test-token';
  const server = http.createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    if (mode === 'redirect') { res.writeHead(307, {location: '/wrong-destination'}); res.end(); return; }
    if (mode === 'no-interface') { res.writeHead(404); res.end(key); return; }
    if (mode === 'denied') { res.writeHead(401); res.end(key); return; }
    res.setHeader('content-type', 'application/json');
    res.end(mode === 'ready' ? JSON.stringify({ data: [
      { id: 'relay-reason', display_name: 'Reason', supported_reasoning_efforts: ['high', 'xhigh'] },
      { id: 'relay-plain' }, 'another-id', { id: 'bad id' }, { id: key }, { id: 'safe-model', display_name: key },
      { id: 'disabled', supports_reasoning: false, supported_reasoning_efforts: ['high'] },
    ] }) : mode === 'invalid' ? '<html>service home</html>' : '{"data":[]}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; server.closeAllConnections(); server.close(); });
  globalThis.fetch = (url, options) => {
    assert.equal(url, 'https://relay.example/v1/models');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    return fetch(`http://127.0.0.1:${server.address().port}/v1/models`, options);
  };
  const get = () => fetchRelayModels({baseUrl:'https://relay.example/v1/',apiKey:key});
  const result = await get();
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.models.map(item => item.id), ['relay-reason','relay-plain','another-id','safe-model','disabled']);
  assert.equal(result.models[0].reasoningBands.at(-1).effort, 'xhigh');
  assert.ok(result.models.slice(1).every(model => !model.reasoningBands.length));
  assert.equal(result.models[3].displayName, 'safe-model');
  for (const [next,status] of [['denied','error'],['no-interface','unsupported'],['empty','ready'],['invalid','error'],['redirect','error']]) {
    mode = next;
    const reply = await get();
    assert.equal(reply.status,status,next);
    assert.deepEqual(reply.models,[]);
    assert.ok(!JSON.stringify(reply).includes(key));
  }
  assert.deepEqual(requests, Array.from({ length: 6 }, () => ({ path: '/v1/models', authorization: `Bearer ${key}` })));
});

test('host isolates directory previews by address and key, and a stale saved lookup never replaces the current scope', async t => {
  const {host,settings} = await testHost(t);
  await host.invoke('configure',settings);
  const previous = host.state().profileId;
  const oldEndpoint = host.state().settings.baseUrl;
  const requests = [];
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = (url,options) => new Promise(resolve => requests.push({url, authorization: options.headers.authorization, resolve}));
  await assert.rejects(host.invoke('relayModels',{baseUrl:'https://other.example/v1',profileId:previous}), /对应的密钥/);
  assert.equal(requests.length,0);
  const stale = host.invoke('relayModels',{baseUrl:oldEndpoint,profileId:previous});
  // Attach the rejection assertion before switching identities.
  const didRetire = assert.rejects(stale,/连接已改变/);
  const nextInput = {...settings,baseUrl:'https://other.example/v1',apiKey:'next-synthetic-key'};
  const preview = host.invoke('relayModels', { baseUrl:nextInput.baseUrl, apiKey:nextInput.apiKey });
  assert.equal(host.state().harness.relayCatalog.status,'loading');
  requests[1].resolve(Response.json({data:[{id:'new-model'}]}));
  assert.equal((await preview).models[0].id,'new-model');
  assert.deepEqual(host.state().harness.relayCatalog.models,[]);
  await host.invoke('configure',nextInput);
  assert.equal(host.state().harness.relayCatalog.models[0].id,'new-model');
  requests[0].resolve(Response.json({data:[{id:'old-model'}]}));
  await didRetire;
  assert.equal(host.state().harness.relayCatalog.models[0].id,'new-model');
  assert.deepEqual(requests.map(({url,authorization}) => [url,authorization]), [
    [`${oldEndpoint}/models`,`Bearer ${settings.apiKey}`],
    [`${nextInput.baseUrl}/models`,`Bearer ${nextInput.apiKey}`],
  ]);
  await host.invoke('configure',{...nextInput,apiKey:'rotated-synthetic-key'});
  assert.equal(host.state().harness.relayCatalog.status,'idle');
});
