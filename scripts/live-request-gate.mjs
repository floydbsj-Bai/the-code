// Explicit live acceptance only. No network request on import, no key on disk.
// The caller passes the newly authorized key in memory. Only the pinned origin
// and Responses path may leave this loopback TLS meter; redirects are returned.
import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync, inflateSync, brotliDecompressSync, zstdDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { validateEndpoint, validateKey } from '../src/policy.mjs';

export async function createLiveRequestGate({ root, endpoint, key, enginePath, maxRequests = 10, serverCapCny, upstreamRequest = https.request }) {
  const base = new URL(validateEndpoint(endpoint)); validateKey(key);
  if (base.port || serverCapCny !== 20 || !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 10) throw new Error('Explicit 20 CNY server cap and at most ten requests required.');
  await fs.mkdir(root); // Never reset an existing acceptance budget.
  const responsePath = base.pathname.replace(/\/$/, '') + '/responses';
  const run = promisify(execFile), openssl = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const ca = path.join(root, 'meter-ca.pem'), caKey = path.join(root, 'meter-ca-key.pem');
  const leaf = path.join(root, 'meter-leaf.pem'), leafKey = path.join(root, 'meter-leaf-key.pem'), csr = path.join(root, 'meter.csr'), ext = path.join(root, 'meter.ext');
  await fs.writeFile(ext, `subjectAltName=DNS:${base.hostname}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
  await run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Disposable live acceptance meter', '-addext', 'basicConstraints=critical,CA:TRUE', '-days', '1', '-keyout', caKey, '-out', ca], { windowsHide: true });
  await run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${base.hostname}`, '-keyout', leafKey, '-out', csr], { windowsHide: true });
  await run(openssl, ['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-days', '1', '-extfile', ext, '-out', leaf], { windowsHide: true });
  const sockets = new Set(), outgoing = new Set(), requests = [];
  let closed = false, terminalFailure = false, inFlight = false;
  const track = socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
  const report = () => ({ schema: 1, scope: 'explicit_live_acceptance_meter_not_default_product_transport', endpoint: base.href, responsePath, maxRequests, callsUsed: requests.length, serverCapCny, capEvidence: 'user_confirmed_server_side', terminalFailure, requests, keyPersisted: false, systemProxyOrCertificateChanged: false });
  let saves = Promise.resolve();
  const persist = () => { const payload = JSON.stringify(report(), null, 2) + '\n'; saves = saves.then(() => fs.writeFile(path.join(root, 'request-ledger.json'), payload)); return saves; };
  const tls = https.createServer({ key: await fs.readFile(leafKey), cert: await fs.readFile(leaf) }, async (req, res) => {
    let row, acquired = false;
    try {
      if (closed || terminalFailure || inFlight || requests.length >= maxRequests || req.method !== 'POST' || req.url !== responsePath || req.headers.host !== base.host || req.headers.authorization !== `Bearer ${key}`) {
        res.writeHead(429); res.end('Acceptance gate closed or request outside authorized route.'); return;
      }
      inFlight = true; acquired = true;
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 20 * 1024 * 1024) throw new Error('request-size'); chunks.push(chunk); }
      let body = Buffer.concat(chunks);
      const decode = { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync, zstd: zstdDecompressSync }[req.headers['content-encoding']];
      if (decode) body = decode(body, { maxOutputLength: 20 * 1024 * 1024 });
      const parsed = JSON.parse(body); parsed.max_output_tokens = 2048;
      body = Buffer.from(JSON.stringify(parsed));
      row = { number: requests.length + 1, startedAt: new Date().toISOString(), bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), maxOutputTokens: 2048 };
      requests.push(row); await persist(); // Count conservatively before any upstream send.
      await new Promise((resolve, reject) => {
        const upstream = upstreamRequest({ protocol: 'https:', hostname: base.hostname, port: 443, path: responsePath, method: 'POST', agent: false,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': body.length, 'user-agent': 'IndependentAgent-Limited-Acceptance/0.1' } }, response => {
          row.httpStatus = response.statusCode;
          if (response.statusCode < 200 || response.statusCode >= 300) terminalFailure = true;
          const headers = {}; for (const name of ['content-type', 'cache-control', 'x-request-id']) if (response.headers[name]) headers[name] = response.headers[name];
          res.writeHead(response.statusCode, headers); response.pipe(res);
          response.on('end', resolve); response.on('error', reject);
        });
        outgoing.add(upstream); upstream.once('close', () => outgoing.delete(upstream));
        upstream.setTimeout(180000, () => upstream.destroy(new Error('acceptance-timeout')));
        upstream.on('error', reject); res.once('close', () => { if (!res.writableEnded) upstream.destroy(); }); upstream.end(body);
      });
      row.finishedAt = new Date().toISOString();
    } catch {
      terminalFailure = true; if (row) row.transportFailure = true;
      if (!res.headersSent) res.writeHead(502); res.end('Live acceptance transport failed; automatic retry disabled.');
    } finally { if (acquired) inFlight = false; await persist(); }
  });
  tls.on('connection', track); tls.listen(0, '127.0.0.1'); await once(tls, 'listening');
  const proxy = http.createServer((_req, res) => { res.writeHead(403); res.end(); }); proxy.on('connection', track);
  proxy.on('connect', (req, socket, head) => {
    if (closed || req.url !== `${base.hostname}:443`) { socket.destroy(); return; }
    const target = net.connect(tls.address().port, '127.0.0.1', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) target.write(head); socket.pipe(target); target.pipe(socket); });
    track(target); target.on('error', () => socket.destroy()); socket.on('error', () => target.destroy()); socket.on('close', () => target.destroy()); target.on('close', () => socket.destroy());
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening'); await persist();
  return { report, meterPort: tls.address().port, certificate: ca, transportFactory: ({ env, cwd }) => spawn(enginePath, [], { cwd, env: { ...env, HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, CODEX_CA_CERTIFICATE: ca }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
    async close() { closed = true; for (const req of outgoing) req.destroy(); for (const socket of sockets) socket.destroy(); await Promise.all([new Promise(resolve => tls.close(resolve)), new Promise(resolve => proxy.close(resolve))]); await persist(); key = ''; } };
}
