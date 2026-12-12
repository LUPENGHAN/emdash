import { EmptyState } from '@emdash/ui/react/components';
import { Combobox, Spinner } from '@emdash/ui/react/primitives';
import { FolderGit2, GitBranch, Search, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ProjectWorkspaceOption } from '@core/features/tasks/api/browser/create-task-modal/project-workspace-options';
import { useProjectWorkspaceOptions } from '@core/features/tasks/api/browser/create-task-modal/use-project-workspace-options';
import { cn } from '@core/primitives/styling/browser/cn';

export type CoordinatorWorkspaceOptionsState = Readonly<{
  options: ProjectWorkspaceOption[];
  isLoading: boolean;
  error?: string;
}>;

export function workspaceTargetLabel(option: ProjectWorkspaceOption): string {
  if (option.kind === 'repository') return '仓库基线';
  if (option.taskName) return option.taskName;
  return option.path.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? option.path;
}

export function workspaceTargetDisabledReason(option: ProjectWorkspaceOption): string | undefined {
  if (option.disabledReason) return option.disabledReason;
  if (option.kind === 'worktree' && option.linkedTaskCount === 0) {
    return '这个工作区没有关联任务';
  }
  return undefined;
}

export function CoordinatorWorkspaceOptionsLoader({
  projectId,
  onChange,
}: {
  projectId: string;
  onChange: (projectId: string, state: CoordinatorWorkspaceOptionsState) => void;
}) {
  const query = useProjectWorkspaceOptions(projectId);
  const error = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : String(query.error)
    : undefined;

  useEffect(() => {
    onChange(projectId, {
      options: query.data,
      isLoading: query.isLoading,
      ...(error ? { error } : {}),
    });
  }, [error, onChange, projectId, query.data, query.isLoading]);
  return null;
}

function WorkspaceOptionContent({ option }: { option: ProjectWorkspaceOption }) {
  const label = workspaceTargetLabel(option);
  const hasChanges = option.linesAdded !== null || option.linesDeleted !== null;
  const disabledReason = workspaceTargetDisabledReason(option);
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-1.5">
        {option.kind === 'repository' ? (
          <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate text-xs font-medium">{label}</span>
        {hasChanges ? (
          <span className="shrink-0 text-[11px]">
            {option.linesAdded !== null ? (
              <span className="text-foreground-diff-added">+{option.linesAdded}</span>
            ) : null}
            {option.linesDeleted !== null ? (
              <span className="ml-1 text-foreground-diff-deleted">−{option.linesDeleted}</span>
            ) : null}
          </span>
        ) : null}
      </span>
      <span className="truncate text-[11px] text-foreground-muted">
        {option.branchName ?? '未识别分支'}
        {option.taskArchivedAt ? ' · 已归档' : ''}
        {disabledReason ? ` · ${disabledReason}` : ''}
      </span>
    </span>
  );
}

export function CoordinatorWorkspaceTargetPicker({
  projectName,
  state,
  targetWorkspaceId,
  saving,
  onSelect,
}: {
  projectName: string;
  state: CoordinatorWorkspaceOptionsState | undefined;
  targetWorkspaceId: string | undefined;
  saving: boolean;
  onSelect: (workspaceId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const options = useMemo(
    () =>
      [...(state?.options ?? [])].sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'worktree' ? -1 : 1;
        if (!!left.taskArchivedAt !== !!right.taskArchivedAt) return left.taskArchivedAt ? 1 : -1;
        return (right.lastActivityAt ?? '').localeCompare(left.lastActivityAt ?? '');
      }),
    [state?.options]
  );
  const selectedCandidate =
    options.find((option) => option.workspaceId === targetWorkspaceId) ?? null;
  const selected =
    selectedCandidate && !workspaceTargetDisabledReason(selectedCandidate)
      ? selectedCandidate
      : null;
  const filtered = query
    ? options.filter((option) => {
        const value = `${workspaceTargetLabel(option)} ${option.branchName ?? ''} ${option.path}`;
        return value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
      })
    : options;
  const unavailable = !!targetWorkspaceId && !selected && !state?.isLoading;

  return (
    <Combobox.Root
      value={selected}
      onValueChange={(option: ProjectWorkspaceOption | null) => {
        if (option?.workspaceId && !workspaceTargetDisabledReason(option)) {
          onSelect(option.workspaceId);
        }
      }}
      onOpenChange={(open) => {
        if (!open) setQuery('');
      }}
      isItemEqualToValue={(left, right) => left?.key === right?.key}
    >
      <Combobox.Trigger
        aria-label={`选择 ${projectName} 的查看目标`}
        disabled={saving}
        className={cn(
          'focus-visible:ring-ring flex max-w-44 min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-background-2 focus-visible:ring-2 focus-visible:outline-none',
          unavailable ? 'text-foreground-destructive' : 'text-foreground-muted'
        )}
      >
        {saving || state?.isLoading ? (
          <Spinner size="sm" />
        ) : unavailable ? (
          <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
        ) : selected?.kind === 'repository' ? (
          <FolderGit2 className="size-3 shrink-0" aria-hidden="true" />
        ) : selected ? (
          <GitBranch className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <Search className="size-3 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">
          查看 ·{' '}
          {unavailable ? '目标不可用' : selected ? workspaceTargetLabel(selected) : '选择目标'}
        </span>
      </Combobox.Trigger>
      <Combobox.Content width="content-at-least-trigger">
        <Combobox.Input
          value={query}
          onChange={(event) => setQuery((event.target as HTMLInputElement).value)}
          placeholder="搜索任务、分支或路径…"
          showTrigger={false}
        />
        <Combobox.List className="max-h-72 min-w-72 overflow-y-auto p-1!">
          {filtered.map((option) => (
            <Combobox.Item
              key={option.key}
              value={option}
              disabled={!!workspaceTargetDisabledReason(option)}
              className="items-start py-2 pr-3"
            >
              <WorkspaceOptionContent option={option} />
            </Combobox.Item>
          ))}
          {filtered.length === 0 ? (
            <EmptyState
              bare
              label={state?.error ?? '没有可用的任务工作区'}
              className="border-none bg-transparent"
            />
          ) : null}
        </Combobox.List>
      </Combobox.Content>
    </Combobox.Root>
  );
}
