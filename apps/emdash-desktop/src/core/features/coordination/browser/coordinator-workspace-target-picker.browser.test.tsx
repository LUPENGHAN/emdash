import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectWorkspaceOption } from '@core/features/tasks/api/browser/create-task-modal/project-workspace-options';
import { CoordinatorWorkspaceTargetPicker } from './coordinator-workspace-target-picker';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('CoordinatorWorkspaceTargetPicker', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  });

  it('deduplicates repository-root tasks into the baseline label and selects a worktree', async () => {
    const onSelect = vi.fn();
    const options = [
      workspaceOption({
        key: 'project\0root',
        workspaceId: 'root',
        kind: 'repository',
        path: '/repo',
        branchName: 'master',
        taskName: 'main-manager',
      }),
      workspaceOption({
        key: 'project\0rename',
        workspaceId: 'rename',
        path: '/repo/worktrees/rename',
        branchName: 'emdash/rename-pending-recordings',
        taskName: 'rename-pending-recordings',
        linkedTaskCount: 1,
        linesAdded: 179,
        linesDeleted: 6,
      }),
    ];
    await act(async () => {
      root.render(
        <CoordinatorWorkspaceTargetPicker
          projectName="win-deal-app"
          state={{ options, isLoading: false }}
          targetWorkspaceId="root"
          saving={false}
          onSelect={onSelect}
        />
      );
    });

    const trigger = host.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
    expect(trigger?.textContent).toContain('仓库基线');
    expect(trigger?.textContent).not.toContain('main-manager');
    await act(async () => trigger?.click());

    const worktree = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
      option.textContent?.includes('rename-pending-recordings')
    );
    expect(worktree?.textContent).toContain('+179');
    expect(worktree?.textContent).toContain('−6');
    await act(async () => worktree?.click());
    expect(onSelect).toHaveBeenCalledWith('rename');
  });

  it('keeps a missing persisted target visible as unavailable', async () => {
    await act(async () => {
      root.render(
        <CoordinatorWorkspaceTargetPicker
          projectName="win-deal-app"
          state={{ options: [], isLoading: false }}
          targetWorkspaceId="removed-worktree"
          saving={false}
          onSelect={() => {}}
        />
      );
    });
    expect(host.textContent).toContain('目标不可用');
  });
});

function workspaceOption(overrides: Partial<ProjectWorkspaceOption>): ProjectWorkspaceOption {
  return {
    key: 'project\0workspace',
    workspaceId: 'workspace',
    kind: 'worktree',
    path: '/repo/worktrees/workspace',
    branchName: null,
    linesAdded: null,
    linesDeleted: null,
    taskName: null,
    isLive: false,
    linkedTaskCount: 0,
    ...overrides,
  };
}
