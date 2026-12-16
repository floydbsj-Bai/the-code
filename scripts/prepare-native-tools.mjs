import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NATIVE_TOOL_BASELINES = Object.freeze([
  Object.freeze({
    id: 'ripgrep', version: '15.2.0', command: 'rg.exe', versionArgs: ['--version'],
    archive: 'ripgrep-15.2.0-x86_64-pc-windows-msvc.zip',
    url: 'https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-pc-windows-msvc.zip',
    sha256: '71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5',
    executableSha256: '14231169855ec5205cf5a1b6f1db358ff4aed4247c86b69ce8aae647c77f6680',
    prefix: 'ripgrep-15.2.0-x86_64-pc-windows-msvc',
    licenses: ['COPYING', 'LICENSE-MIT', 'UNLICENSE'],
  }),
  Object.freeze({
    id: 'node', version: '24.16.0', command: 'node.exe', versionArgs: ['--version'],
    archive: 'node-v24.16.0-win-x64.zip',
    url: 'https://nodejs.org/dist/v24.16.0/node-v24.16.0-win-x64.zip',
    sha256: 'edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56',
    executableSha256: 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3',
    prefix: 'node-v24.16.0-win-x64', licenses: ['LICENSE'],
    checksumsUrl: 'https://nodejs.org/dist/v24.16.0/SHASUMS256.txt',
  }),
]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const literal = value => "'" + value.replace(/'/g, "''") + "'";

async function ordinaryDirectory(directory) {
  await fs.mkdir(directory, { recursive: true });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Native tool directory must be ordinary: ${directory}`);
}

async function ordinaryBytes(file) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error(`Native tool input must be an ordinary unlinked file: ${file}`);
    return await fs.readFile(file);
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function pinnedWrite(file, bytes) {
  const existing = await ordinaryBytes(file);
  if (existing) {
    if (digest(existing) !== digest(bytes)) throw new Error(`Existing native tool file differs from the pinned release: ${file}`);
    return;
  }
  await fs.writeFile(file, bytes, { flag: 'wx' });
}

async function run(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`Native tool preparation command failed (${code}): ${stderr.slice(0, 2000)}`)));
  });
}

async function download(url, temporary, systemRoot) {
  const downloadEnv = { SystemRoot: systemRoot, windir: systemRoot, TEMP: path.dirname(temporary), TMP: path.dirname(temporary) };
  // Build downloads may use the machine's explicit transport proxy. These few
  // values are never passed to the application, engine, tools, or version check.
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:https?_proxy|all_proxy|no_proxy)$/i.test(name) && typeof value === 'string' && !/[\x00-\x1f]/.test(value)) downloadEnv[name] = value;
  }
  try {
    // Use only Windows' curl, never a command found in an Agent's inherited PATH.
    await run(path.join(systemRoot, 'System32', 'curl.exe'), ['--silent', '--show-error', '--fail', '--location', '--connect-timeout', '15', '--max-time', '600', '--output', temporary, url], { env: downloadEnv, timeout: 610_000 });
    const bytes = await ordinaryBytes(temporary);
    if (!bytes || bytes.length > 128 * 1024 * 1024) throw new Error('Invalid native tool download');
    return bytes;
  } catch (error) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(fetchError => { throw new Error(`Pinned download failed: ${error.message}; ${fetchError.message}`); });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 128 * 1024 * 1024) throw new Error('Native tool download exceeds 128 MiB');
    return bytes;
  }
}

async function selectedZipEntries(archive, prefix, names, temporary, systemRoot) {
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[System.IO.Compression.ZipFile]::OpenRead(${literal(archive)}); try { `
    + names.map(name => `$entry=$zip.GetEntry(${literal(`${prefix}/${name}`)}); if($null -eq $entry -or $entry.Length -gt 134217728) { throw 'Pinned archive entry is missing or oversized' }; [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry,${literal(path.join(temporary, name))},$false);`).join(' ')
    + ' } finally { $zip.Dispose() }';
  await run(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { SystemRoot: systemRoot, windir: systemRoot, TEMP: temporary, TMP: temporary },
  });
}

export async function prepareNativeTools({ clientRoot = CLIENT_ROOT } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Pinned native tools currently support Windows x64 only.');
  clientRoot = path.resolve(clientRoot);
  // Verify the supplied build root before creating any subtree beneath it.
  const rootInfo = await fs.lstat(clientRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Native tools require an ordinary client root.');
  const systemRoot = /^[A-Za-z]:[\\/][^;\x00-\x1f]*$/.test(process.env.SystemRoot || '') ? process.env.SystemRoot : 'C:\\Windows';
  const tools = path.join(clientRoot, 'tools');
  const bin = path.join(tools, 'bin');
  const cache = path.join(tools, 'cache');
  const licenses = path.join(clientRoot, 'licenses', 'native-tools');
  for (const directory of [tools, bin, cache, path.dirname(licenses), licenses]) await ordinaryDirectory(directory);
  const temporary = path.join(tools, `prepare-${randomUUID()}`);
  await fs.mkdir(temporary);
  const manifest = { schemaVersion: 1, platform: 'win32-x64', tools: [] };
  try {
    for (const tool of NATIVE_TOOL_BASELINES) {
      const archive = path.join(cache, tool.archive);
      let bytes = await ordinaryBytes(archive);
      if (!bytes) {
        console.log(`Downloading official ${tool.id} ${tool.version}`);
        bytes = await download(tool.url, path.join(temporary, `${tool.id}.download`), systemRoot);
        if (digest(bytes) !== tool.sha256) throw new Error(`Pinned archive SHA-256 mismatch: ${tool.archive}`);
        await fs.writeFile(archive, bytes, { flag: 'wx' });
      }
      if (digest(bytes) !== tool.sha256) throw new Error(`Cached archive SHA-256 mismatch: ${tool.archive}`);
      const unpack = path.join(temporary, tool.id);
      await fs.mkdir(unpack);
      await selectedZipEntries(archive, tool.prefix, [tool.command, ...tool.licenses], unpack, systemRoot);
      const binary = await ordinaryBytes(path.join(unpack, tool.command));
      if (!binary || binary.length < 2 || binary.subarray(0, 2).toString() !== 'MZ') throw new Error(`Pinned executable is not a Windows PE file: ${tool.command}`);
      const executableSha256 = digest(binary);
      if (tool.executableSha256 && executableSha256 !== tool.executableSha256) throw new Error(`Executable SHA-256 mismatch: ${tool.command}`);
      await pinnedWrite(path.join(bin, tool.command), binary);
      const licenseDirectory = path.join(licenses, tool.id);
      await ordinaryDirectory(licenseDirectory);
      for (const name of tool.licenses) await pinnedWrite(path.join(licenseDirectory, name), await ordinaryBytes(path.join(unpack, name)));
      if (tool.checksumsUrl) {
        const checksumsPath = path.join(cache, `${tool.id}-SHASUMS256.txt`);
        let checksums = await ordinaryBytes(checksumsPath);
        if (!checksums) {
          checksums = await download(tool.checksumsUrl, path.join(temporary, `${tool.id}-checksums.download`), systemRoot);
          await fs.writeFile(checksumsPath, checksums, { flag: 'wx' });
        }
        if (!checksums.toString('utf8').split(/\r?\n/).some(line => line === `${tool.sha256}  ${tool.archive}`)) throw new Error('Official Node checksum list does not match the pinned archive');
        await pinnedWrite(path.join(licenseDirectory, 'SHASUMS256.txt'), checksums);
      }
      const version = await run(path.join(bin, tool.command), tool.versionArgs, {
        env: { SystemRoot: systemRoot, windir: systemRoot, PATH: bin, TEMP: temporary, TMP: temporary },
      });
      if (!version.split(/\r?\n/)[0].includes(tool.version)) throw new Error(`Pinned tool version mismatch: ${tool.command}`);
      manifest.tools.push({ id: tool.id, version: tool.version, path: `bin/${tool.command}`, sha256: executableSha256, size: binary.length, versionOutput: version, source: tool.url, archive: tool.archive, archiveSha256: tool.sha256 });
    }
    await pinnedWrite(path.join(tools, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  } finally {
    // A freshly created child of the verified tools directory; never user data.
    await fs.rm(temporary, { recursive: true, force: true });
  }
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareNativeTools().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
