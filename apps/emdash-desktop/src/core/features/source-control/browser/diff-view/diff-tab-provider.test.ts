import { describe, expect, it } from 'vitest';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { commitRef } from '@core/primitives/git/api';
import { diffTabProvider } from './diff-tab-provider';

describe('diff tab identity', () => {
  it('keeps new diff tabs checkout-relative', () => {
    const payload = diffTabProvider.onBeforeOpen!(
      {
        activeFile: {
          path: portablePath('src/index.ts'),
          type: 'disk',
          group: 'disk',
          originalRef: commitRef('HEAD'),
        },
      },
      { viewId: 'task-1' }
    );

    expect(payload).toMatchObject({ path: 'src/index.ts', diffGroup: 'disk' });
  });

  it('keeps snapshots with different paths or refs in distinct tabs', () => {
    const state = {
      path: portablePath('new.txt'),
      originalPath: portablePath('old.txt'),
      diffGroup: 'git' as const,
      originalRef: commitRef('a'.repeat(40)),
      modifiedRef: commitRef('b'.repeat(40)),
    };
    expect(diffTabProvider.resourceKey(state)).not.toBe(
      diffTabProvider.resourceKey({ ...state, originalPath: portablePath('other.txt') })
    );
    expect(diffTabProvider.resourceKey(state)).not.toBe(
      diffTabProvider.resourceKey({ ...state, modifiedRef: commitRef('c'.repeat(40)) })
    );
    const payload = diffTabProvider.onBeforeOpen!(
      {
        activeFile: {
          path: state.path,
          originalPath: state.originalPath,
          type: 'git',
          group: 'git',
          originalRef: state.originalRef,
          modifiedRef: state.modifiedRef,
        },
      },
      { viewId: 'task-1' }
    );
    expect(payload).toMatchObject({ path: 'new.txt', originalPath: 'old.txt' });
  });

  it('keeps the same relative path in different coordinator repositories distinct', () => {
    const activeFile = {
      path: portablePath('src/index.ts'),
      type: 'disk' as const,
      group: 'disk' as const,
      originalRef: commitRef('HEAD'),
    };
    const first = diffTabProvider.onBeforeOpen!(
      {
        activeFile,
        workspaceContext: {
          projectId: 'project-a',
          workspaceId: 'workspace-a',
          workspacePath: '/repos/a',
          label: 'repo-a',
        },
      },
      { viewId: 'task-1' }
    );
    const second = diffTabProvider.onBeforeOpen!(
      {
        activeFile,
        workspaceContext: {
          projectId: 'project-b',
          workspaceId: 'workspace-b',
          workspacePath: '/repos/b',
          label: 'repo-b',
        },
      },
      { viewId: 'task-1' }
    );

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(diffTabProvider.resourceKey(first!)).not.toBe(diffTabProvider.resourceKey(second!));
  });
});
