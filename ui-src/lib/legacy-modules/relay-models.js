/**
 * Bundled ES module migrated from legacy ui/relay-models.mjs.
 * @module ui-src/lib/legacy-modules/relay-models
 */
// Renderer-only model discovery. Secrets stay in the request closure and never
// enter DOM attributes, browser storage, returned snapshots or diagnostic text.
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
export const KNOWN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const LEVELS = ['low', 'medium', 'high'];
const LABELS = { low: '低', medium: '中', high: '高' };
const endpoint = value => { try { return new URL(value).href.replace(/\/$/, ''); } catch { return null; } };

export function relayModelBands(model) {
  const seen = new Set();
  return (Array.isArray(model?.reasoningBands) ? model.reasoningBands : [])
    .filter(band => LEVELS.includes(band?.level) && typeof band.effort === 'string' && EFFORT.test(band.effort) && !seen.has(band.level) && seen.add(band.level))
    .sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level))
    .map(({ level, effort }) => ({ level, label: LABELS[level], effort }));
}
export function relayModelId(model) { return typeof (model?.model ?? model?.id) === 'string' ? (model.model ?? model.id).trim() : ''; }
export function reasoningChoices(model) {
  const declared = model?.supportedReasoningEfforts?.map(entry => entry.reasoningEffort) ?? [];
  return [...new Set([...KNOWN_EFFORTS, ...declared])].map(effort => ({
    effort,
    enabled: model?.reasoningDeclared !== true || declared.includes(effort),
    verified: declared.includes(effort),
  }));
}
export function relayCatalogModels(catalog) {
  if (catalog?.status !== 'ready' || !Array.isArray(catalog.models)) return [];
  const seen = new Set();
  return catalog.models.slice(0, 2000).flatMap(model => {
    const id = relayModelId(model);
    if (!id || id.length > 500 || seen.has(id)) return [];
    seen.add(id);
    return [{ id, model: id, displayName: typeof model.displayName === 'string' && model.displayName.trim() ? model.displayName.trim().slice(0, 500) : id,
      image: model.image, tools: model.tools, reasoningDeclared: model.reasoningDeclared,
      reasoningBands: relayModelBands(model), supportedReasoningEfforts: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.filter(entry => typeof entry?.reasoningEffort === 'string' && EFFORT.test(entry.reasoningEffort)).map(({ reasoningEffort }) => ({ reasoningEffort })) : [] }];
  });
}
export function relayModelRequest(baseUrl, apiKey, state) {
  baseUrl = String(baseUrl ?? '').trim(); apiKey = String(apiKey ?? '').trim();
  let url; try { url = new URL(baseUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (apiKey) return { baseUrl, apiKey };
  // Reusing a stored key is intentionally stricter than URL equivalence.
  if (state?.profileId && state.hasKey && baseUrl === state.settings?.baseUrl) return { baseUrl, profileId: state.profileId };
  return null;
}
function safeError(value, secret) {
  let text = String(value?.message ?? value ?? '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').replace(/^Error:\s*/i, '');
  for (const key of [secret, secret && encodeURIComponent(secret)].filter(Boolean)) text = text.split(key).join('[密钥已隐藏]');
  return text.slice(0, 400);
}
export function relayCatalogMessage(catalog) {
  if (catalog.status === 'loading') return '正在获取此中转的模型…';
  if (catalog.status === 'ready') return catalog.models.length ? `已获取 ${catalog.models.length} 个中转模型；仍可手动输入模型 ID。` : '此中转返回空模型列表，可手动输入模型 ID。';
  if (catalog.status === 'unsupported') return '此中转未提供模型目录，可手动输入模型 ID。';
  if (catalog.status === 'error') return `${catalog.error || '模型目录获取失败。'} 可重试，或手动输入模型 ID。`;
  return '填写中转地址和密钥后可获取模型，也可手动输入模型 ID。';
}

export function createRelayModels({ getRequest, getOwner = () => '', invoke, onChange = () => {} }) {
  let identity = '', generation = 0, current = { status: 'idle', baseUrl: '', models: [], checkedAt: null }, inFlight = null, seedSignature = '', disposed = false;
  const emit = next => { const changed = JSON.stringify(next) !== JSON.stringify(current); current = next; if (changed) onChange(current); return current; };
  function context() {
    if (disposed) return null;
    const request = getRequest();
    const key = JSON.stringify([getOwner(), request?.baseUrl, request?.apiKey, request?.profileId]);
    if (key !== identity) {
      identity = key; generation++; inFlight = null; seedSignature = '';
      emit({ status: 'idle', baseUrl: request?.baseUrl ?? '', models: [], checkedAt: null });
    }
    return request;
  }
  function update(seed) {
    const request = context();
    if (!request || request.apiKey || !seed) return current;
    const signature = JSON.stringify([seed.status, seed.baseUrl, seed.checkedAt, seed.models, seed.error]);
    if (signature === seedSignature) return current;
    seedSignature = signature;
    if (seed.status === 'idle') {
      // A newly idle host cache means its active credential scope was cleared.
      // Invalidate an older in-flight stored-key lookup as well as its result.
      generation++; inFlight = null; emit({ status: 'idle', baseUrl: request.baseUrl, models: [], checkedAt: null });
    }
    else if (seed.status === 'loading' && seed.baseUrl === request.baseUrl) emit({ status: 'loading', baseUrl: request.baseUrl, models: [], checkedAt: null });
    else if (seed.baseUrl === request.baseUrl && ['ready', 'unsupported', 'error'].includes(seed.status)) {
      emit({ status: seed.status, baseUrl: seed.baseUrl, models: relayCatalogModels(seed), checkedAt: seed.checkedAt ?? null, ...(seed.error ? { error: safeError(seed.error, '') } : {}) });
    }
    return current;
  }
  async function request({ force = false } = {}) {
    const params = context();
    if (!params) return current;
    if (inFlight) return inFlight;
    if (!force && current.status !== 'idle') return current;
    const ticket = ++generation, owner = identity;
    let settle;
    inFlight = new Promise(resolve => { settle = resolve; });
    emit({ status: 'loading', baseUrl: params.baseUrl, models: [], checkedAt: null });
    const operation = (async () => {
      await Promise.resolve();
      let next;
      try {
        const result = await invoke('relayModels', { ...params });
        const status = ['ready', 'unsupported', 'error'].includes(result?.status) ? result.status : 'error';
        if (endpoint(result?.baseUrl) !== endpoint(params.baseUrl)) throw new Error('模型目录对应的地址已变化，请重新获取。');
        next = { status, baseUrl: params.baseUrl, models: relayCatalogModels(result), checkedAt: result?.checkedAt ?? null,
          ...(result?.error ? { error: safeError(result.error, params.apiKey) } : status === 'error' ? { error: '模型目录获取失败。' } : {}) };
      } catch (error) { next = { status: 'error', baseUrl: params.baseUrl, models: [], checkedAt: null, error: safeError(error, params.apiKey) || '模型目录获取失败。' }; }
      context();
      if (ticket !== generation || owner !== identity) return null;
      inFlight = null; return emit(next);
    })();
    inFlight = operation; settle(operation);
    return operation;
  }
  return { update, request, snapshot: () => { context(); return current; }, available: () => Boolean(context()),
    dispose() { disposed = true; generation++; identity = ''; inFlight = null; current = { status: 'idle', baseUrl: '', models: [], checkedAt: null }; } };
}

// The editable field remains the fallback; native datalist suggestions never
// replace the user's text or claim that an unlisted ID has been verified.
export function mountRelayModelField({ input, baseInput, keyInput, options, status, refresh, getState, invoke, isEnabled = () => true, onCatalog = () => {} }) {
  const document = input.ownerDocument;
  let disposed = false;
  const render = catalog => {
    options.replaceChildren();
    for (const model of catalog.models) {
      const option = document.createElement('option'); option.value = relayModelId(model); option.label = model.displayName; options.append(option);
    }
    status.textContent = relayCatalogMessage(catalog); status.title = status.textContent; status.dataset.state = catalog.status;
    refresh.textContent = catalog.status === 'loading' ? '正在获取…' : catalog.status === 'idle' ? '获取中转模型' : '刷新中转模型';
    refresh.disabled = catalog.status === 'loading' || !controller.available();
    refresh.setAttribute('aria-busy', String(catalog.status === 'loading'));
    onCatalog(catalog);
  };
  const controller = createRelayModels({ getRequest: () => disposed || !isEnabled() ? null : relayModelRequest(baseInput.value, keyInput.value, getState()), getOwner: () => getState()?.profileId ?? '', invoke,
    onChange: catalog => render(catalog) });
  const change = () => { if (!disposed) { const catalog = controller.update(); render(catalog); } };
  const automatic = () => { if (!disposed && !input.disabled && controller.available()) void controller.request(); };
  const manual = () => { if (!disposed) void controller.request({ force: true }); };
  for (const field of [baseInput, keyInput]) { field.addEventListener('input', change); field.addEventListener('blur', automatic); }
  refresh.addEventListener('click', manual);
  return { update(seed) { const catalog = controller.update(seed); render(catalog); return catalog; }, snapshot: controller.snapshot, refresh: options => controller.request(options),
    dispose() { disposed = true; controller.dispose(); for (const field of [baseInput, keyInput]) { field.removeEventListener('input', change); field.removeEventListener('blur', automatic); } refresh.removeEventListener('click', manual); } };
}
