import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestParamsSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export type ExternalMcpSession = {
  readonly sessionId: string;
  readonly client: string;
  readonly roots: readonly string[];
  readonly selectedId?: string;
  readonly requireSelection: boolean;
  select(scopeId: string): Promise<void>;
};

export type ExternalMcpOptions = {
  directory: string;
  registerTools(server: McpServer, session: ExternalMcpSession): void | Promise<void>;
};

const grantSchema = z.object({
  installationId: z.string().uuid(),
  client: z.string().min(1),
  root: z.string().refine(isAbsolute).optional(),
  secret: z.string().regex(/^[\w-]{43}$/),
});
const helloSchema = z.object({ installationId: z.string().uuid(), nonce: z.string().uuid() });
const rootsSchema = z.array(z.string().max(32_768).refine(isAbsolute)).max(128);
const rpcSchema = z.object({
  id: z.string().uuid(),
  method: z.enum(['tools/list', 'tools/call']),
  params: z.unknown().optional(),
});
const sessionLife = 15 * 60_000;

async function readGrant(directory: string, id: string) {
  const path = join(directory, 'grants', id + '.json');
  const info = await lstat(path);
  if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error('Unsafe external MCP grant');
  }
  const grant = grantSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  if (grant.installationId !== id) throw new Error('Invalid installation');
  return grant;
}

/** A folder grant always resolves to its installed directory, even for a nested registered task. */
async function boundRoots(root: string | undefined, requested: string[]) {
  if (!root) return requested;
  // Install stores a canonical directory. Reject a replacement symlink at the grant path.
  if (!requested.length || (await realpath(root)) !== root || !(await stat(root)).isDirectory()) {
    throw new Error('Workspace folder grant is unavailable.');
  }
  for (const path of requested) {
    const canonical = await realpath(path);
    const suffix = relative(root, canonical);
    if (
      suffix === '..' ||
      suffix.startsWith('..' + sep) ||
      isAbsolute(suffix) ||
      !(await stat(canonical)).isDirectory()
    ) {
      throw new Error('Workspace roots are outside the installed folder.');
    }
  }
  return [root];
}

async function invoke(
  options: ExternalMcpOptions,
  session: ExternalMcpSession,
  rpc: z.infer<typeof rpcSchema>,
  version: string
) {
  const server = new McpServer({ name: 'emdash', version });
  const client = new Client({ name: 'emdash-external-bridge', version });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  try {
    await options.registerTools(server, session);
    await server.connect(serverSide);
    await client.connect(clientSide);
    if (rpc.method === 'tools/list') return await client.listTools();
    return await client.callTool(CallToolRequestParamsSchema.parse(rpc.params), undefined, {
      timeout: 15 * 60_000,
    });
  } finally {
    await Promise.allSettled([server.close(), client.close()]);
  }
}

async function* frames(socket: Socket) {
  let pending = '';
  socket.setEncoding('utf8');
  for await (const chunk of socket) {
    pending += chunk;
    if (pending.length > 10 * 1024 * 1024) throw new Error('MCP frame too large');
    let lineEnd: number;
    while ((lineEnd = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, lineEnd);
      pending = pending.slice(lineEnd + 1);
      yield JSON.parse(line) as unknown;
    }
  }
}

/** A socket is one external session. Both peers prove possession before exchanging workspace data. */
export async function startExternalMcpHost(options: ExternalMcpOptions, version: string) {
  const { directory } = options;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Invalid external MCP directory');
  }
  if (process.getuid) await chmod(directory, 0o700);
  const boot = randomUUID();
  // macOS has a short sun_path limit. A private temporary directory keeps even long profile paths usable.
  const socketDir =
    process.platform === 'win32' ? null : await mkdtemp(join('/tmp', 'emdash-mcp-'));
  const endpoint = socketDir ? join(socketDir, 'mcp.sock') : '\\\\.\\pipe\\emdash-mcp-' + boot;
  const discovery = join(directory, 'host.json');
  const sockets = new Set<Socket>();
  async function serve(socket: Socket) {
    const write = (frame: unknown) => socket.write(JSON.stringify(frame) + '\n');
    const input = frames(socket);
    const next = async () => (await input.next()).value;
    const { installationId, nonce } = helloSchema.parse(await next());
    const grant = await readGrant(directory, installationId);
    const challenge = randomUUID();
    const proof = (role: string) =>
      createHmac('sha256', Buffer.from(grant.secret, 'base64url'))
        .update([role, boot, installationId, nonce, challenge].join(':'))
        .digest();
    write({ challenge, proof: proof('host').toString('hex') });
    const auth = z
      .object({
        proof: z.string().regex(/^[0-9a-f]{64}$/),
        roots: rootsSchema,
        requireSelection: z.boolean(),
        selectedId: z.string().max(512).optional(),
      })
      .parse(await next());
    if (!timingSafeEqual(proof('bridge'), Buffer.from(auth.proof, 'hex'))) return;
    let roots: string[];
    try {
      roots = await boundRoots(grant.root, auth.roots);
    } catch {
      write({ ready: false, error: 'Workspace roots do not match this folder grant.' });
      return;
    }
    let selectedId = auth.selectedId;
    const session: ExternalMcpSession = {
      sessionId: randomUUID(),
      client: grant.client,
      roots,
      requireSelection: auth.requireSelection,
      get selectedId() {
        return selectedId;
      },
      async select(id) {
        selectedId = id;
      },
    };
    const expires = Date.now() + sessionLife;
    write({ ready: true, sessionId: session.sessionId });
    socket.setTimeout(sessionLife);
    for await (const frame of input) {
      const rpc = rpcSchema.parse(frame);
      if (Date.now() >= expires) {
        write({ id: rpc.id, expired: true });
        break;
      }
      const authorized = await readGrant(directory, installationId).catch(() => null);
      if (
        !authorized ||
        authorized.secret !== grant.secret ||
        authorized.client !== grant.client ||
        authorized.root !== grant.root
      ) {
        write({ id: rpc.id, error: 'External MCP installation is no longer authorized.' });
        break;
      }
      try {
        if (grant.root) await boundRoots(grant.root, auth.roots);
        write({ id: rpc.id, result: await invoke(options, session, rpc, version), selectedId });
      } catch (error) {
        write({ id: rpc.id, error: error instanceof Error ? error.message : 'Tool call failed' });
      }
    }
  }
  const ipc = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    void serve(socket)
      .catch(() => {})
      .finally(() => socket.end());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      ipc.once('error', reject);
      ipc.listen(endpoint, () => {
        ipc.off('error', reject);
        resolve();
      });
    });
    const temporary = join(directory, 'host-' + boot + '.tmp');
    await writeFile(temporary, JSON.stringify({ boot, endpoint }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, discovery);
  } catch (error) {
    ipc.close();
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => ipc.close(() => resolve()));
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
    // A stale descriptor is harmless and keeping it avoids unlinking a concurrently restarted host's file.
  };
}
