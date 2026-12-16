import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { RemoteGatewayServer } from '../remote-gateway/server.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const MOBILE_UI_FILE = path.resolve(import.meta.dirname, '..', 'remote-gateway', 'mobile-ui.html');

function reqRaw(url, { method = 'GET', token, headers = {}, body } = {}) {
  const payload = body !== undefined ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      agent: false,
      headers: {
        connection: 'close',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
        ...(payload ? { 'content-length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Minimal in-memory DOM harness for running `mobile-ui.html`'s inline script
 * directly against a real local `RemoteGatewayServer` without external deps.
 */
function createMobileUiSandbox(html, baseUrl, { fetchImpl = null, manualTimers = false } = {}) {
  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _toString() {
      return [...this._set].join(' ');
    }
    add(...names) { for (const n of names) if (n) this._set.add(n); }
    remove(...names) { for (const n of names) this._set.delete(n); }
    contains(name) { return this._set.has(name); }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); return false; }
        this._set.add(name); return true;
      }
      if (force) { this._set.add(name); return true; }
      this._set.delete(name); return false;
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.id = '';
      this.type = '';
      this.value = '';
      this.disabled = false;
      this.scrollTop = 0;
      this.scrollHeight = 40;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.classList = new MiniClassList(this);
      this._textContent = '';
      this.onclick = null;
    }
    get className() { return this.classList._toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'id') this.id = str;
      if (name === 'class') this.className = str;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = str;
      }
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    appendChild(child) { this.children.push(child); return child; }
    append(...nodes) { for (const n of nodes) this.children.push(n); }
    replaceChildren(...nodes) { this._textContent = ''; this.children = [...nodes]; }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    click() {
      const evt = { stopPropagation() {}, preventDefault() {}, target: this };
      if (typeof this.onclick === 'function') return this.onclick(evt);
      for (const fn of this.listeners.get('click') || []) fn(evt);
      return undefined;
    }
    querySelectorAll(selector) {
      const results = [];
      const match = node => {
        if (selector === 'button[data-perm]') {
          return node.tagName === 'BUTTON' && node.dataset.perm !== undefined;
        }
        if (selector === 'button') return node.tagName === 'BUTTON';
        return false;
      };
      const walk = node => {
        for (const c of node.children) {
          if (match(c)) results.push(c);
          walk(c);
        }
      };
      walk(this);
      return results;
    }
  }

  // Parse all elements with id="..." from HTML body so initial hidden classes and perm buttons exist.
  const elementsById = new Map();
  const tagRe = /<(header|section|nav|main|div|span|button|input|textarea|svg)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[1];
    const attrs = m[2];
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    if (!idMatch) continue;
    const node = new MiniElement(tag);
    node.id = idMatch[1];
    const clsMatch = attrs.match(/\bclass="([^"]+)"/);
    if (clsMatch) node.className = clsMatch[1];
    const expMatch = attrs.match(/\baria-expanded="([^"]+)"/);
    if (expMatch) node.setAttribute('aria-expanded', expMatch[1]);
    elementsById.set(node.id, node);
  }

  // Populate perm-picker child buttons from HTML so onclick bindings work identically to browser.
  const permPicker = elementsById.get('perm-picker');
  if (permPicker) {
    const permBtnRe = /<button\b([^>]*data-perm="([^"]+)"[^>]*)>([^<]*)<\/button>/gi;
    let pm;
    while ((pm = permBtnRe.exec(html)) !== null) {
      const btn = new MiniElement('button');
      const clsMatch = pm[1].match(/\bclass="([^"]+)"/);
      if (clsMatch) btn.className = clsMatch[1];
      btn.setAttribute('data-perm', pm[2]);
      btn.textContent = pm[3].trim();
      permPicker.appendChild(btn);
    }
  }

  const storageMap = new Map();
  const sessionStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: k => { storageMap.delete(k); },
  };

  const intervals = [];
  const timeouts = [];
  const manualTimeoutQueue = [];
  let sseAbortedCount = 0;

  const sandboxFetch = (rawPath, opts = {}) => {
    const resolved = new URL(rawPath, `${baseUrl}/`).toString();
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => { sseAbortedCount++; }, { once: true });
    }
    if (typeof fetchImpl === 'function') {
      return fetchImpl(rawPath, opts, () => fetch(resolved, opts));
    }
    return fetch(resolved, opts);
  };

  const document = {
    visibilityState: 'visible',
    getElementById: id => elementsById.get(id) || null,
    createElement: tag => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
  };

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'mobile-ui.html must contain inline script');

  const context = vm.createContext({
    document,
    sessionStorage,
    fetch: sandboxFetch,
    AbortController,
    TextDecoder,
    URL,
    Date,
    Number,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    Error,
    JSON,
    encodeURIComponent,
    setInterval: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      intervals.push(handle);
      return handle;
    },
    clearInterval: handle => { if (handle) handle.cleared = true; },
    setTimeout: (fn, ms) => {
      if (manualTimers) {
        const entry = { fn, ms, cleared: false };
        manualTimeoutQueue.push(entry);
        return entry;
      }
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      timeouts.push(handle);
      return handle;
    },
    clearTimeout: handle => {
      if (manualTimers && handle && typeof handle === 'object') {
        handle.cleared = true;
        return;
      }
      clearTimeout(handle);
    },
  });

  // Expose internal accessors at tail of script strictly inside test VM (without modifying production file).
  const instrumentedScript = `${scriptMatch[1]}\n;globalThis.__test = {
    refreshStatus,
    refreshPcData,
    refreshCloudData,
    openPcSession,
    openCloudSession,
    setSelectedPermission,
    clearAuthState,
    resetFormState,
    getState: () => ({
      authEpoch,
      pcOpenSeq,
      pcSelectionEpoch,
      cloudOpenSeq,
      activeTab,
      activePcThreadId,
      pendingPcThreadId,
      activeCloudSessionId,
      pendingCloudSessionId,
      selectedProjectId,
      selectedPermission,
      nodeOnline,
      copyingToPc,
      legacyGatewayDetected,
      streamActive: Boolean(streamAbort),
      scheduleDrawerOpen,
      confirmDeleteScheduleId,
    }),
  };`;
  vm.runInContext(instrumentedScript, context);

  return {
    api: context.__test,
    $: id => elementsById.get(id),
    elementsById,
    sessionStorage,
    getSseAbortedCount: () => sseAbortedCount,
    flushManualTimeouts: () => {
      const pending = manualTimeoutQueue.splice(0, manualTimeoutQueue.length);
      for (const entry of pending) {
        if (!entry.cleared) entry.fn();
      }
    },
    cleanup: () => {
      context.__test.clearAuthState('test cleanup');
      for (const t of timeouts) clearTimeout(t);
      for (const entry of manualTimeoutQueue) entry.cleared = true;
    },
  };
}

test('M4.5 mobile-ui.html static audit: zero native <select>, zero proprietary-commercial-font, zero seq/tick debug noise, zero selectable full, all font-size >= 12px', async () => {
  const html = await fs.readFile(MOBILE_UI_FILE, 'utf8');

  // 1. Zero native <select> / <option>
  assert.doesNotMatch(html, /<\s*select\b/i, 'must not contain native <select>');
  assert.doesNotMatch(html, /<\s*option\b/i, 'must not contain native <option>');
  assert.doesNotMatch(html, /#project-select|#perm-select/, 'legacy select IDs must be removed');

  // 2. Zero proprietary-commercial-font font hardcoding
  assert.doesNotMatch(html, new RegExp(['Harmony', 'OS'].join(''), 'i'), 'must not hardcode proprietary-commercial-font font');

  // 3. Zero engineer debug noise (#pc-seq-badge / seq 0 / schedules/tick)
  assert.doesNotMatch(html, /pc-seq-badge/, 'must remove #pc-seq-badge');
  assert.doesNotMatch(html, /\bseq\s*0\b/i, 'must remove seq 0 debug badge');
  assert.doesNotMatch(html, /schedules\/tick/i, 'must remove schedules/tick debug button');
  assert.doesNotMatch(html, /btn-schedule-tick/, 'must remove #btn-schedule-tick');

  // 4. Zero disk path field references in mobile UI
  assert.doesNotMatch(html, /projectPath/, 'mobile UI must never hold or transmit local projectPath');

  // 5. Permission selector has read-only + project + locked boundary label, and NO selectable full option
  assert.match(html, /data-perm="read-only"/);
  assert.match(html, /data-perm="project"/);
  assert.doesNotMatch(html, /data-perm="full"/i, 'full permission must never be selectable');
  assert.match(html, /完全访问\s*·\s*仅限电脑本机/);
  assert.match(html, /aria-disabled="true"/);

  // 6. All CSS font-size declarations must be >= 12px
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(styleMatch, 'must contain inline stylesheet');
  const fontMatches = [...styleMatch[1].matchAll(/font-size\s*:\s*([0-9.]+)\s*(px|rem|em)/gi)];
  assert.ok(fontMatches.length >= 10, 'expected font-size declarations in stylesheet');
  for (const [, rawNum, unit] of fontMatches) {
    const val = Number(rawNum);
    assert.equal(unit.toLowerCase(), 'px', `expected explicit px font-size, got ${rawNum}${unit}`);
    assert.ok(val >= 12, `font-size must be >= 12px, found ${val}px`);
  }

  // 7. Mobile ergonomic & theme contracts
  assert.match(html, /#f6f6f5/i);
  assert.match(html, /#ffffff/i);
  assert.match(html, /#0d9488/i);
  assert.match(html, /#131312/i);
  assert.match(html, /#1e1e1c/i);
  assert.match(html, /#14b8a6/i);
  assert.match(html, /prefers-color-scheme:\s*dark/i);
  assert.match(html, /enterkeyhint="enter"/i);
  assert.match(html, /id="btn-logout"/);
  assert.match(html, /id="schedule-drawer-body"[^>]*class="[^"]*\bhidden\b|class="[^"]*\bhidden\b[^"]*"[^>]*id="schedule-drawer-body"/);
  assert.match(html, /安全红线：越界或完全访问仅限电脑屏幕前本机确认/);
  assert.match(html, /该会话已切为完全访问权限，已按安全红线在手机端锁定/);

  // 8. Every $('id') referenced in inline script must exist in HTML markup
  const scriptBlock = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
  for (const [, domId] of scriptBlock.matchAll(/\$\('([^']+)'\)/g)) {
    assert.ok(html.includes(`id="${domId}"`), `referenced DOM id="${domId}" must exist in HTML`);
  }
});

test('M4.5 server.mjs safe projection & mobile-ui.html runtime: projectId dispatch, zero path leak, full 403 block, L402 escalation lockout, drawer & logout', async t => {
  const dataDir = await testDirectory(t);
  const workspaceRoot = await testDirectory(t);
  const projDir = path.join(workspaceRoot, 'mobile-safe-proj');
  await fs.mkdir(projDir, { recursive: true });
  const mobileToken = 'mob_m45_' + 'a'.repeat(32);
  const nodeToken = 'nod_m45_' + 'b'.repeat(32);

  const gw = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    scheduleTickMs: 60_000,
    sseHeartbeatMs: 250,
  });
  await gw.start();
  let host = null;
  let offlineSandbox = null;
  let onlineSandbox = null;

  try {
    const baseHttp = `http://127.0.0.1:${gw.actualPort}`;
    const wsUrl = `ws://127.0.0.1:${gw.actualPort}/ws/node`;

    // Fetch live HTML from gateway and verify server serves the upgraded mobile UI.
    const htmlRes = await reqRaw(`${baseHttp}/`);
    assert.equal(htmlRes.status, 200);
    const html = htmlRes.text;

    // 1. Offline mode: mobile UI auto-selects 'cloud' tab, schedule drawer collapsed by default,
    //    and schedule deletion requires inline two-step confirmation ('确认删除' / '取消').
    offlineSandbox = createMobileUiSandbox(html, baseHttp);
    offlineSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
    await offlineSandbox.api.refreshStatus();
    assert.equal(offlineSandbox.api.getState().activeTab, 'cloud', 'offline must default to 24h cloud assistant');
    assert.equal(offlineSandbox.$('cloud-view').classList.contains('hidden'), false);
    assert.equal(offlineSandbox.$('pc-view').classList.contains('hidden'), true);
    assert.equal(offlineSandbox.$('schedule-drawer-body').classList.contains('hidden'), true, 'schedule drawer must be collapsed by default');

    // Toggle schedule drawer open and test inline 2-step delete confirmation.
    offlineSandbox.$('btn-toggle-schedules').click();
    assert.equal(offlineSandbox.$('schedule-drawer-body').classList.contains('hidden'), false);
    assert.equal(offlineSandbox.$('btn-toggle-schedules').getAttribute('aria-expanded'), 'true');

    const schedCreate = await reqRaw(`${baseHttp}/api/cloud/schedules`, {
      method: 'POST',
      token: mobileToken,
      body: { name: '午间巡检', prompt: '汇总状态', schedule: { kind: 'cron', cron: '0 12 * * *' } },
    });
    assert.equal(schedCreate.status, 201);
    await offlineSandbox.api.refreshCloudData();

    const schedItem1 = offlineSandbox.$('cloud-schedule-list').children[0];
    const delButtons1 = schedItem1.querySelectorAll('button');
    assert.equal(delButtons1.length, 1);
    assert.equal(delButtons1[0].textContent, '删除');
    // First click opens inline confirmation without deleting
    delButtons1[0].click();
    const confirmButtons = offlineSandbox.$('cloud-schedule-list').children[0].querySelectorAll('button');
    assert.deepEqual(confirmButtons.map(b => b.textContent), ['确认删除', '取消']);
    assert.equal((await reqRaw(`${baseHttp}/api/cloud/schedules`, { token: mobileToken })).body.schedules.length, 1);
    // Cancel reverts cleanly
    confirmButtons[1].click();
    assert.equal(offlineSandbox.$('cloud-schedule-list').children[0].querySelectorAll('button')[0].textContent, '删除');
    // Confirm actually deletes
    offlineSandbox.$('cloud-schedule-list').children[0].querySelectorAll('button')[0].click();
    await offlineSandbox.$('cloud-schedule-list').children[0].querySelectorAll('button')[0].click();
    await waitFor(async () => (await reqRaw(`${baseHttp}/api/cloud/schedules`, { token: mobileToken })).body.schedules.length === 0, 2000);
    offlineSandbox.cleanup();
    offlineSandbox = null;

    // 2. Start desktop host with project and connect outbound to gateway.
    const hostBundle = await testHost(t, { localBridgePort: 0 });
    host = hostBundle.host;
    await host.invoke('configure', { ...hostBundle.settings, workspacePath: projDir, executionMode: 'project' });
    await host.invoke('connect');
    await host.invoke('projectCreate', { name: 'mobile-safe-proj', path: projDir });

    const pcSession = await host.invoke('newThread', { permission: 'project' });
    const pcThreadId = pcSession.activeThread;
    host.items.set(pcThreadId, [
      { id: 'u1', type: 'userMessage', role: 'user', text: '帮我检查构建状态' },
      { id: 'a1', type: 'agentMessage', role: 'assistant', text: '项目内检查完成，一切正常。' },
    ]);

    await host.invoke('remoteNodeConfigure', {
      gatewayUrl: wsUrl,
      nodeToken,
      deviceName: 'Mobile-Test-PC',
      enabled: true,
    });
    await waitFor(() => gw.isNodeOnline());

    // 3. `/api/status` safe projection: provides stable `projectId` + `mobileProjects`, zero absolute disk path leakage!
    const statusRes = await reqRaw(`${baseHttp}/api/status`, { token: mobileToken });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.nodeOnline, true);
    assert.ok(Array.isArray(statusRes.body.mobileProjects) && statusRes.body.mobileProjects.length >= 1);
    const projEntry = statusRes.body.mobileProjects.find(p => p.name === 'mobile-safe-proj');
    assert.ok(projEntry && typeof projEntry.id === 'string' && projEntry.id.length > 0);
    assert.match(projEntry.id, /^proj_[0-9a-f]{12}$/, 'projects with path must deterministically derive proj_<12hex>');
    assert.equal(projEntry.projectId, projEntry.id);
    assert.equal(projEntry.path, undefined, 'mobileProjects must not expose disk path');
    assert.equal(statusRes.body.node.projects[0].path, undefined, 'node.projects must not expose disk path');
    assert.equal(statusRes.body.liveStatus.projects[0].path, undefined, 'liveStatus.projects must not expose disk path');
    const serializedStatus = JSON.stringify(statusRes.body);
    assert.equal(serializedStatus.includes(projDir), false, 'status JSON must not leak raw project path');
    assert.equal(serializedStatus.includes(projDir.replace(/\\/g, '/')), false, 'status JSON must not leak slash-normalized path');

    // Verify deterministic path-hash ID stability regardless of upstream id presence or list order.
    const reusedProjected = gw.syncProjectProjection([{ name: 'reused-id-proj', path: projDir }]);
    assert.equal(reusedProjected[0].id, projEntry.id, 'same path must yield identical proj_<12hex> even when id omitted');
    const freshPath = path.join(workspaceRoot, 'unidentified-proj');
    const fallbackProjected1 = gw.syncProjectProjection([{ name: 'no-id-proj', path: freshPath }]);
    const fallbackProjected2 = gw.syncProjectProjection([{ name: 'no-id-proj', path: freshPath }]);
    assert.equal(fallbackProjected1[0].id, fallbackProjected2[0].id);
    assert.match(fallbackProjected1[0].id, /^proj_[0-9a-f]{12}$/);
    assert.equal(fallbackProjected1[0].path, undefined);
    // Re-sync real host projects back via `/api/status`
    await reqRaw(`${baseHttp}/api/status`, { token: mobileToken });

    // 4. `POST /api/dispatch` resolves `projectId` -> real `projectPath` on server, blocks `full` (403), rejects unknown projectId (400), and keeps legacy `projectPath` compatible!
    const fullBlocked = await reqRaw(`${baseHttp}/api/dispatch`, {
      method: 'POST',
      token: mobileToken,
      body: { projectId: projEntry.id, permission: 'full', prompt: 'try full via projectId' },
    });
    assert.equal(fullBlocked.status, 403);

    const unknownProj = await reqRaw(`${baseHttp}/api/dispatch`, {
      method: 'POST',
      token: mobileToken,
      body: { projectId: 'proj_does_not_exist', permission: 'read-only', prompt: 'bad project' },
    });
    assert.equal(unknownProj.status, 400);
    assert.equal(unknownProj.body.code, 'UNKNOWN_PROJECT_ID');

    const dispatchedById = await reqRaw(`${baseHttp}/api/dispatch`, {
      method: 'POST',
      token: mobileToken,
      body: { projectId: projEntry.id, permission: 'read-only', prompt: 'dispatch using projectId only' },
    });
    assert.equal(dispatchedById.status, 201);
    assert.equal(dispatchedById.body.status, 'dispatched');
    const dispatchedThreadId = dispatchedById.body.result.threadId;
    assert.ok(dispatchedThreadId);
    await waitFor(() => !host.runningTurns.has(dispatchedThreadId));

    // Legacy `projectPath` parameter still works for backward compatibility.
    const dispatchedByPath = await reqRaw(`${baseHttp}/api/dispatch`, {
      method: 'POST',
      token: mobileToken,
      body: { projectPath: projDir, permission: 'project', prompt: 'legacy path dispatch' },
    });
    assert.equal(dispatchedByPath.status, 201);
    await waitFor(() => !host.runningTurns.has(dispatchedByPath.body.result.threadId));

    // Cloud -> PC copy-snapshot also resolves `projectId` without disk path.
    const cloudSess = await reqRaw(`${baseHttp}/api/cloud/sessions`, {
      method: 'POST',
      token: mobileToken,
      body: { title: '云端方案' },
    });
    const copyRes = await reqRaw(`${baseHttp}/api/sessions/${encodeURIComponent(cloudSess.body.session.id)}/copy-snapshot`, {
      method: 'POST',
      token: mobileToken,
      body: { direction: 'cloud_to_pc', projectId: projEntry.id, permission: 'read-only' },
    });
    assert.equal(copyRes.status, 201);
    assert.equal(copyRes.body.pcSession.projectName, 'mobile-safe-proj');

    // 5. Register both a normal in-workspace approval and a localOnly approval to verify structured mobile rendering.
    const inWsToken = `app-in-${randomUUID().slice(0, 8)}`;
    const localOnlyToken = `app-loc-${randomUUID().slice(0, 8)}`;
    host.items.get(pcThreadId).push({
      id: 'fc-m45-1',
      turnId: 'turn-m45',
      type: 'fileChange',
      changes: [{ path: path.join(projDir, 'index.js'), kind: { type: 'update' } }],
    });
    host.approvals.set(inWsToken, {
      token: inWsToken,
      rpc: host.rpc,
      epoch: host.connectionEpoch,
      serverId: 'srv-m45-in',
      method: 'item/fileChange/requestApproval',
      threadId: pcThreadId,
      turnId: 'turn-m45',
      itemId: 'fc-m45-1',
      grantRoot: projDir,
      reason: '更新项目内 index.js',
    });
    host.approvals.set(localOnlyToken, {
      token: localOnlyToken,
      rpc: host.rpc,
      epoch: host.connectionEpoch,
      serverId: 'srv-m45-loc',
      method: 'item/fileChange/requestApproval',
      threadId: pcThreadId,
      turnId: 'turn-m45',
      itemId: 'fc-m45-loc',
      localOnly: true,
      risk: 'outside_workspace',
      reason: '越界修改系统文件',
    });

    // 6. Online mobile UI runtime: auto-defaults to 'pc', renders zero paths, separates normal vs localOnly approvals,
    //    and properly locks + clears `#pc-detail-card` when viewed session escalates to `full` (HTTP 403)!
    onlineSandbox = createMobileUiSandbox(html, baseHttp);
    onlineSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
    await onlineSandbox.api.refreshStatus();
    await onlineSandbox.api.refreshPcData();

    assert.equal(onlineSandbox.api.getState().activeTab, 'pc', 'online PC must default directly to PC co-viewing tab');
    assert.equal(onlineSandbox.$('pc-view').classList.contains('hidden'), false);
    assert.equal(onlineSandbox.$('cloud-view').classList.contains('hidden'), true);
    assert.equal(onlineSandbox.$('btn-logout').classList.contains('hidden'), false);
    assert.equal(onlineSandbox.$('project-picker-label').textContent, 'mobile-safe-proj');
    assert.equal(onlineSandbox.api.getState().selectedProjectId, projEntry.id);

    // Permission picker refuses 'full'
    onlineSandbox.api.setSelectedPermission('project');
    assert.equal(onlineSandbox.api.getState().selectedPermission, 'project');
    onlineSandbox.api.setSelectedPermission('full');
    assert.equal(onlineSandbox.api.getState().selectedPermission, 'project');

    // Verify rendered project picker options contain ONLY project names (zero absolute paths)
    const optionTexts = onlineSandbox.$('project-picker-panel').children.map(c => c.textContent).join('\n');
    assert.ok(optionTexts.includes('mobile-safe-proj'));
    assert.equal(optionTexts.includes(projDir), false);

    // Verify structured approval cards: normal card has 2 buttons ('单次批准', '拒绝'), localOnly card has 0 buttons + red lock text!
    const approvalCards = onlineSandbox.$('pc-approval-list').children;
    assert.equal(approvalCards.length, 2);
    const normalCard = approvalCards.find(c => !c.classList.contains('local-only'));
    const lockedCard = approvalCards.find(c => c.classList.contains('local-only'));
    assert.ok(normalCard && lockedCard);
    assert.deepEqual(normalCard.querySelectorAll('button').map(b => b.textContent), ['单次批准', '拒绝']);
    assert.equal(lockedCard.querySelectorAll('button').length, 0, 'localOnly approval card must NEVER render any approve button');
    assert.match(lockedCard.textContent, /安全红线：越界或完全访问仅限电脑屏幕前本机确认/);

    host.approvals.delete(inWsToken);
    host.approvals.delete(localOnlyToken);

    // 7. L402 403 escalation lockout verification against REAL server.mjs + host!
    const opened = await onlineSandbox.api.openPcSession(pcThreadId);
    assert.equal(opened, true);
    assert.equal(onlineSandbox.api.getState().activePcThreadId, pcThreadId);
    assert.equal(onlineSandbox.$('pc-detail-card').classList.contains('hidden'), false);
    assert.ok(onlineSandbox.$('pc-messages').children.length >= 2);
    assert.equal(onlineSandbox.$('pc-lock-notice').classList.contains('hidden'), true);

    // Escalate that exact session to `full` on the PC host!
    const threadRecord = host.store.selected.threads.find(th => th.id === pcThreadId);
    assert.ok(threadRecord);
    threadRecord.permission = 'full';
    threadRecord.backgroundPermission = 'full';
    host.store.selected.settings.executionMode = 'full';

    // Confirm raw HTTP endpoint indeed returns 403.
    const raw403 = await reqRaw(`${baseHttp}/api/pc/sessions/${encodeURIComponent(pcThreadId)}`, { token: mobileToken });
    assert.equal(raw403.status, 403);

    // Now invoke mobile UI `openPcSession(pcThreadId, { preserveLive: true })` (the exact path that previously swallowed 403!).
    const afterEscalate = await onlineSandbox.api.openPcSession(pcThreadId, { preserveLive: true });
    assert.equal(afterEscalate, false);
    assert.equal(onlineSandbox.api.getState().activePcThreadId, null, 'activePcThreadId must reset to null on 403');
    assert.equal(onlineSandbox.$('pc-detail-card').classList.contains('hidden'), true, '#pc-detail-card must be hidden on 403');
    assert.equal(onlineSandbox.$('pc-messages').children.length, 0, '#pc-messages must be cleared on 403');
    assert.equal(onlineSandbox.$('pc-lock-notice').classList.contains('hidden'), false, 'lock notice must become visible on 403');
    assert.match(onlineSandbox.$('pc-lock-notice').textContent, /该会话已切为完全访问权限，已按安全红线在手机端锁定/);

    // Also verify escalation lockout via polling `refreshPcData()` on a second viewed session.
    host.store.selected.settings.executionMode = 'project';
    const opened2 = await onlineSandbox.api.openPcSession(dispatchedThreadId);
    assert.equal(opened2, true);
    assert.equal(onlineSandbox.api.getState().activePcThreadId, dispatchedThreadId);
    const threadRecord2 = host.store.selected.threads.find(th => th.id === dispatchedThreadId);
    assert.ok(threadRecord2);
    threadRecord2.permission = 'full';
    threadRecord2.backgroundPermission = 'full';
    await onlineSandbox.api.refreshPcData();
    assert.equal(onlineSandbox.api.getState().activePcThreadId, null, 'refreshPcData must clear activePcThreadId when session becomes full');
    assert.equal(onlineSandbox.$('pc-detail-card').classList.contains('hidden'), true, 'refreshPcData must hide #pc-detail-card');
    assert.equal(onlineSandbox.$('pc-lock-notice').classList.contains('hidden'), false);

    // 8. Explicit top logout button clears sessionStorage token, disconnects SSE, and returns to auth card.
    assert.equal(onlineSandbox.sessionStorage.getItem('thecode.remote.mobileToken'), mobileToken);
    onlineSandbox.$('btn-logout').click();
    assert.equal(onlineSandbox.sessionStorage.getItem('thecode.remote.mobileToken'), null);
    assert.equal(onlineSandbox.api.getState().streamActive, false);
    assert.ok(onlineSandbox.getSseAbortedCount() >= 1, 'logout must abort active SSE stream');
    assert.equal(onlineSandbox.$('auth-card').classList.contains('hidden'), false);
    assert.equal(onlineSandbox.$('main-tabs').classList.contains('hidden'), true);
    assert.equal(onlineSandbox.$('btn-logout').classList.contains('hidden'), true);
    onlineSandbox.cleanup();
    onlineSandbox = null;
  } finally {
    offlineSandbox?.cleanup?.();
    onlineSandbox?.cleanup?.();
    await host?.close?.();
    await gw.close();
  }
});

test('M4.5 Round-1 Audit Regressions: order-invariant projectId, openPcSession race isolation, clearAuthState in-flight abort/discard, legacy gateway notice, schedule feedback, copyingToPc & resetFormState', async t => {
  const html = await fs.readFile(MOBILE_UI_FILE, 'utf8');
  const mobileToken = 'mob_r1_' + 'c'.repeat(32);
  const nodeToken = 'nod_r1_' + 'd'.repeat(32);
  const gw = new RemoteGatewayServer({ host: '127.0.0.1', port: 0, mobileToken, nodeToken, dbPath: ':memory:' });

  // 1. P1 server.mjs: syncProjectProjection order invariance, duplicate ID disambiguation, path normalization, illegal entry skipping.
  const pA = { id: 'dup-id', name: 'Alpha', path: 'D:\\Projects\\Alpha\\' };
  const pB = { id: 'dup-id', name: 'Beta', path: 'D:/Projects/Beta' };
  const pC = { name: 'Gamma', path: '/srv/repos/Gamma/' };
  const pIllegal1 = { name: 'NoPathNoId' };
  const pIllegal2 = { id: 'bad/slash:id', name: 'UnsafeIdOnly' };

  const order1 = gw.syncProjectProjection([pA, pIllegal1, pB, pIllegal2, pC]);
  const order2 = gw.syncProjectProjection([pC, pB, { id: 'other', name: 'AlphaAlt', path: 'd:/projects/alpha' }]);

  assert.equal(order1.length, 3, 'invalid entries without path or safe id must be skipped (never given index-based IDs)');
  for (const item of order1) {
    assert.match(item.id, /^proj_[0-9a-f]{12}$/);
    assert.equal(item.projectId, item.id);
    assert.equal(item.path, undefined);
  }
  const byName1 = new Map(order1.map(p => [p.name, p.id]));
  const byName2 = new Map(order2.map(p => [p.name, p.id]));
  assert.notEqual(byName1.get('Alpha'), byName1.get('Beta'), 'duplicate upstream IDs with distinct paths must disambiguate via path hash');
  assert.equal(byName1.get('Alpha'), byName2.get('AlphaAlt'), 'reordered list + slash/case variation must keep identical projectId');
  assert.equal(byName1.get('Beta'), byName2.get('Beta'), 'reordered list must keep Beta projectId stable');
  assert.equal(byName1.get('Gamma'), byName2.get('Gamma'), 'reordered list must keep Gamma projectId stable');

  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    body: null,
  });
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  // 2. P1 mobile-ui: openPcSession out-of-order failure & transient switch failure must NOT clobber newer/existing confirmed session.
  const slowFailDef = deferred();
  const stale403Def = deferred();
  const raceSandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    fetchImpl: (rawPath) => {
      if (rawPath.includes('/api/pc/sessions/thread-slow-fail')) return slowFailDef.promise;
      if (rawPath.includes('/api/pc/sessions/thread-stale-403')) return stale403Def.promise;
      if (rawPath.includes('/api/pc/sessions/thread-fast-ok')) {
        return Promise.resolve(jsonRes(200, {
          session: { id: 'thread-fast-ok', title: '新确认会话', permission: 'project' },
          items: [{ role: 'user', text: '保持显示这条新会话' }],
          running: false,
        }));
      }
      if (rawPath.includes('/api/pc/sessions/thread-502')) {
        return Promise.resolve(jsonRes(502, { ok: false, error: '临时节点超时' }));
      }
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => raceSandbox.cleanup());
  raceSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);

  // Fire slow failing open, then stale 403 open, then immediately fire fast succeeding open.
  const pSlowFail = raceSandbox.api.openPcSession('thread-slow-fail');
  const pStale403 = raceSandbox.api.openPcSession('thread-stale-403');
  const pFastOk = raceSandbox.api.openPcSession('thread-fast-ok');

  assert.equal(await pFastOk, true);
  assert.equal(raceSandbox.api.getState().activePcThreadId, 'thread-fast-ok');
  assert.equal(raceSandbox.api.getState().pendingPcThreadId, null);
  assert.equal(raceSandbox.$('pc-detail-title').textContent, '新确认会话');
  assert.equal(raceSandbox.$('pc-detail-card').classList.contains('hidden'), false);

  // Now resolve the earlier slow 502 and stale 403 AFTER thread-fast-ok already won!
  slowFailDef.resolve(jsonRes(502, { ok: false, error: '迟到的502失败' }));
  stale403Def.resolve(jsonRes(403, { ok: false, code: 'REMOTE_PERMISSION_FORBIDDEN', error: '迟到的403' }));
  assert.equal(await pSlowFail, false);
  assert.equal(await pStale403, false);

  // Newer confirmed session must remain completely intact!
  assert.equal(raceSandbox.api.getState().activePcThreadId, 'thread-fast-ok');
  assert.equal(raceSandbox.$('pc-detail-card').classList.contains('hidden'), false);
  assert.equal(raceSandbox.$('pc-detail-title').textContent, '新确认会话');
  assert.match(raceSandbox.$('pc-messages').textContent, /保持显示这条新会话/);
  assert.equal(raceSandbox.$('pc-lock-notice').classList.contains('hidden'), true);

  // Now try switching to a failing session (latest seq, HTTP 502): must NOT destroy currently displayed thread-fast-ok!
  assert.equal(await raceSandbox.api.openPcSession('thread-502'), false);
  assert.equal(raceSandbox.api.getState().activePcThreadId, 'thread-fast-ok');
  assert.equal(raceSandbox.api.getState().pendingPcThreadId, null);
  assert.equal(raceSandbox.$('pc-detail-card').classList.contains('hidden'), false);
  assert.equal(raceSandbox.$('pc-detail-title').textContent, '新确认会话');
  assert.match(raceSandbox.$('feedback').textContent, /临时节点超时/);

  // 3. P1 mobile-ui: clearAuthState aborts in-flight requests AND discards late refreshStatus/refreshPcData/refreshCloudData + P2 resetFormState!
  let statusCallCount = 0;
  const lateStatusDef = deferred();
  const latePcDef = deferred();
  const lateCloudDef = deferred();
  const capturedSignals = [];

  const authSandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    fetchImpl: (rawPath, opts) => {
      if (opts?.signal) capturedSignals.push(opts.signal);
      if (rawPath.includes('/api/status')) {
        statusCallCount++;
        if (statusCallCount === 1) {
          // Initial online bootstrap so refreshPcData actually enters fetch!
          return Promise.resolve(jsonRes(200, {
            ok: true,
            nodeOnline: true,
            node: { deviceName: 'BootPC', projects: [{ id: 'proj_000000000001', name: 'Boot' }] },
            mobileProjects: [{ id: 'proj_000000000001', name: 'Boot' }],
          }));
        }
        return lateStatusDef.promise;
      }
      if (rawPath.includes('/api/pc/')) return latePcDef.promise;
      if (rawPath.includes('/api/cloud/')) return lateCloudDef.promise;
      if (rawPath.includes('/api/events/stream')) return new Promise(() => {});
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => authSandbox.cleanup());
  authSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
  await authSandbox.api.refreshStatus();
  capturedSignals.length = 0;

  // Fill drafts, schedule inputs, and non-default permission before logout to test resetFormState().
  authSandbox.$('prompt-input').value = '未发送的新任务草稿';
  authSandbox.$('pc-followup-input').value = '未发送的追问草稿';
  authSandbox.$('cloud-prompt').value = '未发送的云端草稿';
  authSandbox.$('sched-name').value = '草稿定时';
  authSandbox.$('sched-cron').value = '0 9 * * *';
  authSandbox.$('sched-prompt').value = '早安提醒';
  authSandbox.api.setSelectedPermission('project');
  assert.equal(authSandbox.api.getState().selectedPermission, 'project');

  const inFlightStatus = authSandbox.api.refreshStatus();
  const inFlightPc = authSandbox.api.refreshPcData();
  const inFlightCloud = authSandbox.api.refreshCloudData();
  assert.ok(capturedSignals.length >= 4);
  assert.equal(capturedSignals[0].aborted, false);

  // User clicks logout while all 3 refresh calls are in flight!
  authSandbox.$('btn-logout').click();
  assert.ok(capturedSignals.every(s => s.aborted), 'clearAuthState must abort every in-flight fetch signal');

  // Verify resetFormState() cleared all drafts, schedule form, and restored safe default 'read-only'.
  assert.equal(authSandbox.$('prompt-input').value, '');
  assert.equal(authSandbox.$('pc-followup-input').value, '');
  assert.equal(authSandbox.$('cloud-prompt').value, '');
  assert.equal(authSandbox.$('sched-name').value, '');
  assert.equal(authSandbox.$('sched-cron').value, '');
  assert.equal(authSandbox.$('sched-prompt').value, '');
  assert.equal(authSandbox.api.getState().selectedPermission, 'read-only');

  // Even if late responses resolve AFTER clearAuthState (ignoring abort), authEpoch must discard them completely!
  lateStatusDef.resolve(jsonRes(200, {
    ok: true,
    nodeOnline: true,
    node: { deviceName: 'ZombiePC', projects: [{ id: 'proj_111111111111', name: 'Zombie' }] },
    mobileProjects: [{ id: 'proj_111111111111', name: 'Zombie' }],
  }));
  lateCloudDef.resolve(jsonRes(200, { ok: true, sessions: [{ id: 'c1', title: 'ZombieCloud', status: 'idle' }], schedules: [] }));
  latePcDef.resolve(jsonRes(200, { ok: true, sessions: [{ id: 'p1', title: 'ZombiePc', remoteControlAllowed: true, permission: 'project', status: 'idle' }], approvals: [] }));
  await Promise.all([inFlightStatus, inFlightPc, inFlightCloud]);

  assert.equal(authSandbox.$('auth-card').classList.contains('hidden'), false, 'stale refreshStatus must NEVER hide auth-card after logout');
  assert.equal(authSandbox.$('main-tabs').classList.contains('hidden'), true);
  assert.equal(authSandbox.$('btn-logout').classList.contains('hidden'), true);
  assert.equal(authSandbox.api.getState().nodeOnline, false);
  assert.equal(authSandbox.$('pc-status').textContent, '已退出连接');
  assert.equal(authSandbox.$('cloud-session-list').children.length, 0);
  assert.equal(authSandbox.$('pc-session-list').children.length, 0);

  // 4. P1 mobile-ui: legacy gateway payload ({ name, path } without id/projectId) shows upgrade hint instead of '暂无已登记项目'.
  const legacySandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    fetchImpl: (rawPath) => {
      if (rawPath.includes('/api/status')) {
        return Promise.resolve(jsonRes(200, {
          ok: true,
          nodeOnline: true,
          node: { deviceName: 'Legacy-PC', projects: [{ name: 'OldProj', path: 'D:\\OldProj' }] },
        }));
      }
      if (rawPath.includes('/api/pc/sessions')) return Promise.resolve(jsonRes(200, { ok: true, sessions: [] }));
      if (rawPath.includes('/api/pc/approvals')) return Promise.resolve(jsonRes(200, { ok: true, approvals: [] }));
      if (rawPath.includes('/api/events/stream')) return new Promise(() => {});
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => legacySandbox.cleanup());
  legacySandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
  await legacySandbox.api.refreshStatus();

  assert.equal(legacySandbox.api.getState().legacyGatewayDetected, true);
  assert.equal(legacySandbox.$('project-picker-label').textContent, '网关版本过低，请更新服务端');
  assert.equal(legacySandbox.$('project-picker-btn').disabled, true);
  assert.match(legacySandbox.$('feedback').textContent, /网关版本过低，请更新服务端/);
  legacySandbox.$('prompt-input').value = '测试旧网关派发';
  await legacySandbox.$('btn-send').click();
  assert.equal(legacySandbox.$('feedback').textContent, '网关版本过低，请更新服务端');

  // 5. P2 mobile-ui: schedule drawer local feedback (#cloud-schedule-feedback) + copyingToPc unified disabled state.
  const copyDef = deferred();
  const p2Sandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    fetchImpl: (rawPath, opts) => {
      if (rawPath.includes('/api/status')) {
        return Promise.resolve(jsonRes(200, {
          ok: true,
          nodeOnline: true,
          node: { deviceName: 'Online-PC', projects: [{ id: 'proj_aaaaaaaaaaaa', name: 'App' }] },
          mobileProjects: [{ id: 'proj_aaaaaaaaaaaa', name: 'App' }],
        }));
      }
      if (rawPath.includes('/api/pc/sessions')) return Promise.resolve(jsonRes(200, { ok: true, sessions: [] }));
      if (rawPath.includes('/api/pc/approvals')) return Promise.resolve(jsonRes(200, { ok: true, approvals: [] }));
      if (rawPath.includes('/api/cloud/sessions/c-1')) {
        return Promise.resolve(jsonRes(200, { ok: true, session: { id: 'c-1', title: '云端会话' }, messages: [] }));
      }
      if (rawPath.includes('/api/cloud/sessions')) {
        return Promise.resolve(jsonRes(200, { ok: true, sessions: [{ id: 'c-1', title: '云端会话', status: 'idle', messageCount: 0 }] }));
      }
      if (rawPath.includes('/api/cloud/schedules') && opts?.method === 'POST') {
        return Promise.resolve(jsonRes(400, { ok: false, error: 'Cron 表达式无效' }));
      }
      if (rawPath.includes('/api/cloud/schedules') && opts?.method === 'DELETE') {
        return Promise.resolve(jsonRes(500, { ok: false, error: '删除定时任务失败' }));
      }
      if (rawPath.includes('/api/cloud/schedules')) {
        return Promise.resolve(jsonRes(200, { ok: true, schedules: [{ id: 'sc-1', name: '晨报', lastStatus: '待执行' }] }));
      }
      if (rawPath.includes('/copy-snapshot')) return copyDef.promise;
      if (rawPath.includes('/api/events/stream')) return new Promise(() => {});
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => p2Sandbox.cleanup());
  p2Sandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
  await p2Sandbox.api.refreshStatus();
  await p2Sandbox.api.refreshCloudData();

  // While #cloud-chat-card is still hidden, schedule add & delete errors render directly in #cloud-schedule-feedback!
  assert.equal(p2Sandbox.$('cloud-chat-card').classList.contains('hidden'), true);
  p2Sandbox.$('sched-name').value = '坏任务';
  p2Sandbox.$('sched-cron').value = 'not-a-cron';
  p2Sandbox.$('sched-prompt').value = 'test';
  await p2Sandbox.$('btn-add-schedule').click();
  assert.equal(p2Sandbox.$('cloud-schedule-feedback').textContent, 'Cron 表达式无效');
  assert.equal(p2Sandbox.$('cloud-feedback').textContent, '');

  // Schedule delete failure also writes to #cloud-schedule-feedback
  p2Sandbox.$('cloud-schedule-list').children[0].querySelectorAll('button')[0].click();
  await p2Sandbox.$('cloud-schedule-list').children[0].querySelectorAll('button')[0].click();
  assert.equal(p2Sandbox.$('cloud-schedule-feedback').textContent, '删除定时任务失败');

  // Open cloud session, start copying to PC, verify concurrent refreshStatus does NOT prematurely re-enable #btn-copy-to-pc!
  await p2Sandbox.api.openCloudSession('c-1');
  assert.equal(p2Sandbox.$('btn-copy-to-pc').disabled, false);
  const copyPromise = p2Sandbox.$('btn-copy-to-pc').click();
  assert.equal(p2Sandbox.api.getState().copyingToPc, true);
  assert.equal(p2Sandbox.$('btn-copy-to-pc').disabled, true);
  await p2Sandbox.api.refreshStatus();
  assert.equal(p2Sandbox.$('btn-copy-to-pc').disabled, true, 'refreshStatus must keep #btn-copy-to-pc disabled while copyingToPc is true');
  copyDef.resolve(jsonRes(201, { ok: true, pcSession: { threadId: 'pc-copy-12345678' } }));
  await copyPromise;
  assert.equal(p2Sandbox.api.getState().copyingToPc, false);
  assert.equal(p2Sandbox.$('btn-copy-to-pc').disabled, false);
});

test('M4.5 Round-2 Audit Regressions: POSIX backslash path separation, pendingCloudSessionId anti-preemption, and pcSelectionEpoch dispatch anti-yank', async t => {
  const html = await fs.readFile(MOBILE_UI_FILE, 'utf8');
  const mobileToken = 'mob_r2_' + 'e'.repeat(32);
  const nodeToken = 'nod_r2_' + 'f'.repeat(32);
  const gw = new RemoteGatewayServer({ host: '127.0.0.1', port: 0, mobileToken, nodeToken, dbPath: ':memory:' });

  // 1. P1 server.mjs: POSIX paths `/repo/a\b` vs `/repo/a/b` MUST remain distinct & order-invariant,
  //    while Windows drive & UNC paths still normalize slashes and case!
  const posixBackslash = { name: 'posix-bs', path: '/repo/a\\b' };
  const posixSlash = { name: 'posix-sl', path: '/repo/a/b' };
  const posixTrailing = { name: 'posix-bs-trailing', path: '/repo//a\\b///' };
  const winDrive1 = { name: 'win-1', path: 'D:\\Projects\\App\\' };
  const winDrive2 = { name: 'win-2', path: 'd:/projects/app' };
  const winUnc1 = { name: 'unc-1', path: '\\\\FileSrv\\Code\\Repo\\' };
  const winUnc2 = { name: 'unc-2', path: '\\\\filesrv\\code\\repo' };

  const forward = gw.syncProjectProjection([posixBackslash, posixSlash, winDrive1, winUnc1]);
  const reversed = gw.syncProjectProjection([winUnc2, winDrive2, posixSlash, posixTrailing]);
  assert.equal(forward.length, 4, 'distinct POSIX /repo/a\\b and /repo/a/b must NOT be merged');
  assert.equal(reversed.length, 4);

  const fMap = new Map(forward.map(p => [p.name, p.id]));
  const rMap = new Map(reversed.map(p => [p.name, p.id]));
  assert.notEqual(fMap.get('posix-bs'), fMap.get('posix-sl'), 'POSIX /repo/a\\b and /repo/a/b must produce distinct projectIds');
  assert.equal(fMap.get('posix-bs'), rMap.get('posix-bs-trailing'), 'POSIX redundant/trailing / cleanup must preserve literal backslash');
  assert.equal(fMap.get('posix-sl'), rMap.get('posix-sl'));
  assert.equal(fMap.get('win-1'), rMap.get('win-2'), 'Windows drive paths must normalize slashes and case');
  assert.equal(fMap.get('unc-1'), rMap.get('unc-2'), 'Windows UNC paths must normalize slashes and case');

  // Verify real path mapping kept BOTH distinct POSIX paths intact!
  const resolvedBs = await gw.resolveProjectPathInput({ projectId: fMap.get('posix-bs') });
  const resolvedSl = await gw.resolveProjectPathInput({ projectId: fMap.get('posix-sl') });
  assert.equal(resolvedBs.ok, true);
  assert.equal(resolvedSl.ok, true);
  assert.equal(resolvedBs.projectPath, '/repo//a\\b///');
  assert.equal(resolvedSl.projectPath, '/repo/a/b');

  // Unnamed POSIX backslash path preserves literal backslash in fallback display name.
  const unnamedPosix = gw.syncProjectProjection([{ path: '/repo/a\\b/' }]);
  assert.equal(unnamedPosix[0].name, 'a\\b');

  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    body: null,
  });
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  // 2. P2 mobile-ui: pendingCloudSessionId blocks background refreshCloudData() from preempting manual switch to session B.
  const cloudBDef = deferred();
  let cloudAFetchCount = 0;
  const cloudSandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    fetchImpl: (rawPath) => {
      if (rawPath.includes('/api/cloud/sessions/c-a')) {
        cloudAFetchCount++;
        return Promise.resolve(jsonRes(200, {
          ok: true,
          session: { id: 'c-a', title: '云会话A' },
          messages: [{ role: 'user', content: 'A消息' }],
        }));
      }
      if (rawPath.includes('/api/cloud/sessions/c-b')) {
        return cloudBDef.promise;
      }
      if (rawPath.includes('/api/cloud/sessions')) {
        return Promise.resolve(jsonRes(200, {
          ok: true,
          sessions: [
            { id: 'c-a', title: '云会话A', status: 'idle', messageCount: 1 },
            { id: 'c-b', title: '云会话B', status: 'idle', messageCount: 1 },
          ],
        }));
      }
      if (rawPath.includes('/api/cloud/schedules')) {
        return Promise.resolve(jsonRes(200, { ok: true, schedules: [] }));
      }
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => cloudSandbox.cleanup());
  cloudSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);

  // Open c-a first.
  assert.equal(await cloudSandbox.api.openCloudSession('c-a'), true);
  assert.equal(cloudSandbox.api.getState().activeCloudSessionId, 'c-a');
  assert.equal(cloudSandbox.api.getState().pendingCloudSessionId, null);
  assert.equal(cloudAFetchCount, 1);

  // User manually switches to c-b (in-flight!).
  const openBPromise = cloudSandbox.api.openCloudSession('c-b');
  const seqAfterClickB = cloudSandbox.api.getState().cloudOpenSeq;
  assert.equal(cloudSandbox.api.getState().pendingCloudSessionId, 'c-b');

  // Background refreshCloudData() completes while c-b is still pending -> MUST NOT call openCloudSession('c-a') or bump cloudOpenSeq!
  await cloudSandbox.api.refreshCloudData();
  assert.equal(cloudAFetchCount, 1, 'background refreshCloudData must NOT refetch old c-a while switching to c-b');
  assert.equal(cloudSandbox.api.getState().cloudOpenSeq, seqAfterClickB, 'background refreshCloudData must NOT bump cloudOpenSeq and invalidate c-b');

  // Now c-b resolves -> cleanly wins and clears pendingCloudSessionId!
  cloudBDef.resolve(jsonRes(200, {
    ok: true,
    session: { id: 'c-b', title: '云会话B' },
    messages: [{ role: 'user', content: 'B消息' }],
  }));
  assert.equal(await openBPromise, true);
  assert.equal(cloudSandbox.api.getState().activeCloudSessionId, 'c-b');
  assert.equal(cloudSandbox.api.getState().pendingCloudSessionId, null);
  assert.equal(cloudSandbox.$('cloud-chat-title').textContent, '云会话B');

  // 3. P2 mobile-ui: pcSelectionEpoch prevents delayed post-dispatch auto-open from yanking user away after manual switch,
  //    while still auto-opening when user did NOT switch sessions.
  const pcFetchedIds = [];
  let dispatchSeq = 0;
  const pcSandbox = createMobileUiSandbox(html, 'http://127.0.0.1:1', {
    manualTimers: true,
    fetchImpl: (rawPath, opts) => {
      if (rawPath.includes('/api/status')) {
        return Promise.resolve(jsonRes(200, {
          ok: true,
          nodeOnline: true,
          node: { deviceName: 'PC-R2', projects: [{ id: 'proj_1234567890ab', name: 'App' }] },
          mobileProjects: [{ id: 'proj_1234567890ab', name: 'App' }],
        }));
      }
      if (rawPath.includes('/api/dispatch') && opts?.method === 'POST') {
        dispatchSeq++;
        return Promise.resolve(jsonRes(201, {
          ok: true,
          status: 'dispatched',
          result: { threadId: `pc-new-${dispatchSeq}` },
        }));
      }
      if (rawPath.includes('/api/pc/sessions/')) {
        const tid = decodeURIComponent(rawPath.split('/api/pc/sessions/')[1]);
        pcFetchedIds.push(tid);
        return Promise.resolve(jsonRes(200, {
          ok: true,
          session: { id: tid, title: `标题-${tid}`, permission: 'project' },
          items: [{ role: 'user', text: `内容-${tid}` }],
          running: false,
        }));
      }
      if (rawPath.includes('/api/pc/sessions')) {
        return Promise.resolve(jsonRes(200, {
          ok: true,
          sessions: [
            { id: 'pc-1', title: '标题-pc-1', permission: 'project', remoteControlAllowed: true, status: 'idle' },
            { id: 'pc-2', title: '标题-pc-2', permission: 'project', remoteControlAllowed: true, status: 'idle' },
            { id: 'pc-new-1', title: '标题-pc-new-1', permission: 'project', remoteControlAllowed: true, status: 'idle' },
            { id: 'pc-new-2', title: '标题-pc-new-2', permission: 'project', remoteControlAllowed: true, status: 'idle' },
          ],
        }));
      }
      if (rawPath.includes('/api/pc/approvals')) {
        return Promise.resolve(jsonRes(200, { ok: true, approvals: [] }));
      }
      if (rawPath.includes('/api/events/stream')) return new Promise(() => {});
      return Promise.resolve(jsonRes(200, { ok: true }));
    },
  });
  t.after(() => pcSandbox.cleanup());
  pcSandbox.sessionStorage.setItem('thecode.remote.mobileToken', mobileToken);
  await pcSandbox.api.refreshStatus();
  await pcSandbox.api.openPcSession('pc-1', { userInitiated: true });
  assert.equal(pcSandbox.api.getState().activePcThreadId, 'pc-1');

  // Case A: Dispatch pc-new-1, then user manually switches to pc-2 BEFORE 1000ms timer fires!
  pcSandbox.$('prompt-input').value = '新任务1';
  await pcSandbox.$('btn-send').click();
  await pcSandbox.api.openPcSession('pc-2', { userInitiated: true });
  assert.equal(pcSandbox.api.getState().activePcThreadId, 'pc-2');
  assert.equal(pcSandbox.api.getState().pendingPcThreadId, null);

  pcFetchedIds.length = 0;
  pcSandbox.flushManualTimeouts();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.equal(pcFetchedIds.includes('pc-new-1'), false, 'delayed auto-open must NOT pull user back to pc-new-1 after manual switch');
  assert.equal(pcSandbox.api.getState().activePcThreadId, 'pc-2');
  assert.equal(pcSandbox.$('pc-detail-title').textContent, '标题-pc-2');

  // Case B (positive control): Dispatch pc-new-2 and do NOT switch sessions -> timer DOES auto-open pc-new-2!
  pcFetchedIds.length = 0;
  pcSandbox.$('prompt-input').value = '新任务2';
  await pcSandbox.$('btn-send').click();
  pcSandbox.flushManualTimeouts();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.ok(pcFetchedIds.includes('pc-new-2'), 'delayed auto-open must still open pc-new-2 when user did not switch sessions');
  assert.equal(pcSandbox.api.getState().activePcThreadId, 'pc-new-2');
  assert.equal(pcSandbox.$('pc-detail-title').textContent, '标题-pc-new-2');
});
