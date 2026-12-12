import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { MemoryOperations } from '@core/features/memory/api/types';
import type { UsageLimits } from '@core/features/model-providers/api';
import type { RequirementsOperations } from '@core/features/requirements/api/types';
import type { AgentCaller, AgentControlAction, AgentControlResult } from '../api';
import { mcpPath, verifyMcpPath } from './caller-tokens';
import { startExternalMcpHost, type ExternalMcpOptions } from './external-mcp-host';
import { registerAgentControlTools } from './mcp-tools';

/** Tried first so agents' URLs survive restarts; any free port if it is taken. */
export const DEFAULT_AGENT_CONTROL_PORT = 47_821;

export type AgentControlServerDeps = {
  secret: Buffer;
  version: string;
  resolveCaller: (conversationId: string) => Promise<AgentCaller | null>;
  dispatch: (caller: AgentCaller, action: AgentControlAction) => Promise<AgentControlResult>;
  usageLimits: () => Promise<UsageLimits>;
  requirements: Pick<RequirementsOperations, 'list' | 'add' | 'update' | 'remove'>;
  memory: Pick<MemoryOperations, 'list' | 'add' | 'get' | 'update' | 'remove'>;
  preferredPort?: number;
  external?: ExternalMcpOptions;
  onExternalError?: (error: unknown) => void;
};

export type AgentControlServer = {
  readonly port: number;
  /** The MCP URL for one conversation's agent. */
  urlFor(conversationId: string): string;
  close(): Promise<void>;
};

/**
 * The "emdash" MCP server (streamable HTTP, stateless) on loopback. Each request is
 * authenticated by its signed per-conversation path and gets a server bound to that
 * conversation; the Host check blocks DNS-rebinding pages in local browsers.
 */
export async function startAgentControlServer(
  deps: AgentControlServerDeps
): Promise<AgentControlServer> {
  const http: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  let port = 0;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const host = request.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      response.writeHead(403).end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const conversationId = verifyMcpPath(deps.secret, url.pathname);
    if (!conversationId) {
      response.writeHead(404).end();
      return;
    }
    const caller = await deps.resolveCaller(conversationId);
    if (!caller) {
      response.writeHead(410).end('This conversation no longer exists');
      return;
    }

    const server = new McpServer(
      { name: 'emdash', version: deps.version },
      {
        instructions:
          'You run inside Emdash, which manages git worktrees as tasks the user can see and review. When you need a separate git worktree (parallel work, an alternative approach, isolating a change), create it with the create_task tool instead of `git worktree add` or a worktree feature of your own. When the user asks you to note a requirement or idea for later, use add_requirement instead of writing it to a file. Before you work, call list_global_memory and then list_project_memory. Append a decision when a later agent would otherwise choose wrong. Change one with update_project_memory or update_global_memory. Deleting one asks the user in Emdash. If a global decision and a project decision cover the same thing, follow the project record.',
      }
    );
    registerAgentControlTools(server, {
      caller,
      dispatch: (action) => deps.dispatch(caller, action),
      usageLimits: deps.usageLimits,
      requirements: deps.requirements,
      memory: deps.memory,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  };

  const listen = (wanted: number) =>
    new Promise<number>((resolve, reject) => {
      http.once('error', reject);
      http.listen(wanted, '127.0.0.1', () => {
        http.off('error', reject);
        resolve((http.address() as AddressInfo).port);
      });
    });
  try {
    port = await listen(deps.preferredPort ?? DEFAULT_AGENT_CONTROL_PORT);
  } catch {
    port = await listen(0);
  }

  let closeExternal: (() => Promise<void>) | undefined;
  if (deps.external) {
    try {
      closeExternal = await startExternalMcpHost(deps.external, deps.version);
    } catch (error) {
      deps.onExternalError?.(error);
    }
  }
  return {
    get port() {
      return port;
    },
    urlFor: (conversationId) => `http://127.0.0.1:${port}${mcpPath(deps.secret, conversationId)}`,
    close: async () => {
      await closeExternal?.();
      await new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      });
    },
  };
}
