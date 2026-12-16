import { createHash } from 'node:crypto';
import path from 'node:path';

const MANIFEST_KINDS = new Set(['skill', 'mcp', 'mixed', 'tool', 'ui']);
const SOURCE_KINDS = new Set(['local', 'github', 'npm', 'mcp-registry']);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertString(value, field, nonEmpty = false) {
  assert(
    typeof value === 'string' && (!nonEmpty || value.trim().length > 0),
    `清单字段 ${field} 必须是${nonEmpty ? '非空' : ''}字符串。`
  );
}

function assertStringArray(value, field) {
  assert(
    Array.isArray(value) && value.every((item) => typeof item === 'string'),
    `清单字段 ${field} 必须是字符串数组。`
  );
}

function packageBasename(name) {
  return name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
}

function registryBasename(name) {
  return name.slice(name.lastIndexOf('/') + 1);
}

function normalizeSource(source) {
  assert(isPlainObject(source), '清单来源必须是普通对象。');

  return {
    kind: source.kind,
    locator: source.locator,
    ref: source.ref ?? null,
    integrity: source.integrity ?? null
  };
}

// 远程服务需要的凭据名：认证头、令牌环境变量与 ${VAR} 占位符。
// 只记录名字，不记录任何值；用于把“缺配置或凭据”与“仅声明未实测”区分开。
function credentialKeysOf(config) {
  const keys = new Set();
  const placeholders = (value) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g)) keys.add(match[1]);
  };
  if (isPlainObject(config.headers)) {
    for (const [header, value] of Object.entries(config.headers)) {
      keys.add(header);
      placeholders(value);
    }
  }
  if (Array.isArray(config.headers)) for (const header of config.headers) { if (typeof header?.name === 'string') keys.add(header.name); placeholders(header?.value); }
  for (const field of ['bearer_token_env_var', 'bearerTokenEnvVar']) {
    if (typeof config[field] === 'string' && config[field]) keys.add(config[field]);
  }
  placeholders(config.url);
  for (const argument of Array.isArray(config.args) ? config.args : []) placeholders(argument);
  if (isPlainObject(config.oauth) || config.auth === 'oauth') keys.add('OAuth');
  if(config.auth==='bearer')keys.add('Bearer 令牌');
  return [...keys].sort();
}

function createMcpServer(name, overrides = {}) {
  return {
    name,
    transport: 'stdio',
    command: '',
    args: [],
    url: '',
    envKeys: [],
    declaredTools: [],
    install: null,
    expectedIdentity: null,
    resolved: null,
    ...overrides
  };
}

function createManifest(fields, source, skills, mcpServers, unsupported = []) {
  return finalizeManifest({
    schema: 1,
    id: fields.id,
    name: fields.name,
    kind: fields.kind,
    version: fields.version ?? '',
    license: fields.license ?? '',
    description: fields.description ?? '',
    source: normalizeSource(source),
    packageDigest: fields.packageDigest ?? null,
    declaredCapabilities: {
      skills,
      mcpServers,
      unsupported
    },
    endpointHints: {},
    recognition: fields.recognition ?? null
  });
}

export function canonicalStringify(value) {
  let json;

  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new Error('无法将值序列化为规范 JSON。', { cause: error });
  }

  assert(json !== undefined, '无法将值序列化为规范 JSON。');

  function encode(item) {
    if (item === null || typeof item !== 'object') {
      return JSON.stringify(item);
    }

    if (Array.isArray(item)) {
      return `[${item.map(encode).join(',')}]`;
    }

    return `{${Object.keys(item)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${encode(item[key])}`)
      .join(',')}}`;
  }

  return encode(JSON.parse(json));
}

export function computeManifestDigest(manifest) {
  assert(isPlainObject(manifest), '清单必须是普通对象。');

  const copy = { ...manifest };
  delete copy.digest;

  return sha256(canonicalStringify(copy));
}

export function finalizeManifest(manifest) {
  assert(isPlainObject(manifest), '清单必须是普通对象。');

  const result = { ...manifest };
  delete result.digest;
  validateTcManifest(result);
  result.digest = computeManifestDigest(result);

  return result;
}

export function validateTcManifest(manifest) {
  assert(isPlainObject(manifest), '清单必须是普通对象。');
  assert(manifest.schema === 1, '清单 schema 必须为 1。');
  assertString(manifest.id, 'id', true);
  assertString(manifest.name, 'name', true);
  assert(MANIFEST_KINDS.has(manifest.kind), '清单 kind 不合法。');

  for (const field of ['version', 'license', 'description']) {
    assertString(manifest[field], field);
  }

  assert(isPlainObject(manifest.source), '清单 source 必须是普通对象。');
  assert(SOURCE_KINDS.has(manifest.source.kind), '清单 source.kind 不合法。');
  assertString(manifest.source.locator, 'source.locator');

  for (const field of ['ref', 'integrity']) {
    assert(
      manifest.source[field] === null || typeof manifest.source[field] === 'string',
      `清单字段 source.${field} 必须是字符串或 null。`
    );
  }

  assert(
    manifest.packageDigest === null ||
      (typeof manifest.packageDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(manifest.packageDigest)),
    '清单 packageDigest 必须是 SHA-256 十六进制摘要或 null。'
  );

  const capabilities = manifest.declaredCapabilities;
  assert(isPlainObject(capabilities), '清单 declaredCapabilities 必须是普通对象。');

  for (const field of ['skills', 'mcpServers', 'unsupported']) {
    assert(
      Array.isArray(capabilities[field]),
      `清单 declaredCapabilities.${field} 必须是数组。`
    );
  }

  for (const skill of capabilities.skills) {
    assert(isPlainObject(skill), '技能声明必须是普通对象。');

    for (const field of ['name', 'path', 'dirName', 'description']) {
      assertString(skill[field], `skills.${field}`);
    }
  }

  for (const server of capabilities.mcpServers) {
    assert(isPlainObject(server), 'MCP 服务声明必须是普通对象。');
    assert(
      server.transport === 'stdio' || server.transport === 'http',
      'MCP 服务 transport 必须为 stdio 或 http。'
    );

    for (const field of ['name', 'command', 'url']) {
      assertString(server[field], `mcpServers.${field}`);
    }

    for (const field of ['args', 'envKeys', 'declaredTools']) {
      assertStringArray(server[field], `mcpServers.${field}`);
    }

    // 旧清单没有 credentialKeys，按空数组处理。
    if (server.credentialKeys !== undefined) {
      assertStringArray(server.credentialKeys, 'mcpServers.credentialKeys');
    }

    assert(
      server.expectedIdentity === null || typeof server.expectedIdentity === 'string',
      'MCP 服务 expectedIdentity 必须是字符串或 null。'
    );

    if (server.install !== null) {
      assert(isPlainObject(server.install), 'MCP 服务 install 必须是普通对象或 null。');
      assert(server.install.kind === 'npm', 'MCP 服务 install.kind 必须为 npm。');
      assertString(server.install.name, 'mcpServers.install.name', true);
      assert(
        server.install.version === null || typeof server.install.version === 'string',
        'MCP 服务 install.version 必须是字符串或 null。'
      );
    }

    if (server.resolved !== null) {
      assert(isPlainObject(server.resolved), 'MCP 服务 resolved 必须是普通对象或 null。');
      assertString(server.resolved.command, 'mcpServers.resolved.command');
      assertStringArray(server.resolved.args, 'mcpServers.resolved.args');
    }
  }

  assertStringArray(capabilities.unsupported, 'declaredCapabilities.unsupported');
  assert(isPlainObject(manifest.endpointHints), '清单 endpointHints 必须是普通对象。');

  if (Object.hasOwn(manifest, 'digest')) {
    assert(
      typeof manifest.digest === 'string' && /^[a-f0-9]{64}$/.test(manifest.digest),
      '清单 digest 必须是 SHA-256 十六进制摘要。'
    );
  }

  return manifest;
}

export function translateFromDescribe(metadata, scanned, source) {
  assert(isPlainObject(metadata), '包元数据必须是普通对象。');

  const skills = (metadata.skills ?? []).map((skill) => {
    const skillPath = skill.path ?? '';
    const directory = path.posix.dirname(skillPath);

    return {
      name: skill.name ?? '',
      path: skillPath,
      dirName: directory === '.' ? '' : path.posix.basename(directory),
      description: skill.description ?? ''
    };
  });

  const mcpServers = (metadata.mcpDeclarations ?? []).map((declaration) => {
    const config = declaration.config ?? {};

    return createMcpServer(declaration.name ?? '', {
      transport: config.url !== undefined && config.url !== null && config.url !== '' ? 'http' : 'stdio',
      command: config.command ?? '',
      args: Array.isArray(config.args) ? config.args.map(String) : [],
      url: config.url ?? '',
      envKeys: isPlainObject(config.env) ? Object.keys(config.env) : [],
      credentialKeys: credentialKeysOf(config),
      unsupportedParameters: Array.isArray(config.unsupportedParameters) ? config.unsupportedParameters : [
        ...(config.type && !['stdio','http','streamable-http'].includes(config.type) ? [`传输 ${config.type}`] : []),
        ...(config.transport && typeof config.transport === 'string' && !['stdio','http','streamable-http'].includes(config.transport) ? [`传输 ${config.transport}`] : []),
        ...(config.args !== undefined && !Array.isArray(config.args) ? ['args 必须是数组'] : []),
        ...(isPlainObject(config.oauth)||config.auth==='oauth'?['OAuth 登录流程（未接入）']:[]),
      ],
      install: config.install ?? null,
      declaredTools: Array.isArray(config.tools)
        ? config.tools
          .map((tool) => typeof tool === 'string' ? tool : tool?.name)
          .filter((tool) => typeof tool === 'string')
        : []
    });
  });

  const unsupported = [...(metadata.unsupported ?? [])];
  let kind;

  if (skills.length > 0 && mcpServers.length > 0) {
    kind = 'mixed';
  } else if (skills.length > 0) {
    kind = 'skill';
  } else if (mcpServers.length > 0) {
    kind = 'mcp';
  } else {
    kind = unsupported.includes('commands') ? 'tool' : 'ui';
  }

  return createManifest({
    id: metadata.id ?? '',
    name: metadata.name ?? '',
    kind,
    version: metadata.version ?? '',
    license: metadata.license ?? '',
    description: metadata.description ?? '',
    packageDigest: metadata.digest ?? null,
    recognition: metadata.recognition ?? null
  }, source, skills, mcpServers, unsupported);
}

export function translateServerJson(serverJson, source) {
  assert(isPlainObject(serverJson), 'server.json 必须是普通对象。');
  assertString(serverJson.name, 'server.json.name', true);

  const name = registryBasename(serverJson.name);
  const mcpServers = [];
  const unsupported = [];
  const usedNames = new Set();

  function uniqueName(base) {
    let candidate = base;
    let index = 2;

    while (usedNames.has(candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
    }

    usedNames.add(candidate);
    return candidate;
  }

  const packages = Array.isArray(serverJson.packages) ? serverJson.packages : [];

  for (const entry of packages) {
    if (!isPlainObject(entry) || entry.registryType !== 'npm') {
      if (isPlainObject(entry)) unsupported.push(`registry-package:${entry.registryType || 'unknown'}`);
      continue;
    }

    assertString(entry.identifier, 'server.json.packages.identifier', true);

    const serverName = packageBasename(entry.identifier);
    mcpServers.push(createMcpServer(uniqueName(serverName), {
      install: {
        kind: 'npm',
        name: entry.identifier,
        version: entry.version ?? serverJson.version ?? null
      },
      expectedIdentity: null,
      envKeys: (Array.isArray(entry.environmentVariables) ? entry.environmentVariables : []).map(item=>item?.name).filter(value=>typeof value==='string'),
      unsupportedParameters: [...(entry.runtimeArguments?.length ? ['Registry runtimeArguments（需人工翻译）'] : []),...(entry.packageArguments?.length ? ['Registry packageArguments（需人工翻译）'] : [])],
      sourceParameters: { runtimeArguments:entry.runtimeArguments ?? [], packageArguments:entry.packageArguments ?? [] }
    }));
  }

  const remotes = Array.isArray(serverJson.remotes) ? serverJson.remotes : [];

  for (const remote of remotes) {
    assert(isPlainObject(remote), 'server.json 的远程服务声明必须是普通对象。');
    assertString(remote.url, 'server.json.remotes.url', true);

    mcpServers.push(createMcpServer(uniqueName(name), {
      transport: 'http',
      url: remote.url,
      expectedIdentity: null,
      credentialKeys: credentialKeysOf(remote),
      unsupportedParameters: remote.type && !['http','streamable-http'].includes(remote.type) ? [`传输 ${remote.type}`] : []
    }));
  }

  assert(
    mcpServers.length > 0 || unsupported.length > 0,
    'server.json 未声明任何可用的包或远程服务。'
  );

  return createManifest({
    id: `tc-${sha256(`mcp-registry\0${serverJson.name}`).slice(0, 24)}`,
    name,
    kind: 'mcp',
    version: serverJson.version ?? '',
    license: serverJson.license ?? '',
    description: serverJson.description ?? '',
    packageDigest: null,
    recognition: { format:'mcp-registry', metadataOnly:mcpServers.length === 0 }
  }, source, [], mcpServers, unsupported);
}

export function translateNpmPackage(pkgJson, source) {
  assert(isPlainObject(pkgJson), 'package.json 必须是普通对象。');
  assertString(pkgJson.name, 'package.json.name', true);

  const name = packageBasename(pkgJson.name);
  const server = createMcpServer(name, {
    install: {
      kind: 'npm',
      name: pkgJson.name,
      version: pkgJson.version ?? null
    },
    expectedIdentity: null
  });

  return createManifest({
    id: `tc-${sha256(`npm\0${pkgJson.name}@${pkgJson.version ?? ''}`).slice(0, 24)}`,
    name,
    kind: 'mcp',
    version: pkgJson.version ?? '',
    license: typeof pkgJson.license === 'string'
      ? pkgJson.license
      : (pkgJson.license?.type ?? ''),
    description: pkgJson.description ?? '',
    packageDigest: null
  }, source, [], [server]);
}

export function resolveNpmBin(pkgJson, packageDir) {
  assert(isPlainObject(pkgJson), 'package.json 必须是普通对象。');
  assertString(packageDir, 'packageDir', true);

  let binPath;

  if (typeof pkgJson.bin === 'string') {
    binPath = pkgJson.bin;
  } else if (isPlainObject(pkgJson.bin)) {
    const name = typeof pkgJson.name === 'string' ? packageBasename(pkgJson.name) : '';
    const key = Object.hasOwn(pkgJson.bin, name) ? name : Object.keys(pkgJson.bin)[0];
    binPath = key === undefined ? undefined : pkgJson.bin[key];
  }

  assert(
    typeof binPath === 'string' && binPath.trim().length > 0,
    'npm 包未声明 bin 入口，无法作为 MCP 服务启动。'
  );
  assert(!binPath.includes('\0'), 'npm 包 bin 入口包含无效字符。');

  const portablePath = binPath.replaceAll('\\', '/');
  assert(
    !path.posix.isAbsolute(portablePath) && !path.win32.isAbsolute(binPath),
    'npm 包 bin 入口不得越出包目录。'
  );

  let depth = 0;

  for (const segment of portablePath.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }

    if (segment === '..') {
      depth -= 1;
      assert(depth >= 0, 'npm 包 bin 入口不得越出包目录。');
    } else {
      depth += 1;
    }
  }

  const root = path.resolve(packageDir);
  const result = path.join(root, portablePath);
  const relative = path.relative(root, result);

  assert(
    relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    'npm 包 bin 入口不得越出包目录。'
  );

  return result;
}

export function parseNpxDeclaration(server) {
  if (server === null || typeof server !== 'object' || typeof server.command !== 'string') {
    return null;
  }

  const command = path.posix.basename(server.command.replaceAll('\\', '/'))
    .replace(/\.cmd$/i, '');

  if (command !== 'npx') {
    return null;
  }

  const args = Array.isArray(server.args) ? server.args : [];
  const remaining = [];
  let spec = null;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    assert(typeof argument === 'string', 'npx 式 MCP 声明的参数必须是字符串。');

    if (argument === '-y' || argument === '--yes') {
      continue;
    }

    if (argument === '--package' || argument === '-p') {
      const packageSpec = args[index + 1];

      assert(
        typeof packageSpec === 'string' &&
          packageSpec.trim().length > 0 &&
          !packageSpec.startsWith('-'),
        'npx 式 MCP 声明缺少包名。'
      );
      assert(spec === null, 'npx 式 MCP 声明不能包含多个包规格。');

      spec = packageSpec;
      index += 1;
      continue;
    }

    remaining.push(argument);
  }

  if (spec === null) {
    const position = remaining.findIndex((argument) => !argument.startsWith('-'));

    assert(position !== -1, 'npx 式 MCP 声明缺少包名。');
    [spec] = remaining.splice(position, 1);
  }

  assert(spec.trim().length > 0, 'npx 式 MCP 声明缺少包名。');

  const separator = spec.lastIndexOf('@');
  const hasVersion = separator > 0;
  const name = hasVersion ? spec.slice(0, separator) : spec;
  const version = hasVersion ? spec.slice(separator + 1) : null;

  assert(
    name.length > 0 && (!name.startsWith('@') || /^@[^/]+\/[^/]+$/.test(name)),
    'npx 式 MCP 声明的包名不合法。'
  );
  assert(version !== '', 'npx 式 MCP 声明的包版本不能为空。');

  return {
    name,
    version,
    restArgs: remaining
  };
}

export function serializeTcManifest(manifest) {
  return JSON.stringify(manifest, null, 2);
}
