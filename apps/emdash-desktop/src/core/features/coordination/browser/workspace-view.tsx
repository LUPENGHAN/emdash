import { Button, Input, Select, Textarea, toast } from '@emdash/ui/react/primitives';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { getProjectStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { BorderlessTitlebar } from '@core/features/workbench/contributions/browser/BorderlessTitlebar';
import { homeViewDef } from '@core/features/workbench/contributions/views';
import { useNavigate, useViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { defineViewRuntime } from '@core/primitives/views/react';
import { getCoordinationClient } from '../api/browser/client';
import type { AgentRun, Coordinator, WorkspaceConversation } from '../api/types';
import { mainTaskWorkspaceViewDef } from '../contributions/views';
import {
  ProjectAccessSettings,
  ResultNotificationSettings,
  WorkspaceAgentFileCard,
  WorkspaceDetailsSettings,
  WorkspaceMigrationSettings,
} from './coordinator-task-panel';
import { DocumentStorageSetup } from './document-storage-setup';

type WorkspaceTab = 'conversation' | 'overview' | 'settings';

const tabLabels: Record<WorkspaceTab, string> = {
  conversation: '对话',
  overview: '概览与任务',
  settings: '设置',
};

function stateLabel(state: AgentRun['state']): string {
  return {
    starting: '正在启动',
    running: '运行中',
    idle: '空闲',
    stopping: '正在停止',
    stopped: '已停止',
    failed: '失败',
  }[state];
}

function WorkspaceConversationPanel({
  record,
  refresh,
}: {
  record: Coordinator;
  refresh(): Promise<unknown>;
}) {
  const conversations = useMemo(
    () => Object.values(record.conversations).sort((a, b) => b.updatedAt - a.updatedAt),
    [record.conversations]
  );
  const [selectedId, setSelectedId] = useState<string | undefined>(conversations[0]?.id);
  const selected = selectedId ? record.conversations[selectedId] : undefined;
  const [title, setTitle] = useState('新对话');
  const [draft, setDraft] = useState(selected?.draft ?? '');
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const [permissionMode, setPermissionMode] = useState<'ask' | 'full'>('ask');
  const [transport, setTransport] = useState<'terminal' | 'chat'>('terminal');
  const [busy, setBusy] = useState(false);
  const { navigate } = useNavigate();

  useEffect(() => setDraft(selected?.draft ?? ''), [selected?.draft, selectedId]);

  const create = async () => {
    const requestId = crypto.randomUUID();
    setBusy(true);
    try {
      const next = await (
        await getCoordinationClient()
      ).createWorkspaceConversation({ id: record.id, requestId, title: title.trim() || '新对话' });
      setSelectedId(requestId);
      setDraft(next.conversations[requestId]?.draft ?? '');
      await refresh();
    } catch (error) {
      toast.error('无法新建对话', { description: String(error) });
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!selected || !draft.trim()) return;
    setBusy(true);
    try {
      await (
        await getCoordinationClient()
      ).updateWorkspaceConversationDraft({
        id: record.id,
        workspaceConversationId: selected.id,
        draft,
      });
      const run = await (
        await getCoordinationClient()
      ).startConversationRun({
        id: record.id,
        workspaceConversationId: selected.id,
        requestId: crypto.randomUUID(),
        prompt: draft,
        selection: {
          ...(agent.trim() && { agent: agent.trim() }),
          ...(model.trim() && { model: model.trim() }),
        },
        permissionMode,
        transport,
      });
      const manager = getTaskManagerStore(run.projectId);
      await manager?.loadTasks();
      navigate(taskViewDef({ projectId: run.projectId, taskId: run.taskId }));
    } catch (error) {
      toast.error('无法启动 Agent', {
        description: `${String(error)} 输入内容已保留，可调整运行配置后重试。`,
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-0 flex-1 gap-4 overflow-auto p-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className="space-y-2" aria-label="工作区对话">
        <div className="flex gap-2">
          <label htmlFor="workspace-conversation-title" className="sr-only">
            新对话标题
          </label>
          <Input
            id="workspace-conversation-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <Button type="button" disabled={busy} onClick={() => void create()}>
            新建
          </Button>
        </div>
        {!conversations.length && (
          <p className="text-sm text-foreground-muted">新建对话只保存元数据，不会启动 Agent。</p>
        )}
        {conversations.map((conversation) => (
          <button
            type="button"
            key={conversation.id}
            aria-pressed={conversation.id === selectedId}
            className="w-full rounded-lg border border-border p-3 text-left hover:bg-background-tertiary-1"
            onClick={() => setSelectedId(conversation.id)}
          >
            <span className="block text-sm font-medium">{conversation.title}</span>
            <span className="text-xs text-foreground-muted">{conversation.state}</span>
          </button>
        ))}
      </aside>
      <section className="min-w-0 space-y-4">
        {!selected ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-foreground-muted">
            选择或新建一个对话。工作区可以长期存在而不运行 Agent。
          </div>
        ) : selected.taskId && selected.conversationId ? (
          <ActiveConversationCard conversation={selected} />
        ) : (
          <>
            <div>
              <label
                htmlFor="workspace-conversation-draft"
                className="mb-1 block text-sm font-medium"
              >
                第一条消息
              </label>
              <Textarea
                id="workspace-conversation-draft"
                className="min-h-52"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                  void getCoordinationClient()
                    .then((client) =>
                      client.updateWorkspaceConversationDraft({
                        id: record.id,
                        workspaceConversationId: selected.id,
                        draft,
                      })
                    )
                    .catch(() => undefined);
                }}
              />
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <label htmlFor="workspace-run-agent" className="mb-1 block text-sm font-medium">
                  Agent（留空使用应用默认值）
                </label>
                <Input
                  id="workspace-run-agent"
                  value={agent}
                  onChange={(e) => setAgent(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="workspace-run-model" className="mb-1 block text-sm font-medium">
                  模型（可选）
                </label>
                <Input
                  id="workspace-run-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </div>
              <Select.Root
                value={transport}
                onValueChange={(value) => value && setTransport(value)}
              >
                <Select.Trigger aria-label="运行界面">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="terminal">终端</Select.Item>
                  <Select.Item value="chat">结构化聊天</Select.Item>
                </Select.Content>
              </Select.Root>
              <Select.Root
                value={permissionMode}
                onValueChange={(value) => value && setPermissionMode(value)}
              >
                <Select.Trigger aria-label="权限模式">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="ask">每次询问</Select.Item>
                  <Select.Item value="full">完全访问</Select.Item>
                </Select.Content>
              </Select.Root>
            </div>
            <Button type="button" disabled={busy || !draft.trim()} onClick={() => void start()}>
              {busy ? '正在启动…' : '发送并启动 Agent'}
            </Button>
          </>
        )}
      </section>
    </div>
  );
}

function ActiveConversationCard({ conversation }: { conversation: WorkspaceConversation }) {
  const { navigate } = useNavigate();
  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="font-medium">{conversation.title}</h2>
      <p className="mt-1 text-sm text-foreground-muted">
        对话已有运行记录。停止 Agent 不会删除对话、任务或历史。
      </p>
      {conversation.projectId && conversation.taskId && (
        <Button
          className="mt-3"
          onClick={() =>
            navigate(
              taskViewDef({ projectId: conversation.projectId!, taskId: conversation.taskId! })
            )
          }
        >
          打开对话
        </Button>
      )}
    </div>
  );
}

function WorkspaceRuns({ record, refresh }: { record: Coordinator; refresh(): Promise<unknown> }) {
  const [busy, setBusy] = useState<string>();
  const { navigate } = useNavigate();
  const runs = Object.values(record.agentRuns).sort((a, b) => b.startedAt - a.startedAt);
  const mutate = async (run: AgentRun, action: 'stop' | 'restart') => {
    setBusy(run.id);
    try {
      const client = await getCoordinationClient();
      if (action === 'stop') await client.stopAgentRun({ id: record.id, runId: run.id });
      else
        await client.restartAgentRun({
          id: record.id,
          runId: run.id,
          requestId: crypto.randomUUID(),
        });
      await refresh();
    } catch (error) {
      toast.error(action === 'stop' ? '无法停止运行' : '无法重启运行', {
        description: String(error),
      });
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <div className="overflow-auto p-4" role="region" aria-label="Agent 运行列表" tabIndex={0}>
      <table className="w-full min-w-[760px] text-left text-sm">
        <caption className="mb-3 text-left text-base font-medium">Agent 运行</caption>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="p-2">
              状态
            </th>
            <th scope="col" className="p-2">
              Agent / 模型
            </th>
            <th scope="col" className="p-2">
              任务
            </th>
            <th scope="col" className="p-2">
              启动时间
            </th>
            <th scope="col" className="p-2">
              操作
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id} className="border-b border-border">
              <td className="p-2">{stateLabel(run.state)}</td>
              <td className="p-2">
                <div>
                  {run.snapshot.agent}
                  {run.snapshot.model ? ` / ${run.snapshot.model}` : ''}
                </div>
                <div className="text-xs text-foreground-muted">
                  {run.snapshot.transport === 'chat' ? '对话' : '终端'} ·{' '}
                  {run.snapshot.permissionMode === 'full' ? '完全访问' : '按需确认'}
                </div>
              </td>
              <td className="p-2 font-mono text-xs">{run.taskId}</td>
              <td className="p-2">{new Date(run.startedAt).toLocaleString()}</td>
              <td className="flex gap-2 p-2">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    navigate(taskViewDef({ projectId: run.projectId, taskId: run.taskId }))
                  }
                >
                  打开 / 继续
                </Button>
                {['starting', 'running', 'idle', 'failed'].includes(run.state) && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={busy === run.id}
                    onClick={() => void mutate(run, 'stop')}
                  >
                    停止
                  </Button>
                )}
                {['stopped', 'failed'].includes(run.state) && (
                  <Button
                    size="xs"
                    disabled={busy === run.id}
                    onClick={() => void mutate(run, 'restart')}
                  >
                    受控重启
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!runs.length && (
        <p className="py-8 text-center text-sm text-foreground-muted">当前没有 Agent 运行。</p>
      )}
    </div>
  );
}

export function WorkspaceMainPanel() {
  const params = useViewParams(mainTaskWorkspaceViewDef);
  const id = params?.workspaceId ?? '';
  const [tab, setTab] = useState<WorkspaceTab>('conversation');
  const { navigate } = useNavigate();
  const queryClient = useQueryClient();
  const key = useMemo(() => ['coordinator-workspace', id] as const, [id]);
  const query = useQuery({
    queryKey: key,
    queryFn: async () => (await getCoordinationClient()).open({ id }),
    enabled: Boolean(id),
  });
  const record = query.data;
  useEffect(() => {
    let dispose: (() => void) | undefined;
    void getCoordinationClient().then(async (client) => {
      dispose = await client.events.subscribe(undefined, {
        onEvent: (event) => {
          if (event.coordinatorId === id) void queryClient.invalidateQueries({ queryKey: key });
        },
        onGap: () => void queryClient.invalidateQueries({ queryKey: key }),
      });
    });
    return () => dispose?.();
  }, [id, key, queryClient]);

  if (!record)
    return (
      <div className="h-full overflow-auto bg-background text-foreground">
        <BorderlessTitlebar />
        <p className="p-6">
          {query.error ? `无法打开工作区：${String(query.error)}` : '正在加载工作区…'}
        </p>
      </div>
    );
  const running = Object.values(record.agentRuns).filter((run) =>
    ['starting', 'running', 'idle', 'stopping'].includes(run.state)
  ).length;
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <BorderlessTitlebar />
      <header className="shrink-0 border-b border-border px-4 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-base font-medium">{record.name}</h1>
            <p className="text-xs text-foreground-muted">
              {record.projectIds.length} 个关联项目 · {Object.keys(record.workItems).length}{' '}
              个工作事项 · {running} 个运行中 Agent
            </p>
          </div>
          <div role="tablist" aria-label="工作区页面" className="flex flex-wrap gap-1">
            {(Object.keys(tabLabels) as WorkspaceTab[]).map((item) => (
              <Button
                key={item}
                type="button"
                size="xs"
                variant={tab === item ? 'secondary' : 'ghost'}
                role="tab"
                aria-selected={tab === item}
                onClick={() => setTab(item)}
              >
                {tabLabels[item]}
              </Button>
            ))}
          </div>
        </div>
      </header>
      {tab === 'conversation' && <WorkspaceConversationPanel record={record} refresh={refresh} />}
      {tab === 'overview' && (
        <div className="space-y-6 overflow-auto p-4">
          <h2 className="text-lg font-medium">工作区概览</h2>
          <p className="mt-2 max-w-3xl text-sm whitespace-pre-wrap">
            {record.purpose || '尚未填写工作目标。'}
          </p>
          <dl className="mt-4 grid gap-3 md:grid-cols-3">
            <div className="rounded-lg border border-border p-3">
              <dt className="text-xs text-foreground-muted">生命周期</dt>
              <dd>
                {record.lifecycle.kind === 'finite' ? '一次性任务' : '长期工作区'} /{' '}
                {record.lifecycle.state}
              </dd>
            </div>
            <div className="rounded-lg border border-border p-3">
              <dt className="text-xs text-foreground-muted">对话</dt>
              <dd>{Object.keys(record.conversations).length}</dd>
            </div>
            <div className="rounded-lg border border-border p-3">
              <dt className="text-xs text-foreground-muted">待验收任务</dt>
              <dd>
                {Object.values(record.tasks).filter((task) => task.state === 'review').length}
              </dd>
            </div>
          </dl>
          <section>
            <h2 className="mb-3 text-base font-medium">代码任务</h2>
            {Object.values(record.tasks).map((task) => (
              <button
                key={task.taskId}
                type="button"
                className="mb-2 block w-full rounded-lg border border-border p-3 text-left"
                onClick={() =>
                  navigate(taskViewDef({ projectId: task.projectId, taskId: task.taskId }))
                }
              >
                <span className="font-medium">{task.name}</span>
                <span className="ml-2 text-xs text-foreground-muted">
                  {getProjectStore(task.projectId)?.name ?? task.projectId} · {task.state}
                </span>
              </button>
            ))}
            {!Object.keys(record.tasks).length && (
              <p className="text-sm text-foreground-muted">
                还没有代码任务。创建 Task 不要求启动 Agent。
              </p>
            )}
          </section>
          <section>
            <WorkspaceRuns record={record} refresh={refresh} />
          </section>
          <section className="space-y-4">
            <h2 className="text-base font-medium">工作区文档</h2>
            <WorkspaceAgentFileCard record={record} />
            {record.documentStorage ? (
              <div className="rounded-lg border border-border p-3">
                <p>文档存储已启用：{record.documentStorage.projectId}</p>
                <p className="text-sm text-foreground-muted">打开具体文档时才加载对应工作树。</p>
              </div>
            ) : (
              <DocumentStorageSetup record={record} />
            )}
          </section>
        </div>
      )}
      {tab === 'settings' && <WorkspaceSettings record={record} />}
    </div>
  );
}

function WorkspaceSettings({ record }: { record: Coordinator }) {
  return (
    <div className="max-w-3xl space-y-6 overflow-auto p-4">
      <WorkspaceDetailsSettings record={record} />
      <ProjectAccessSettings record={record} />
      <ResultNotificationSettings record={record} />
      <details>
        <summary className="cursor-pointer text-sm text-foreground-muted">高级设置</summary>
        <div className="mt-4">
          <WorkspaceMigrationSettings record={record} />
        </div>
      </details>
    </div>
  );
}

export const mainTaskWorkspaceViewRuntime = defineViewRuntime(mainTaskWorkspaceViewDef, {
  slots: { wrap: Fragment, main: WorkspaceMainPanel },
  resolve: ({ workspaceId }) =>
    workspaceId ? { kind: 'ok' } : { kind: 'redirect', ref: homeViewDef() },
});
