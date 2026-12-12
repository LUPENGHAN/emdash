import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type ExternalMcpOptions, startExternalMcpHost } from './external-mcp-host';

describe('external MCP stdio and local IPC', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });
  it('authenticates real stdio peers, rebinds their roots, survives host replacement and enforces revocation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'emdash-mcp-test-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const installationId = randomUUID();
    const grantPath = join(directory, 'grants', installationId + '.json');
    await mkdir(join(directory, 'grants'));
    await writeFile(
      grantPath,
      JSON.stringify({
        installationId,
        client: 'codex',
        secret: randomBytes(32).toString('base64url'),
      }),
      { mode: 0o600 }
    );
    const written: string[] = [];
    let confirmWrite!: () => void;
    const writeObserved = new Promise<void>((resolve) => {
      confirmWrite = resolve;
    });
    let releaseReply!: () => void;
    const pausedReply = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    const options: ExternalMcpOptions = {
      directory,
      registerTools(server, session) {
        server.registerTool(
          'record',
          { inputSchema: { request_id: z.string() } },
          async ({ request_id }) => {
            written.push(request_id);
            confirmWrite();
            await pausedReply;
            return { content: [{ type: 'text', text: 'saved' }] };
          }
        );
        server.registerTool('where', {}, async () => ({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                id: session.sessionId,
                roots: session.roots,
                requireSelection: session.requireSelection,
              }),
            },
          ],
        }));
      },
    };
    let close = await startExternalMcpHost(options, 'test');
    cleanups.push(() => close());
    let roots = [directory];
    async function peer() {
      const client = new Client(
        { name: 'test', version: '1' },
        { capabilities: { roots: { listChanged: true } } }
      );
      client.setRequestHandler(ListRootsRequestSchema, () => ({
        roots: roots.map((path) => ({ uri: pathToFileURL(path).href })),
      }));
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            resolve('resources/external-mcp-bridge.mjs'),
            '--directory',
            directory,
            '--installation',
            installationId,
          ],
        })
      );
      cleanups.push(() => client.close());
      return client;
    }
    async function where(c: Client) {
      const result = await c.callTool({ name: 'where' });
      const content = result.content as Array<{ type: string; text: string }>;
      return JSON.parse(content[0]!.text);
    }
    const a = await peer();
    const b = await peer();
    expect((await a.listTools()).tools.map((x) => x.name)).toContain('where');
    const sessionA = await where(a);
    expect(sessionA.roots).toEqual([directory]);
    expect((await where(b)).id).not.toBe(sessionA.id);
    roots = [join(directory, 'other')];
    await a.sendRootsListChanged();
    expect(await where(a)).toMatchObject({ roots, requireSelection: true });
    expect((await where(b)).roots).toEqual([directory]);
    const lost = expect(
      a.callTool({ name: 'record', arguments: { request_id: 'durable-request-1' } })
    ).rejects.toThrow(/durable-request-1/);
    await writeObserved;
    await close();
    releaseReply();
    await lost;
    close = await startExternalMcpHost(options, 'test');
    expect((await where(a)).roots).toEqual(roots);
    expect(written).toEqual(['durable-request-1']);
    await rm(grantPath);
    await expect(where(a)).rejects.toThrow(/no longer authorized/);
  });

  it('pins a folder-scoped IDE entry and rechecks it on live connections', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'emdash-mcp-scoped-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const root = join(await realpath(directory), 'project');
    const outside = root + '-other';
    const child = join(root, 'child');
    const alias = join(root, 'alias');
    await mkdir(child, { recursive: true });
    await mkdir(outside);
    await symlink(child, alias, 'junction');
    await mkdir(join(directory, 'grants'));
    const installationId = randomUUID();
    const grantPath = join(directory, 'grants', installationId + '.json');
    await writeFile(
      grantPath,
      JSON.stringify({
        installationId,
        client: 'antigravity',
        root,
        secret: randomBytes(32).toString('base64url'),
      }),
      { mode: 0o600 }
    );
    const close = await startExternalMcpHost(
      {
        directory,
        registerTools(server, session) {
          server.registerTool('where', {}, async () => ({
            content: [{ type: 'text', text: JSON.stringify(session.roots) }],
          }));
        },
      },
      'test'
    );
    cleanups.push(close);
    async function ide(explicitRoot: string) {
      const client = new Client({ name: 'ide', version: '1' });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            resolve('resources/external-mcp-bridge.mjs'),
            '--directory',
            directory,
            '--installation',
            installationId,
            '--root',
            explicitRoot,
          ],
        })
      );
      cleanups.push(() => client.close());
      return client;
    }
    const local = await ide(alias);
    expect((await local.callTool({ name: 'where' })).content).toEqual([
      { type: 'text', text: JSON.stringify([root]) },
    ]);
    const other = await ide(outside);
    await expect(other.listTools()).rejects.toThrow(/folder grant/);
    await rm(alias);
    await symlink(outside, alias, 'junction');
    await expect(local.callTool({ name: 'where' })).rejects.toThrow(/outside the installed folder/);
    await rm(grantPath);
    await expect(local.listTools()).rejects.toThrow(/no longer authorized/);
  });
});
