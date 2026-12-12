import {
  toBranchRef,
  type GitBranchRef,
  type RevisionTreeEntry,
} from '@emdash/core/runtimes/git/api';
import { FileTree, type ChildrenById, type FileTreeNode } from '@emdash/ui/react/components';
import { Button, Combobox, toast } from '@emdash/ui/react/primitives';
import { Folder, FolderGit2, GitBranch, Link2, RotateCcw } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FilesStore } from '@core/features/editor/api/browser/standalone-files-store';
import {
  FileTreeGitChangeIndicator,
  buildFileTreeGitDecorations,
  fileTreeGitStatusTone,
  mapFileTreeData,
} from '@core/features/editor/contributions/browser/editor-file-tree';
import { FileIcon } from '@core/features/editor/contributions/browser/file-icon';
import {
  asAvailableProject,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { getSourceControlClient } from '@core/features/source-control/api/browser/client';
import { getBranchLabel } from '@core/features/source-control/api/browser/components/branch-selector-utils';
import { GitCheckoutStore } from '@core/features/source-control/api/browser/standalone-git-checkout-store';
import {
  getGitCheckoutStore,
  getGitRepositoryStore,
} from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { ProjectBranchSelector } from '@core/features/source-control/contributions/browser/project-branch-selector';
import type { ProjectWorkspaceOption } from '@core/features/tasks/api/browser/create-task-modal/project-workspace-options';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { openFile } from '@core/features/workbench/api/browser/open-file';
import {
  useTaskComposition,
  useWorkspace,
} from '@core/features/workbench/api/browser/task-composition-context';
import { resolveWorkspacePath } from '@core/features/workspaces/api/browser/workspace-path';
import {
  hostFileRefFromNativePath,
  hostPathFromNative,
  portablePath,
  relativePathWithin,
} from '@core/primitives/desktop-runtime/api';
import { getCoordinationClient } from '../api/browser/client';
import { useCoordinators } from '../api/browser/use-coordinators';
import { isMainAgentHostProject } from '../api/main-agent-host';
import { getCoordinatorRepositoryBrowseStore } from './coordinator-repository-browse-store';
import {
  CoordinatorWorkspaceOptionsLoader,
  CoordinatorWorkspaceTargetPicker,
  workspaceTargetDisabledReason,
  workspaceTargetLabel,
  type CoordinatorWorkspaceOptionsState,
} from './coordinator-workspace-target-picker';

const MULTI_ROOT_PATH = '__emdash_multi_root__';
const CURRENT_ROOT_ID = 'coordination-root:current';
const CURRENT_ROOT_PATH = `${MULTI_ROOT_PATH}/current`;

type RepositorySnapshot = Readonly<{
  projectId: string;
  name: string;
  path: string;
  workspaceId?: string;
  targetLabel?: string;
  connectionId?: string;
  branch: GitBranchRef;
  branchLabel: string;
  oid: string;
  liveWorkingTree: boolean;
}>;

type RepositoryNodeMeta = Readonly<{
  snapshot: RepositorySnapshot;
  relativePath: string;
  kind: RevisionTreeEntry['kind'];
}>;

function branchKey(branch: GitBranchRef): string {
  return branch.type === 'remote'
    ? `remote:${branch.remote.name}/${branch.branch}`
    : `local:${branch.branch}`;
}

function repositoryRootId(projectId: string): string {
  return `coordination-root:repository:${projectId}`;
}

function repositoryRootPath(projectId: string): string {
  return `${MULTI_ROOT_PATH}/repository/${projectId}`;
}

function repositoryNodeId(projectId: string, oid: string, path: string): string {
  return `coordination-repository:${projectId}:${oid}:${path}`;
}

function repositoryNodePath(projectId: string, oid: string, path: string): string {
  return `${repositoryRootPath(projectId)}/${oid}/${path}`;
}

function cacheKey(projectId: string, oid: string, path: string): string {
  return `${projectId}\0${oid}\0${path}`;
}

function pathName(path: string): string {
  return path.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? path;
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '无法读取这个 Git 快照。';
}

export const CoordinatorFileTree = observer(function CoordinatorFileTree() {
  const { taskId } = useTaskViewContext();
  const taskView = useTaskComposition();
  const workspace = useWorkspace();
  const coordinators = useCoordinators();
  const record = coordinators.data?.find(
    (candidate) => candidate.taskId === taskId || candidate.legacyRuntime?.taskId === taskId
  );
  const browseStore = getCoordinatorRepositoryBrowseStore();
  const [workspaceOptions, setWorkspaceOptions] = useState<
    ReadonlyMap<string, CoordinatorWorkspaceOptionsState>
  >(() => new Map());
  const [savingTargets, setSavingTargets] = useState<ReadonlySet<string>>(() => new Set());
  const [workingTreeStores, setWorkingTreeStores] = useState<ReadonlyMap<string, FilesStore>>(
    () => new Map()
  );
  const [workingTreeCheckouts, setWorkingTreeCheckouts] = useState<
    ReadonlyMap<string, GitCheckoutStore>
  >(() => new Map());
  const [workingTreeExpandedPaths, setWorkingTreeExpandedPaths] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const [expandedRoots, setExpandedRoots] = useState<ReadonlySet<string>>(
    () => new Set([CURRENT_ROOT_PATH])
  );
  const [repositoryListings, setRepositoryListings] = useState<
    ReadonlyMap<string, readonly RevisionTreeEntry[]>
  >(() => new Map());
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [directoryErrors, setDirectoryErrors] = useState<ReadonlyMap<string, string>>(
    () => new Map()
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const handleWorkspaceOptions = useCallback(
    (projectId: string, state: CoordinatorWorkspaceOptionsState) => {
      setWorkspaceOptions((current) => {
        if (current.get(projectId) === state) return current;
        const next = new Map(current);
        next.set(projectId, state);
        return next;
      });
    },
    []
  );

  const selectedWorkspaceByProject = new Map<string, ProjectWorkspaceOption>();
  for (const target of record?.repositoryViewTargets ?? []) {
    const option = workspaceOptions
      .get(target.projectId)
      ?.options.find((candidate) => candidate.workspaceId === target.workspaceId);
    if (option && !workspaceTargetDisabledReason(option)) {
      selectedWorkspaceByProject.set(target.projectId, option);
    }
  }

  const headTargetsJson = JSON.stringify(
    [...selectedWorkspaceByProject].map(([projectId, option]) => ({
      projectId,
      workspaceId: option.workspaceId,
      path: option.path,
    }))
  );

  useEffect(() => {
    const targets = JSON.parse(headTargetsJson) as Array<{
      projectId: string;
      workspaceId: string;
      path: string;
    }>;
    const stores = new Map<string, FilesStore>();
    const checkouts = new Map<string, GitCheckoutStore>();
    for (const { projectId, workspaceId, path } of targets) {
      const context = asAvailableProject(getProjectStore(projectId));
      if (!context) continue;
      const project = context.project;
      const store = new FilesStore(
        projectId,
        workspaceId,
        path,
        project.type === 'ssh' ? project.connectionId : undefined,
        context.host
      );
      stores.set(projectId, store);
      void store.start();
      const checkout = new GitCheckoutStore(
        projectId,
        workspaceId,
        path,
        project.type === 'ssh' ? project.connectionId : undefined
      );
      checkouts.set(projectId, checkout);
      checkout.start();
    }
    setWorkingTreeStores(stores);
    setWorkingTreeCheckouts(checkouts);
    return () => {
      for (const store of stores.values()) store.dispose();
      for (const checkout of checkouts.values()) checkout.dispose();
    };
  }, [headTargetsJson]);

  useEffect(() => {
    for (const [projectId, store] of workingTreeStores) {
      store.setExpandedPaths(workingTreeExpandedPaths.get(projectId) ?? []);
    }
  }, [workingTreeExpandedPaths, workingTreeStores]);

  const repositories = (record?.projectIds ?? []).flatMap((projectId): RepositorySnapshot[] => {
    if (isMainAgentHostProject(projectId)) return [];
    const project = asAvailableProject(getProjectStore(projectId))?.project;
    const repository = getGitRepositoryStore(projectId);
    if (!project || !repository) return [];
    const selectedWorkspace = selectedWorkspaceByProject.get(projectId);
    const checkout =
      (selectedWorkspace?.workspaceId
        ? getGitCheckoutStore(selectedWorkspace.workspaceId)
        : undefined) ?? workingTreeCheckouts.get(projectId);
    const checkoutBranchName = checkout?.branchName;
    const checkedOutBranch = checkoutBranchName
      ? repository.branchRefs.find(
          (candidate) => candidate.type === 'local' && candidate.branch === checkoutBranchName
        )
      : undefined;
    const requested =
      (record ? browseStore.get(record.id, projectId) : undefined) ??
      checkedOutBranch ??
      repository.defaultBranchRef ??
      repository.branchRefs[0];
    if (!requested) return [];
    const requestedKey = branchKey(requested);
    const branch = repository.branches.find(
      (candidate) => branchKey(toBranchRef(candidate)) === requestedKey
    );
    if (!branch) return [];
    return [
      {
        projectId,
        name: project.name,
        path: selectedWorkspace?.path ?? project.path,
        ...(selectedWorkspace?.workspaceId ? { workspaceId: selectedWorkspace.workspaceId } : {}),
        ...(selectedWorkspace ? { targetLabel: workspaceTargetLabel(selectedWorkspace) } : {}),
        ...(project.type === 'ssh' ? { connectionId: project.connectionId } : {}),
        branch: requested,
        branchLabel: getBranchLabel(requested, { remote: 'full' }),
        oid: branch.oid,
        liveWorkingTree:
          !!selectedWorkspace &&
          requested.type === 'local' &&
          checkoutBranchName === requested.branch,
      },
    ];
  });

  const gitDecorationsByProject = new Map(
    repositories.map((snapshot) => [
      snapshot.projectId,
      buildFileTreeGitDecorations(
        snapshot.liveWorkingTree
          ? (workingTreeCheckouts.get(snapshot.projectId)?.fileChanges ?? [])
          : []
      ),
    ])
  );

  const loadDirectory = useCallback(async (snapshot: RepositorySnapshot, path: string) => {
    const key = cacheKey(snapshot.projectId, snapshot.oid, path);
    setLoadingDirectories((current) => new Set(current).add(key));
    setDirectoryErrors((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    try {
      const client = await getSourceControlClient();
      const result = await client.repository.listRevisionTree({
        projectId: snapshot.projectId,
        oid: snapshot.oid,
        path: portablePath(path),
      });
      if (!result.success) throw result.error;
      setRepositoryListings((current) => {
        const next = new Map(current);
        next.set(key, result.data.entries);
        return next;
      });
    } catch (error) {
      setDirectoryErrors((current) => new Map(current).set(key, errorMessage(error)));
    } finally {
      setLoadingDirectories((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const currentTree = useMemo(
    () =>
      mapFileTreeData(
        taskView.editorView.files?.rootNodes ?? [],
        taskView.editorView.files?.childrenById ?? new Map()
      ),
    [taskView.editorView.files?.childrenById, taskView.editorView.files?.rootNodes]
  );

  const { rootNodes, childrenById, repositoryMetaByPath } = useMemo(() => {
    const currentRoot: FileTreeNode = {
      id: CURRENT_ROOT_ID,
      path: CURRENT_ROOT_PATH,
      name: `当前 · ${pathName(workspace.path)}`,
      parentId: null,
      parentPath: MULTI_ROOT_PATH,
      depth: 0,
      type: 'directory',
    };
    const roots: FileTreeNode[] = [currentRoot];
    const children: Map<string | null, readonly FileTreeNode[]> = new Map();
    const currentNode = (node: FileTreeNode, root: boolean): FileTreeNode => ({
      ...node,
      id: `current:${node.id}`,
      parentId: root
        ? CURRENT_ROOT_ID
        : node.parentId
          ? `current:${node.parentId}`
          : CURRENT_ROOT_ID,
      parentPath: root ? CURRENT_ROOT_PATH : node.parentPath,
      depth: node.depth + 1,
    });
    children.set(
      CURRENT_ROOT_ID,
      currentTree.rootNodes.map((node) => currentNode(node, true))
    );
    for (const [parentId, nodes] of currentTree.childrenById) {
      if (parentId === null) continue;
      children.set(
        `current:${parentId}`,
        nodes.map((node) => currentNode(node, false))
      );
    }

    const meta = new Map<string, RepositoryNodeMeta>();
    for (const snapshot of repositories) {
      const rootId = repositoryRootId(snapshot.projectId);
      const rootPath = repositoryRootPath(snapshot.projectId);
      roots.push({
        id: rootId,
        path: rootPath,
        name: snapshot.name,
        parentId: null,
        parentPath: MULTI_ROOT_PATH,
        depth: 0,
        type: 'directory',
      });
      if (snapshot.liveWorkingTree) {
        const store = workingTreeStores.get(snapshot.projectId);
        const workingTree = mapFileTreeData(
          store?.rootNodes ?? [],
          store?.childrenById ?? new Map()
        );
        const appendNodes = (
          sourceNodes: readonly FileTreeNode[],
          parentId: string,
          parentPath: string,
          depth: number
        ) => {
          const mapped = sourceNodes.map((node): FileTreeNode => {
            const relativePath = relativePathWithin(
              hostPathFromNative(snapshot.path),
              hostPathFromNative(node.path)
            );
            const nodePath = repositoryNodePath(snapshot.projectId, 'working', relativePath);
            meta.set(nodePath, {
              snapshot,
              relativePath,
              kind: node.type === 'directory' ? 'tree' : 'blob',
            });
            return {
              ...node,
              id: repositoryNodeId(snapshot.projectId, 'working', relativePath),
              path: nodePath,
              parentId,
              parentPath,
              depth,
            };
          });
          children.set(parentId, mapped);
          for (const [index, sourceNode] of sourceNodes.entries()) {
            const target = mapped[index]!;
            const descendants = workingTree.childrenById.get(sourceNode.id) ?? [];
            if (descendants.length > 0) {
              appendNodes(descendants, target.id, target.path, depth + 1);
            }
          }
        };
        appendNodes(workingTree.rootNodes, rootId, rootPath, 1);
        continue;
      }
      const listingEntries = [...repositoryListings.entries()].filter(([key]) =>
        key.startsWith(`${snapshot.projectId}\0${snapshot.oid}\0`)
      );
      for (const [key, entries] of listingEntries) {
        const relativeParent = key.split('\0')[2] ?? '';
        const parentId = relativeParent
          ? repositoryNodeId(snapshot.projectId, snapshot.oid, relativeParent)
          : rootId;
        const parentPath = relativeParent
          ? repositoryNodePath(snapshot.projectId, snapshot.oid, relativeParent)
          : rootPath;
        const depth = relativeParent ? relativeParent.split('/').length + 1 : 1;
        const nodes = entries.map((entry): FileTreeNode => {
          const nodePath = repositoryNodePath(snapshot.projectId, snapshot.oid, entry.path);
          meta.set(nodePath, { snapshot, relativePath: entry.path, kind: entry.kind });
          return {
            id: repositoryNodeId(snapshot.projectId, snapshot.oid, entry.path),
            path: nodePath,
            name: entry.name,
            parentId,
            parentPath,
            depth,
            type: entry.kind === 'tree' ? 'directory' : 'file',
          };
        });
        children.set(parentId, nodes);
      }
    }
    children.set(null, roots);
    return { rootNodes: roots, childrenById: children as ChildrenById, repositoryMetaByPath: meta };
  }, [
    currentTree.childrenById,
    currentTree.rootNodes,
    repositories,
    repositoryListings,
    workingTreeStores,
    workspace.path,
  ]);

  const expandedPaths = useMemo(
    () => new Set([...taskView.editorView.expandedPaths, ...expandedRoots]),
    [expandedRoots, taskView.editorView.expandedPaths]
  );

  const snapshotByRootPath = new Map(
    repositories.map((snapshot) => [repositoryRootPath(snapshot.projectId), snapshot])
  );

  const selectWorkspaceTarget = async (projectId: string, workspaceId: string) => {
    if (!record) return;
    setSavingTargets((current) => new Set(current).add(projectId));
    try {
      const repositoryViewTargets = [
        ...(record.repositoryViewTargets ?? []).filter((target) => target.projectId !== projectId),
        { projectId, workspaceId },
      ];
      await (await getCoordinationClient()).update({ id: record.id, repositoryViewTargets });
      browseStore.clear(record.id, projectId);
      toast.success('查看目标已更新');
    } catch (error) {
      toast.error('无法更新查看目标', { description: String(error) });
    } finally {
      setSavingTargets((current) => {
        const next = new Set(current);
        next.delete(projectId);
        return next;
      });
    }
  };

  return (
    <>
      {(record?.projectIds ?? [])
        .filter((projectId) => !isMainAgentHostProject(projectId))
        .map((projectId) => (
          <CoordinatorWorkspaceOptionsLoader
            key={projectId}
            projectId={projectId}
            onChange={handleWorkspaceOptions}
          />
        ))}
      <div
        className="surface-paper flex h-full min-h-0 flex-col bg-(--em-surface)"
        data-testid="coordinator-file-tree"
      >
        <div className="border-b border-border px-3 py-2">
          <div className="text-xs font-medium text-foreground">文件</div>
          <div className="text-xs text-foreground-muted">当前工作区与关联仓库</div>
        </div>
        <div className="min-h-0 flex-1">
          <FileTree
            rootPath={MULTI_ROOT_PATH}
            rootNodes={rootNodes}
            childrenById={childrenById}
            expandedPaths={expandedPaths}
            selectedPath={selectedPath}
            compactChains={false}
            renderHeader={() => null}
            onSelectionChange={(_paths, anchor) => setSelectedPath(anchor)}
            onToggleExpand={(node, expanded) => {
              const snapshot = snapshotByRootPath.get(node.path);
              const meta = repositoryMetaByPath.get(node.path);
              if (node.path === CURRENT_ROOT_PATH || snapshot || meta) {
                setExpandedRoots((current) => {
                  const next = new Set(current);
                  if (expanded) next.add(node.path);
                  else next.delete(node.path);
                  return next;
                });
                if (expanded && snapshot) {
                  const key = cacheKey(snapshot.projectId, snapshot.oid, '');
                  if (!repositoryListings.has(key) && !loadingDirectories.has(key)) {
                    void loadDirectory(snapshot, '');
                  }
                }
                if (expanded && meta?.kind === 'tree') {
                  if (meta.snapshot.liveWorkingTree) {
                    const nativePath = resolveWorkspacePath(meta.snapshot.path, meta.relativePath);
                    setWorkingTreeExpandedPaths((current) => {
                      const next = new Map(current);
                      const paths = new Set(next.get(meta.snapshot.projectId) ?? []);
                      if (expanded) paths.add(nativePath);
                      else paths.delete(nativePath);
                      next.set(meta.snapshot.projectId, paths);
                      return next;
                    });
                    return;
                  }
                  const key = cacheKey(
                    meta.snapshot.projectId,
                    meta.snapshot.oid,
                    meta.relativePath
                  );
                  if (!repositoryListings.has(key) && !loadingDirectories.has(key)) {
                    void loadDirectory(meta.snapshot, meta.relativePath);
                  }
                }
                return;
              }
              if (expanded) taskView.editorView.expandPath(node.path);
              else taskView.editorView.collapsePath(node.path);
            }}
            onRequestExpand={(path) => {
              const meta = repositoryMetaByPath.get(path);
              if (meta?.kind === 'tree' && !meta.snapshot.liveWorkingTree) {
                void loadDirectory(meta.snapshot, meta.relativePath);
              } else if (!path.startsWith(MULTI_ROOT_PATH)) taskView.editorView.expandPath(path);
            }}
            onOpenFile={(node, options) => {
              const meta = repositoryMetaByPath.get(node.path);
              if (!meta) {
                openFile(hostFileRefFromNativePath(node.path, workspace.sshConnectionId), {
                  context: { projectId: taskView.projectId, taskId: taskView.taskId },
                  preview: options.preview,
                });
                return;
              }
              const nativePath = resolveWorkspacePath(meta.snapshot.path, meta.relativePath);
              if (meta.snapshot.liveWorkingTree) {
                openFile(hostFileRefFromNativePath(nativePath, meta.snapshot.connectionId), {
                  context: { projectId: taskView.projectId, taskId: taskView.taskId },
                  preview: options.preview,
                  externalLabel: `${meta.snapshot.name} · ${meta.snapshot.targetLabel ?? meta.snapshot.branchLabel} · ${meta.snapshot.branchLabel} · 工作区 / ${meta.relativePath}`,
                });
                return;
              }
              openFile(hostFileRefFromNativePath(nativePath, meta.snapshot.connectionId), {
                context: { projectId: taskView.projectId, taskId: taskView.taskId },
                preview: options.preview,
                snapshot: {
                  ref: { kind: 'commit', sha: meta.snapshot.oid },
                  label: `${meta.snapshot.name} · ${meta.snapshot.branchLabel} / ${meta.relativePath}`,
                },
              });
            }}
            renderIcon={(node) => {
              if (node.id === CURRENT_ROOT_ID) return <Folder className="size-3.5" />;
              if (node.id.startsWith('coordination-root:repository:')) {
                return <FolderGit2 className="size-3.5" />;
              }
              const meta = repositoryMetaByPath.get(node.path);
              if (meta?.kind === 'submodule') return <Link2 className="size-3.5" />;
              if (node.type === 'file') return <FileIcon filename={node.name} size={12} />;
              return null;
            }}
            renderDecoration={(node) => {
              const snapshot = snapshotByRootPath.get(node.path);
              if (snapshot)
                return (
                  <span
                    className="ml-auto flex min-w-0 items-center gap-0.5"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <CoordinatorWorkspaceTargetPicker
                      projectName={snapshot.name}
                      state={workspaceOptions.get(snapshot.projectId)}
                      targetWorkspaceId={
                        (record?.repositoryViewTargets ?? []).find(
                          (target) => target.projectId === snapshot.projectId
                        )?.workspaceId
                      }
                      saving={savingTargets.has(snapshot.projectId)}
                      onSelect={(workspaceId) => {
                        void selectWorkspaceTarget(snapshot.projectId, workspaceId);
                      }}
                    />
                    <ProjectBranchSelector
                      projectId={snapshot.projectId}
                      value={snapshot.branch}
                      branchLabelRemote="full"
                      onValueChange={(branch) => {
                        const checkoutBranch = workingTreeCheckouts.get(
                          snapshot.projectId
                        )?.branchName;
                        if (record && branch.type === 'local' && branch.branch === checkoutBranch) {
                          browseStore.clear(record.id, snapshot.projectId);
                        } else if (record) {
                          browseStore.set(record.id, snapshot.projectId, branch);
                        }
                        const repository = getGitRepositoryStore(snapshot.projectId);
                        const next = repository?.branches.find(
                          (candidate) => branchKey(toBranchRef(candidate)) === branchKey(branch)
                        );
                        if (next) {
                          setExpandedRoots((current) => new Set(current).add(node.path));
                          void loadDirectory(
                            {
                              ...snapshot,
                              branch,
                              branchLabel: getBranchLabel(branch, { remote: 'full' }),
                              oid: next.oid,
                            },
                            ''
                          );
                        }
                      }}
                      trigger={
                        <Combobox.Trigger
                          aria-label={`浏览 ${snapshot.name} 的其他分支`}
                          className="focus-visible:ring-ring flex max-w-28 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-foreground-muted hover:bg-background-2 hover:text-foreground focus-visible:ring-2 focus-visible:outline-none"
                        >
                          <GitBranch className="size-3 shrink-0" />
                          <span className="truncate">
                            {snapshot.branchLabel}
                            {snapshot.liveWorkingTree
                              ? ' · 工作区'
                              : snapshot.workspaceId
                                ? ' · 快照'
                                : ' · 只读'}
                          </span>
                        </Combobox.Trigger>
                      }
                    />
                    {record &&
                    browseStore.get(record.id, snapshot.projectId) &&
                    snapshot.workspaceId &&
                    !snapshot.liveWorkingTree ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        icon
                        aria-label={`返回 ${snapshot.name} 的工作区`}
                        onClick={() => browseStore.clear(record.id, snapshot.projectId)}
                      >
                        <RotateCcw className="size-3" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </span>
                );
              const meta = repositoryMetaByPath.get(node.path);
              if (!meta?.snapshot.liveWorkingTree || meta.kind !== 'tree') return null;
              const status = gitDecorationsByProject
                .get(meta.snapshot.projectId)
                ?.directoryStatusByPath.get(meta.relativePath);
              return status ? <FileTreeGitChangeIndicator status={status} /> : null;
            }}
            getRowState={(node) => {
              const snapshot = snapshotByRootPath.get(node.path);
              const meta = repositoryMetaByPath.get(node.path);
              if (!snapshot && !meta) return undefined;
              const path = meta?.relativePath ?? '';
              const owner = meta?.snapshot ?? snapshot!;
              const key = cacheKey(owner.projectId, owner.oid, path);
              const loadError = directoryErrors.get(key);
              const status = owner.liveWorkingTree
                ? meta?.kind === 'tree'
                  ? gitDecorationsByProject.get(owner.projectId)?.directoryStatusByPath.get(path)
                  : gitDecorationsByProject.get(owner.projectId)?.fileStatusByPath.get(path)
                : undefined;
              return loadError || status
                ? {
                    loadError,
                    tone: loadError ? 'error' : status ? fileTreeGitStatusTone(status) : undefined,
                    muted: status === 'deleted',
                    strikethrough: status === 'deleted',
                  }
                : undefined;
            }}
            isLoading={coordinators.isLoading}
            error={record ? undefined : '没有找到当前主任务的关联仓库信息。'}
          />
        </div>
      </div>
    </>
  );
});
