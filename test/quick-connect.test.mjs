import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { mountQuickConnect } from '../ui/quick-connect.mjs';

const next = () => new Promise(resolve => setImmediate(resolve));
function fixture(saveAndConnect) {
  const { document, Event } = parseHTML('<html><body><div id="mount"></div></body></html>');
  let state = { profileId: null, profiles: [], settings: null, phase: 'disconnected', engineAvailable: true,
    defaultWorkspace: 'D:\\controlled-data\\workspace', keyStorage: { available: true, remembered: false }, hasKey: false };
  let settingsOpened = 0;
  const element = document.getElementById('mount');
  const ui = mountQuickConnect({ element, getState: () => state, saveAndConnect, openSettings: () => { settingsOpened++; } });
  const field = name => element.querySelector(`[name=${name}]`);
  const submit = () => element.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  const fill = (name, text) => { field(name).value = text; field(name).dispatchEvent(new Event('input')); };
  const valid = () => { fill('baseUrl', 'https://relay.example/v1'); fill('model', 'relay-model'); fill('apiKey', 'disposable-key'); };
  return { document, element, ui, field, fill, submit, valid, get settingsOpened() { return settingsOpened; },
    update(value) { state = { ...state, ...value }; ui.update(state); }, get state() { return state; } };
}

test('quick connect prevents overlapping saves and retains a partially saved connection for same-page retry', async () => {
  let resolve, calls = [];
  const f = fixture(payload => { calls.push({ ...payload }); return new Promise(done => { resolve = done; }); });
  f.valid(); f.fill('baseUrl', 'https://RELAY.example/v1/'); f.submit(); f.submit();
  assert.equal(calls.length, 1); assert.equal(f.element.querySelector('form').getAttribute('aria-busy'), 'true');
  assert.equal(calls[0].workspacePath, f.state.defaultWorkspace);
  assert.equal(calls[0].executionMode, 'project'); assert.equal(calls[0].rememberKey, true);
  f.update({ profileId: 'first-profile', settings: { baseUrl: 'https://relay.example/v1', model: 'relay-model' }, hasKey: true,
    profiles: [{ id: 'first-profile' }], keyStorage: { available: true, remembered: true } });
  assert.equal(f.element.querySelector('section').hidden, false, 'configure must not make an unfinished setup disappear');
  resolve({ saved: true, connected: false, error: '本机引擎暂时未就绪' }); await next();
  assert.equal(f.field('apiKey').value, ''); assert.equal(f.field('baseUrl').value, 'https://RELAY.example/v1/');
  assert.match(f.element.textContent, /连接已保存，但引擎未连接/);
  assert.equal(f.element.querySelector('section').hidden, false);
  f.submit(); assert.equal(calls.length, 2); assert.equal(calls[1].apiKey, '', 'retry uses the host-owned saved key');
  resolve({ saved: true, connected: true }); await next();
  assert.equal(f.element.querySelector('section').hidden, true);
  f.update({ phase: 'disconnected' });
  assert.equal(f.element.querySelector('section').hidden, true, 'a finished setup must not return after a later disconnect');
});

test('invalid or credential-bearing addresses and missing fields never reach saving', async () => {
  let calls = 0; const f = fixture(async () => { calls++; return { saved: true, connected: true }; });
  f.valid(); f.fill('baseUrl', 'http://relay.example/v1'); f.submit(); await next();
  assert.equal(calls, 0); assert.match(f.element.textContent, /HTTPS/);
  f.fill('baseUrl', 'https://username:private-key@relay.example/v1'); f.submit(); await next();
  assert.equal(calls, 0); assert.match(f.element.textContent, /不要放进地址/);
  f.fill('baseUrl', 'https://relay.example/v1'); f.fill('model', ' '); f.submit(); await next();
  assert.equal(calls, 0); assert.equal(f.field('model').getAttribute('aria-invalid'), 'true');
  f.fill('model', 'relay-model'); f.fill('apiKey', ''); f.submit(); await next();
  assert.equal(calls, 0); assert.match(f.element.textContent, /请填写中转密钥/);
});

test('failed save reports errors in place without echoing its submitted secret', async () => {
  const key = 'private/test key';
  const f = fixture(async () => { throw new Error(`保存未完成 ${key} ${encodeURIComponent(key)}`); });
  f.valid(); f.fill('apiKey', key); f.submit(); await next();
  const feedback = f.element.querySelector('.quick-connect-feedback');
  assert.match(feedback.textContent, /连接未保存/); assert.equal(feedback.textContent.includes(key), false);
  assert.equal(feedback.textContent.includes(encodeURIComponent(key)), false);
  assert.equal(f.field('model').value, 'relay-model'); assert.equal(f.element.querySelector('form').getAttribute('aria-busy'), 'false');
  assert.equal(f.element.querySelector('section').hidden, false);
});

test('a thrown connect failure with saved=true clears the key and preserves retry', async () => {
  const f = fixture(async () => { const error = new Error('启动失败 disposable-key'); error.saved = true; throw error; });
  f.valid(); f.submit(); await next();
  assert.equal(f.field('apiKey').value, ''); assert.match(f.element.textContent, /连接已保存，但引擎未连接/);
  assert.equal(f.element.querySelector('.quick-connect-feedback').textContent.includes('disposable-key'), false);
});

test('the host controls key persistence; external configuration and disposal clear a secret', async () => {
  let calls = [];
  const f = fixture(async payload => { calls.push(payload); return { saved: false, connected: false }; });
  f.update({ keyStorage: { available: false } }); f.valid(); f.submit(); await next();
  assert.equal(calls[0].rememberKey, false); assert.match(f.element.textContent, /关闭程序后需要重新填写/);
  f.fill('apiKey', 'unsaved-secret'); f.update({ profileId: 'external-profile', settings: {}, profiles: [{ id: 'external-profile' }], phase: 'ready' });
  assert.equal(f.element.querySelector('section').hidden, true); assert.equal(f.field('apiKey').value, '');
  f.ui.dispose(); assert.equal(f.element.childElementCount, 0);
});

test('existing connections stay outside first-use setup and late completions after disposal are ignored', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  f.update({ profileId: 'existing', settings: {}, profiles: [{ id: 'existing' }] });
  assert.equal(f.element.querySelector('section').hidden, true);
  f.update({ profileId: null, settings: null, profiles: [] }); f.valid(); f.submit();
  f.ui.dispose(); resolve({ saved: true, connected: false, error: 'late result' }); await next();
  assert.equal(f.element.childElementCount, 0);
});
