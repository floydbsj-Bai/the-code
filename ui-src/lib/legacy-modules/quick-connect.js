/**
 * Bundled ES module migrated from legacy ui/quick-connect.mjs.
 * @module ui-src/lib/legacy-modules/quick-connect
 */
// First-use connection UI. The host owns saving, key storage and connecting;
// this component never writes browser storage or invokes a separate API path.
import { mountRelayModelField } from './relay-models.js';
let nextInstance = 0;

/**
 * saveAndConnect(configureParams) returns { saved, connected, error? }.
 * A saved connection that could not start stays here for an in-place retry.
 * Errors may also be thrown; attach saved:true when saving already succeeded.
 */
export function mountQuickConnect({ element, getState = () => null, saveAndConnect, openSettings, fetchModels }) {
  if (!element?.ownerDocument || typeof saveAndConnect !== 'function') throw new TypeError('快速连接缺少挂载位置或保存操作。');
  const document = element.ownerDocument, prefix = `quick-connect-${++nextInstance}`;
  let snapshot = getState(), pending = false, disposed = false, ownsSetup = false, saved = false, retryProfileId = null, modelField = null;
  const create = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const card = create('section', 'quick-connect card'); card.setAttribute('aria-labelledby', `${prefix}-title`);
  const heading = create('h2', 'quick-connect-title', '连接你的模型'); heading.id = `${prefix}-title`;
  const form = create('form', 'quick-connect-form'); form.noValidate = true;
  const fields = create('div', 'quick-connect-fields');
  function field(name, labelText, placeholder, type = 'text') {
    const group = create('div', 'quick-connect-field'), label = create('label', '', labelText), input = create('input');
    input.id = `${prefix}-${name}`; input.name = name; input.type = type; input.placeholder = placeholder;
    input.autocomplete = 'off'; input.spellcheck = false; input.required = true;
    label.htmlFor = input.id; group.append(label, input); fields.append(group); return input;
  }
  const baseUrl = field('baseUrl', '中转地址', 'https://api.example.com/v1', 'url');
  const model = field('model', '模型 ID', '服务商提供的模型 ID');
  const apiKey = field('apiKey', '密钥', '输入中转密钥', 'password');
  const modelOptions = create('datalist'); modelOptions.id = `${prefix}-models`; model.setAttribute('list', modelOptions.id);
  const modelTools = create('div', 'relay-model-controls');
  const refreshModels = create('button', 'text-button', '获取中转模型'); refreshModels.type = 'button'; refreshModels.disabled = true;
  const modelStatus = create('p', 'field-note relay-model-status'); modelStatus.setAttribute('role', 'status'); modelStatus.setAttribute('aria-live', 'polite');
  modelStatus.id = `${prefix}-model-status`; model.setAttribute('aria-describedby', modelStatus.id);
  modelTools.append(refreshModels); model.parentElement.append(modelOptions, modelTools);
  const keyNote = create('p', 'field-note quick-connect-key-note'); keyNote.id = `${prefix}-key-note`;
  apiKey.setAttribute('aria-describedby', keyNote.id);
  const feedback = create('p', 'quick-connect-feedback'); feedback.id = `${prefix}-feedback`;
  feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite'); feedback.setAttribute('aria-atomic', 'true');
  const actions = create('div', 'quick-connect-actions');
  const submit = create('button', 'button primary', '保存并连接'); submit.type = 'submit';
  const settings = create('button', 'button ghost', '更多设置'); settings.type = 'button';
  if (typeof openSettings === 'function') settings.addEventListener('click', () => { if (!pending && !disposed) openSettings(); });
  else settings.hidden = true;
  actions.append(submit, settings); form.append(fields, modelStatus, keyNote, feedback, actions); card.append(heading, form); element.append(card);

  const current = () => getState() ?? snapshot;
  const rememberKey = value => Boolean(value?.keyStorage?.available && (!value?.hasKey || value.keyStorage.remembered));
  const initial = value => Boolean(value && !value.profileId && !value.settings && !(value.profiles?.length));
  const endpointIdentity = value => { try { return new URL(value).href.replace(/\/$/, ''); } catch { return null; } };
  const matchesSaved = value => Boolean(value?.hasKey && endpointIdentity(value.settings?.baseUrl) === endpointIdentity(baseUrl.value.trim()) && value.settings?.model === model.value.trim());
  function message(text, error = false) {
    feedback.textContent = text; feedback.dataset.kind = error ? 'error' : 'status';
    feedback.setAttribute('role', error ? 'alert' : 'status');
  }
  function clearInvalid(input) { input.removeAttribute('aria-invalid'); }
  for (const input of [baseUrl, model, apiKey]) input.addEventListener('input', () => {
    clearInvalid(input);
    if (!pending) { message(''); submit.textContent = saved ? '保存并重试' : '保存并连接'; }
  });
  function invalid(input, text) { input.setAttribute('aria-invalid', 'true'); message(text, true); input.focus(); return false; }
  function validate(value) {
    for (const input of [baseUrl, model, apiKey]) clearInvalid(input);
    let url;
    try { url = new URL(baseUrl.value.trim()); } catch { return invalid(baseUrl, '请填写有效的中转 API 地址。'); }
    if (url.protocol !== 'https:' || !url.hostname) return invalid(baseUrl, '中转地址需要使用 HTTPS。');
    if (url.username || url.password) return invalid(baseUrl, '请把密钥填在下方密钥栏，不要放进地址。');
    if (!model.value.trim()) return invalid(model, '请填写服务商提供的模型 ID。');
    if (!apiKey.value.trim() && !matchesSaved(value)) return invalid(apiKey, '请填写中转密钥。');
    if (!value?.defaultWorkspace) { message('默认本机项目尚未就绪，请稍后重试或打开更多设置。', true); return false; }
    return true;
  }
  function controls() {
    const value = current();
    for (const input of [baseUrl, model, apiKey]) input.disabled = pending;
    submit.disabled = pending || !value || value.engineAvailable === false;
    settings.disabled = pending;
    form.setAttribute('aria-busy', String(pending));
    submit.textContent = pending ? '正在连接…' : saved ? '重试连接' : '保存并连接';
    const canRemember = rememberKey(value);
    keyNote.textContent = canRemember ? '' : '密钥仅用于本次运行，关闭程序后需要重新填写。';
    keyNote.hidden = canRemember;
    apiKey.placeholder = matchesSaved(value) ? '已保存密钥，留空继续使用' : '输入中转密钥';
    modelField?.update(value?.harness?.relayCatalog);
  }
  function update(value = current()) {
    if (disposed) return;
    snapshot = value;
    const inOwnFlow = ownsSetup && (!retryProfileId || !value?.profileId || retryProfileId === value.profileId);
    card.hidden = value?.phase === 'ready' || !(initial(value) || inOwnFlow);
    if (card.hidden && (!pending || value?.phase === 'ready')) apiKey.value = '';
    if (!card.hidden && value?.engineAvailable === false && !pending) message('本地引擎尚未就绪，请在更多设置中查看原因。', true);
    controls();
  }
  function safeError(error, secret) {
    let text = typeof error === 'string' ? error : error?.message;
    if (!text) return '请检查填写内容后重试，也可以打开更多设置查看连接。';
    text = text.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').replace(/^Error:\s*/i, '');
    for (const token of [secret, secret && encodeURIComponent(secret)].filter(Boolean)) text = text.split(token).join('[密钥已隐藏]');
    return text.slice(0, 400);
  }
  async function connect(event) {
    event.preventDefault();
    if (pending || disposed || card.hidden || submit.disabled) return;
    const value = current(); if (!validate(value)) return;
    pending = true; ownsSetup = true; message('正在保存连接并启动本地引擎…'); controls();
    let secret = apiKey.value.trim();
    try {
      const outcome = await saveAndConnect({ baseUrl: baseUrl.value.trim(), model: model.value.trim(), apiKey: secret,
        workspacePath: value.defaultWorkspace, executionMode: 'project', rememberKey: rememberKey(value) });
      if (disposed) return;
      saved = Boolean(outcome?.saved || outcome?.connected);
      if (saved) { apiKey.value = ''; retryProfileId = current()?.profileId ?? retryProfileId; }
      if (outcome?.connected) { ownsSetup = false; message('连接已就绪，可以开始任务。'); card.hidden = true; }
      else message(`${saved ? '连接已保存，但引擎未连接。' : '连接未保存。'}${safeError(outcome?.error, secret)}`, true);
    } catch (error) {
      if (disposed) return;
      saved = Boolean(saved || error?.saved);
      if (saved) { apiKey.value = ''; retryProfileId = current()?.profileId ?? retryProfileId; }
      message(`${saved ? '连接已保存，但引擎未连接。' : '连接未保存。'}${safeError(error, secret)}`, true);
    } finally {
      secret = '';
      pending = false;
      if (!disposed) controls();
    }
  }
  form.addEventListener('submit', connect);
  if (typeof fetchModels === 'function') modelField = mountRelayModelField({ input: model, baseInput: baseUrl, keyInput: apiKey, options: modelOptions, status: modelStatus, refresh: refreshModels,
    getState: current, invoke: (_, params) => fetchModels(params), isEnabled: () => !disposed && !card.hidden });
  else { modelTools.hidden = true; modelStatus.hidden = true; }
  update(snapshot);
  return {
    update,
    focus() { if (!disposed && !card.hidden) baseUrl.focus(); },
    dispose() { disposed = true; modelField?.dispose(); apiKey.value = ''; form.removeEventListener('submit', connect); card.remove(); },
  };
}
