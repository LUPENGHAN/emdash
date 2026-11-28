import '@emdash/ui/style.css';
import '@renderer/index.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Coordinator } from '@core/features/coordination/api/types';
import { WorkspaceMainPanel } from '@core/features/coordination/browser/workspace-view';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  openWorkspaceTask: vi.fn(),
  loadTasks: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('@core/features/coordination/api/browser/client', () => ({
  getCoordinationClient: async () => ({
    open: mocks.open,
    openWorkspaceTask: mocks.openWorkspaceTask,
  }),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
  useViewParams: () => ({ workspaceId: 'cross:e2e' }),
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => ({ loadTasks: mocks.loadTasks }),
}));

vi.mock('@core/features/workbench/contributions/browser/BorderlessTitlebar', () => ({
  BorderlessTitlebar: () => null,
}));

function workspace(): Coordinator {
  return {
    version: '15',
    id: 'cross:e2e',
    kind: 'cross-project',
    name: '支付重构',
    projectId: 'management',
    projectIds: ['portal'],
    taskId: 'workspace:cross:e2e',
    conversationId: '00000000-0000-4000-8000-000000000001',
    primary: {},
    delegationDefaults: {},
    conversations: {},
    agentRuns: {},
    autoResumeResults: false,
    tasks: {},
    events: [],
    purpose: '统一协调并按需委派',
    lifecycle: { kind: 'ongoing', state: 'active' },
    workItems: {},
    checkpoints: [],
    optimizationRuns: {},
    optimizationSuggestions: {},
    livePromotions: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('workspace compatibility route', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.open.mockResolvedValue(workspace());
    mocks.openWorkspaceTask.mockResolvedValue({
      projectId: 'management',
      taskId: 'coordinator-task',
    });
    mocks.loadTasks.mockResolvedValue(undefined);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
  });

  it('redirects the old dedicated workspace page into the ordinary Task workbench', async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkspaceMainPanel />
        </QueryClientProvider>
      )
    );

    await vi.waitFor(() =>
      expect(mocks.openWorkspaceTask).toHaveBeenCalledWith({ id: 'cross:e2e' })
    );
    expect(mocks.loadTasks).toHaveBeenCalledOnce();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('正在打开统一协调区');
  });
});
