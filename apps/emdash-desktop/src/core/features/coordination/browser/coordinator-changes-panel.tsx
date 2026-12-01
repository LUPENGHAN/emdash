import type { GitChange } from '@emdash/core/runtimes/git/api';
import { Badge, Spinner } from '@emdash/ui/react/primitives';
import { ChevronDown, GitBranch, GitCommitHorizontal } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';
import {
  asAvailableProject,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { GitCheckoutStore } from '@core/features/source-control/api/browser/standalone-git-checkout-store';
import { getGitCheckoutStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { ChangesListItem } from '@core/features/source-control/contributions/browser/review-components';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useTaskComposition } from '@core/features/workbench/api/browser/task-composition-context';
import { commitRef } from '@core/primitives/git/api';
import { cn } from '@core/primitives/styling/browser/cn';
import { useCoordinators } from '../api/browser/use-coordinators';
import { isMainAgentHostProject } from '../api/main-agent-host';

type RepositoryTarget = Readonly<{
  projectId: string;
  workspaceId: string;
  name: string;
  path: string;
  connectionId?: string;
}>;

type ChangeGroup = 'disk' | 'staged';

function activeChangeKey(projectId: string, group: ChangeGroup, path: string): string {
  return `${projectId}\0${group}\0${path}`;
}

export const CoordinatorChangesPanel = observer(function CoordinatorChangesPanel() {
  const { taskId } = useTaskViewContext();
  const taskView = useTaskComposition();
  const coordinators = useCoordinators();
  const record = coordinators.data?.find(
    (candidate) => candidate.taskId === taskId || candidate.legacyRuntime?.taskId === taskId
  );
  const targetsJson = JSON.stringify(
    (record?.projectIds ?? []).flatMap((projectId): RepositoryTarget[] => {
      if (isMainAgentHostProject(projectId)) return [];
      const project = asAvailableProject(getProjectStore(projectId))?.project;
      if (!project?.repositoryWorkspaceId) return [];
      return [
        {
          projectId,
          workspaceId: project.repositoryWorkspaceId,
          name: project.name,
          path: project.path,
          ...(project.type === 'ssh' ? { connectionId: project.connectionId } : {}),
        },
      ];
    })
  );
  const targets = useMemo(() => JSON.parse(targetsJson) as RepositoryTarget[], [targetsJson]);
  const [checkouts, setCheckouts] = useState<ReadonlyMap<string, GitCheckoutStore>>(
    () => new Map()
  );
  const [collapsedRepositories, setCollapsedRepositories] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [activeKey, setActiveKey] = useState<string | null>(null);

  useEffect(() => {
    const next = new Map<string, GitCheckoutStore>();
    const owned: GitCheckoutStore[] = [];
    for (const target of targets) {
      const existing = getGitCheckoutStore(target.workspaceId);
      if (existing) {
        next.set(target.projectId, existing);
        continue;
      }
      const checkout = new GitCheckoutStore(
        target.projectId,
        target.workspaceId,
        target.path,
        target.connectionId
      );
      checkout.start();
      next.set(target.projectId, checkout);
      owned.push(checkout);
    }
    setCheckouts(next);
    return () => {
      for (const checkout of owned) checkout.dispose();
    };
  }, [targets]);

  const openChange = (
    target: RepositoryTarget,
    change: GitChange,
    group: ChangeGroup,
    preview: boolean
  ) => {
    setActiveKey(activeChangeKey(target.projectId, group, change.path));
    taskView.activePane.open(
      'diff',
      {
        activeFile: {
          path: change.path,
          type: group === 'disk' ? 'disk' : 'git',
          group,
          originalRef: commitRef('HEAD'),
        },
        status: change.status,
        workspaceContext: {
          projectId: target.projectId,
          workspaceId: target.workspaceId,
          workspacePath: target.path,
          ...(target.connectionId ? { sshConnectionId: target.connectionId } : {}),
          label: target.name,
        },
      },
      { preview }
    );
  };

  const totalChanges = targets.reduce(
    (count, target) => count + (checkouts.get(target.projectId)?.fileChanges.length ?? 0),
    0
  );

  return (
    <section
      className="surface-paper flex h-full min-h-0 flex-col bg-(--em-surface)"
      aria-labelledby="coordinator-changes-heading"
      data-testid="coordinator-changes-panel"
    >
      <div className="shrink-0 border-b border-border px-3 py-2">
        <h2 id="coordinator-changes-heading" className="text-xs font-medium text-foreground">
          更改
        </h2>
        <div className="text-xs text-foreground-muted">
          {targets.length === 0
            ? '当前没有可用的关联仓库'
            : `${targets.length} 个仓库 · ${totalChanges} 个变更`}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-1.5">
        {coordinators.isLoading && targets.length === 0 ? (
          <div className="flex h-24 items-center justify-center" aria-label="正在加载仓库变更">
            <Spinner size="sm" />
          </div>
        ) : null}
        {targets.map((target) => {
          const checkout = checkouts.get(target.projectId);
          return (
            <RepositoryChangesSection
              key={target.projectId}
              target={target}
              checkout={checkout}
              collapsed={collapsedRepositories.has(target.projectId)}
              activeKey={activeKey}
              onToggle={() => {
                setCollapsedRepositories((current) => {
                  const next = new Set(current);
                  if (next.has(target.projectId)) next.delete(target.projectId);
                  else next.add(target.projectId);
                  return next;
                });
              }}
              onOpen={openChange}
            />
          );
        })}
      </div>
    </section>
  );
});

const RepositoryChangesSection = observer(function RepositoryChangesSection({
  target,
  checkout,
  collapsed,
  activeKey,
  onToggle,
  onOpen,
}: {
  target: RepositoryTarget;
  checkout: GitCheckoutStore | undefined;
  collapsed: boolean;
  activeKey: string | null;
  onToggle: () => void;
  onOpen: (
    target: RepositoryTarget,
    change: GitChange,
    group: ChangeGroup,
    preview: boolean
  ) => void;
}) {
  const unstaged = checkout?.unstagedFileChanges ?? [];
  const staged = checkout?.stagedFileChanges ?? [];
  const total = checkout?.fileChanges.length ?? 0;
  const bodyId = `coordinator-changes-${target.projectId}`;

  return (
    <div className="mb-1 overflow-hidden rounded-md border border-border last:mb-0">
      <button
        type="button"
        className="focus-visible:outline-ring flex min-h-9 w-full items-center gap-2 bg-background-secondary px-2.5 py-1.5 text-left hover:bg-background-1 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 text-foreground-muted transition-transform',
            collapsed && '-rotate-90'
          )}
        />
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{target.name}</span>
        {checkout?.headDisplay ? (
          <span className="flex max-w-28 min-w-0 items-center gap-1 text-[11px] text-foreground-muted">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate">{checkout.headDisplay}</span>
          </span>
        ) : null}
        <Badge>{total}</Badge>
      </button>

      {!collapsed ? (
        <div id={bodyId}>
          {!checkout || checkout.isLoading ? (
            <div
              className="flex h-16 items-center justify-center"
              aria-label={`正在加载 ${target.name} 的变更`}
            >
              <Spinner size="sm" />
            </div>
          ) : checkout.error ? (
            <p className="px-3 py-3 text-xs text-foreground-destructive" role="status">
              {checkout.error}
            </p>
          ) : total === 0 ? (
            <p className="px-3 py-3 text-xs text-foreground-passive">没有未提交变更</p>
          ) : (
            <>
              <ChangeListGroup
                label="已更改"
                target={target}
                group="disk"
                changes={unstaged}
                activeKey={activeKey}
                onOpen={onOpen}
              />
              <ChangeListGroup
                label="已暂存"
                target={target}
                group="staged"
                changes={staged}
                activeKey={activeKey}
                onOpen={onOpen}
              />
            </>
          )}
        </div>
      ) : null}
    </div>
  );
});

function ChangeListGroup({
  label,
  target,
  group,
  changes,
  activeKey,
  onOpen,
}: {
  label: string;
  target: RepositoryTarget;
  group: ChangeGroup;
  changes: GitChange[];
  activeKey: string | null;
  onOpen: (
    target: RepositoryTarget,
    change: GitChange,
    group: ChangeGroup,
    preview: boolean
  ) => void;
}) {
  if (changes.length === 0) return null;
  return (
    <div
      className="border-t border-border py-1 first:border-t-0"
      role="group"
      aria-label={`${target.name} ${label}`}
    >
      <div className="flex h-7 items-center gap-1.5 px-2.5 text-[11px] font-medium text-foreground-muted">
        <GitCommitHorizontal className="size-3" />
        <span>{label}</span>
        <Badge>{changes.length}</Badge>
      </div>
      {changes.map((change) => (
        <ChangesListItem
          key={change.path}
          change={change}
          isActive={activeKey === activeChangeKey(target.projectId, group, change.path)}
          className="rounded-none px-2.5"
          aria-label={`${target.name} ${label} ${change.path}`}
          onClick={() => onOpen(target, change, group, true)}
          onDoubleClick={() => onOpen(target, change, group, false)}
        />
      ))}
    </div>
  );
}
