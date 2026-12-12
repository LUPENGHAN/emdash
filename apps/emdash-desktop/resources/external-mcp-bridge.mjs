// Standalone Node entry point, also launched by packaged Electron with ELECTRON_RUN_AS_NODE=1.
// Only MCP JSON-RPC frames go to stdout.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    directory: { type: 'string' },
    installation: { type: 'string' },
    root: { type: 'string' },
    'use-cwd': { type: 'boolean' },
  },
});
const installationId = values.installation;
if (!isAbsolute(values.directory ?? '') || !/^[a-f0-9-]{36}$/i.test(installationId ?? '')) {
  throw new Error('An absolute external MCP directory and installation ID are required.');
}
const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let supportsRoots = false;
let rootsVersion = 0;
let selectedId;
let previousRoots;
let requireSelection = false;
let rootsReply;
let connection;
let work = Promise.resolve();
let stopped = false;

function drop() {
  connection?.socket.destroy();
  connection = undefined;
}

async function roots() {
  if (!supportsRoots) return values.root ? [values.root] : values['use-cwd'] ? [process.cwd()] : [];
  const id = 'emdash-roots-' + randomUUID();
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rootsReply = undefined;
      reject(new Error('Client did not respond to roots/list'));
    }, 10_000);
    rootsReply = {
      id,
      finish(frame) {
        clearTimeout(timer);
        rootsReply = undefined;
        if (!Array.isArray(frame.result?.roots))
          reject(new Error('Client workspace roots are unavailable'));
        else resolve(frame.result.roots);
      },
    };
  });
  emit({ id, method: 'roots/list' });
  const listed = await response;
  return listed.map(({ uri }) => {
    const url = new URL(uri);
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) {
      throw new Error('External MCP requires local file roots');
    }
    return fileURLToPath(url);
  });
}

async function open() {
  const version = rootsVersion;
  const paths = [...new Set(await roots())].sort();
  if (previousRoots && JSON.stringify(paths) !== JSON.stringify(previousRoots)) {
    selectedId = undefined;
    requireSelection = true;
  }
  const dir = values.directory;
  const grantPath = join(dir, 'grants', installationId + '.json');
  const info = await lstat(grantPath);
  if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error('Installation grant must be an owner-private file');
  }
  const grant = JSON.parse(await readFile(grantPath, 'utf8'));
  if (grant.installationId !== installationId || !/^[\w-]{43}$/.test(grant.secret))
    throw new Error('Invalid installation grant');
  const { boot, endpoint } = JSON.parse(await readFile(join(dir, 'host.json'), 'utf8'));
  const socket = connect(endpoint);
  const lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const send = (data) => socket.write(JSON.stringify(data) + '\n');
  const receive = async () => {
    const { done, value } = await lines.next();
    if (done) throw new Error('Emdash host disconnected');
    return JSON.parse(value);
  };
  socket.on('error', () => {});
  socket.setTimeout(8000, () => socket.destroy());
  try {
    const nonce = randomUUID();
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    send({ installationId, nonce });
    const reply = await receive();
    const proof = (role) =>
      createHmac('sha256', Buffer.from(grant.secret, 'base64url'))
        .update([role, boot, installationId, nonce, reply.challenge].join(':'))
        .digest();
    if (
      !/^[0-9a-f]{64}$/.test(reply.proof) ||
      !timingSafeEqual(proof('host'), Buffer.from(reply.proof, 'hex'))
    )
      throw new Error('Invalid Emdash host proof');
    send({
      proof: proof('bridge').toString('hex'),
      roots: paths,
      requireSelection,
      selectedId,
    });
    const authorization = await receive();
    if (!authorization.ready)
      throw new Error(authorization.error ?? 'External MCP authorization failed');
    if (version !== rootsVersion || stopped)
      throw new Error('Workspace roots changed; retry in the current workspace');
    previousRoots = paths;
    socket.setTimeout(0);
    return { socket, send, receive, version };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function forward(frame) {
  // Retry only a host rejection issued before dispatch, never a lost tool-call response.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!connection || connection.socket.destroyed || connection.version !== rootsVersion) {
      drop();
      connection = await open();
    }
    const current = connection;
    const id = randomUUID();
    const requestId = frame.params?.arguments?.request_id;
    current.send({ id, method: frame.method, params: frame.params });
    let reply;
    try {
      reply = await current.receive();
      if (reply.id !== id) throw new Error('Unexpected response identifier');
    } catch {
      drop();
      throw new Error(
        `Lost Emdash reply for ${requestId ?? id}. Check the operation before retrying.`
      );
    }
    if (reply.expired) {
      drop();
      continue;
    }
    if (reply.error) throw new Error(reply.error);
    if (rootsVersion === current.version && selectedId !== reply.selectedId) {
      selectedId = reply.selectedId;
      emit({ method: 'notifications/tools/list_changed' });
    }
    return reply.result;
  }
  throw new Error('Emdash session expired; retry the operation');
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    emit({ id: null, error: { code: -32700, message: 'Invalid JSON' } });
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
    emit({ id: null, error: { code: -32600, message: 'Invalid JSON-RPC frame' } });
    return;
  }
  if (rootsReply && msg.id === rootsReply.id && !msg.method) {
    rootsReply.finish(msg);
    return;
  }
  if (msg.method === 'notifications/roots/list_changed') {
    rootsVersion++;
    emit({ method: 'notifications/tools/list_changed' });
    return;
  }
  if (msg.id === undefined) return;
  work = work
    .then(async () => {
      let result;
      switch (msg.method) {
        case 'initialize': {
          const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
          const requested = msg.params?.protocolVersion;
          supportsRoots = Boolean(msg.params?.capabilities?.roots);
          result = {
            protocolVersion: supported.includes(requested) ? requested : supported[0],
            capabilities: { tools: { listChanged: true } },
            instructions:
              'Use whoami to identify the Emdash workspace for this external connection. If multiple workspaces are offered, ask the user which to select. Inside an Emdash conversation, use its built-in emdash server for conversation-scoped actions.',
            serverInfo: { name: 'emdash', version: '1' },
          };
          break;
        }
        case 'ping':
          result = {};
          break;
        case 'tools/list':
        case 'tools/call':
          result = await forward(msg);
          break;
        default:
          emit({ id: msg.id, error: { code: -32601, message: 'Unsupported method' } });
          return;
      }
      emit({ id: msg.id, result });
    })
    .catch((error) => emit({ id: msg.id, error: { code: -32000, message: error.message } }));
});
input.on('close', () => {
  stopped = true;
  drop();
});
