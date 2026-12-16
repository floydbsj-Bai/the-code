import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  assertPinnedRef,
  listRegistryServers,
  searchGithubTopic,
  pinGithubRef,
  resolveNpmTarball,
  resolvePluginNode,
  installNpmInto,
  tarExecutable,
  tarInvocation,
  extractTarball,
} from '../src/plugin-sources.mjs';

const execFileAsync = promisify(execFile);

function jsonResponse(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  return {
    status: 200,
    ok: true,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type'
          ? 'application/json'
          : null;
      },
    },
    async json() {
      return JSON.parse(bytes.toString('utf8'));
    },
    async arrayBuffer() {
      return Uint8Array.from(bytes).buffer;
    },
  };
}

test('assertPinnedRef accepts GitHub commit hashes and rejects branches', () => {
  assert.doesNotThrow(() => assertPinnedRef('a'.repeat(40), 'github'));
  assert.throws(() => assertPinnedRef('main', 'github'));
});

test('assertPinnedRef accepts exact npm versions and rejects tags and ranges', () => {
  assert.doesNotThrow(() => assertPinnedRef('1.2.3', 'npm'));
  assert.throws(() => assertPinnedRef('latest', 'npm'));
  assert.throws(() => assertPinnedRef('^1.2.3', 'npm'));
});

test('listRegistryServers returns registry entries with the original server JSON', async () => {
  const requests = [];
  const serverJson = {
    name: 'io.github.x/demo',
    version: '1.0.0',
    description: 'd',
  };

  const entries = await listRegistryServers({
    baseUrl: 'https://registry.modelcontextprotocol.io',
    limit: 1,
    fetchImpl: async (url) => {
      requests.push(String(url));
      return jsonResponse({ servers: [{ server: serverJson }] });
    },
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'mcp-registry');
  assert.deepEqual(entries[0].serverJson, serverJson);
  assert.ok(requests.some((url) => url.includes('/v0/servers')));
});

test('searchGithubTopic returns repository metadata without a pinned ref', async () => {
  const entries = await searchGithubTopic('mcp-server', {
    limit: 1,
    fetchImpl: async () => jsonResponse({
      items: [{
        full_name: 'a/b',
        description: 'x',
        license: { spdx_id: 'MIT' },
        stargazers_count: 5,
      }],
    }),
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].locator, 'a/b');
  assert.equal(entries[0].license, 'MIT');
  assert.equal(entries[0].ref, null);
});

test('searchGithubTopic rejects invalid topics before fetching', async () => {
  let fetchCalled = false;

  await assert.rejects(async () => searchGithubTopic('Bad Topic', {
    fetchImpl: async () => {
      fetchCalled = true;
      return jsonResponse({ items: [] });
    },
  }));

  assert.equal(fetchCalled, false);
});

test('pinGithubRef lowercases an existing commit hash without fetching', async () => {
  let fetchCalled = false;
  const sha = await pinGithubRef('anthropics/skills', 'A'.repeat(40), {
    fetchImpl: async () => {
      fetchCalled = true;
      return jsonResponse([]);
    },
  });

  assert.equal(sha, 'a'.repeat(40));
  assert.equal(fetchCalled, false);
});

test('pinGithubRef resolves a version tag to its commit hash', async () => {
  const sha = 'a'.repeat(40);
  const result = await pinGithubRef('anthropics/skills', 'v1.0.0', {
    fetchImpl: async () => jsonResponse([
      { name: 'v1.0.0', commit: { sha } },
    ]),
  });

  assert.equal(result, sha);
});

test('pinGithubRef rejects floating branch references', async () => {
  await assert.rejects(async () => pinGithubRef('anthropics/skills', 'main', {
    fetchImpl: async () => jsonResponse([]),
  }));
});

test('resolveNpmTarball returns the tarball URL and integrity for an exact version', async () => {
  const tarballUrl = 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz';
  const result = await resolveNpmTarball(
    '@modelcontextprotocol/server-everything',
    '1.0.0',
    {
      registry: 'https://registry.npmjs.org',
      fetchImpl: async () => jsonResponse({
        versions: {
          '1.0.0': {
            dist: {
              tarball: tarballUrl,
              integrity: 'sha512-xxx',
            },
          },
        },
      }),
    },
  );

  assert.equal(result.tarballUrl, tarballUrl);
  assert.equal(result.integrity, 'sha512-xxx');
});

test('resolveNpmTarball rejects a missing version', async () => {
  await assert.rejects(async () => resolveNpmTarball(
    '@modelcontextprotocol/server-everything',
    '2.0.0',
    {
      fetchImpl: async () => jsonResponse({
        versions: {
          '1.0.0': {
            dist: {
              tarball: 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz',
              integrity: 'sha512-xxx',
            },
          },
        },
      }),
    },
  ));
});

async function assertNoScriptRan(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.notEqual(
      entry.name,
      'SCRIPT_RAN',
      `Lifecycle script marker found in ${directory}`,
    );
    if (entry.isDirectory()) {
      await assertNoScriptRan(path.join(directory, entry.name));
    }
  }
}

test('installNpmInto installs a local tarball without running lifecycle scripts', {
  timeout: 180_000,
}, async (t) => {
  let npmCommand = 'npm';
  let npmArgs = [];
  if (process.platform === 'win32') {
    const runtime = await resolvePluginNode({ requireNpm: true }).catch(() => null);
    if (!runtime) { t.skip('npm is unavailable'); return; }
    npmCommand = runtime.node;
    npmArgs = [runtime.cli];
  }
  const probe = spawnSync(npmCommand, [...npmArgs, '--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });

  if (probe.error || probe.status !== 0) {
    t.skip('npm is unavailable');
    return;
  }

  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-npm-pack-'));
  t.after(() => fs.rm(fixtureDir, { recursive: true, force: true }));

  const installDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-npm-install-'));
  t.after(() => fs.rm(installDir, { recursive: true, force: true }));

  const fixtureSource = fileURLToPath(
    new URL('./fixtures/plugin-npm-fixture/', import.meta.url),
  );
  await fs.cp(fixtureSource, fixtureDir, { recursive: true });

  const { stdout } = await execFileAsync(
    npmCommand,
    [...npmArgs, 'pack', '--ignore-scripts'],
    {
      cwd: fixtureDir,
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  const tarballName = stdout.trim().split(/\r?\n/).at(-1).trim();
  assert.match(tarballName, /\.tgz$/);

  const tarballPath = path.join(fixtureDir, tarballName);
  assert.equal((await fs.stat(tarballPath)).isFile(), true);

  const result = await installNpmInto(installDir, { tarballPath });

  assert.equal((await fs.stat(result.packageDir)).isDirectory(), true);
  const pkg = JSON.parse(await fs.readFile(
    path.join(result.packageDir, 'package.json'),
    'utf8',
  ));
  assert.equal(pkg.name, 'fixture-mcp-pkg');
  await assertNoScriptRan(installDir);
});

test('tarExecutable 在 Windows 上固定用系统 tar，不受 PATH 顺序影响', () => {
  const seen = [];
  const found = tarExecutable({
    platform: 'win32',
    env: { SystemRoot: 'D:\\Win' },
    exists: (candidate) => { seen.push(candidate); return true; },
  });
  assert.equal(found, 'D:\\Win\\System32\\tar.exe');
  assert.deepEqual(seen, ['D:\\Win\\System32\\tar.exe']);
  assert.equal(tarExecutable({ platform: 'win32', env: {}, exists: () => false }), 'tar');
  assert.equal(tarExecutable({ platform: 'linux', env: {}, exists: () => true }), 'tar');
});

test('tarInvocation 以工作目录加相对文件名传入压缩包，避免盘符被当成远程主机', () => {
  const archive = path.join(os.tmpdir(), 'tar-case', 'archive.tar.gz');
  const call = tarInvocation(archive, ['-xzf', '-C', 'out'], { encoding: 'utf8' });
  assert.deepEqual(call.args, ['-xzf', 'archive.tar.gz', '-C', 'out']);
  assert.equal(call.options.cwd, path.dirname(path.resolve(archive)));
  assert.equal(call.options.encoding, 'utf8');
  assert.equal(call.args.some((value) => /^[A-Za-z]:/.test(value)), false);
});

test('extractTarball 在当前 shell 的 PATH 下能解压绝对路径目标', async (t) => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-tar-roundtrip-'));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const source = path.join(work, 'src', 'pkg');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'hello.txt'), 'ok');
  const archive = path.join(work, 'a.tar.gz');
  const pack = spawnSync(tarExecutable(), ['-czf', 'a.tar.gz', '-C', 'src', 'pkg'], { cwd: work, windowsHide: true });
  if (pack.error || pack.status !== 0) { t.skip('tar is unavailable'); return; }
  const bytes = await fs.readFile(archive);
  const target = path.join(work, 'out');
  await extractTarball(bytes, target, { stripComponents: 1 });
  assert.equal(await fs.readFile(path.join(target, 'hello.txt'), 'utf8'), 'ok');
});
