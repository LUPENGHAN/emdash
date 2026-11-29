import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { GlobalTodoPanel } from '@core/features/requirements/browser/global-todo-panel';

const seam = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock('@core/features/requirements/api/browser/client', () => ({
  getRequirementsClient: async () => ({ ...seam, events: { subscribe: async () => () => {} } }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({
    projects: new Map([
      ['project-a', { id: 'project-a', name: '项目 A', data: {} }],
      ['project-b', { id: 'project-b', name: '项目 B', data: {} }],
    ]),
  }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal: seam.openModal }));

it('shows the same global Todo in another workspace and opens a review for each selected project', async () => {
  let todo: { id: string; title: string; status: 'open' | 'done' } | null = null;
  seam.list.mockImplementation(async () => (todo ? [todo] : []));
  seam.add.mockImplementation(async ({ title, scope }) => {
    const record = { id: 'todo', title, status: 'open' as const };
    if (scope === 'global') todo = record;
    return record;
  });
  const addWorkspaceItem = vi.fn(async () => {});
  seam.update.mockImplementation(async ({ status }) => (todo = { ...todo!, status }));
  seam.openModal.mockResolvedValue({ success: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const clients: QueryClient[] = [];
  function openWorkspace(id: string) {
    const client = new QueryClient();
    clients.push(client);
    flushSync(() =>
      root.render(
        <QueryClientProvider key={id} client={client}>
          <GlobalTodoPanel addWorkspaceItem={addWorkspaceItem} />
        </QueryClientProvider>
      )
    );
  }
  try {
    openWorkspace('workspace-a');
    await page.getByLabelText('全局待办标题').fill('跨工作区 Todo');
    await page.getByRole('button', { name: '添加全局 Todo' }).click();
    await expect.element(page.getByText('跨工作区 Todo · 待办')).toBeVisible();
    openWorkspace('workspace-b');
    await expect.element(page.getByText('跨工作区 Todo · 待办')).toBeVisible();
    await page.getByRole('checkbox', { name: '项目 A' }).click();
    await page.getByRole('checkbox', { name: '项目 B' }).click();
    await page.getByRole('button', { name: '创建项目任务' }).click();
    await vi.waitFor(() => expect(seam.openModal).toHaveBeenCalledTimes(2));
    expect(seam.openModal.mock.calls.map(([, input]) => input.projectId)).toEqual([
      'project-a',
      'project-b',
    ]);
    await page.getByRole('button', { name: '标记完成' }).click();
    await expect.element(page.getByText('跨工作区 Todo · 已完成')).toBeVisible();
    expect(seam.add).toHaveBeenCalledExactlyOnceWith({
      scope: 'global',
      title: '跨工作区 Todo',
      detail: '',
    });
    expect(seam.list.mock.calls.flat()).toEqual(expect.arrayContaining([{ scope: 'global' }]));
    await page.getByLabelText('添加到').selectOptions('project:project-a');
    await page.getByLabelText('待办标题').fill('仅项目');
    await page.getByRole('button', { name: '添加待办' }).click();
    await vi.waitFor(() =>
      expect(seam.add).toHaveBeenLastCalledWith({
        projectId: 'project-a',
        title: '仅项目',
        detail: '',
      })
    );
    await page.getByLabelText('添加到').selectOptions('workspace');
    await page.getByLabelText('待办标题').fill('仅此工作区');
    await page.getByRole('button', { name: '添加待办' }).click();
    await vi.waitFor(() =>
      expect(addWorkspaceItem).toHaveBeenCalledExactlyOnceWith({ title: '仅此工作区', detail: '' })
    );
    await expect.element(page.getByText('仅项目 · 待办')).not.toBeInTheDocument();
  } finally {
    root.unmount();
    clients.forEach((client) => client.clear());
    host.remove();
  }
});
