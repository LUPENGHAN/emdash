import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { and, isNull } from 'drizzle-orm';
import type { Coordinator } from '@core/features/coordination/api/types';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, tasks, workspaces } from '@core/services/app-db/node/schema';

export interface ExternalWorkspaceScope {
  id: string;
  kind: 'main' | 'task' | 'project';
  name: string;
  path: string;
  projectId: string;
  taskId?: string;
  projectIds: string[];
  taskIds: string[];
}
export type ExternalScopeBinding = {
  scope: ExternalWorkspaceScope | null;
  candidates: ExternalWorkspaceScope[];
};

export async function listExternalWorkspaceScopes(
  db: AppDb,
  coordinators: readonly Coordinator[]
): Promise<ExternalWorkspaceScope[]> {
  const projectRows = db
    .select({
      id: projects.id,
      name: projects.name,
      repositoryWorkspaceId: projects.repositoryWorkspaceId,
    })
    .from(projects)
    .where(and(isNull(projects.deletedAt), isNull(projects.archivedAt)))
    .all();
  const activeProjects = new Map(projectRows.map((row) => [row.id, row]));
  const local = db
    .select({
      id: workspaces.id,
      type: workspaces.type,
      location: workspaces.location,
      path: workspaces.path,
      sshConnectionId: workspaces.sshConnectionId,
      observedStatus: workspaces.observedStatus,
    })
    .from(workspaces)
    .where(and(isNull(workspaces.untrackedAt), isNull(workspaces.deletionTombstone)))
    .all()
    .filter(
      (row) =>
        row.type === 'local' &&
        row.location !== 'remote' &&
        !row.sshConnectionId &&
        row.path &&
        row.observedStatus !== 'missing'
    );
  const paths = new Map(local.map((row) => [row.id, row.path!]));
  const liveTasks = db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      workspaceId: tasks.workspaceId,
      name: tasks.name,
      type: tasks.type,
    })
    .from(tasks)
    .where(and(isNull(tasks.deletedAt), isNull(tasks.archivedAt)))
    .all()
    .filter((row) => activeProjects.has(row.projectId));
  const scopes: ExternalWorkspaceScope[] = [];
  for (const row of projectRows) {
    const path = paths.get(row.repositoryWorkspaceId ?? '');
    if (path)
      scopes.push({
        id: 'repository:' + row.id,
        kind: 'project',
        projectId: row.id,
        path,
        name: row.name,
        projectIds: [row.id],
        taskIds: [],
      });
  }
  const activeIds = new Set(liveTasks.map((task) => task.id));
  for (const task of liveTasks) {
    const path = paths.get(task.workspaceId ?? '');
    if (!path) continue;
    if (task.type === 'coordination') {
      const main = coordinators.find(
        (record) =>
          record.projectId === task.projectId &&
          (record.legacyRuntime?.taskId === task.id || record.taskId === task.id)
      );
      if (
        !main ||
        main.deletedAt ||
        main.supersededById ||
        main.lifecycle.state === 'archived' ||
        main.lifecycle.state === 'completed'
      )
        continue;
      const access = main.projectAccess;
      const projectIds = main.projectIds.filter(
        (id) =>
          activeProjects.has(id) && (access?.mode !== 'selected' || access.projectIds.includes(id))
      );
      scopes.push({
        id: main.id,
        kind: 'main',
        name: main.name,
        projectId: main.projectId,
        projectIds,
        taskIds: Object.keys(main.tasks).filter(
          (id) => activeIds.has(id) && projectIds.includes(main.tasks[id]!.projectId)
        ),
        taskId: task.id,
        path,
      });
    } else if (task.workspaceId !== activeProjects.get(task.projectId)?.repositoryWorkspaceId) {
      scopes.push({
        id: 'task:' + task.id,
        kind: 'task',
        name: task.name,
        path,
        projectId: task.projectId,
        projectIds: [task.projectId],
        taskId: task.id,
        taskIds: [task.id],
      });
    }
  }
  return scopes;
}

async function directory(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null;
  try {
    const canonical = await realpath(path);
    return (await stat(canonical)).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

export async function resolveExternalWorkspaceScope(
  roots: readonly string[],
  catalog: readonly ExternalWorkspaceScope[],
  selectedId?: string
): Promise<ExternalScopeBinding> {
  if (!roots.length) return { scope: null, candidates: [] };
  const paths = [...new Set([...roots, ...catalog.map((scope) => scope.path)])];
  const canonical = new Map(
    await Promise.all(paths.map(async (path) => [path, await directory(path)] as const))
  );
  const matches = roots.map((root) => {
    const path = canonical.get(root);
    if (!path) return [];
    let deepest = -1;
    let matches: ExternalWorkspaceScope[] = [];
    for (const scope of catalog) {
      const base = canonical.get(scope.path);
      if (!base) continue;
      const tail = relative(base, path);
      if (isAbsolute(tail) || tail === '..' || tail.startsWith('..' + sep)) continue;
      if (base.length < deepest) continue;
      if (base.length > deepest) matches = [];
      deepest = base.length;
      matches.push(scope);
    }
    return matches;
  });
  const direct = [...new Map(matches.flat().map((scope) => [scope.id, scope])).values()];
  const projects = new Set(
    direct.filter((scope) => scope.kind === 'project').map((scope) => scope.projectId)
  );
  const linked = catalog.filter(
    (scope) =>
      scope.kind === 'main' &&
      scope.projectIds.some((id) => projects.has(id)) &&
      !direct.some((item) => item.id === scope.id)
  );
  const candidates = [...direct, ...linked];
  const scope = selectedId
    ? candidates.find((item) => item.id === selectedId)
    : direct.length === 1 && matches.every((items) => items.length === 1)
      ? direct[0]
      : undefined;
  return { scope: scope ?? null, candidates };
}
