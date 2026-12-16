#!/usr/bin/env node
/**
 * Standalone CLI entrypoint for The Code V3 Background Daemon.
 * Usage:
 *   node src/v3/daemon-entry.mjs --data-root <abs-dir> [--port 47892]
 *
 * Strictly isolated from active 2.20 (`47891`): defaults to port 47892.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TheCodeDaemon } from './daemon.mjs';
import { DEFAULT_V3_DAEMON_PORT } from './protocol.mjs';
import { DEFAULT_BRIDGE_PORT } from '../local-bridge.mjs';
import { resolveRuntimeLayout, explicitRuntimeRoot, validateDataRootPath } from '../runtime-layout.mjs';

const ENTRY_FILE = fileURLToPath(import.meta.url);
const CLIENT_ROOT = path.resolve(path.dirname(ENTRY_FILE), '..', '..');

function parseArgs(argv) {
  const rawRoot = explicitRuntimeRoot(argv);
  if (!rawRoot) {
    throw new Error('必须通过 --data-root <绝对路径> 指定独立数据目录，避免干扰现役 2.20。');
  }
  const dataRoot = validateDataRootPath(rawRoot, { installationRoot: CLIENT_ROOT });

  let port = Number.parseInt(process.env.THECODE_DAEMON_PORT || '', 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) port = DEFAULT_V3_DAEMON_PORT;
  let seenPort = false;

  let enableLocalBridge = process.env.THECODE_ENABLE_LOCAL_BRIDGE === '1';
  let bridgeBackground = process.env.THECODE_BRIDGE_BACKGROUND === '1';
  let bridgePort = Number.parseInt(process.env.THECODE_BRIDGE_PORT || '', 10);
  if (!Number.isSafeInteger(bridgePort) || bridgePort < 0 || bridgePort > 65535) bridgePort = DEFAULT_BRIDGE_PORT;
  let seenBridgePort = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg.startsWith('--port=')) {
      if (seenPort) throw new Error('端口参数 --port 不能重复。');
      seenPort = true;
      const rawPort = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (!/^\d+$/.test(String(rawPort ?? ''))) throw new Error('端口参数无效。');
      port = Number.parseInt(rawPort, 10);
    } else if (arg === '--enable-local-bridge') {
      enableLocalBridge = true;
    } else if (arg === '--bridge-background') {
      enableLocalBridge = true;
      bridgeBackground = true;
    } else if (arg === '--bridge-port' || arg.startsWith('--bridge-port=')) {
      if (seenBridgePort) throw new Error('本地桥端口参数 --bridge-port 不能重复。');
      seenBridgePort = true;
      enableLocalBridge = true;
      const rawBp = arg === '--bridge-port' ? argv[++i] : arg.slice('--bridge-port='.length);
      if (!/^\d+$/.test(String(rawBp ?? ''))) throw new Error('本地桥端口参数无效。');
      bridgePort = Number.parseInt(rawBp, 10);
    }
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('端口参数无效。');
  }
  if (!Number.isSafeInteger(bridgePort) || bridgePort < 0 || bridgePort > 65535) {
    throw new Error('本地桥端口参数无效。');
  }
  return { dataRoot, port, enableLocalBridge, bridgePort, bridgeBackground };
}

async function main() {
  const { dataRoot, port, enableLocalBridge, bridgePort, bridgeBackground } = parseArgs(process.argv.slice(2));
  const layout = resolveRuntimeLayout({ clientRoot: CLIENT_ROOT });
  const launcherSpec = enableLocalBridge ? {
    mode: 'node-daemon',
    execPath: process.execPath,
    args: [
      ENTRY_FILE,
      '--data-root', dataRoot,
      '--port', String(port),
      '--enable-local-bridge',
      '--bridge-port', String(bridgePort),
      '--bridge-background',
    ],
    envFlags: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    dataRoot,
    port: bridgePort,
  } : null;

  const daemon = new TheCodeDaemon({
    dataRoot,
    clientRoot: CLIENT_ROOT,
    port,
    engineBinary: layout.enginePath,
    authToken: process.env.THECODE_DAEMON_TOKEN || null,
    launchId: process.env.THECODE_LAUNCH_ID || null,
    enableLocalBridge,
    localBridgePort: bridgePort,
    localBridgeOptions: enableLocalBridge ? { background: bridgeBackground, launcherSpec } : null,
  });

  await daemon.start();

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });

  // Wait until daemon stops cleanly (e.g. via `daemon.shutdown` RPC)
  const keepalive = setInterval(() => {
    if (daemon.closed) {
      clearInterval(keepalive);
      process.exit(0);
    }
  }, 200);
}

main().catch(err => {
  process.stderr.write(`[thecode-daemon] ${err?.message || err}\n`);
  process.exit(1);
});
