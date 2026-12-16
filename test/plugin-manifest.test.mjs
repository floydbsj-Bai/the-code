import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  computeManifestDigest,
  finalizeManifest,
  validateTcManifest,
  translateFromDescribe,
  translateServerJson,
  translateNpmPackage,
  resolveNpmBin,
  parseNpxDeclaration,
} from '../src/plugin-manifest.mjs';

const source = {
  kind: 'github',
  locator: 'anthropics/skills',
  ref: 'a'.repeat(40),
  integrity: null,
};

function makeMetadata(overrides = {}) {
  return {
    id: 'demo',
    name: 'demo',
    kind: 'plugin',
    description: 'A test plugin',
    version: '1.0.0',
    license: 'MIT',
    digest: 'b'.repeat(64),
    skills: [],
    mcpDeclarations: [],
    unsupported: [],
    ...overrides,
  };
}

function makeScanned() {
  return new Map([
    ['skills/skill-a/SKILL.md', Buffer.from('# skill-a\n')],
    ['SKILL.md', Buffer.from('# root-skill\n')],
    ['server.js', Buffer.from('console.log("server");\n')],
  ]);
}

test('translateFromDescribe combines skills and stdio servers deterministically', () => {
  const metadata = makeMetadata({
    skills: [{
      name: 'skill-a',
      description: 'A test skill',
      path: 'skills/skill-a/SKILL.md',
    }],
    mcpDeclarations: [{
      name: 'demo-server',
      config: { command: 'node', args: ['server.js'] },
    }],
  });
  const scanned = makeScanned();

  const manifest = translateFromDescribe(metadata, scanned, source);
  const repeated = translateFromDescribe(metadata, scanned, source);

  assert.equal(manifest.kind, 'mixed');
  assert.equal(manifest.declaredCapabilities.skills.length, 1);
  assert.equal(manifest.declaredCapabilities.skills[0].dirName, 'skill-a');
  assert.equal(manifest.declaredCapabilities.mcpServers.length, 1);
  assert.equal(manifest.declaredCapabilities.mcpServers[0].transport, 'stdio');
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);
  assert.equal(repeated.digest, manifest.digest);
  assert.equal(manifest.packageDigest, metadata.digest);
});

test('translateFromDescribe supports a skill at the package root', () => {
  const manifest = translateFromDescribe(makeMetadata({
    kind: 'skill',
    skills: [{
      name: 'root-skill',
      description: 'A root skill',
      path: 'SKILL.md',
    }],
  }), makeScanned(), source);

  assert.equal(manifest.kind, 'skill');
  assert.equal(manifest.declaredCapabilities.skills[0].dirName, '');
  assert.deepEqual(manifest.declaredCapabilities.mcpServers, []);
});

test('translateFromDescribe normalizes HTTP tools and environment keys', () => {
  const manifest = translateFromDescribe(makeMetadata({
    mcpDeclarations: [{
      name: 'remote',
      config: {
        url: 'https://example.com/mcp',
        tools: ['echo', { name: 'add' }],
        env: { A: '1' },
      },
    }],
  }), new Map(), source);

  const [server] = manifest.declaredCapabilities.mcpServers;
  assert.equal(server.transport, 'http');
  assert.equal(server.url, 'https://example.com/mcp');
  assert.deepEqual(server.declaredTools, ['echo', 'add']);
  assert.deepEqual(server.envKeys, ['A']);
});

test('validateTcManifest rejects an invalid kind', () => {
  const manifest = translateNpmPackage({
    name: '@scope/pkg',
    version: '0.1.0',
    license: 'MIT',
  }, source);

  assert.throws(() => validateTcManifest({
    ...manifest,
    kind: 'invalid-kind',
  }));
});

test('finalizeManifest computes the manifest digest', () => {
  const initial = translateNpmPackage({
    name: '@scope/pkg',
    version: '0.1.0',
    license: 'MIT',
  }, source);
  const { digest, ...withoutDigest } = initial;

  const manifest = finalizeManifest(withoutDigest);

  assert.match(manifest.digest, /^[0-9a-f]{64}$/);
  assert.equal(manifest.digest, computeManifestDigest(manifest));
  assert.doesNotThrow(() => validateTcManifest(manifest));
});

test('translateServerJson translates npm packages and HTTP remotes', () => {
  const manifest = translateServerJson({
    name: 'io.github.owner/demo',
    version: '2.0.0',
    description: 'd',
    packages: [{
      registryType: 'npm',
      identifier: '@scope/demo-server',
      version: '1.2.3',
    }],
    remotes: [{
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    }],
  }, source);

  assert.equal(manifest.kind, 'mcp');
  assert.equal(manifest.name, 'demo');
  assert.equal(manifest.declaredCapabilities.mcpServers.length, 2);

  const [npmServer, remoteServer] = manifest.declaredCapabilities.mcpServers;
  assert.deepEqual(npmServer.install, {
    kind: 'npm',
    name: '@scope/demo-server',
    version: '1.2.3',
  });
  assert.equal(npmServer.name, 'demo-server');
  assert.equal(npmServer.expectedIdentity, null, 'Registry 发布名不能猜作进程实际服务身份');
  assert.equal(remoteServer.transport, 'http');
});

test('translateServerJson rejects servers without packages or remotes', () => {
  assert.throws(() => translateServerJson({
    name: 'io.github.owner/demo',
    version: '2.0.0',
    description: 'd',
    packages: [],
    remotes: [],
  }, source));
});

test('translateNpmPackage creates one server using the unscoped package name', () => {
  const manifest = translateNpmPackage({
    name: '@scope/pkg',
    version: '0.1.0',
    license: 'MIT',
  }, {
    kind: 'npm',
    locator: '@scope/pkg',
    ref: '0.1.0',
    integrity: null,
  });

  assert.equal(manifest.declaredCapabilities.mcpServers.length, 1);
  const [server] = manifest.declaredCapabilities.mcpServers;
  assert.equal(server.install.name, '@scope/pkg');
  assert.equal(server.name, 'pkg');
});

test('resolveNpmBin resolves a string bin', () => {
  const dir = path.resolve('test-package');

  assert.equal(
    resolveNpmBin({ name: '@scope/pkg', bin: 'cli.js' }, dir),
    path.join(dir, 'cli.js'),
  );
});

test('resolveNpmBin prefers the unscoped package name in a bin map', () => {
  const dir = path.resolve('test-package');

  assert.equal(
    resolveNpmBin({
      name: '@scope/pkg',
      bin: { other: 'a.js', pkg: 'b.js' },
    }, dir),
    path.join(dir, 'b.js'),
  );
});

test('resolveNpmBin rejects paths outside the package and missing bins', () => {
  const dir = path.resolve('test-package');

  assert.throws(() => resolveNpmBin({
    name: 'pkg',
    bin: '../evil.js',
  }, dir));
  assert.throws(() => resolveNpmBin({ name: 'pkg' }, dir));
});

test('parseNpxDeclaration parses scoped versions and preserves remaining arguments', () => {
  assert.deepEqual(parseNpxDeclaration({
    command: 'npx',
    args: ['-y', '@scope/pkg@1.2.3', '--flag'],
  }), {
    name: '@scope/pkg',
    version: '1.2.3',
    restArgs: ['--flag'],
  });
});

test('parseNpxDeclaration accepts an unpinned package', () => {
  assert.deepEqual(parseNpxDeclaration({
    command: 'npx',
    args: ['plain-pkg'],
  }), {
    name: 'plain-pkg',
    version: null,
    restArgs: [],
  });
});

test('parseNpxDeclaration ignores commands other than npx', () => {
  assert.equal(parseNpxDeclaration({
    command: '/usr/bin/node',
    args: [],
  }), null);
});
