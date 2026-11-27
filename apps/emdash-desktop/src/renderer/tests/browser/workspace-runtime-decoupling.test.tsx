import '@emdash/ui/style.css';
import '@renderer/index.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { Coordinator } from '@core/features/coordination/api/types';
import { WorkspaceMainPanel } from '@core/features/coordination/browser/workspace-view';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  createWorkspaceConversation: vi.fn(),
  updateWorkspaceConversationDraft: vi.fn(),
  startConversationRun: vi.fn(),
  navigate: vi.fn(),
  subscribe: vi.fn(async () => () => {}),
}));

const state = vi.hoisted(() => ({ record: null as Coordinator | null }));

vi.mock('@core/features/coordination/api/browser/client', () => ({
  getCoordinationClient: async () => ({
    open: mocks.open,
    createWorkspaceConversation: mocks.createWorkspaceConversation,
    updateWorkspaceConversationDraft: mocks.updateWorkspaceConversationDraft,
    startConversationRun: mocks.startConversationRun,
    events: { subscribe: mocks.subscribe },
  }),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
  useViewParams: () => ({ workspaceId: 'cross:e2e' }),
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => ({ loadTasks: vi.fn(async () => {}) }),
  getTaskStore: () => undefined,
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => undefined,
  getProjectManagerStore: () => ({ projects: new Map() }),
  asAvailableProject: (project: unknown) => project,
}));

vi.mock('@core/features/workbench/contributions/browser/BorderlessTitlebar', () => ({
  BorderlessTitlebar: () => null,
}));

vi.mock('@core/features/coordination/browser/coordinator-task-panel', () => ({
  ProjectAccessSettings: () => null,
  ResultNotificationSettings: () => null,
  WorkspaceAgentFileCard: () => null,
  WorkspaceDetailsSettings: () => null,
  WorkspaceMigrationSettings: () => null,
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
    inboxConversationId: '00000000-0000-4000-8000-000000000001',
    conversations: {},
    agentRuns: {},
    autoResumeResults: false,
    tasks: {},
    events: [],
    purpose: '先讨论，再按需启动执行',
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

describe('workspace runtime decoupling E2E', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    state.record = workspace();
    mocks.open.mockImplementation(async () => structuredClone(state.record));
    mocks.subscribe.mockResolvedValue(() => {});
    mocks.updateWorkspaceConversationDraft.mockImplementation(async () => state.record);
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

  it('opens on conversations, keeps empty creation runtime-free, then starts exactly one Run', async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkspaceMainPanel />
        </QueryClientProvider>
      )
    );
    await vi.waitFor(() => expect(host.textContent).toContain('选择或新建一个对话'));
    expect(host.textContent).not.toContain('工作区概览');

    let conversationId = '';
    mocks.createWorkspaceConversation.mockImplementation(async (input: { requestId: string }) => {
      conversationId = input.requestId;
      const now = Date.now();
      state.record!.conversations[conversationId] = {
        id: conversationId,
        title: '新对话',
        state: 'draft',
        runIds: [],
        createdAt: now,
        updatedAt: now,
      };
      return structuredClone(state.record);
    });
    const create = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === '新建'
    );
    await act(async () => create?.click());
    await vi.waitFor(() => expect(host.textContent).toContain('第一条消息'));
    expect(mocks.startConversationRun).not.toHaveBeenCalled();

    await act(async () => userEvent.fill(page.getByLabelText('第一条消息'), '开始执行'));
    mocks.startConversationRun.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000003',
      taskId: 'runtime-task',
      projectId: 'management',
    });
    const send = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('发送并启动 Agent')
    );
    await act(async () => send?.click());
    await vi.waitFor(() => expect(mocks.startConversationRun).toHaveBeenCalledOnce());
    expect(mocks.startConversationRun).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'cross:e2e',
        workspaceConversationId: conversationId,
        prompt: '开始执行',
      })
    );
    expect(mocks.navigate).toHaveBeenCalledOnce();
  });
});
