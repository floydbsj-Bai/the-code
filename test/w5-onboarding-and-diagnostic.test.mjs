import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildSanitizedDiagnosticBundle,
  sanitizeDiagnosticText,
  verifyDiagnosticHygiene,
  writeDiagnosticBundleFile,
} from '../src/diagnostic-bundle.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { testDirectory } from './helpers.mjs';

test('Wave 5: diagnostic bundle strips home paths, secrets, and logs without leaking conversation content', async t => {
  const root = await testDirectory(t);
  const syntheticKey = ['sk', 'proj', 'SYNTHETIC_DIAG_BUNDLE_KEY_7777'].join('-');
  const home = os.homedir();

  const host = await new AgentHost({ runtimeRoot: root }).init();
  t.after(() => host.close());

  await fs.writeFile(
    path.join(root, 'main.log'),
    `2026-12-16 ready root=${home}\\projects key=${syntheticKey} Authorization: Bearer ${syntheticKey}\n`,
    'utf8',
  );

  await host.invoke('configure', {
    baseUrl: 'https://relay-diag.example/v1',
    model: 'gpt-5.4',
    workspacePath: path.join(root, 'workspace'),
    apiKey: syntheticKey,
  });

  const generated = await host.invoke('generateDiagnosticBundle', {});
  assert.equal(generated.hygiene.ok, true);
  assert.ok(generated.filename.startsWith('the-code-diagnostic-'));
  assert.ok(!generated.json.includes(syntheticKey));
  assert.ok(!generated.json.includes(home));

  const parsed = JSON.parse(generated.json);
  assert.equal(parsed.sanitized, true);
  assert.equal(parsed.kind, 'the-code-diagnostic-bundle');
  assert.ok(Array.isArray(parsed.logsTail['main.log']));
  assert.ok(parsed.logsTail['main.log'][0].includes('<USER_HOME>'));
  assert.ok(parsed.logsTail['main.log'][0].includes('[已隐藏密钥]'));

  const outFile = path.join(root, 'exported-diag.json');
  const written = await writeDiagnosticBundleFile(outFile, generated.json);
  assert.equal(written.path, outFile);
  assert.equal(await fs.readFile(outFile, 'utf8'), generated.json);
});

test('Wave 5: verifyDiagnosticHygiene fails closed if any synthetic secret or raw home path remains', async () => {
  const syntheticPat = ['gh', 'p_SYNTHETICDIAGPAT1234567890'].join('');
  const check = verifyDiagnosticHygiene(`{"note":"leaked ${syntheticPat}"}`);
  assert.equal(check.ok, false);
  assert.ok(check.violations.includes('github-pat'));

  const home = os.homedir();
  const homeCheck = verifyDiagnosticHygiene(`{"path":${JSON.stringify(home)}}`);
  assert.equal(homeCheck.ok, false);
  assert.ok(homeCheck.violations.includes('unredacted-home-path'));

  const clean = sanitizeDiagnosticText(`home=${home} token=${syntheticPat}`, [syntheticPat]);
  assert.ok(!clean.includes(home));
  assert.ok(!clean.includes(syntheticPat));

  const built = await buildSanitizedDiagnosticBundle({ hostState: null, secrets: [syntheticPat] });
  assert.equal(built.hygiene.ok, true);
});
