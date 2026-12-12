import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { openFixture } from '@tooling/utils/db';
import { expect, it, vi } from 'vitest';
import type { Coordinator } from '@core/features/coordination/api/types';
import type { ProjectRequirements } from '@core/features/requirements/api/types';
import { RequirementsService } from '@core/features/requirements/node/requirements-service';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { projects, tasks, workspaces } from '@core/services/app-db/node/schema';
import {
  listExternalWorkspaceScopes,
  resolveExternalWorkspaceScope,
} from './external-workspace-scope';
import { registerExternalWorkspaceTools } from './external-workspace-tools';

it('binds canonical registered roots, restricts project and task IDs and rechecks each tool call', async () => {
  const dbFixture = await openFixture('baseline');
  const db = dbFixture.db;
  const base = await mkdtemp(join(tmpdir(), 'emdash-external-scope-'));
  const directories = ['repo', 'repo/subtask', 'main', 'elsewhere', 'repo-other'];
  for (const path of directories) await mkdir(join(base, path), { recursive: true });
  await symlink(join(base, 'repo/subtask'), join(base, 'alias'));
  const coordinator = {
    id: 'main-scope',
    taskId: 'main-task',
    name: 'Main',
    projectId: 'proj',
    projectIds: ['proj'],
    tasks: { worker: { projectId: 'proj' } },
    lifecycle: { kind: 'ongoing', state: 'active' },
  } as unknown as Coordinator;
  let client: Client | undefined;
  let server: McpServer | undefined;
  try {
    for (const [i, path] of directories.entries())
      db.insert(workspaces)
        .values({
          id: 'w' + i,
          type: 'local',
          location: 'local',
          path: join(base, path),
        })
        .run();
    db.insert(projects)
      .values([
        { id: 'proj', name: 'Project', repositoryWorkspaceId: 'w0' },
        { id: 'other-proj', name: 'Other', repositoryWorkspaceId: 'w3' },
      ])
      .run();
    db.insert(tasks)
      .values([
        {
          id: 'main-task',
          name: 'Main',
          type: 'coordination',
          status: 'active',
          projectId: 'proj',
          workspaceId: 'w2',
        },
        {
          id: 'worker',
          name: 'Worker',
          type: 'task',
          status: 'active',
          projectId: 'proj',
          workspaceId: 'w1',
        },
        {
          id: 'on-repo',
          name: 'Repository task',
          type: 'task',
          status: 'active',
          projectId: 'proj',
          workspaceId: 'w0',
        },
      ])
      .run();
    const scopes = await listExternalWorkspaceScopes(db, [coordinator]);
    const resolve = (paths: string[], selected?: string) =>
      resolveExternalWorkspaceScope(
        paths.map((p) => join(base, p)),
        scopes,
        selected
      );
    expect((await resolve(['alias', 'repo/subtask'])).scope?.id).toBe('task:worker');
    expect((await resolve(['repo-other'])).scope).toBeNull();
    expect((await resolve(['repo', 'repo-other'])).scope).toBeNull();
    expect((await resolve(['repo', 'elsewhere'])).scope).toBeNull();
    expect((await resolve(['repo'])).scope?.kind).toBe('project');
    expect((await resolve(['repo'], 'main-scope')).scope?.taskId).toBe('main-task');
    expect((await resolve(['repo'], 'repository:other-proj')).scope).toBeNull();
    let roots = ['main'];
    const requirements = new RequirementsService({
      store: new AppDbKeyValueStore<Record<string, ProjectRequirements>>(db, 'requirements'),
      emit: vi.fn(),
    });
    const dispatch = vi.fn(async () => ({ text: 'dispatched' }));
    server = new McpServer({ name: 'scope-test', version: '1' });
    await registerExternalWorkspaceTools(server, {
      sessionId: 'session-test',
      resolve: () => resolve(roots),
      select: vi.fn(),
      requirements,
      dispatch,
    });
    client = new Client({ name: 'scope-client', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
    const names = (await client.listTools()).tools.map(({ name }) => name);
    expect(names).toContain('create_task');
    expect(names).not.toContain('submit_task_result');
    expect(names).not.toContain('submit_markdown_annotation_results');
    const call = (name: string, args: Record<string, unknown>) =>
      client!.callTool({ name, arguments: args });
    expect((await call('add_requirement', { title: 'Local requirement' })).isError).toBeFalsy();
    expect(await requirements.list('proj')).toMatchObject([
      {
        title: 'Local requirement',
        source: {
          kind: 'external',
          sessionId: 'session-test',
          client: 'external',
          scopeId: 'main-scope',
        },
      },
    ]);
    expect(
      (await call('add_requirement', { title: 'Wrong project', project_id: 'other-proj' })).isError
    ).toBe(true);
    expect((await call('get_task_status', { task_id: 'unknown' })).isError).toBe(true);
    expect(
      (
        await call('create_task', {
          project_id: 'other-proj',
          name: 'Wrong project',
          request_id: 'r1',
        })
      ).isError
    ).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await call('get_task_status', { task_id: 'worker' })).isError).toBeFalsy();
    roots = ['elsewhere'];
    expect((await call('add_requirement', { title: 'Stale binding' })).isError).toBe(true);
    expect(await requirements.list('proj')).toHaveLength(1);
    expect(await requirements.list('other-proj')).toHaveLength(0);
  } finally {
    await client?.close();
    await server?.close();
    dbFixture.close();
    await rm(base, { recursive: true, force: true });
  }
});
