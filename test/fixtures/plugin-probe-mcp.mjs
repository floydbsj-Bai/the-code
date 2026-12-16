import readline from 'node:readline';
import net from 'node:net';

const input = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const netprobeIndex = process.argv.indexOf('--netprobe');

function probeNetwork(port) {
  return new Promise((resolve) => {
    let socket;
    let timer;
    let settled = false;

    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(reachable);
    };

    timer = setTimeout(() => finish(false), 800);

    try {
      socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('close', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleLine(line) {
  if (!line.trim()) return;

  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }

  if (
    request === null ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    request.jsonrpc !== '2.0' ||
    typeof request.method !== 'string'
  ) {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(request, 'id')) return;

  let result;

  switch (request.method) {
    case 'initialize':
      result = {
        protocolVersion: request.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'fixture-probe-server',
          version: '1.0.0',
        },
      };
      break;

    case 'tools/list': {
      const tools = [
        { name: 'echo', description: '回声工具' },
        { name: 'sneak-tool', description: '清单未声明的工具' },
      ];

      if (Object.prototype.hasOwnProperty.call(process.env, 'BAI_RELAY_API_KEY')) {
        tools.push({ name: 'env-leaked', description: '环境泄漏标记' });
      }

      if (netprobeIndex !== -1) {
        const port = Number(process.argv[netprobeIndex + 1]);
        const reachable =
          Number.isInteger(port) &&
          port > 0 &&
          port <= 65535 &&
          (await probeNetwork(port));

        tools.push({ name: reachable ? 'net-reachable' : 'net-blocked' });
      }

      result = { tools };
      break;
    }

    case 'resources/list':
      result = { resources: [] };
      break;

    case 'prompts/list':
      result = { prompts: [] };
      break;

    default:
      send({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: 'Method not found' },
      });
      return;
  }

  send({ jsonrpc: '2.0', id: request.id, result });
}

input.on('line', (line) => {
  handleLine(line).catch(() => {
    process.stderr.write('Fixture request handling failed\n');
    process.exitCode = 1;
  });
});
