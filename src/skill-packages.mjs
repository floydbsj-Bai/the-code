import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseDocument } from 'yaml';
import { assertNoLinks, safeDirectory, writeJson } from './profile-store.mjs';
import { translateServerJson } from './plugin-manifest.mjs';

const PRODUCT = 'bai-independent-skill-packages';
const LIMITS = { files: 512, directories: 512, bytes: 8 * 1024 * 1024, file: 1024 * 1024, metadata: 64 * 1024 };
const PRIMARY_ENTRIES = ['SKILL.md', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json'];
const CONFIG_ENTRIES = ['.mcp.json','mcp.json','server.json','package.json'];
const ENTRIES = [...PRIMARY_ENTRIES,...CONFIG_ENTRIES];
const own = (object, key) => Object.hasOwn(object, key);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const hash = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const inside = (parent, child) => { const relative = path.relative(parent, child); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
const protectedPath = target => path.resolve(target).split(/[\\/]/).some(part => /^(?:\.codex|\.codex-switcher)$/i.test(part));
const credential = name => /^(?:\.env(?:\..*)?|auth\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|tokens?\.json|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/i.test(name) || /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore)$/i.test(name);
const privateDirectory = name => /^(?:\.git|\.ssh|\.aws|\.azure|\.kube|\.codex|\.codex-switcher)$/i.test(name);
const literalSecret = value => /(?:\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9_]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(value);

function safeName(value, label = '名称') {
  if (typeof value !== 'string' || value.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)) throw new Error(`${label}必须为不超过64字符的小写字母、数字和短横线，且不能是系统保留名。`);
  return value;
}

function textField(value, label, { required = false, max = 8000 } = {}) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new Error(`${label}必须是有效字符串且不超过${max}字符。`);
  if (literalSecret(value)) throw new Error('展示元数据不能含敏感凭据。');
  return value;
}

function relativeItem(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\u0000-\u001f:*?<>|]/.test(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) throw new Error('插件相对路径无效，不能使用绝对路径或通配符。');
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.includes('..')) throw new Error('插件相对路径不能穿越包目录。');
  return parts.filter(part => part && part !== '.').join('/');
}

function checkJson(value, depth = 0) {
  if (depth > 30) throw new Error('声明嵌套超过上限。');
  if (value === null || ['string', 'boolean', 'number'].includes(typeof value)) return;
  if (Array.isArray(value)) { for (const item of value) checkJson(item, depth + 1); return; }
  if (!plain(value)) throw new Error('声明必须是普通JSON数据。');
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('声明包含不安全的属性名。');
    checkJson(item, depth + 1);
  }
}

async function regularFile(file, limit = LIMITS.file) {
  await assertNoLinks(file);
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('包文件不能是链接、目录联接、硬链接或特殊文件。');
  if (before.size > limit) throw new Error('文件大小超过导入上限。');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > limit) throw new Error('读取时包文件发生变化或出现链接。');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length > limit || after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error('读取时包文件发生变化，请重新预览。');
    return bytes;
  } finally { await handle.close(); }
}

async function jsonFile(file, limit = LIMITS.metadata) {
  try { return JSON.parse((await regularFile(file, limit)).toString('utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw error; throw new Error(`包状态或JSON声明无法读取：${error.message}`); }
}

// Keep file bytes in memory for a single operation: copying never follows a second source path.
async function tree(root) {
  await assertNoLinks(root);
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('包根必须是普通目录。');
  const files = new Map(), directories = [];
  let total = 0;
  async function visit(relative = '') {
    const directory = path.join(root, relative);
    await assertNoLinks(directory);
    const names = (await fs.readdir(directory)).sort();
    for (const name of names) {
      if (!name || name === '.' || name === '..' || /[\\/\u0000-\u001f]/.test(name)) throw new Error('包内文件名无效。');
      const item = relative ? `${relative}/${name}` : name;
      const absolute = path.join(root, ...item.split('/'));
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) throw new Error('包内不能包含链接或目录联接。');
      if (credential(name) || (stat.isDirectory() && privateDirectory(name))) throw new Error('包内含凭据文件或私有目录，请先导出不含凭据的干净包。');
      if (stat.isDirectory()) {
        if (directories.length >= LIMITS.directories) throw new Error('包目录数量超过上限。');
        directories.push(item);
        await visit(item);
      } else {
        if (files.size >= LIMITS.files) throw new Error('包文件数量超过512上限。');
        const bytes = await regularFile(absolute);
        total += bytes.length;
        if (total > LIMITS.bytes) throw new Error('包总大小超过8MiB上限。');
        files.set(item, bytes);
      }
    }
  }
  await visit();
  return { files, directories, digest: treeDigest({ files, directories }) };
}

function treeDigest({ files, directories }) {
  const entries = [
    ...directories.map(name => ({ path: name, directory: true })),
    ...[...files].map(([name, bytes]) => ({ path: name, size: bytes.length, hash: hash(bytes) })),
  ].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return hash(JSON.stringify(entries));
}

function utf8(bytes, label) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`${label}必须是UTF-8文本。`); }
}

function metadataJson(bytes, label) {
  if (!bytes || bytes.length > LIMITS.metadata) throw new Error(`${label}缺失或元数据超过64KiB上限。`);
  let value;
  try { value = JSON.parse(utf8(bytes, label)); } catch { throw new Error(`${label}不是有效JSON声明。`); }
  checkJson(value);
  if (!plain(value)) throw new Error(`${label}必须是JSON对象。`);
  return value;
}

function skillMetadata(bytes, entry) {
  const content = utf8(bytes, 'SKILL.md').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match || Buffer.byteLength(match[1]) > LIMITS.metadata) throw new Error('SKILL.md需要不超过64KiB的YAML前置信息。');
  let yaml;
  try {
    const document = parseDocument(match[1], { schema: 'core', uniqueKeys: true, merge: false });
    if (document.errors.length || document.warnings.length) throw new Error('YAML错误');
    yaml = document.toJS({ maxAliasCount: 0 });
    checkJson(yaml);
  } catch { throw new Error('SKILL.md YAML无效，不允许自定义标签、重复键或别名。'); }
  if (!plain(yaml)) throw new Error('SKILL.md前置信息必须是对象。');
  return {
    name: safeName(yaml.name, '技能名称'),
    description: textField(yaml.description, '技能说明', { required: true }),
    path: entry,
    license: textField(yaml.license, '技能许可证', { max: 2048 }),
    compatibility: textField(yaml.compatibility, '兼容性说明', { max: 4000 }),
    allowedTools: textField(yaml['allowed-tools'], 'allowed-tools', { max: 4000 }),
    version: textField(yaml.version, '技能版本', { max: 256 }),
  };
}

const sensitiveKey = key => /(?:secret|password|passwd|api[-_]?key|authorization|(?:^|[-_])auth(?:entication)?(?:$|[-_])|access[-_]?key|credential|cookie|private[-_]?key|token)/i.test(key);
function placeholder(value) {
  if (typeof value !== 'string') return false;
  const stripped = value.replace(/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  return stripped !== value && /^(?:Bearer\s*|Basic\s*)?$/i.test(stripped.trim());
}

function noMcpSecrets(value, key = '', depth = 0, secretContext = false) {
  if (depth > 30) throw new Error('MCP声明嵌套超过上限。');
  if(plain(value)&&(value.isSecret===true||(typeof value.name==='string'&&sensitiveKey(value.name)))){
    for(const field of ['value','default'])if(own(value,field)&&value[field]!==''&&value[field]!==null&&value[field]!==undefined&&!placeholder(value[field]))throw new Error('MCP 参数、环境变量或认证头声明含字面量敏感凭据，请使用占位符。');
  }
  const reference = /(?:env(?:ironment)?[-_]?var|env[-_]?name|_env)$/i.test(key);
  const sensitive = secretContext || (sensitiveKey(key) && !reference);
  if (sensitive && value !== '' && value !== null && value !== undefined && !plain(value) && !Array.isArray(value) && !placeholder(value)) throw new Error('MCP声明含字面量敏感凭据，请改用${ENV_VAR}占位符后重新导入。');
  if (typeof value === 'string') {
    if (literalSecret(value)) throw new Error('MCP声明含敏感凭据，请改用环境变量占位符。');
    const option = /(?:^|\s)--([\w-]+)=([^\s]+)/g;
    for (const item of value.matchAll(option)) if (sensitiveKey(item[1]) && !placeholder(item[2])) throw new Error('MCP命令参数含字面量敏感凭据，请使用占位符。');
    if (/^https?:\/\//i.test(value)) {
      let url;
      try { url = new URL(value); } catch { throw new Error('MCP URL无效。'); }
      if ((url.username && !placeholder(decodeURIComponent(url.username))) || (url.password && !placeholder(decodeURIComponent(url.password)))) throw new Error('MCP URL不能含字面量用户名或密码。');
      for (const [name, item] of url.searchParams) if (sensitiveKey(name) && item && !placeholder(item)) throw new Error('MCP URL不能含字面量敏感凭据。');
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === 'string' && /^--[\w-]+$/.test(value[i]) && sensitiveKey(value[i].slice(2)) && !placeholder(value[i + 1])) throw new Error('MCP命令参数含字面量敏感凭据，请使用占位符。');
      noMcpSecrets(value[i], '', depth + 1, sensitive);
    }
  } else if (plain(value)) for (const [name, item] of Object.entries(value)) {
    // Server names describe services and are not credential field names.
    if (name === 'mcpServers' && plain(item)) for (const config of Object.values(item)) noMcpSecrets(config, '', depth + 1, sensitive);
    else noMcpSecrets(item, name, depth + 1, sensitive);
  }
}

function describe(scanned, entry, sourcePath) {
  const skills = [], mcpDeclarations = [], unsupported = [];
  let name, description, version = '', license = '', compatibility = '', allowedTools = '';
  const kind = entry === 'SKILL.md' ? 'skill' : 'plugin';
  const recognition = { format:entry === 'SKILL.md' ? 'skill' : entry.includes('plugin.json') ? entry.startsWith('.codex') ? 'codex-plugin' : 'claude-plugin' : entry === 'server.json' ? 'mcp-registry' : entry === 'package.json' ? 'npm-metadata' : 'mcp-config', metadataOnly:false };
  const appendMcp = declaration => {
    const servers = plain(declaration.mcpServers) ? declaration.mcpServers : declaration;
    if (!plain(servers)) throw new Error('MCP 声明需要服务名到配置对象的映射。');
    noMcpSecrets({mcpServers:servers});
    for (const [serverName,config] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(serverName)||!plain(config)) throw new Error('MCP服务名称或声明无效。');
      const previous=mcpDeclarations.find(item=>item.name===serverName);
      if(previous && JSON.stringify(previous.config)!==JSON.stringify(config)) throw new Error(`同名 MCP 服务声明冲突：${serverName}，请明确保留一个配置。`);
      if(!previous)mcpDeclarations.push({name:serverName,config});
    }
  };
  if (kind === 'skill') {
    if (!scanned.files.has(entry)) throw new Error('包根没有SKILL.md。');
    const skill = skillMetadata(scanned.files.get(entry), entry);
    skills.push(skill);
    ({ name, description, version, license, compatibility, allowedTools } = skill);
  } else if (CONFIG_ENTRIES.includes(entry)) {
    const manifest=metadataJson(scanned.files.get(entry),entry);
    noMcpSecrets(manifest);
    const sourceName=typeof manifest.name==='string' ? manifest.name : path.basename(CONFIG_ENTRIES.includes(path.basename(sourcePath))?path.dirname(sourcePath):sourcePath);
    name = 'import-' + hash(`${entry}\0${sourceName}`).slice(0,16);
    description=textField(manifest.description,'包说明');version=textField(manifest.version,'包版本',{max:256});license=typeof manifest.license==='string'?textField(manifest.license,'许可证',{max:2048}):'';
    recognition.displayName=textField(typeof manifest.name==='string'?manifest.name:entry,'来源名称',{max:256});
    if(entry==='package.json'){
      recognition.metadataOnly=true;
      recognition.packageName=textField(manifest.name,'npm包名',{max:256});
      unsupported.push('npm-metadata');
    }else if(entry==='server.json'&&!plain(manifest.mcpServers)){
      const translated=translateServerJson(manifest,{kind:'local',locator:sourcePath,ref:null,integrity:null});
      for(const server of translated.declaredCapabilities.mcpServers){
        appendMcp({[server.name]:{command:server.command,args:server.args,url:server.url,install:server.install,env:Object.fromEntries((server.envKeys??[]).map(key=>[key,'${'+key+'}'])),unsupportedParameters:server.unsupportedParameters??[],headers:Object.fromEntries((server.credentialKeys??[]).map(key=>[key,'${REQUIRED_CONFIG}']))}});
      }
      unsupported.push(...translated.declaredCapabilities.unsupported);
      recognition.metadataOnly=translated.declaredCapabilities.mcpServers.length===0;
    }else appendMcp(manifest);
  } else {
    const manifest = metadataJson(scanned.files.get(entry), 'plugin.json');
    name = safeName(manifest.name, '插件名称');
    description = textField(manifest.description, '插件说明');
    version = textField(manifest.version, '插件版本', { max: 256 });
    license = textField(manifest.license, '插件许可证', { max: 2048 });
    for (const key of ['hooks', 'commands', 'agents', 'outputStyles', 'mcpServers', 'lspServers']) {
      const value = manifest[key];
      for (const item of (Array.isArray(value) ? value : [value])) if (typeof item === 'string') {
        const relative = relativeItem(item);
        if (key === 'mcpServers') {
          const declaration = metadataJson(scanned.files.get(relative), 'manifest MCP声明');
          noMcpSecrets(declaration);
        }
      }
    }
    if (plain(manifest.mcpServers)) appendMcp(manifest.mcpServers);
    else if(manifest.mcpServers!==undefined) for(const relative of Array.isArray(manifest.mcpServers)?manifest.mcpServers:[manifest.mcpServers]){
      appendMcp(metadataJson(scanned.files.get(relativeItem(relative)),'manifest MCP声明'));
    }
    const roots = manifest.skills === undefined ? ['skills'] : (Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills]);
    if (roots.length > LIMITS.files) throw new Error('插件技能入口数量超过上限。');
    const discovered = new Set();
    for (const raw of roots) {
      const root = relativeItem(raw);
      const exists = !root || scanned.directories.includes(root);
      if (!exists) {
        if (manifest.skills === undefined) continue;
        throw new Error('插件skills入口必须是存在的包内相对目录。');
      }
      for (const file of scanned.files.keys()) if ((file === 'SKILL.md' || file.endsWith('/SKILL.md')) && (!root || file.startsWith(root + '/'))) discovered.add(file);
    }
    for (const file of [...discovered].sort()) skills.push(skillMetadata(scanned.files.get(file), file));
    for (const key of ['apps', 'hooks', 'commands', 'agents', 'outputStyles', 'lspServers']) {
      if (own(manifest, key) || scanned.directories.some(directory => directory === key || directory.startsWith(key + '/')) || scanned.files.has(`${key}.json`)) unsupported.push(key);
    }
  }
  if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new Error('同一包内的技能名称冲突。');
  for (const [file, bytes] of scanned.files) if (file.endsWith('/.mcp.json')) noMcpSecrets(metadataJson(bytes, '嵌套.mcp.json'));
  if (scanned.files.has('.mcp.json')) {
    const mcp = metadataJson(scanned.files.get('.mcp.json'), '.mcp.json');
    appendMcp(mcp);
  }
  const result = { id: 'sp-' + hash(`${kind}\0${name}`).slice(0, 24), name, kind, description, version, license, compatibility, allowedTools, digest: scanned.digest, enabled: false, skills, mcpDeclarations, unsupported, recognition, sourcePath };
  if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.metadata) throw new Error('包的展示元数据超过64KiB上限。');
  return result;
}

function skillBodyText(bytes) {
  const text = utf8(bytes, 'SKILL.md').replace(/^\uFEFF/, '');
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
  return body.length > 32768 ? body.slice(0, 32768) + '…' : body;
}

function conflicts(packages) {
  const names = new Set();
  for (const item of packages.filter(item => item.enabled)) for (const skill of item.skills) {
    if (names.has(skill.name)) throw new Error(`启用包的技能同名冲突：${skill.name}，请先停用已有包。`);
    names.add(skill.name);
  }
}

/** Import-only store. It never executes package code, installs dependencies, or enables MCP. */
export class SkillPackages {
  constructor(profileRoot) {
    this.profileRoot = path.resolve(profileRoot);
    this.root = path.join(this.profileRoot, 'skill-packages');
    this.file = path.join(this.root, 'index.json');
    this.snapshotRoot = path.join(this.root, 'snapshots');
    this.skillsRoot = path.join(this.profileRoot, 'skills');
    this.owner = null;
    this.state = null;
  }

  async init() {
    if (protectedPath(this.profileRoot)) throw new Error('不能使用旧.codex或.codex-switcher运行目录。');
    await safeDirectory(this.profileRoot);
    await assertNoLinks(this.root);
    let fresh = false;
    try { await fs.mkdir(this.root); fresh = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (fresh) {
      this.owner = randomUUID();
      await fs.writeFile(path.join(this.root, 'store.json'), JSON.stringify({ schema: 1, product: PRODUCT, owner: this.owner }), { flag: 'wx', mode: 0o600 });
      await safeDirectory(this.snapshotRoot);
      await writeJson(this.file, { schema: 1, owner: this.owner, revision: 0, packages: [] });
    } else {
      const marker = await jsonFile(path.join(this.root, 'store.json'));
      if (marker?.schema !== 1 || marker.product !== PRODUCT || typeof marker.owner !== 'string' || !/^[a-f0-9-]{36}$/.test(marker.owner)) throw new Error('技能包目录不属于本应用，拒绝接管。');
      this.owner = marker.owner;
      await assertNoLinks(this.snapshotRoot);
      if (!(await fs.lstat(this.snapshotRoot)).isDirectory()) throw new Error('技能包快照目录无效。');
    }
    this.state = await this.load();
    return this;
  }

  view() {
    if (!this.state) throw new Error('技能包存储尚未初始化。');
    return { revision: this.state.revision, packages: clone(this.state.packages) };
  }

  async assertStore() {
    const marker = await jsonFile(path.join(this.root, 'store.json'));
    if (marker?.schema !== 1 || marker.product !== PRODUCT || marker.owner !== this.owner) throw new Error('技能包目录归属已改变。');
    await assertNoLinks(this.snapshotRoot);
    if (!(await fs.lstat(this.snapshotRoot)).isDirectory()) throw new Error('技能包快照目录无效。');
  }

  snapshot(record) { return path.join(this.snapshotRoot, `${record.id}-${record.digest}`); }

  async readSnapshot(record) {
    const directory = this.snapshot(record);
    const marker = await jsonFile(path.join(directory, 'snapshot.json'));
    if (marker?.schema !== 1 || marker.product !== PRODUCT || marker.owner !== this.owner || marker.id !== record.id || marker.digest !== record.digest) throw new Error('技能包快照归属校验失败。');
    const scanned = await tree(path.join(directory, 'content'));
    if (scanned.digest !== record.digest) throw new Error('技能包快照已损坏或被外部修改。');
    const metadata = describe(scanned, record.entry, record.sourcePath);
    if (metadata.id !== record.id) throw new Error('技能包索引身份校验失败。');
    return { metadata: { ...metadata, enabled: record.enabled }, scanned };
  }

  async load() {
    await this.assertStore();
    let index;
    try { index = await jsonFile(this.file, 2 * 1024 * 1024); }
    catch (error) { throw new Error(`技能包索引无法读取，请保留现场，程序不会覆盖：${error.message}`); }
    if (!plain(index) || index.schema !== 1 || index.owner !== this.owner || !Number.isSafeInteger(index.revision) || index.revision < 0 || index.revision >= Number.MAX_SAFE_INTEGER || !Array.isArray(index.packages) || index.packages.length > 128 || Object.keys(index).some(key => !['schema', 'owner', 'revision', 'packages'].includes(key))) throw new Error('技能包索引已损坏或版本不受支持。');
    const packages = [], ids = new Set();
    for (const record of index.packages) {
      if (!plain(record) || Object.keys(record).sort().join(',') !== 'digest,enabled,entry,id,sourcePath' || !/^sp-[a-f0-9]{24}$/.test(record.id) || !/^[a-f0-9]{64}$/.test(record.digest) || typeof record.enabled !== 'boolean' || !ENTRIES.includes(record.entry) || typeof record.sourcePath !== 'string' || !path.isAbsolute(record.sourcePath) || record.sourcePath.length > 4096 || /[\u0000-\u001f]/.test(record.sourcePath) || ids.has(record.id)) throw new Error('技能包索引记录已损坏。');
      ids.add(record.id);
      packages.push((await this.readSnapshot(record)).metadata);
    }
    conflicts(packages);
    return { revision: index.revision, records: index.packages, packages };
  }

  async source(sourcePath, { sealed = false } = {}) {
    if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || sourcePath.length > 4096 || /[\u0000-\u001f]/.test(sourcePath) || protectedPath(sourcePath)) throw new Error('请选择明确的本地包路径；不能读取旧.codex或.codex-switcher目录。');
    const selected = path.resolve(sourcePath);
    await assertNoLinks(selected);
    const stat = await fs.lstat(selected);
    let root = selected, entry;
    if (stat.isFile()) {
      if (path.basename(selected) === 'SKILL.md') { root = path.dirname(selected); entry = 'SKILL.md'; }
      else if (path.basename(selected) === 'plugin.json' && ['.codex-plugin', '.claude-plugin'].includes(path.basename(path.dirname(selected)))) { root = path.dirname(path.dirname(selected)); entry = `${path.basename(path.dirname(selected))}/plugin.json`; }
      else if(CONFIG_ENTRIES.includes(path.basename(selected))){root=path.dirname(selected);entry=path.basename(selected);}
      else throw new Error('支持 SKILL.md、Codex/Claude plugin.json、.mcp.json/mcp.json、server.json 或 package.json（仅元数据）入口。');
    } else if (!stat.isDirectory()) throw new Error('包路径必须是普通文件或目录。');
    const sealedRoot = path.join(this.profileRoot, 'plugin-center', 'packages');
    const isSealedPackage = sealed && path.dirname(root) === sealedRoot && /^[a-z]+-[a-f0-9]{24}-[a-f0-9]{16}$/.test(path.basename(root));
    if (protectedPath(root) || inside(root, this.profileRoot) || (inside(this.profileRoot, root) && !isSealedPackage)) throw new Error('包源不能是应用目标自身、其父目录或运行目录内部。');
    const scanned = await tree(root);
    if (!entry) {
      const primary = PRIMARY_ENTRIES.filter(candidate=>scanned.files.has(candidate));
      const available=primary.length?primary:CONFIG_ENTRIES.filter(candidate=>scanned.files.has(candidate));
      if (available.length !== 1) throw new Error('包根入口缺失或有多个入口，请明确选择 SKILL.md、plugin.json 或具体 MCP/npm 清单文件。');
      [entry] = available;
    }
    return { root, entry, scanned, metadata: describe(scanned, entry, selected) };
  }

  async preview({ sourcePath } = {}) {
    if (!this.state) throw new Error('技能包存储尚未初始化。');
    await this.assertStore();
    return clone((await this.source(sourcePath)).metadata);
  }

  async skillBodyFromSource({ sourcePath, skillPath } = {}) {
    if (!this.state) throw new Error('技能包存储尚未初始化。');
    await this.assertStore();
    const { scanned } = await this.source(sourcePath);
    const bytes = scanned.files.get(skillPath);
    if (bytes === undefined) throw new Error('技能文件不存在。');
    return { path: skillPath, body: skillBodyText(bytes) };
  }

  async skillBodyFromSnapshot({ id, skillPath } = {}) {
    if (!this.state) throw new Error('技能包存储尚未初始化。');
    await this.assertStore();
    const record = this.state.records.find(record => record.id === id);
    if (!record) throw new Error('技能包不存在。');
    const { scanned } = await this.readSnapshot(record);
    const bytes = scanned.files.get(skillPath);
    if (bytes === undefined) throw new Error('技能文件不存在。');
    return { path: skillPath, body: skillBodyText(bytes) };
  }

  async transaction(work) {
    if (!this.state) throw new Error('技能包存储尚未初始化。');
    await this.assertStore();
    const lock = path.join(this.root, 'update.lock');
    await assertNoLinks(lock);
    let handle;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { handle = await fs.open(lock, 'wx', 0o600); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const previous = await jsonFile(lock);
        if (!Number.isInteger(previous?.pid) || previous.pid <= 0 || typeof previous.token !== 'string') throw new Error('技能包更新锁无效，请保留现场检查。');
        let alive = true;
        try { process.kill(previous.pid, 0); } catch (check) { if (check.code === 'ESRCH') alive = false; }
        if (alive || attempt > 0 || (await jsonFile(lock)).token !== previous.token) throw new Error('技能包正在更新，请稍后重试。');
        await fs.rm(lock);
      }
    }
    const token = randomUUID();
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
      await handle.close(); handle = null;
      this.state = await this.load();
      return await work();
    } finally {
      await handle?.close();
      try { if ((await jsonFile(lock)).token === token) await fs.rm(lock); } catch { /* Preserve an externally changed lock. */ }
    }
  }

  revision(revision) {
    if (!Number.isSafeInteger(revision) || revision !== this.state.revision) throw new Error('技能包列表已被更新，请刷新后重新确认。');
  }

  async commit(records, packages) {
    conflicts(packages);
    const next = this.state.revision + 1;
    await this.assertStore();
    await writeJson(this.file, { schema: 1, owner: this.owner, revision: next, packages: records });
    this.state = { revision: next, records, packages };
    return this.view();
  }

  async writeTree(scanned, destination) {
    await safeDirectory(destination);
    for (const directory of scanned.directories) await safeDirectory(path.join(destination, ...directory.split('/')));
    for (const [name, bytes] of scanned.files) {
      const file = path.join(destination, ...name.split('/'));
      await assertNoLinks(file);
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    }
  }

  async removeSnapshot(directory, record) {
    if (!inside(this.snapshotRoot, directory) || directory === this.snapshotRoot) throw new Error('快照清理路径越界。');
    await assertNoLinks(directory);
    const marker = await jsonFile(path.join(directory, 'snapshot.json'));
    if (marker.product !== PRODUCT || marker.owner !== this.owner || marker.id !== record.id || marker.digest !== record.digest) throw new Error('快照清理归属不匹配。');
    await this.assertTreeUnlinked(directory);
    await fs.rm(directory, { recursive: true });
  }

  async import({ sourcePath, digest, revision } = {}, options) {
    return this.transaction(async () => {
      this.revision(revision);
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('需要预览确认的包摘要。');
      const source = await this.source(sourcePath, options);
      if (source.scanned.digest !== digest) throw new Error('包源在预览后已改变，请重新预览确认。');
      const metadata = source.metadata;
      const record = { id: metadata.id, digest, enabled: false, sourcePath: metadata.sourcePath, entry: source.entry };
      if (!this.state.records.some(item => item.id === record.id) && this.state.records.length >= 128) throw new Error('本地包数量超过128上限。');
      const destination = this.snapshot(record);
      let staging, created = false;
      try {
        let exists = false;
        try { await fs.lstat(destination); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (exists) await this.readSnapshot(record);
        else {
          staging = path.join(this.snapshotRoot, '.stage-' + randomUUID());
          await fs.mkdir(staging);
          await fs.writeFile(path.join(staging, 'snapshot.json'), JSON.stringify({ schema: 1, product: PRODUCT, owner: this.owner, id: record.id, digest }), { flag: 'wx', mode: 0o600 });
          await this.writeTree(source.scanned, path.join(staging, 'content'));
          if ((await tree(path.join(staging, 'content'))).digest !== digest) throw new Error('快照封存校验失败。');
        }
        if ((await this.source(sourcePath, options)).scanned.digest !== digest) throw new Error('包源在封存期间已改变，请重新预览。');
        if (staging) { await fs.rename(staging, destination); staging = null; created = true; }
        const records = this.state.records.filter(item => item.id !== record.id).concat(record);
        const packages = this.state.packages.filter(item => item.id !== record.id).concat(metadata);
        return await this.commit(records, packages);
      } catch (error) {
        if (staging) await this.removeSnapshot(staging, record).catch(() => {});
        if (created) await this.removeSnapshot(destination, record).catch(() => {});
        throw error;
      }
    });
  }

  async setEnabled({ id, enabled, revision } = {}) {
    return this.transaction(async () => {
      this.revision(revision);
      if (typeof enabled !== 'boolean' || !this.state.records.some(item => item.id === id)) throw new Error('技能包不存在或启用值无效。');
      const records = this.state.records.map(item => item.id === id ? { ...item, enabled } : item);
      const packages = this.state.packages.map(item => item.id === id ? { ...item, enabled } : item);
      return this.commit(records, packages);
    });
  }

  async remove({ id, revision } = {}) {
    return this.transaction(async () => {
      this.revision(revision);
      if (!this.state.records.some(item => item.id === id)) throw new Error('技能包不存在。');
      return this.commit(this.state.records.filter(item => item.id !== id), this.state.packages.filter(item => item.id !== id));
    });
  }

  async assertTreeUnlinked(directory) {
    await assertNoLinks(directory);
    if (!(await fs.lstat(directory)).isDirectory()) throw new Error('物化目录无效。');
    for (const name of await fs.readdir(directory)) {
      const target = path.join(directory, name);
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) throw new Error('物化目录含链接、硬链接或特殊文件，拒绝清理。');
      if (stat.isDirectory()) await this.assertTreeUnlinked(target);
    }
  }

  async assertOwnedSkills(directory) {
    if (!inside(this.profileRoot, directory) || directory === this.profileRoot) throw new Error('技能物化目录越界。');
    await assertNoLinks(directory);
    const marker = await jsonFile(path.join(directory, '.bai-skills-owner.json'));
    if (marker.schema !== 1 || marker.product !== PRODUCT || marker.owner !== this.owner) throw new Error('已有skills目录不属于本存储，拒绝接管或清理。');
    await this.assertTreeUnlinked(directory);
  }

  async cleanSkills(directory) {
    await this.assertOwnedSkills(directory);
    await fs.rm(directory, { recursive: true });
  }

  async prepareEngineSkills() {
    return this.transaction(async () => {
      // Host must disconnect the engine before calling: an active task keeps its prior snapshot.
      let hadPrevious = false;
      try { await fs.lstat(this.skillsRoot); hadPrevious = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (hadPrevious) await this.assertOwnedSkills(this.skillsRoot);
      const staging = path.join(this.profileRoot, '.skills-stage-' + randomUUID());
      const backup = path.join(this.profileRoot, '.skills-backup-' + randomUUID());
      await fs.mkdir(staging);
      await fs.writeFile(path.join(staging, '.bai-skills-owner.json'), JSON.stringify({ schema: 1, product: PRODUCT, owner: this.owner }), { flag: 'wx', mode: 0o600 });
      let moved = false, installed = false;
      try {
        for (const record of this.state.records.filter(item => item.enabled)) {
          const { metadata, scanned } = await this.readSnapshot(record);
          for (const skill of metadata.skills) {
            const prefix = path.posix.dirname(skill.path);
            const prefixPath = prefix === '.' ? '' : prefix + '/';
            const selected = {
              files: new Map([...scanned.files].filter(([name]) => !prefixPath || name.startsWith(prefixPath)).map(([name, bytes]) => [name.slice(prefixPath.length), bytes])),
              directories: scanned.directories.filter(name => prefixPath ? name.startsWith(prefixPath) : true).map(name => name.slice(prefixPath.length)).filter(Boolean),
            };
            const destination = path.join(staging, skill.name);
            await this.writeTree(selected, destination);
            if ((await tree(destination)).digest !== treeDigest(selected)) throw new Error('技能物化封存校验失败。');
          }
        }
        await this.assertOwnedSkills(staging);
        if (hadPrevious) { await this.assertOwnedSkills(this.skillsRoot); await fs.rename(this.skillsRoot, backup); moved = true; }
        await fs.rename(staging, this.skillsRoot); installed = true;
        if (moved) await this.cleanSkills(backup).catch(() => {});
        return this.skillsRoot;
      } catch (error) {
        if (!installed && moved) await fs.rename(backup, this.skillsRoot);
        if (!installed) await this.cleanSkills(staging).catch(() => {});
        throw error;
      }
    });
  }
}

export { tree as scanPackageTree, describe as describePackage, skillMetadata as readSkillMetadata, noMcpSecrets as assertNoMcpSecrets };
