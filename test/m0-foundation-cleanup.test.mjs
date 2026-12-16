import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { explicitRuntimeRoot, resolveRuntimeLayout } from '../src/runtime-layout.mjs';
import {
  checkLicense,
  scanSourceHygiene,
  scanTextForLeaks,
  validateJsdocBlocks,
} from '../scripts/check-gate.mjs';
import { testDirectory } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('M0: --data-root works cleanly while keeping --bai-data-root silently compatible', async t => {
  const root = await testDirectory(t);
  const dataDir = path.join(root, 'v3-data');
  assert.equal(explicitRuntimeRoot(['--data-root', dataDir]), dataDir);
  assert.equal(explicitRuntimeRoot([`--data-root=${dataDir}`]), dataDir);
  assert.equal(explicitRuntimeRoot(['--bai-data-root', dataDir]), dataDir);
  assert.equal(explicitRuntimeRoot([`--bai-data-root=${dataDir}`]), dataDir);
  assert.throws(() => explicitRuntimeRoot(['--data-root', dataDir, '--bai-data-root', dataDir]), /重复/);
  assert.throws(() => explicitRuntimeRoot(['--data-root']), /显式提供/);

  const layout = resolveRuntimeLayout({
    clientRoot: path.join(root, 'app', 'resources', 'app'),
    execPath: path.join(root, 'app', 'TheCode.exe'),
    argv: ['--data-root', dataDir],
  });
  assert.equal(layout.runtimeRoot, dataDir);
  assert.equal(layout.dataMode, 'external');
});

test('M0: root Apache-2.0 LICENSE exists and source hygiene has zero personal leaks', async () => {
  const lic = await checkLicense(ROOT);
  assert.equal(lic.ok, true, lic.detail);

  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'the-code');
  assert.equal(pkg.license, 'Apache-2.0');

  const hygiene = await scanSourceHygiene(ROOT);
  assert.deepEqual(hygiene.violations, [], `Unexpected personal/secret leaks: ${JSON.stringify(hygiene.violations)}`);
});

test('M0: check-gate scanner actively blocks personal paths, private domains, secrets, and broken JSDoc', () => {
  const samplePersonal = scanTextForLeaks('fake.mjs', `const p = "D:/${'TheCode'}${'Claude'}/x";\nconst u = "https://hub.${'floyd'}${'code.com'}/u";`);
  assert.equal(samplePersonal.length, 2);
  assert.deepEqual(samplePersonal.map(v => v.rule), ['personal-repo-root', 'private-domain']);

  const sampleSecret = scanTextForLeaks('fake.mjs', `const k = "${'sk-'}${'proj-'}ABCDEFGHIJKLMNOPQRSTUVWXYZ1234";\nconst pem = "${'-----BEGIN '}${'PRIVATE KEY-----'}";`);
  assert.equal(sampleSecret.length, 2);
  assert.deepEqual(sampleSecret.map(v => v.rule), ['openai-proj-key', 'pem-private-key']);

  const brokenJsdoc = validateJsdocBlocks('fake.mjs', `/**\n * @param {string name\n */\nexport function f(name) { return name; }`);
  assert.equal(brokenJsdoc.length, 1);

  const validJsdoc = validateJsdocBlocks('fake.mjs', `/**\n * @param {{ id: string }} item\n * @returns {boolean}\n */\nexport function f(item) { return Boolean(item.id); }`);
  assert.deepEqual(validJsdoc, []);
});
