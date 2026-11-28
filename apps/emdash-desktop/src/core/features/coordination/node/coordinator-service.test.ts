import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localBranchRefSchema } from '@emdash/core/runtimes/git/api';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { AgentCaller } from '@core/features/agent-control/api';
import type { DelegationResources } from '@core/features/agent-control/api/node/delegation-resources';
import type { ManagementDocument } from '../api/documents';
import type { Coordinator, TaskResult, DocumentStorage } from '../api/types';
import { CoordinatorService } from './coordinator-service';
import { createSelectionResolver } from './selection-resolver';
import { WorkspaceAgentFiles } from './workspace-agent-files';

function setup() {
  const records = new Map<string, Coordinator>();
  const tasks = new Set<string>();
  const resources: DelegationResources = {
    prepare: vi.fn<DelegationResources['prepare']>(async (_caller, request, ids) => ({
      id: ids.taskId,
      projectId: request.projectId!,
      taskConfig: {
        version: '1',
        name: request.name,
        ...(request.prompt && {
          initialConversation: {
            id: ids.conversationId,
            provider: 'claude',
            type: 'acp' as const,
            initialQueue: [{ text: request.prompt }],
          },
        }),
      },
      workspaceConfig: {
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: 'code',
          fromBranch: { type: 'local', branch: 'main' },
        },
        workspace: { kind: 'new-worktree' },
      },
    })),
    findTask: async (id) => (tasks.has(id) ? 'available' : 'missing'),
    create: vi.fn(async (params) => {
      tasks.add(params.id);
    }),
    activate: vi.fn(async () => ({ path: '/management' })),
    start: vi.fn(async () => {}),
  };
  const deps = {
    store: {
      getOrThrow: async (id: string) =>
        records.has(id) ? structuredClone(records.get(id)!) : null,
      getAll: async () => structuredClone(Object.fromEntries(records)),
      setManyOrThrow: vi.fn(async (entries: { key: string; value: Coordinator }[]) => {
        for (const entry of entries) records.set(entry.key, structuredClone(entry.value));
      }),
      setOrThrow: async (id: string, value: Coordinator) => {
        records.set(id, structuredClone(value));
      },
      delOrThrow: vi.fn(async (id: string) => {
        records.delete(id);
      }),
    },
    getTask: vi.fn<ConstructorParameters<typeof CoordinatorService>[0]['getTask']>(async (id) => {
      const main = [...records.values()].find(
        (record) =>
          record.legacyRuntime?.taskId === id ||
          Object.values(record.agentRuns ?? {}).some((run) => run.taskId === id)
      );
      if (main)
        return {
          id,
          projectId: main.projectId,
          name: main.name,
          type: 'coordination',
          archivedAt: undefined,
        };
      const record = [...records.values()].find((record) => record.tasks[id]);
      const task = record?.tasks[id];
      return task
        ? { id, projectId: task.projectId, name: task.name, type: 'task', archivedAt: undefined }
        : null;
    }),
    taskDeletion: {
      getDeletePreflight: vi.fn(async (taskIds: string[]) => ({
        tasks: taskIds.map((taskId) => ({
          taskId,
          hasWorktree: true,
          hasUncommittedChanges: false,
          hasDeletableBranch: true,
          hostReachable: true,
        })),
      })),
      deleteTask: vi.fn(async () => {}),
      deleteCoordinationTask: vi.fn(async () => {}),
    },
    resources: () => resources,
    defaultAgent: vi.fn(async () => 'claude'),
    resolveSelection: vi.fn(
      createSelectionResolver({
        defaultAgent: async () => 'claude',
        getAgentSettings: async () => undefined,
        getProviders: async () => [],
        getModels: async () => [],
      })
    ),
    assertProjectAvailable: vi.fn(async () => {}),
    getConversation: vi.fn<ConstructorParameters<typeof CoordinatorService>[0]['getConversation']>(
      async () => null
    ),
    setTaskStatus: vi.fn(async () => {}),
    emit: vi.fn(),
    reportError: vi.fn(),
    deliver: vi.fn<ConstructorParameters<typeof CoordinatorService>[0]['deliver']>(async () => {}),
  };
  return { records, resources, deps, service: new CoordinatorService(deps) };
}
function caller(record: Coordinator, taskId = record.taskId): AgentCaller {
  return {
    projectId: record.projectId,
    taskId,
    conversationId: taskId === record.taskId ? record.conversationId : 'worker',
    providerId: 'claude',
    title: 'Agent',
    cwd: null,
  };
}
const result: TaskResult = {
  summary: 'Implemented',
  commits: ['abc'],
  checks: [{ command: 'pnpm test', passed: true, output: 'Passed' }],
  unresolved: [],
  prUrls: [],
};
async function assigned(test: ReturnType<typeof setup>, autoResumeResults = true) {
  const record = await test.service.ensureProject('project');
  await test.service.registerDelegation(caller(record), {
    id: 'worker-task',
    projectId: 'project',
    taskConfig: { version: '1', name: 'Implementation' },
    workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
  });
  await test.service.markTaskCreated('worker-task');
  if (autoResumeResults) {
    test.deps.getConversation.mockResolvedValue({
      taskId: record.taskId,
      projectId: record.projectId,
      selection: { agent: 'claude' },
    });
    await test.service.bindConversation(record.id, record.conversationId, true);
  }
  return record;
}

async function seedLegacyRuntime(
  test: ReturnType<typeof setup>,
  record: Coordinator,
  workspaceConfig: Awaited<ReturnType<DelegationResources['prepare']>>['workspaceConfig'] = {
    version: '2',
    git: {
      kind: 'create-branch',
      branchName: 'legacy-main',
      fromBranch: { type: 'local', branch: 'main' },
    },
    workspace: { kind: 'new-worktree' },
  }
) {
  const taskId = `legacy:${record.id}`;
  const conversationId = randomUUID();
  const params = await test.resources.prepare(
    caller(record),
    { kind: 'create_task', name: record.name, projectId: record.projectId },
    { taskId, conversationId, role: 'coordination' }
  );
  params.workspaceConfig = workspaceConfig;
  const legacy = {
    ...structuredClone(record),
    version: '14' as const,
    taskId,
    conversationId,
    primary: { agent: 'claude' },
    delegationDefaults: {},
    params,
    compatibilityRuntimeState: 'provisioned' as const,
  };
  delete (legacy as Partial<Coordinator>).legacyRuntime;
  delete (legacy as Partial<Coordinator>).conversations;
  delete (legacy as Partial<Coordinator>).agentRuns;
  delete (legacy as Partial<Coordinator>).inboxConversationId;
  delete (legacy as Partial<Coordinator>).notificationConversationId;
  test.records.set(record.id, legacy as unknown as Coordinator);
  return { taskId, conversationId, params };
}

describe('main agent coordination', () => {
  it('lets the desktop retry an owned startup through the bound receiver and reports its state', async () => {
    const test = setup();
    const main = await assigned(test);
    vi.mocked(test.deps.getConversation).mockResolvedValue({
      taskId: main.taskId,
      projectId: main.projectId,
      selection: { agent: 'opencode' },
    });
    const status = vi.fn(async () => ({
      taskId: 'worker-task',
      phase: 'starting' as const,
      error: 'Disconnected',
      canRetry: true,
    }));
    const retry = vi.fn(async () => ({ text: 'started' }));
    const service = new CoordinatorService({ ...test.deps, delegations: { status, retry } });
    expect(await service.delegationStatus(main.id, 'worker-task')).toMatchObject({
      canRetry: true,
    });
    await service.retryTask(main.id, 'worker-task');
    expect(retry).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: main.taskId,
        conversationId: main.conversationId,
        providerId: 'opencode',
      }),
      'worker-task'
    );
    await expect(service.retryTask(main.id, 'other-task')).rejects.toThrow('does not own');
    await expect(service.delegationStatus(main.id, 'other-task')).rejects.toThrow('does not own');
    vi.mocked(test.deps.getConversation).mockResolvedValue(null);
    await expect(service.retryTask(main.id, 'worker-task')).rejects.toThrow('unavailable');
    expect(retry).toHaveBeenCalledOnce();
  });

  it('creates one stable identity on project creation without starting an agent', async () => {
    const test = setup();
    const [first, second] = await Promise.all([
      test.service.ensureProject('project'),
      test.service.ensureProject('project'),
    ]);
    expect(second).toEqual(first);
    expect(test.resources.prepare).not.toHaveBeenCalled();
    expect(test.resources.start).not.toHaveBeenCalled();
    expect(await new CoordinatorService(test.deps).ensureProject('project')).toEqual(first);
  });

  it('maps legacy default agent names to the workspace product name', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    test.records.set(record.id, { ...record, name: 'Main agent' });
    expect((await test.service.list())[0]?.name).toBe('主任务工作区');
  });

  it('opens one stable ordinary Task workspace without starting an agent', async () => {
    const test = setup();
    const workspace = await test.service.ensureProject('project');
    const firstTarget = await test.service.openWorkspaceTask(workspace.id);
    const secondTarget = await new CoordinatorService(test.deps).openWorkspaceTask(workspace.id);
    const first = await test.service.open(workspace.id);
    expect(test.resources.prepare).toHaveBeenCalledOnce();
    expect(test.resources.create).toHaveBeenCalledOnce();
    expect(test.resources.activate).toHaveBeenCalledTimes(2);
    expect(first.legacyRuntime).toMatchObject({
      taskId: expect.any(String),
      conversationId: expect.any(String),
      compatibilityRuntimeState: 'provisioned',
      params: { taskConfig: { role: 'coordination' } },
    });
    expect(secondTarget).toEqual(firstTarget);
    expect(first.params).toEqual(first.legacyRuntime?.params);
    expect(first.conversations).toEqual({});
    expect(first.agentRuns).toEqual({});
    expect(test.resources.start).not.toHaveBeenCalled();
    expect(test.deps.defaultAgent).toHaveBeenCalledOnce();
    expect(test.deps.resolveSelection).not.toHaveBeenCalled();
    const instructions = await test.service.instructionsForTask(first.taskId);
    expect(instructions).toContain('main task workspace');
    expect(instructions).toContain('Use native subagents');
  });

  it('creates an empty workspace conversation without resolving or starting a runtime', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const conversationId = randomUUID();
    const updated = await test.service.createWorkspaceConversation(record.id, {
      requestId: conversationId,
      title: '方案讨论',
      draft: '先讨论，不启动',
    });
    expect(updated.conversations[conversationId]).toMatchObject({
      title: '方案讨论',
      state: 'draft',
      draft: '先讨论，不启动',
    });
    expect(test.deps.resolveSelection).not.toHaveBeenCalled();
    expect(test.resources.prepare).not.toHaveBeenCalled();
    expect(test.resources.create).not.toHaveBeenCalled();
    expect(test.resources.start).not.toHaveBeenCalled();
  });

  it('starts exactly one idempotent Run on the first message and freezes protected context', async () => {
    const test = setup();
    const root = await mkdtemp(join(tmpdir(), 'emdash-run-test-'));
    const stop = vi.fn(async () => {});
    const service = new CoordinatorService({
      ...test.deps,
      agentFiles: new WorkspaceAgentFiles(root),
      taskControl: { stop },
    });
    try {
      const record = await service.ensureProject('project');
      const workspaceConversationId = randomUUID();
      const requestId = randomUUID();
      await service.createWorkspaceConversation(record.id, {
        requestId: workspaceConversationId,
        title: '实现支付重构',
        draft: '开始执行',
      });
      vi.mocked(test.deps.resolveSelection).mockResolvedValue({
        values: { agent: 'codex', model: 'gpt-test' },
        sources: { agent: 'selection', model: 'selection' },
        effortOptions: {},
        errors: [],
      });
      const input = {
        workspaceConversationId,
        requestId,
        prompt: '开始执行',
        selection: { agent: 'codex', model: 'gpt-test' },
        permissionMode: 'ask' as const,
        transport: 'terminal' as const,
      };
      const [first, repeated] = await Promise.all([
        service.startConversationRun(record.id, input),
        service.startConversationRun(record.id, input),
      ]);
      expect(repeated.id).toBe(first.id);
      expect(first).toMatchObject({
        state: 'running',
        requestId,
        snapshot: {
          agent: 'codex',
          model: 'gpt-test',
          permissionMode: 'ask',
          transport: 'terminal',
          fileRevision: 1,
        },
      });
      expect(first.snapshot.contentDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(test.resources.prepare).toHaveBeenCalledOnce();
      expect(test.resources.create).toHaveBeenCalledOnce();
      expect(test.resources.start).toHaveBeenCalledOnce();
      await expect(
        service.startConversationRun(record.id, { ...input, prompt: '不同内容' })
      ).rejects.toThrow('不同的 Agent Run 参数');
      expect(test.resources.start).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves a draft on a runtime conflict and retries a failed launch without duplicate tasks', async () => {
    const test = setup();
    const root = await mkdtemp(join(tmpdir(), 'emdash-run-retry-'));
    const service = new CoordinatorService({
      ...test.deps,
      agentFiles: new WorkspaceAgentFiles(root),
    });
    try {
      const record = await service.ensureProject('project');
      const workspaceConversationId = randomUUID();
      await service.createWorkspaceConversation(record.id, {
        requestId: workspaceConversationId,
        title: '保留草稿',
        draft: '不要丢失',
      });
      vi.mocked(test.deps.resolveSelection).mockResolvedValueOnce({
        values: { agent: 'codex' },
        sources: {},
        effortOptions: {},
        errors: ['所选模型不可用。'],
      });
      const requestId = randomUUID();
      const input = {
        workspaceConversationId,
        requestId,
        prompt: '不要丢失',
        selection: { agent: 'codex', model: 'missing' },
        permissionMode: 'full' as const,
        transport: 'chat' as const,
      };
      await expect(service.startConversationRun(record.id, input)).rejects.toThrow('草稿已保留');
      expect((await service.open(record.id)).conversations[workspaceConversationId]?.draft).toBe(
        '不要丢失'
      );
      vi.mocked(test.deps.resolveSelection).mockResolvedValue({
        values: { agent: 'codex', model: 'fixed' },
        sources: {},
        effortOptions: {},
        errors: [],
      });
      const retryInput = {
        ...input,
        requestId: randomUUID(),
        selection: { agent: 'codex', model: 'fixed' },
      };
      vi.mocked(test.resources.start).mockRejectedValueOnce(new Error('process crashed'));
      await expect(service.startConversationRun(record.id, retryInput)).rejects.toThrow(
        'process crashed'
      );
      expect((await service.open(record.id)).conversations[workspaceConversationId]?.draft).toBe(
        '不要丢失'
      );
      const recovered = await service.startConversationRun(record.id, retryInput);
      expect(recovered.state).toBe('running');
      expect(test.resources.create).toHaveBeenCalledOnce();
      expect(test.resources.start).toHaveBeenCalledTimes(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stops and controlled-restarts a Run while preserving its immutable selection snapshot', async () => {
    const test = setup();
    const root = await mkdtemp(join(tmpdir(), 'emdash-run-control-'));
    const stop = vi.fn(async () => {});
    const service = new CoordinatorService({
      ...test.deps,
      agentFiles: new WorkspaceAgentFiles(root),
      taskControl: { stop },
    });
    try {
      const record = await service.ensureProject('project');
      const workspaceConversationId = randomUUID();
      await service.createWorkspaceConversation(record.id, {
        requestId: workspaceConversationId,
        title: '运行控制',
      });
      vi.mocked(test.deps.resolveSelection).mockResolvedValue({
        values: { agent: 'opencode', model: 'frozen-model', effort: 'high' },
        sources: {},
        effortOptions: {},
        errors: [],
      });
      const started = await service.startConversationRun(record.id, {
        workspaceConversationId,
        requestId: randomUUID(),
        prompt: '执行',
        selection: { agent: 'opencode', model: 'frozen-model', effort: 'high' },
        permissionMode: 'full',
        transport: 'terminal',
      });
      const snapshot = structuredClone(started.snapshot);
      const stopped = await service.stopAgentRun(record.id, started.id);
      expect(stopped.state).toBe('stopped');
      expect(stop).toHaveBeenCalledWith(started.taskId, started.projectId);
      const restartRequestId = randomUUID();
      const restarted = await service.restartAgentRun(record.id, started.id, restartRequestId);
      expect(restarted.id).not.toBe(started.id);
      expect(restarted.taskId).toBe(started.taskId);
      expect(restarted.snapshot).toMatchObject({
        ...snapshot,
        frozenAt: expect.any(Number),
      });
      expect(restarted.snapshot.agent).toBe(snapshot.agent);
      expect(restarted.snapshot.model).toBe(snapshot.model);
      expect(await service.restartAgentRun(record.id, started.id, restartRequestId)).toEqual(
        restarted
      );
      expect(test.resources.start).toHaveBeenCalledTimes(2);
      expect(await service.listAgentRuns(record.id)).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('attaches delegated tasks to one coordinator and exposes worker instructions', async () => {
    const test = setup();
    const record = await assigned(test);
    expect((await test.service.getByTask(record.taskId))?.tasks['worker-task']).toMatchObject({
      state: 'assigned',
      resultVersion: 0,
    });
    expect(await test.service.instructionsForTask('worker-task')).toContain('submit_task_result');
    expect(await test.service.instructionsForTask('ordinary-task')).toBeUndefined();
  });

  it('records a delegated Worker in the same authoritative Agent Run registry', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    await test.service.registerDelegation(
      caller(record),
      {
        id: 'worker-with-agent',
        projectId: 'project',
        taskConfig: {
          version: '1',
          name: 'Worker with Agent',
          initialConversation: {
            id: 'worker-conversation',
            provider: 'claude',
            type: 'pty',
            modelSource: null,
            effort: null,
            autoApprove: false,
            initialPrompt: 'Implement',
          },
        },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'new-worktree' },
        },
      },
      [],
      [],
      [],
      undefined,
      'worker-request'
    );
    const starting = await test.service.listAgentRuns(record.id);
    expect(starting).toHaveLength(1);
    expect(starting[0]).toMatchObject({
      requestId: 'worker-request',
      owner: { kind: 'task', taskId: 'worker-with-agent' },
      state: 'starting',
      snapshot: { agent: 'claude', transport: 'terminal', permissionMode: 'ask' },
    });
    await test.service.markAgentRunStarted('worker-with-agent');
    expect((await test.service.listAgentRuns(record.id))[0]?.state).toBe('running');
    await test.service.markAgentRunFailed('worker-with-agent', new Error('exited'));
    expect((await test.service.listAgentRuns(record.id))[0]).toMatchObject({
      state: 'failed',
      error: 'exited',
    });
  });

  it('persists results for review, deduplicates submission and acknowledges delivery', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    const first = await test.service.submit(worker, worker.taskId, 'result-request', result);
    await test.service.deliverPending(record.id);
    expect(await test.service.submit(worker, worker.taskId, 'result-request', result)).toEqual(
      first
    );
    await test.service.deliverPending(record.id);
    const latest = await test.service.getByTask(record.taskId);
    expect(latest?.tasks[worker.taskId].state).toBe('review');
    expect(latest?.events).toHaveLength(1);
    expect(test.deps.deliver).toHaveBeenCalledOnce();
    expect(test.deps.deliver.mock.calls[0][4]).toBe(record.conversationId);
    expect(test.deps.setTaskStatus).not.toHaveBeenCalledWith(worker.taskId, 'done');
    await test.service.acknowledge(caller(record), [first.eventId]);
    await test.service.acknowledge(caller(record), [first.eventId]);
    expect((await test.service.getByTask(record.taskId))?.events[0].state).toBe('acknowledged');
  });

  it('keeps task results in the workspace by default without waking an agent', async () => {
    const test = setup();
    const record = await assigned(test, false);
    await test.service.submit(caller(record, 'worker-task'), 'worker-task', 'result', result);
    await test.service.deliverPending(record.id);
    expect(test.deps.deliver).not.toHaveBeenCalled();
    const event = (await test.service.getByTask(record.taskId))?.events[0];
    expect(event?.state).toBe('pending');
    expect(event).not.toHaveProperty('error');
    expect((await test.service.getByTask(record.taskId))?.tasks['worker-task'].resultRoute).toEqual(
      { kind: 'workspace' }
    );
    await test.service.review(record.id, 'worker-task', true, '用户验收通过', 1);
    expect((await test.service.getByTask(record.taskId))?.events[0].state).toBe('acknowledged');
  });

  it('freezes each delegated task result route to the exact caller conversation', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const workerCaller = {
      ...caller(record),
      conversationId: 'analysis-conversation',
    };
    await test.service.registerDelegation(workerCaller, {
      id: 'routed-task',
      projectId: 'project',
      taskConfig: { version: '1', name: 'Routed implementation' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });
    expect((await test.service.getByTask(record.taskId))?.tasks['routed-task'].resultRoute).toEqual(
      {
        kind: 'conversation',
        conversationId: 'analysis-conversation',
        autoContinue: true,
      }
    );
  });

  it('applies workspace-only routing to future tasks without rewriting existing routes', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    await test.service.registerDelegation(caller(record), {
      id: 'first-task',
      projectId: 'project',
      taskConfig: { version: '1', name: 'First' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });
    await test.service.updateResultRoutingPolicy(record.id, 'workspace');
    await test.service.registerDelegation(caller(record), {
      id: 'second-task',
      projectId: 'project',
      taskConfig: { version: '1', name: 'Second' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });
    const saved = await test.service.getByTask(record.taskId);
    expect(saved?.tasks['first-task'].resultRoute?.kind).toBe('conversation');
    expect(saved?.tasks['second-task'].resultRoute).toEqual({ kind: 'workspace' });
  });

  it('requires explicit review of the latest result and never reopens an accepted result on retry', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    await expect(test.service.review(record.id, worker.taskId, true, 'Checked', 1)).rejects.toThrow(
      'no submitted result'
    );
    await test.service.submit(worker, worker.taskId, 'one', result);
    await test.service.review(record.id, worker.taskId, true, 'Checked diff and tests', 1);
    test.deps.setTaskStatus.mockClear();
    await test.service.submit(worker, worker.taskId, 'one', result);
    expect(test.deps.setTaskStatus).not.toHaveBeenCalledWith(worker.taskId, 'review');
    expect((await test.service.getByTask(record.taskId))?.tasks[worker.taskId].state).toBe('done');
    await test.service.submit(worker, worker.taskId, 'two', { ...result, summary: 'Updated' });
    await expect(
      test.service.review(record.id, worker.taskId, true, 'Stale review', 1)
    ).rejects.toThrow('result changed');
  });

  it('accepts only one decision for a result version and preserves it across retries and recovery', async () => {
    const test = setup();
    const record = await assigned(test);
    await test.service.submit(caller(record, 'worker-task'), 'worker-task', 'first', result);
    const decisions = await Promise.allSettled([
      test.service.review(record.id, 'worker-task', true, 'Verified', 1),
      test.service.review(record.id, 'worker-task', false, 'Stale window feedback', 1),
    ]);
    expect(decisions.map((entry) => entry.status)).toEqual(['fulfilled', 'rejected']);
    const saved = (await test.service.getByTask(record.taskId))?.tasks['worker-task'];
    expect(saved?.state).toBe('done');
    expect(saved?.review).toMatchObject({ accepted: true, note: 'Verified' });
    const restored = new CoordinatorService(test.deps);
    test.deps.setTaskStatus.mockRejectedValueOnce(new Error('Projection interrupted'));
    await expect(restored.review(record.id, 'worker-task', true, 'Verified', 1)).rejects.toThrow(
      'Projection interrupted'
    );
    await restored.review(record.id, 'worker-task', true, 'Verified', 1);
    expect((await restored.getByTask(record.taskId))?.tasks['worker-task'].review).toEqual(
      saved?.review
    );
    await expect(
      restored.review(record.id, 'worker-task', true, 'Different note', 1)
    ).rejects.toThrow('already reviewed');
    await restored.submit(caller(record, 'worker-task'), 'worker-task', 'second', {
      ...result,
      summary: 'Another result version',
    });
    await restored.review(record.id, 'worker-task', false, 'Review version two', 2);
    expect((await restored.getByTask(record.taskId))?.tasks['worker-task'].state).toBe(
      'changes_requested'
    );
  });

  it('retains results and their original versions across delivery failure and service recreation', async () => {
    const test = setup();
    const record = await assigned(test);
    test.deps.deliver.mockRejectedValue(new Error('Main agent offline'));
    const worker = caller(record, 'worker-task');
    await test.service.submit(worker, worker.taskId, 'one', result);
    await test.service.deliverPending(record.id);
    await test.service.submit(worker, worker.taskId, 'two', {
      ...result,
      summary: 'Second revision',
    });
    await test.service.deliverPending(record.id);
    expect((await test.service.getByTask(record.taskId))?.events[0]).toMatchObject({
      state: 'pending',
      error: 'Main agent offline',
    });
    test.deps.deliver.mockReset();
    test.deps.deliver.mockResolvedValue(undefined);
    await new CoordinatorService(test.deps).deliverPending(record.id);
    expect(test.deps.deliver).toHaveBeenCalledTimes(2);
    expect(test.deps.deliver.mock.calls[0][2]).toContain('submitted a result');
    expect(test.deps.deliver.mock.calls[0][2]).not.toContain('request_id');
    expect(test.deps.deliver.mock.calls[0][3]).toContain('"summary":"Implemented"');
    expect(test.deps.deliver.mock.calls[1][2]).toContain('Second revision');
  });

  it('rejects foreign submissions, reused result IDs and worker acknowledgments', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    await expect(
      test.service.submit(caller(record, 'stranger'), worker.taskId, 'one', result)
    ).rejects.toThrow('not assigned');
    const receipt = await test.service.submit(worker, worker.taskId, 'one', result);
    await expect(
      test.service.submit(worker, worker.taskId, 'one', { ...result, summary: 'Changed' })
    ).rejects.toThrow('different content');
    await expect(test.service.acknowledge(worker, [receipt.eventId])).rejects.toThrow(
      'conversation in this main task workspace'
    );
  });

  it('serializes concurrent submissions and repairs a result saved before its status write failed', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    test.deps.setTaskStatus.mockRejectedValueOnce(new Error('Status write interrupted'));
    await expect(test.service.submit(worker, worker.taskId, 'first', result)).rejects.toThrow(
      'interrupted'
    );
    const receipts = await Promise.all([
      test.service.submit(worker, worker.taskId, 'first', result),
      test.service.submit(worker, worker.taskId, 'first', result),
    ]);
    expect(receipts[0]).toEqual(receipts[1]);
    expect((await test.service.getByTask(record.taskId))?.events).toHaveLength(1);
    expect(test.deps.setTaskStatus).toHaveBeenLastCalledWith(worker.taskId, 'review');
  });

  it('recovers queued but unacknowledged events and leaves acknowledged events consumed', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    const receipt = await test.service.submit(worker, worker.taskId, 'first', result);
    await test.service.deliverPending(record.id);
    test.deps.deliver.mockClear();
    const restarted = new CoordinatorService(test.deps);
    await restarted.recover();
    expect(test.deps.deliver).toHaveBeenCalledOnce();
    expect(test.deps.deliver.mock.calls[0][1]).toBe(receipt.eventId);
    await restarted.acknowledge(caller(record), [receipt.eventId]);
    test.deps.deliver.mockClear();
    await new CoordinatorService(test.deps).recover();
    expect(test.deps.deliver).not.toHaveBeenCalled();
  });

  it('preserves an early acknowledgment received before delivery confirms', async () => {
    const test = setup();
    const record = await assigned(test);
    test.deps.deliver.mockImplementation(async (_record, eventId) => {
      await test.service.acknowledge(caller(record), [eventId]);
    });
    await test.service.submit(caller(record, 'worker-task'), 'worker-task', 'first', result);
    await test.service.deliverPending(record.id);
    expect((await test.service.getByTask(record.taskId))?.events[0].state).toBe('acknowledged');
  });

  it('keeps durable review decisions when status projection fails and repairs them on restart', async () => {
    const test = setup();
    const record = await assigned(test);
    await test.service.submit(caller(record, 'worker-task'), 'worker-task', 'first', result);
    await test.service.deliverPending(record.id);
    test.deps.setTaskStatus.mockRejectedValueOnce(new Error('Status write interrupted'));
    await expect(test.service.review(record.id, 'worker-task', true, 'Checked', 1)).rejects.toThrow(
      'interrupted'
    );
    expect((await test.service.getByTask(record.taskId))?.tasks['worker-task'].state).toBe('done');
    await new CoordinatorService(test.deps).recover();
    expect(test.deps.setTaskStatus).toHaveBeenLastCalledWith('worker-task', 'done');
  });

  it('isolates malformed coordinator data during listing and recovery', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    test.records.set('broken', { version: 'unrecognized' } as unknown as Coordinator);
    expect(await test.service.list()).toEqual([record]);
    await test.service.recover();
    expect(test.deps.reportError).toHaveBeenCalledWith(expect.anything(), 'broken');
    expect(await test.service.getByTask(record.taskId)).toEqual(record);
  });

  it('switches the fallback notification receiver without rewriting frozen task routes', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    const first = await test.service.submit(worker, worker.taskId, 'first', result);
    await test.service.deliverPending(record.id);
    await test.service.acknowledge(caller(record), [first.eventId]);
    const second = await test.service.submit(worker, worker.taskId, 'second', {
      ...result,
      summary: 'Updated',
    });
    await test.service.deliverPending(record.id);
    test.deps.getConversation.mockResolvedValue({
      taskId: record.taskId,
      projectId: record.projectId,
      selection: { agent: 'codex' },
    });
    test.deps.deliver.mockClear();
    const switched = await test.service.bindConversation(record.id, 'replacement-main', true);
    await test.service.deliverPending(record.id);
    expect(switched.id).toBe(record.id);
    expect(switched.taskId).toBe(record.taskId);
    expect(switched.conversationId).toBe(record.conversationId);
    expect(switched.notificationConversationId).toBe('replacement-main');
    expect(switched.primary).toEqual({});
    expect(switched.tasks[worker.taskId].resultVersion).toBe(2);
    expect(test.deps.deliver).toHaveBeenCalledOnce();
    expect(test.deps.deliver.mock.calls[0][4]).toBe(record.conversationId);
    expect(test.deps.deliver.mock.calls[0][1]).toBe(second.eventId);
    await test.service.acknowledge(caller(record), [second.eventId]);
    await test.service.acknowledge({ ...caller(record), conversationId: 'replacement-main' }, [
      second.eventId,
    ]);
    const saved = await new CoordinatorService(test.deps).getByTask(record.taskId);
    expect(saved?.conversationId).toBe(record.conversationId);
    expect(saved?.notificationConversationId).toBe('replacement-main');
    expect(saved?.events.every((event) => event.state === 'acknowledged')).toBe(true);
  });

  it('keeps every main-task conversation authorized while the notification receiver changes', async () => {
    const test = setup();
    const record = await assigned(test);
    const receipt = await test.service.submit(
      caller(record, 'worker-task'),
      'worker-task',
      'first',
      result
    );
    await test.service.deliverPending(record.id);
    const entered = deferred<void>();
    const resume = deferred<void>();
    test.deps.getConversation.mockImplementation(async () => {
      entered.resolve();
      await resume.promise;
      return { taskId: record.taskId, projectId: record.projectId, selection: { agent: 'claude' } };
    });
    const switching = test.service.bindConversation(record.id, 'replacement-main', true);
    await entered.promise;
    const read = deferred<void>();
    vi.spyOn(test.deps.store, 'getAll').mockImplementationOnce(async () => {
      const snapshot = structuredClone(Object.fromEntries(test.records));
      read.resolve();
      return snapshot;
    });
    const acknowledgment = test.service.acknowledge(caller(record), [receipt.eventId]);
    await read.promise;
    resume.resolve();
    await switching;
    await acknowledgment;
    await test.service.review(
      record.id,
      'worker-task',
      true,
      'Main-task review',
      1,
      caller(record)
    );
    expect((await test.service.getByTask(record.taskId))?.events[0].state).toBe('acknowledged');
    expect((await test.service.getByTask(record.taskId))?.tasks['worker-task'].state).toBe('done');
  });

  it('rejects missing and foreign main conversations without changing the receiver', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    await expect(test.service.bindConversation(record.id, 'missing', true)).rejects.toThrow(
      'belonging to this main task workspace'
    );
    test.deps.getConversation.mockResolvedValue({
      taskId: 'foreign',
      projectId: record.projectId,
      selection: { agent: 'claude' },
    });
    await expect(test.service.bindConversation(record.id, 'foreign', true)).rejects.toThrow(
      'belonging to this main task workspace'
    );
    expect((await test.service.getByTask(record.taskId))?.conversationId).toBe(
      record.conversationId
    );
  });

  it('stores explicit worker grants and prevents children from expanding beyond their parent', async () => {
    const test = setup();
    const record = await assigned(test);
    const worker = caller(record, 'worker-task');
    await expect(test.service.assertDelegationGrants(worker, ['other'])).rejects.toThrow(
      'permission denied'
    );
    await test.service.registerDelegation(
      caller(record),
      {
        id: 'granted-worker',
        projectId: 'other',
        taskConfig: { version: '1', name: 'Granted' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'new-worktree' },
        },
      },
      ['project']
    );
    const granted = { ...caller(record, 'granted-worker'), projectId: 'other' };
    await test.service.assertDelegationGrants(granted, ['project']);
    await expect(test.service.assertDelegationGrants(granted, ['ungranted'])).rejects.toThrow(
      'permission denied'
    );
    const restored = new CoordinatorService(test.deps);
    expect(
      (await restored.getByTask(record.taskId))?.tasks['granted-worker'].grantedProjectIds
    ).toEqual(['project']);
    expect((await restored.getByTask(record.taskId))?.projectIds).toContain('other');
    await restored.update(record.id, {
      projectAccess: { mode: 'selected', projectIds: ['other'] },
      projectIds: ['project', 'other'],
    });
    expect(await restored.mayAccessProject(granted, 'project', 'delegate')).toBe(false);
    expect(
      await restored.mayAccessTask(granted, { id: 'granted-worker', projectId: 'other' }, 'control')
    ).toBe(true);
  });

  it('upgrades version 1 records and refuses to overwrite future coordination data', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    test.records.set(record.id, { ...record, version: '1' } as unknown as Coordinator);
    expect((await test.service.ensureProject('project')).version).toBe('15');
    await test.service.update(record.id, {
      projectAccess: { mode: 'selected', projectIds: ['project'] },
    });
    expect(test.records.get(record.id)?.version).toBe('15');
    test.records.set(record.id, { ...record, version: '99' } as unknown as Coordinator);
    await expect(test.service.update(record.id, { projectIds: [] })).rejects.toThrow(
      'future-version'
    );
    expect((test.records.get(record.id) as unknown as { version: string }).version).toBe('99');
  });

  it('creates independent cross-project main agents idempotently without allocating runtime resources', async () => {
    const test = setup();
    const project = await test.service.ensureProject('project');
    const input = {
      id: 'cross-request',
      name: 'Business integration',
      projectId: 'project',
      projectIds: ['other'],
      primary: { agent: 'opencode' },
    };
    const [one, two] = await Promise.all([
      test.service.createCrossProject(input),
      test.service.createCrossProject(input),
    ]);
    expect(two).toEqual(one);
    expect(one.kind).toBe('cross-project');
    expect(one.projectIds).toEqual(['other']);
    expect(one.taskId).not.toBe(project.taskId);
    expect(test.resources.prepare).not.toHaveBeenCalled();
    expect(test.deps.defaultAgent).not.toHaveBeenCalled();
    expect(test.deps.resolveSelection).not.toHaveBeenCalled();
    expect(
      (await test.service.list()).filter((record) => record.kind === 'cross-project')
    ).toHaveLength(1);
    await expect(test.service.createCrossProject({ ...input, name: 'Changed' })).rejects.toThrow(
      'different workspace parameters'
    );
    expect((await new CoordinatorService(test.deps).createCrossProject(input)).id).toBe(one.id);
  });

  it('creates a top-level main agent on the dedicated management project without business projects', async () => {
    const test = setup();
    const ensureMainAgentHostProject = vi.fn(async () => 'main-agent-host');
    const service = new CoordinatorService({ ...test.deps, ensureMainAgentHostProject });
    const record = await service.createCrossProject({
      id: 'standalone-workspace',
      name: '独立分析工作区',
      projectIds: [],
    });
    expect(record.projectId).toBe('main-agent-host');
    expect(record.projectIds).toEqual([]);
    expect(ensureMainAgentHostProject).toHaveBeenCalledOnce();
    expect(test.deps.assertProjectAvailable).toHaveBeenCalledWith('main-agent-host');
  });

  it('persists, injects, updates and repairs the protected workspace AGENTS.md', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-coordinator-context-'));
    try {
      const test = setup();
      const service = new CoordinatorService({
        ...test.deps,
        ensureMainAgentHostProject: async () => 'main-agent-host',
        agentFiles: new WorkspaceAgentFiles(root),
      });
      const record = await service.createCrossProject({
        id: 'protected-context',
        name: '跨仓库交付',
        purpose: '完成端到端交付',
        projectIds: ['portal'],
      });
      const first = await service.getWorkspaceAgentFile(record.id);
      expect(first.metadata.fileRevision).toBe(1);
      expect(first.content).toContain('完成端到端交付');
      await expect(service.createDocument(record.id, 'AGENTS.md')).rejects.toThrow(
        'protected-workspace-system-file'
      );
      await expect(
        service.writeDocument(record.id, { path: 'AGENTS.md', content: 'override' })
      ).rejects.toThrow('protected-workspace-system-file');
      await expect(
        service.commitDocuments(record.id, {
          paths: ['AGENTS.md'],
          message: 'override',
          expectedRevision: 'a'.repeat(40),
        })
      ).rejects.toThrow('protected-workspace-system-file');
      expect(await service.instructionsForTask(record.taskId)).toContain(
        '<emdash-workspace-agents file_revision="1"'
      );
      await service.registerDelegation(caller(record), {
        id: 'protected-context-worker',
        projectId: 'portal',
        taskConfig: { version: '1', name: '实现上下文注入' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'new-worktree' },
        },
      });
      expect(await service.instructionsForTask('protected-context-worker')).toContain(
        first.metadata.contentDigest
      );
      expect(
        (await service.getByTask(record.taskId))?.tasks['protected-context-worker'].workspaceContext
      ).toEqual({
        fileRevision: first.metadata.fileRevision,
        contentDigest: first.metadata.contentDigest,
      });

      await service.update(record.id, { name: '跨仓库交付第二阶段' });
      const second = await service.getWorkspaceAgentFile(record.id);
      expect(second.metadata.fileRevision).toBe(2);
      expect(second.content).toContain('跨仓库交付第二阶段');

      await chmod(second.absolutePath, 0o600);
      await writeFile(second.absolutePath, 'external edit', 'utf8');
      const repaired = await service.getWorkspaceAgentFile(record.id);
      expect(repaired.metadata.fileRevision).toBe(2);
      expect(repaired.metadata.lastRepairReason).toBe('digest-mismatch');
      expect(repaired.content).toContain('跨仓库交付第二阶段');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('migrates a legacy project workspace to the management repository and can roll it back', async () => {
    const test = setup();
    const service = new CoordinatorService({
      ...test.deps,
      ensureMainAgentHostProject: async () => 'main-agent-host',
    });
    const source = await service.ensureProject('project');
    await service.addWorkItem(source.id, {
      requestId: '650d464b-b47a-4faf-b56e-40c8f9ce1644',
      title: '保留的工作事项',
    });
    const migrated = await service.migrateToStandalone(
      source.id,
      '2cba810a-819e-4826-95d5-63e92c45cb84'
    );
    expect(migrated).toMatchObject({
      projectId: 'main-agent-host',
      migratedFromId: source.id,
      tasks: {},
    });
    expect(migrated.projectIds).toContain('project');
    expect((await service.getByTask(source.taskId))?.lifecycle.state).toBe('archived');
    const restored = await service.rollbackStandaloneMigration(migrated.id);
    expect(restored.id).toBe(source.id);
    expect(restored.lifecycle.state).toBe('active');
    expect((await service.getByTask(migrated.taskId))?.lifecycle.state).toBe('archived');
  });

  it('freezes project import parameters and keeps retry progress in workspace state', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const input = {
      requestId: '095c3ab9-390a-487a-a315-d8d92ef89c39',
      repositoryUrl: 'https://example.test/org/repo.git',
      name: 'repo',
      directory: 'repo-095c3ab9',
    };
    const prepared = await test.service.prepareProjectImport(record.id, input);
    expect(prepared.projectImports?.[input.requestId]).toMatchObject({
      state: 'cloning',
      progress: 0,
    });
    const failed = await test.service.updateProjectImport(record.id, input.requestId, {
      state: 'failed',
      progress: 35,
      error: 'network',
    });
    expect(failed.projectImports?.[input.requestId]).toMatchObject({
      state: 'failed',
      progress: 35,
    });
    await expect(
      test.service.prepareProjectImport(record.id, {
        ...input,
        repositoryUrl: 'https://changed.test/repo.git',
      })
    ).rejects.toThrow('different parameters');
    expect(
      (await test.service.prepareProjectImport(record.id, input)).projectImports?.[input.requestId]
    ).toMatchObject({ state: 'cloning', progress: 0 });
  });

  it('persists idempotent workspace work items separately from task results', async () => {
    const test = setup();
    const record = await test.service.createCrossProject({
      id: 'workspace',
      name: '分析缓存数据',
      purpose: '找出缓存命中率异常的原因',
      lifecycle: { kind: 'finite', state: 'active' },
      projectId: 'project',
      projectIds: [],
    });
    const input = {
      requestId: '5d5a4879-01a0-47d6-a65b-6af9709d3786',
      title: '核对统计口径',
      detail: '不创建代码任务',
    };
    const first = await test.service.addWorkItem(record.id, input);
    const repeated = await test.service.addWorkItem(record.id, input);
    expect(repeated.workItems).toEqual(first.workItems);
    expect(Object.keys(first.tasks)).toHaveLength(0);
    await expect(test.service.setLifecycleState(record.id, 'complete')).rejects.toThrow(
      'work items'
    );
    const done = await test.service.updateWorkItem(record.id, input.requestId, { state: 'done' });
    expect(done.workItems[input.requestId]).toMatchObject({
      state: 'done',
      resolvedAt: expect.any(Number),
    });
    const completed = await test.service.setLifecycleState(record.id, 'complete', '验收完成');
    expect(completed.lifecycle).toMatchObject({
      kind: 'finite',
      state: 'completed',
      completedAt: expect.any(Number),
    });
    expect(completed.completionReport).toMatchObject({
      summary: '验收完成',
      workItems: { total: 1, done: 1, deferred: 0, cancelled: 0 },
    });
    expect((await test.service.setLifecycleState(record.id, 'archive')).lifecycle.state).toBe(
      'archived'
    );
    expect((await test.service.setLifecycleState(record.id, 'restore')).lifecycle.state).toBe(
      'completed'
    );
  });

  it('completes and archives a finite workspace atomically', async () => {
    const test = setup();
    const record = await test.service.createCrossProject({
      id: 'complete-and-archive',
      name: '一次性工作',
      purpose: '完成后离开当前列表',
      lifecycle: { kind: 'finite', state: 'active' },
      projectId: 'project',
      projectIds: [],
    });
    const workItemId = '3f573bed-17f7-43a6-b266-b3fff3e8ccfd';
    await test.service.addWorkItem(record.id, { requestId: workItemId, title: '验收' });
    await expect(test.service.completeAndArchive(record.id)).rejects.toThrow('工作项');
    expect(test.records.get(record.id)?.lifecycle.state).toBe('active');
    await test.service.updateWorkItem(record.id, workItemId, { state: 'done' });
    const archived = await test.service.completeAndArchive(record.id, '本轮验收通过');
    expect(archived.lifecycle).toMatchObject({
      kind: 'finite',
      state: 'archived',
      archivedFrom: 'completed',
      completionNote: '本轮验收通过',
    });
    expect(archived.completionReport?.summary).toBe('本轮验收通过');
    expect((await test.service.setLifecycleState(record.id, 'restore')).lifecycle.state).toBe(
      'completed'
    );
  });

  it('moves only inactive workspaces to recoverable trash', async () => {
    const test = setup();
    const main = await assigned(test);
    await expect(test.service.trash(main.id)).rejects.toThrow('执行任务');
    expect(test.records.get(main.id)?.deletedAt).toBeUndefined();
    const stored = test.records.get(main.id)!;
    stored.tasks['worker-task'].state = 'done';
    stored.events.push({
      id: 'result-event',
      taskId: 'worker-task',
      version: 1,
      result,
      state: 'pending',
    });
    test.records.set(main.id, stored);
    await expect(test.service.trash(main.id)).rejects.toThrow('任务结果');
    stored.events[0].state = 'acknowledged';
    test.records.set(main.id, stored);
    const trashed = await test.service.trash(main.id);
    expect(trashed.deletedAt).toEqual(expect.any(Number));
    expect(await test.service.list()).toEqual([]);
    expect(await test.service.list({ includeDeleted: true })).toHaveLength(1);
    await expect(test.service.open(main.id)).rejects.toThrow('Trash');
    const restored = await test.service.restoreTrash(main.id);
    expect(restored.deletedAt).toBeUndefined();
    expect(await test.service.list()).toHaveLength(1);
  });

  it('repairs missing delegated tasks so stale assignments no longer block cleanup', async () => {
    const test = setup();
    const main = await assigned(test);
    vi.mocked(test.deps.getTask).mockImplementation(async (id) =>
      id === main.taskId
        ? {
            id,
            projectId: main.projectId,
            name: main.name,
            type: 'coordination',
            archivedAt: undefined,
          }
        : null
    );

    await new CoordinatorService(test.deps).recover();

    const repaired = await test.service.getByTask(main.taskId);
    expect(repaired?.tasks['worker-task']).toMatchObject({
      state: 'cancelled',
      blockedReason: 'Task record no longer exists.',
    });
    await expect(test.service.trash(main.id)).resolves.toMatchObject({
      deletedAt: expect.any(Number),
    });
  });

  it('permanently deletes the main workspace and optionally cascades to real child tasks', async () => {
    const test = setup();
    const main = await assigned(test);

    const preview = await test.service.permanentDeletePreview(main.id);
    expect(preview).toMatchObject({
      coordinatorId: main.id,
      staleTaskCount: 0,
      mainTask: null,
      childTasks: [{ taskId: 'worker-task', hasDeletableBranch: true }],
    });

    await test.service.permanentlyDelete(main.id, {
      deleteChildren: true,
      deleteChildBranches: true,
    });

    expect(test.deps.taskDeletion.deleteTask).toHaveBeenCalledWith('project', 'worker-task', {
      deleteWorktree: true,
      deleteBranch: true,
      deleteConversations: true,
    });
    expect(test.deps.taskDeletion.deleteCoordinationTask).not.toHaveBeenCalled();
    expect(test.records.has(main.id)).toBe(false);
  });

  it('preserves child tasks when permanent deletion cascade is declined', async () => {
    const test = setup();
    const main = await assigned(test);

    await test.service.permanentlyDelete(main.id, {
      deleteChildren: false,
      deleteChildBranches: false,
    });

    expect(test.deps.taskDeletion.deleteTask).not.toHaveBeenCalled();
    expect(test.deps.taskDeletion.deleteCoordinationTask).not.toHaveBeenCalled();
    expect(test.records.has(main.id)).toBe(false);
  });

  it('runs a user-triggered experience optimization through validation and experience review', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const runId = 'e9c95a1f-2663-4ca0-a15f-c23058d64f98';
    const created = await test.service.createOptimizationRun(record.id, {
      requestId: runId,
      conversationId: record.conversationId,
      executionMode: 'automatic',
      experienceConfirmation: 'user',
      objective: '让任务身份更清楚',
      observedProblem: '主任务和执行任务难以区分',
      capturedContext: {
        surface: 'task-overview',
        selectedEntityRefs: ['task:one'],
        logRefs: [],
      },
      baseline: { appVersion: '1.2.11', liveRevision: 'abc1234' },
      risk: { level: 'low', reasons: [], requiresUserConfirmation: false },
    });
    const run = created.optimizationRuns[runId];
    expect(run.state).toBe('captured');
    expect(created.workItems[run.workItemId]).toMatchObject({
      kind: 'experience-improvement',
      state: 'open',
    });
    expect(
      (
        await test.service.createOptimizationRun(record.id, {
          requestId: runId,
          conversationId: record.conversationId,
          executionMode: 'automatic',
          experienceConfirmation: 'user',
          objective: '让任务身份更清楚',
          observedProblem: '主任务和执行任务难以区分',
          capturedContext: { selectedEntityRefs: [], logRefs: [] },
          baseline: { appVersion: '1.2.11' },
          risk: { level: 'low', reasons: [], requiresUserConfirmation: false },
        })
      ).optimizationRuns[runId].id
    ).toBe(runId);
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'investigating' });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'planning' });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'implementing' });
    await test.service.registerDelegation(
      caller(record),
      {
        id: 'optimization-task',
        projectId: 'project',
        taskConfig: { version: '1', name: '优化任务' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'new-worktree' },
        },
      },
      [],
      [],
      [],
      runId
    );
    await test.service.markTaskCreated('optimization-task');
    await test.service.submit(
      caller(record, 'optimization-task'),
      'optimization-task',
      'result-1',
      result
    );
    const validated = await test.service.review(
      record.id,
      'optimization-task',
      true,
      '已检查实现和测试',
      1
    );
    expect(validated.optimizationRuns[runId]).toMatchObject({
      state: 'validating',
      taskIds: ['optimization-task'],
      acceptedResultVersions: [{ taskId: 'optimization-task', version: 1 }],
    });
    expect(validated.workItems[run.workItemId].taskIds).toEqual(['optimization-task']);
    await expect(
      test.service.transitionOptimizationRun(record.id, runId, { state: 'ready_to_apply' })
    ).rejects.toThrow('Technical validation');
    await test.service.transitionOptimizationRun(record.id, runId, {
      state: 'ready_to_apply',
      technicalValidationPassed: true,
    });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'applying' });
    await test.service.transitionOptimizationRun(record.id, runId, {
      state: 'observing',
      technicalValidationPassed: true,
      userDecision: 'pending',
    });
    const accepted = await test.service.transitionOptimizationRun(record.id, runId, {
      state: 'accepted',
      userDecision: 'accepted',
    });
    expect(accepted.workItems[run.workItemId]).toMatchObject({
      state: 'done',
      resolvedAt: expect.any(Number),
    });
  });

  it('requires approval for high-risk optimization and a backup for data promotions', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const runId = '877e303c-a9e0-4df5-a423-835152425692';
    await test.service.createOptimizationRun(record.id, {
      requestId: runId,
      conversationId: record.conversationId,
      executionMode: 'automatic',
      experienceConfirmation: 'user',
      objective: '迁移数据',
      observedProblem: '旧结构需要更新',
      capturedContext: { selectedEntityRefs: [], logRefs: [] },
      baseline: { appVersion: '1.2.11' },
      risk: {
        level: 'high',
        reasons: ['数据库结构变化'],
        requiresUserConfirmation: true,
      },
    });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'investigating' });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'planning' });
    await expect(
      test.service.transitionOptimizationRun(record.id, runId, { state: 'implementing' })
    ).rejects.toThrow('requires explicit approval');
    await test.service.transitionOptimizationRun(record.id, runId, {
      state: 'waiting_for_approval',
    });
    await test.service.transitionOptimizationRun(record.id, runId, { state: 'implementing' });
    await expect(
      test.service.recordLivePromotion(record.id, {
        id: '730196c5-11b2-4c21-af61-b766d85da977',
        optimizationRunId: runId,
        fromRevision: 'abc1234',
        toRevision: 'def5678',
        commits: [{ projectId: 'project', taskId: 'task', hash: 'def5678' }],
        changeClass: 'data-migration',
        checks: [{ command: 'pnpm test:migrations', passed: true }],
        state: 'prepared',
      })
    ).rejects.toThrow('backup set');
  });

  it('deduplicates local suggestions and accepts them only through an optimization run', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const firstId = 'd6dabd82-c4b2-413b-85e9-ed76999ba1c8';
    const secondId = '47769d41-ad9e-49b0-8302-cce659fc9a5e';
    const suggestion = {
      fingerprint: 'repeat:task-recovery',
      title: '补充失败恢复入口',
      observedPattern: '同一任务连续失败后需要重复寻找恢复按钮',
      proposedOutcome: '在失败状态直接显示恢复动作',
      evidenceRefs: ['event:failure-one'],
      confidence: 'high' as const,
    };
    await test.service.addOptimizationSuggestion(record.id, {
      requestId: firstId,
      ...suggestion,
    });
    const deduplicated = await test.service.addOptimizationSuggestion(record.id, {
      requestId: secondId,
      ...suggestion,
    });
    expect(Object.keys(deduplicated.optimizationSuggestions)).toEqual([firstId]);
    const runId = 'bd43a6c1-82dc-4487-9a9b-63d458029783';
    const accepted = await test.service.createOptimizationRun(record.id, {
      requestId: runId,
      conversationId: record.conversationId,
      suggestionId: firstId,
      executionMode: 'automatic',
      experienceConfirmation: 'user',
      objective: suggestion.proposedOutcome,
      observedProblem: suggestion.observedPattern,
      capturedContext: { selectedEntityRefs: [], logRefs: [] },
      baseline: { appVersion: '1.2.11' },
      risk: { level: 'low', reasons: [], requiresUserConfirmation: false },
    });
    expect(accepted.optimizationSuggestions[firstId]).toMatchObject({
      state: 'accepted',
      runId,
      workItemId: expect.any(String),
    });
  });

  it('checkpoints and pauses ongoing work without completing it', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    const checkpoint = await test.service.checkpoint(
      record.id,
      '44dcf9f7-7398-47fa-bf1d-5bc65e78651b',
      '第一阶段'
    );
    expect(checkpoint.lifecycle).toMatchObject({
      kind: 'ongoing',
      state: 'active',
      lastCheckpointAt: expect.any(Number),
    });
    expect(checkpoint.checkpoints).toHaveLength(1);
    expect(
      (await test.service.checkpoint(record.id, '44dcf9f7-7398-47fa-bf1d-5bc65e78651b', '第一阶段'))
        .checkpoints
    ).toHaveLength(1);
    expect((await test.service.setLifecycleState(record.id, 'pause')).lifecycle.state).toBe(
      'paused'
    );
    expect((await test.service.setLifecycleState(record.id, 'resume')).lifecycle.state).toBe(
      'active'
    );
    await expect(test.service.setLifecycleState(record.id, 'complete')).rejects.toThrow(
      'checkpoints'
    );
  });

  it('transfers one owner atomically, preserves result history and redirects unconfirmed events', async () => {
    const test = setup();
    const source = await assigned(test);
    const destination = await test.service.ensureProject('other');
    const receipt = await test.service.submit(
      caller(source, 'worker-task'),
      'worker-task',
      'first',
      result
    );
    await test.service.deliverPending(source.id);
    const switched = await test.service.takeOverTask(
      destination.id,
      'worker-task',
      source.id,
      caller(destination)
    );
    test.deps.getConversation.mockResolvedValue({
      taskId: destination.taskId,
      projectId: destination.projectId,
      selection: { agent: 'claude' },
    });
    await test.service.bindConversation(destination.id, destination.conversationId, true);
    await test.service.deliverPending(destination.id);
    expect((await test.service.getByTask(source.taskId))?.tasks['worker-task']).toBeUndefined();
    expect(switched.tasks['worker-task'].result).toEqual(result);
    expect(switched.tasks['worker-task'].ownershipHistory).toEqual([
      { from: source.id, to: destination.id, at: expect.any(Number) },
    ]);
    expect((await test.service.getByTask(source.taskId))?.events).toEqual([]);
    expect(test.deps.store.setManyOrThrow).toHaveBeenCalledOnce();
    expect(test.deps.deliver.mock.calls.at(-1)?.[0].id).toBe(destination.id);
    await expect(test.service.acknowledge(caller(source), [receipt.eventId])).rejects.toThrow(
      'Unknown result'
    );
    await test.service.acknowledge(caller(destination), [receipt.eventId]);
    await expect(
      test.service.review(source.id, 'worker-task', true, 'Old owner', 1, caller(source))
    ).rejects.toThrow('no submitted result');
    await test.service.review(
      destination.id,
      'worker-task',
      true,
      'Checked',
      1,
      caller(destination)
    );
    expect(
      (await test.service.takeOverTask(destination.id, 'worker-task', source.id)).tasks[
        'worker-task'
      ].ownershipHistory
    ).toHaveLength(1);
  });

  it('allows only one concurrent destination to acquire a task with the expected owner', async () => {
    const test = setup();
    const source = await assigned(test);
    const one = await test.service.ensureProject('one');
    const two = await test.service.ensureProject('two');
    const outcomes = await Promise.allSettled([
      test.service.takeOverTask(one.id, 'worker-task', source.id),
      test.service.takeOverTask(two.id, 'worker-task', source.id),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(
      (await test.service.list()).filter((record) => record.tasks['worker-task'])
    ).toHaveLength(1);
  });

  it('leaves the source owner untouched when the atomic commit fails', async () => {
    const test = setup();
    const source = await assigned(test);
    const destination = await test.service.ensureProject('other');
    test.deps.store.setManyOrThrow.mockRejectedValueOnce(new Error('Commit failed'));
    await expect(
      test.service.takeOverTask(destination.id, 'worker-task', source.id)
    ).rejects.toThrow('Commit failed');
    expect((await test.service.getByTask(source.taskId))?.tasks['worker-task']).toBeDefined();
    expect(
      (await test.service.getByTask(destination.taskId))?.tasks['worker-task']
    ).toBeUndefined();
  });

  it('rejects stale owners, foreign callers, unavailable tasks and disallowed projects', async () => {
    const test = setup();
    const source = await assigned(test);
    const destination = await test.service.ensureProject('other');
    await expect(test.service.takeOverTask(destination.id, 'worker-task', null)).rejects.toThrow(
      'owner changed'
    );
    await expect(
      test.service.takeOverTask(destination.id, 'worker-task', source.id, caller(source))
    ).rejects.toThrow('conversation in this main task workspace');
    await expect(test.service.takeOverTask(destination.id, 'missing', null)).rejects.toThrow(
      'unavailable'
    );
    await test.service.update(destination.id, {
      projectAccess: { mode: 'selected', projectIds: [] },
    });
    await expect(
      test.service.takeOverTask(destination.id, 'worker-task', source.id)
    ).rejects.toThrow('permission denied');
    test.deps.getTask.mockResolvedValueOnce({
      id: 'automation',
      projectId: 'project',
      name: 'Run',
      type: 'automation-run',
    });
    await expect(test.service.takeOverTask(destination.id, 'automation', null)).rejects.toThrow(
      'automation runs'
    );
  });

  it('never treats an unreadable main or task owner as an ordinary unscoped caller', async () => {
    const test = setup();
    const source = await assigned(test);
    test.records.set(source.id, {
      ...test.records.get(source.id)!,
      version: '99',
    } as unknown as Coordinator);
    await expect(
      test.service.mayAccessProject(caller(source), 'project', 'delegate')
    ).rejects.toThrow('future-version');
    const ordinary = { ...caller(source), taskId: 'ordinary' };
    await expect(
      test.service.mayAccessTask(ordinary, { id: 'worker-task', projectId: 'project' }, 'control')
    ).rejects.toThrow('future-version');
  });

  it('adopts an unowned code task without creating a workspace or restarting its agent', async () => {
    const test = setup();
    const destination = await test.service.ensureProject('project');
    test.deps.getTask.mockResolvedValue({
      id: 'unowned',
      projectId: 'project',
      name: 'Existing code task',
      type: 'task',
    });
    const adopted = await test.service.takeOverTask(destination.id, 'unowned', null);
    expect(adopted.tasks.unowned.name).toBe('Existing code task');
    expect(adopted.tasks.unowned.ownershipHistory?.[0].from).toBeNull();
    expect(test.resources.create).not.toHaveBeenCalled();
    expect(test.resources.start).not.toHaveBeenCalled();
  });

  it('rechecks the target project when a prepared worker delegation is registered after its grants change', async () => {
    const test = setup();
    const record = await assigned(test);
    const stored = test.records.get(record.id)!;
    stored.tasks['worker-task'].grantedProjectIds = [];
    await expect(
      test.service.registerDelegation(caller(record, 'worker-task'), {
        id: 'late-child',
        projectId: 'other',
        taskConfig: { version: '1', name: 'Late child' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'new-worktree' },
        },
      })
    ).rejects.toThrow('permission denied');
    expect((await test.service.getByTask(record.taskId))?.tasks['late-child']).toBeUndefined();
  });

  it('uses the configured default worker agent independently of the primary agent', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    await test.service.update(record.id, { primary: { agent: 'opencode' } });
    expect(
      await test.service.defaultsForCaller({ ...caller(record), providerId: 'opencode' })
    ).toEqual({ agent: 'claude' });
    expect(await test.service.defaultsForCaller(caller(record, 'ordinary'))).toEqual({});
    const preview = await test.service.selectionOptions(record.id, {});
    expect(preview.values.agent).toBe('claude');
  });

  it('does not persist workspace-level delegation defaults', async () => {
    const test = setup();
    const record = await test.service.ensureProject('project');
    await test.service.update(record.id, {
      delegationDefaults: { agent: 'codex', effort: 'high', model: 'code' },
    });
    expect(await test.service.defaultsForCaller(caller(record))).toEqual({ agent: 'claude' });
    expect((await test.service.getByTask(record.taskId))?.primary.agent).toBeUndefined();
  });
});

describe('prerequisite result scheduling', () => {
  const plan = (id: string, projectId = 'project') => ({
    id,
    projectId,
    taskConfig: { version: '1' as const, name: id },
    workspaceConfig: {
      version: '2' as const,
      git: { kind: 'none' as const },
      workspace: { kind: 'new-worktree' as const },
    },
  });
  it('holds resources until review and freezes the accepted result version across recovery', async () => {
    const test = setup();
    const main = await assigned(test);
    await test.service.registerDelegation(caller(main), plan('dependent'), [], ['worker-task']);
    expect(await test.service.plannedTasks('project')).toMatchObject([
      { taskId: 'dependent', taskCreated: false },
    ]);
    expect(await test.service.dependencyGate('dependent')).toContain('Waiting for review');
    await expect(
      test.service.submit(caller(main, 'dependent'), 'dependent', 'premature', result)
    ).rejects.toThrow('not been created');
    await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'first', result);
    expect(await test.service.dependencyGate('dependent')).toContain('Waiting for review');
    await test.service.review(main.id, 'worker-task', false, 'Fix tests', 1);
    expect(await test.service.dependencyGate('dependent')).toContain('Waiting for review');
    await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'second', {
      ...result,
      commits: ['verified'],
    });
    await test.service.review(main.id, 'worker-task', true, 'Checked', 2);
    expect(await new CoordinatorService(test.deps).dependencyGate('dependent')).toBeNull();
    expect((await test.service.getTaskCoordination('dependent'))?.assignment).toMatchObject({
      state: 'assigned',
      taskCreated: false,
      dependencyResults: [
        { taskId: 'worker-task', projectId: 'project', version: 2, commits: ['verified'] },
      ],
    });
    expect(await test.service.instructionsForTask('dependent')).toContain('verified');
    await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'third', {
      ...result,
      commits: ['another'],
    });
    expect(await test.service.dependencyGate('dependent')).toBeNull();
    expect(
      (await test.service.getTaskCoordination('dependent'))?.assignment?.dependencyResults?.[0]
        .version
    ).toBe(2);
    expect(test.resources.create).not.toHaveBeenCalled();
    expect(test.resources.start).not.toHaveBeenCalled();
  });
  it('rejects unknown, self, cyclic and unauthorized prerequisite references', async () => {
    const test = setup();
    const main = await assigned(test);
    await expect(
      test.service.registerDelegation(caller(main), plan('missing'), [], ['unknown'])
    ).rejects.toThrow('existing coordinated task');
    await expect(
      test.service.registerDelegation(caller(main), plan('self'), [], ['self'])
    ).rejects.toThrow('existing coordinated task');
    const stored = test.records.get(main.id)!;
    stored.tasks['worker-task'].dependsOn = ['cyclic'];
    test.records.set(main.id, stored);
    await expect(
      test.service.registerDelegation(caller(main), plan('cyclic'), [], ['worker-task'])
    ).rejects.toThrow('cycle');
    const other = await test.service.ensureProject('other');
    await test.service.registerDelegation(caller(other), plan('foreign', 'other'));
    await test.service.update(main.id, {
      projectAccess: { mode: 'selected', projectIds: ['project'] },
    });
    await expect(
      test.service.registerDelegation(caller(main), plan('unauthorized'), [], ['foreign'])
    ).rejects.toThrow('permission denied');
    await expect(
      test.service.registerDelegation(
        { ...caller(main), taskId: 'ordinary', conversationId: 'ordinary' },
        plan('ordinary'),
        [],
        ['worker-task']
      )
    ).rejects.toThrow('responsible main task workspace');
    expect((await test.service.getByTask(main.taskId))?.tasks.missing).toBeUndefined();
  });
  it('does not release a dependent task when the approved prerequisite was deleted', async () => {
    const test = setup();
    const main = await assigned(test);
    await test.service.registerDelegation(caller(main), plan('dependent'), [], ['worker-task']);
    await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'result', result);
    await test.service.review(main.id, 'worker-task', true, 'Checked', 1);
    test.deps.getTask.mockResolvedValue(null);
    expect(await test.service.dependencyGate('dependent')).toContain('unavailable');
    expect((await test.service.getTaskCoordination('dependent'))?.assignment?.state).toBe(
      'blocked'
    );
  });
  it('transfers a planned task without runtime resources and recovers using its current owner', async () => {
    const test = setup();
    const main = await assigned(test);
    await test.service.registerDelegation(
      caller(main),
      plan('dependent'),
      ['project'],
      ['worker-task']
    );
    const target = await test.service.ensureProject('target');
    test.deps.getTask.mockImplementation(async (id) =>
      id === 'worker-task' ? { id, projectId: 'project', name: id, type: 'task' } : null
    );
    expect((await test.service.inspectTask(target.id, 'dependent')).ownerId).toBe(main.id);
    await test.service.takeOverTask(target.id, 'dependent', main.id, caller(target));
    const restored = new CoordinatorService(test.deps);
    expect(await restored.recoveryContext('dependent', caller(main))).toMatchObject({
      caller: { conversationId: target.conversationId, taskId: target.taskId },
      projectGrants: ['project'],
    });
    await restored.markTaskCreated('dependent');
    expect((await restored.getTaskCoordination('dependent'))?.assignment?.taskCreated).toBe(true);
    expect(test.resources.create).not.toHaveBeenCalled();
  });
});

it('keeps cancelled plans blocked after review, restart and repeated cancellation', async () => {
  const test = setup();
  const main = await assigned(test);
  await test.service.registerDelegation(
    caller(main),
    {
      id: 'cancelled',
      projectId: 'project',
      taskConfig: { version: '1', name: 'Cancel me' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    },
    [],
    ['worker-task']
  );
  await test.service.cancelPendingTask(main.id, 'cancelled', {
    ...caller(main),
    conversationId: 'another-main-task-conversation',
  });
  await test.service.cancelPendingTask(main.id, 'cancelled', caller(main));
  await test.service.cancelPendingTask(main.id, 'cancelled', caller(main));
  await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'result', result);
  await test.service.review(main.id, 'worker-task', true, 'Checked', 1);
  expect(await new CoordinatorService(test.deps).dependencyGate('cancelled')).toContain(
    'cancelled'
  );
  expect((await test.service.getTaskCoordination('cancelled'))?.assignment?.state).toBe(
    'cancelled'
  );
  expect(test.resources.create).not.toHaveBeenCalled();
});

it('does not admit a planned dependency after the main agent project scope narrows', async () => {
  const test = setup();
  const main = await assigned(test);
  const other = await test.service.ensureProject('other');
  await test.service.registerDelegation(
    caller(other),
    {
      id: 'dependent',
      projectId: 'other',
      taskConfig: { version: '1', name: 'Dependent' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    },
    [],
    ['worker-task']
  );
  await test.service.submit(caller(main, 'worker-task'), 'worker-task', 'result', result);
  await test.service.review(main.id, 'worker-task', true, 'Checked', 1);
  await test.service.update(other.id, {
    projectAccess: { mode: 'selected', projectIds: ['other'] },
  });
  expect(await test.service.dependencyGate('dependent')).toContain('outside');
  await test.service.update(other.id, { projectAccess: { mode: 'all' } });
  expect(await test.service.dependencyGate('dependent')).toBeNull();
  await expect(test.service.cancelPendingTask(other.id, 'dependent')).rejects.toThrow('admitted');
});

it('allows explicit user handling of an undelivered result without completing or replaying the task', async () => {
  const test = setup();
  const main = await assigned(test);
  test.deps.deliver.mockRejectedValue(new Error('Terminal main requires manual delivery'));
  const receipt = await test.service.submit(
    caller(main, 'worker-task'),
    'worker-task',
    'result',
    result
  );
  await test.service.deliverPending(main.id);
  await test.service.resolveResultEventForUser(main.id, receipt.eventId);
  await test.service.resolveResultEventForUser(main.id, receipt.eventId);
  test.deps.deliver.mockClear();
  await new CoordinatorService(test.deps).recover();
  const restored = await test.service.getByTask(main.taskId);
  expect(restored?.tasks['worker-task'].state).toBe('review');
  expect(restored?.events[0]).toMatchObject({ state: 'acknowledged', error: undefined });
  expect(test.deps.deliver).not.toHaveBeenCalled();
  await expect(test.service.resolveResultEventForUser(main.id, 'foreign-event')).rejects.toThrow(
    'no longer assigned'
  );
});

it('preserves a legacy main checkout until its separate document migration runs', async () => {
  const test = setup();
  const first = await test.service.openProject('project');
  const legacy = await seedLegacyRuntime(test, first);
  legacy.params.workspaceConfig.git = {
    kind: 'create-branch',
    branchName: `emdash/manage/${first.taskId}`,
    fromBranch: { type: 'local', branch: 'main' },
  };
  const raw = test.records.get(first.id)!;
  raw.params = legacy.params;
  test.records.set(first.id, { ...raw, version: '4' } as unknown as Coordinator);
  vi.mocked(test.resources.prepare).mockClear();
  vi.mocked(test.resources.create).mockClear();
  const reopened = await new CoordinatorService(test.deps).open(first.id);
  expect(reopened.version).toBe('15');
  expect(reopened.legacyRuntime?.params?.workspaceConfig.git).toEqual(
    legacy.params.workspaceConfig.git
  );
  expect(reopened.taskId).toBe(legacy.taskId);
  expect(reopened.conversationId).toBe(legacy.conversationId);
  expect(reopened.runtimeMigrationAudit).toMatchObject({
    targetVersion: '15',
    legacyRuntimePreserved: true,
    legacyConversationBindingsPreserved: 1,
  });
  expect(test.resources.prepare).not.toHaveBeenCalled();
  expect(test.resources.create).not.toHaveBeenCalled();
  await test.service.update(first.id, { purpose: '触发只写 v15' });
  const persisted = test.records.get(first.id) as Coordinator & Record<string, unknown>;
  expect(persisted.version).toBe('15');
  expect(persisted).not.toHaveProperty('taskId');
  expect(persisted).not.toHaveProperty('conversationId');
  expect(persisted).not.toHaveProperty('primary');
  expect(persisted).not.toHaveProperty('delegationDefaults');
  expect(persisted).not.toHaveProperty('params');
});

it('preserves a directory main workspace and its conversation across opening and service recovery', async () => {
  const test = setup();
  const record = await test.service.ensureProject('directory');
  const legacy = await seedLegacyRuntime(test, record, {
    version: '2',
    git: { kind: 'none' },
    workspace: { kind: 'repository-instance', workspaceId: 'directory-root' },
  });
  vi.mocked(test.resources.prepare).mockClear();
  const first = await test.service.open(record.id);
  const restored = await new CoordinatorService(test.deps).open(record.id);
  expect(first.legacyRuntime?.params?.workspaceConfig).toEqual(legacy.params.workspaceConfig);
  expect(restored).toEqual(first);
  expect(first.legacyRuntime?.params?.taskConfig.initialConversation?.initialQueue).toBeUndefined();
  expect(test.resources.create).not.toHaveBeenCalled();
  expect(test.resources.start).not.toHaveBeenCalled();
});

describe('management document authorization', () => {
  it('cancels an incomplete storage setup without contacting its unavailable host or clearing ready documents', async () => {
    const test = setup();
    const main = await test.service.openProject('directory');
    const legacy = await seedLegacyRuntime(test, main, {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'directory-root' },
    });
    const saved = await test.service.open(main.id);
    const sourceParams = structuredClone(legacy.params);
    const storage: DocumentStorage = {
      projectId: 'unavailable-project',
      taskId: 'pending-documents',
      state: 'preparing',
      params: {
        ...structuredClone(sourceParams),
        id: 'pending-documents',
        projectId: 'unavailable-project',
        taskConfig: { version: '1', name: 'Documents', role: 'coordination' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'management', branchName: 'emdash/manage/pending-documents' },
          workspace: { kind: 'new-worktree' },
        },
      },
    };
    saved.documentStorage = storage;
    await test.deps.store.setOrThrow(saved.id, saved);
    vi.mocked(test.resources.activate).mockClear();
    await expect(test.service.cancelDocumentStorageSetup(main.id, 'superseded')).rejects.toThrow(
      'changed'
    );
    const cancelled = await test.service.cancelDocumentStorageSetup(main.id, storage.taskId);
    expect(cancelled.documentStorage).toBeUndefined();
    expect(cancelled.documentStorageHistory).toEqual([storage]);
    expect(cancelled.legacyRuntime?.params).toEqual(sourceParams);
    expect(test.resources.activate).not.toHaveBeenCalled();
    expect(test.resources.start).not.toHaveBeenCalled();
    const repeated = await test.service.cancelDocumentStorageSetup(main.id, storage.taskId);
    expect(repeated.documentStorageHistory).toHaveLength(1);
    test.records.set(saved.id, { ...saved, documentStorage: { ...storage, state: 'ready' } });
    await expect(test.service.cancelDocumentStorageSetup(main.id, storage.taskId)).rejects.toThrow(
      'migration'
    );
  });

  it('sets up independent Git storage for a directory main, resuming the same resources after interruption', async () => {
    const test = setup();
    const main = await test.service.openProject('directory');
    await seedLegacyRuntime(test, main, {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'directory-root' },
    });
    const saved = await test.service.open(main.id);
    const original = structuredClone(saved);
    vi.mocked(test.resources.prepare).mockImplementation(async (_caller, request, ids) => ({
      id: ids.taskId,
      projectId: request.projectId!,
      taskConfig: { version: '1', name: request.name },
      workspaceConfig: {
        version: '2',
        git: { kind: 'management', branchName: `emdash/manage/${ids.taskId}` },
        workspace: { kind: 'new-worktree' },
      },
    }));
    vi.mocked(test.resources.activate).mockRejectedValueOnce(new Error('Host disconnected'));
    await expect(test.service.createDocumentStorage(main.id, 'git-project')).rejects.toThrow(
      'Host disconnected'
    );
    const pending = test.records.get(main.id)?.documentStorage;
    expect(pending?.state).toBe('preparing');
    await expect(test.service.createDocumentStorage(main.id, 'other-project')).rejects.toThrow(
      'migration'
    );
    const restarted = new CoordinatorService(test.deps);
    const restored = await restarted.createDocumentStorage(main.id, 'git-project');
    expect(restored.documentStorage).toMatchObject({
      projectId: 'git-project',
      taskId: pending?.taskId,
      state: 'ready',
    });
    expect(restored.documentStorage?.params.taskConfig.role).toBe('coordination');
    expect(restored.documentStorage?.params.taskConfig.initialConversation).toBeUndefined();
    expect(restored.legacyRuntime?.params).toEqual(original.legacyRuntime?.params);
    expect(restored.taskId).toBe(original.taskId);
    expect(restored.conversationId).toBe(original.conversationId);
    expect(restored.tasks).toEqual(original.tasks);
    expect(test.resources.create).toHaveBeenCalledOnce();
    expect(test.resources.prepare).toHaveBeenCalledTimes(2);
    expect(test.resources.start).not.toHaveBeenCalled();
    await restarted.createDocumentStorage(main.id, 'git-project');
    expect(test.resources.create).toHaveBeenCalledOnce();
    test.deps.assertProjectAvailable.mockImplementation(async (id?: string) => {
      if (id === 'git-project') throw new Error('Storage project archived');
    });
    const describe = vi.fn();
    const documentService = new CoordinatorService({
      ...test.deps,
      documents: { describe, create: vi.fn(), read: vi.fn() },
    });
    await expect(documentService.documentWorkspace(main.id)).rejects.toThrow(
      'Storage project archived'
    );
    expect(describe).not.toHaveBeenCalled();
    expect(test.records.get(main.id)?.documentStorage?.projectId).toBe('git-project');
  });

  it('allows every main-task conversation, but no worker, to write shared documents', async () => {
    const test = setup();
    const main = await assigned(test);
    const write = vi.fn(async () => ({
      coordinatorId: main.id,
      workspaceId: 'docs',
      path: 'plan.md',
      content: 'saved',
      revision: 'disk:etag',
    }));
    const service = new CoordinatorService({
      ...test.deps,
      documents: { write, read: vi.fn(), create: vi.fn(), describe: vi.fn() },
    });
    const input = { path: 'plan.md', content: 'saved' };
    await expect(
      service.writeDocument(main.id, input, caller(main, 'worker-task'))
    ).rejects.toThrow('conversation in this main task workspace');
    await service.writeDocument(main.id, input, {
      ...caller(main),
      conversationId: 'another-main-task-conversation',
    });
    await service.writeDocument(main.id, input, caller(main));
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('requires migration rather than replacing a management checkout with empty storage', async () => {
    const test = setup();
    const main = await test.service.openProject('project');
    await seedLegacyRuntime(test, main);
    vi.mocked(test.resources.prepare).mockClear();
    const prepared = vi.mocked(test.resources.prepare).mock.calls.length;
    await expect(test.service.createDocumentStorage(main.id, 'other-project')).rejects.toThrow(
      'migration'
    );
    expect(test.resources.prepare).toHaveBeenCalledTimes(prepared);
    expect((await test.service.getByTask(main.taskId))?.documentStorage).toBeUndefined();
  });

  it('checks worker grants before reading and keeps them bounded by the responsible main scope', async () => {
    const { records, deps } = setup();
    const read = vi.fn(async () => ({
      coordinatorId: 'project:target',
      path: 'plan.md',
      revision: 'disk:1',
      content: 'plan',
      workspaceId: 'documents',
    }));
    const service = new CoordinatorService({
      ...deps,
      documents: { read, describe: vi.fn(), create: vi.fn() },
    });
    const main = await service.ensureProject('source');
    const target = await service.ensureProject('target');
    main.tasks.worker = {
      taskId: 'worker',
      projectId: 'source',
      name: 'Worker',
      state: 'assigned',
      resultVersion: 0,
      submissions: {},
    };
    records.set(main.id, main);
    const worker = caller(main, 'worker');
    await expect(service.readDocument(target.id, 'plan.md', undefined, worker)).rejects.toThrow(
      'permission'
    );
    expect(read).not.toHaveBeenCalled();
    main.tasks.worker.grantedProjectIds = ['target'];
    records.set(main.id, main);
    await expect(
      service.readDocument(target.id, 'plan.md', undefined, worker)
    ).resolves.toMatchObject({ content: 'plan' });
    read.mockClear();
    main.projectAccess = { mode: 'selected', projectIds: ['source'] };
    records.set(main.id, main);
    await expect(service.readDocument(target.id, 'plan.md', undefined, worker)).rejects.toThrow(
      'permission'
    );
    expect(read).not.toHaveBeenCalled();
    expect(deps.resources().create).not.toHaveBeenCalled();
  });
  it('permits the main authorized read without allocating a task or starting a process', async () => {
    const { deps } = setup();
    const read = vi.fn(async () => ({
      coordinatorId: 'project:source',
      path: 'plan.md',
      revision: 'disk:1',
      content: 'plan',
      workspaceId: 'documents',
    }));
    const service = new CoordinatorService({
      ...deps,
      documents: { read, describe: vi.fn(), create: vi.fn() },
    });
    const main = await service.ensureProject('source');
    await service.readDocument(main.id, 'plan.md', 'disk:1', caller(main));
    expect(read).toHaveBeenCalledWith(main, 'plan.md', 'disk:1');
    expect(deps.resources().activate).not.toHaveBeenCalled();
    expect(deps.resources().start).not.toHaveBeenCalled();
  });
});

describe('frozen task documents', () => {
  const plan = (id: string) => ({
    id,
    projectId: 'project',
    taskConfig: { version: '1' as const, name: id },
    workspaceConfig: {
      version: '2' as const,
      git: { kind: 'none' as const },
      workspace: { kind: 'new-worktree' as const },
    },
  });
  it('freezes selected content once, restores it and transfers it with task ownership', async () => {
    const { records, deps } = setup();
    let content = 'selected plan';
    const read = vi.fn(async (record: Coordinator, path: string) => ({
      coordinatorId: record.id,
      path,
      revision: 'disk:selected',
      content,
      workspaceId: 'docs',
    }));
    const make = () =>
      new CoordinatorService({ ...deps, documents: { read, create: vi.fn(), describe: vi.fn() } });
    const service = make();
    const main = await service.ensureProject('project');
    await service.registerDelegation(caller(main), plan('worker'), [], [], [{ path: 'plan.md' }]);
    content = 'changed plan';
    await make().registerDelegation(caller(main), plan('worker'), [], [], [{ path: 'plan.md' }]);
    expect(read).toHaveBeenCalledOnce();
    expect(await make().instructionsForTask('worker')).toContain('selected plan');
    expect(await make().instructionsForTask('worker')).not.toContain('changed plan');
    const worker = caller(main, 'worker');
    await expect(
      make().readDocument(main.id, 'plan.md', 'disk:selected', worker)
    ).resolves.toMatchObject({ content: 'selected plan' });
    await expect(make().readDocument(main.id, 'plan.md', undefined, worker)).resolves.toMatchObject(
      { content: 'selected plan' }
    );
    await expect(make().readDocument(main.id, 'other.md', undefined, worker)).rejects.toThrow(
      'permission'
    );
    await expect(make().readDocument(main.id, 'plan.md', 'disk:changed', worker)).rejects.toThrow(
      'permission'
    );
    const target = await service.ensureProject('target');
    await service.takeOverTask(target.id, 'worker', main.id);
    records.delete(main.id);
    await expect(
      make().readDocument(main.id, 'plan.md', 'disk:selected', worker)
    ).resolves.toMatchObject({ content: 'selected plan' });
    expect(read).toHaveBeenCalledOnce();
  });
  it('does not save a partial assignment if one selected document cannot be read', async () => {
    const { deps } = setup();
    const read = vi.fn(async (record: Coordinator, path: string) => {
      if (path === 'missing.md') throw new Error('Document missing');
      return {
        coordinatorId: record.id,
        path,
        revision: 'disk:1',
        content: 'plan',
        workspaceId: 'docs',
      };
    });
    const service = new CoordinatorService({
      ...deps,
      documents: { read, create: vi.fn(), describe: vi.fn() },
    });
    const main = await service.ensureProject('project');
    await expect(
      service.registerDelegation(
        caller(main),
        plan('worker'),
        [],
        [],
        [{ path: 'plan.md' }, { path: 'missing.md' }]
      )
    ).rejects.toThrow('Document missing');
    expect((await service.getByTask(main.taskId))?.tasks.worker).toBeUndefined();
    expect(deps.resources().create).not.toHaveBeenCalled();
  });
  it('limits selected context and refuses document references without a responsible main', async () => {
    const { deps } = setup();
    const read = vi.fn(async (record: Coordinator, path: string) => ({
      coordinatorId: record.id,
      path,
      revision: 'disk:1',
      content: 'x'.repeat(500 * 1024),
      workspaceId: 'docs',
    }));
    const service = new CoordinatorService({
      ...deps,
      documents: { read, create: vi.fn(), describe: vi.fn() },
    });
    const main = await service.ensureProject('project');
    await expect(
      service.registerDelegation(
        caller(main),
        plan('worker'),
        [],
        [],
        Array.from({ length: 5 }, (_, index) => ({ path: `${index}.md` }))
      )
    ).rejects.toThrow('2 MiB');
    expect((await service.getByTask(main.taskId))?.tasks.worker).toBeUndefined();
    await expect(
      service.registerDelegation(
        { ...caller(main), taskId: 'ordinary' },
        plan('worker'),
        [],
        [],
        [{ path: 'plan.md' }]
      )
    ).rejects.toThrow('responsible main');
  });
});

it('stores a selected document version once when implicit and explicit references resolve to it', async () => {
  const { deps } = setup();
  const read = vi.fn(async (record: Coordinator, path: string) => ({
    coordinatorId: record.id,
    path,
    revision: 'disk:1',
    content: 'Selected',
    workspaceId: 'documents',
  }));
  const service = new CoordinatorService({
    ...deps,
    documents: { read, describe: vi.fn(), create: vi.fn() },
  });
  const main = await service.ensureProject('project');
  await service.registerDelegation(
    caller(main),
    {
      id: 'worker',
      projectId: 'project',
      taskConfig: { version: '1', name: 'Worker' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    },
    [],
    [],
    [{ path: 'plan.md' }, { path: 'plan.md', revision: 'disk:1' }]
  );
  expect((await service.getTaskCoordination('worker'))?.assignment?.documents).toHaveLength(1);
  await expect(
    service.readDocument(main.id, 'plan.md', 'disk:1', caller(main, 'worker'))
  ).resolves.toMatchObject({ content: 'Selected' });
});

it('uses explicit document storage without provisioning a hidden workspace runtime', async () => {
  const { deps, resources } = setup();
  const describe = vi.fn();
  const create = vi.fn();
  const service = new CoordinatorService({
    ...deps,
    documents: { describe, create, read: vi.fn() },
  });
  const main = await service.openProject('project');
  vi.mocked(resources.prepare).mockImplementationOnce(async (_caller, request, ids) => ({
    id: ids.taskId,
    projectId: request.projectId!,
    taskConfig: { version: '1', name: request.name, role: 'coordination' },
    workspaceConfig: {
      version: '2',
      git: { kind: 'management', branchName: `emdash/manage/${ids.taskId}` },
      workspace: { kind: 'new-worktree' },
    },
  }));
  await service.createDocumentStorage(main.id, 'project');
  vi.mocked(resources.activate).mockClear();
  await service.documentWorkspace(main.id);
  await service.createDocument(main.id, 'plan.md');
  expect(describe).toHaveBeenCalledWith(
    expect.objectContaining({ id: main.id, documentStorage: expect.any(Object) })
  );
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ id: main.id, documentStorage: expect.any(Object) }),
    'plan.md'
  );
  expect(resources.activate).not.toHaveBeenCalled();
  expect(resources.start).not.toHaveBeenCalled();
});

it('requires explicit document storage for commits without allocating a workspace Agent', async () => {
  const { deps, resources } = setup();
  const commit = vi.fn(async () => ({ hash: 'a'.repeat(40) }));
  const service = new CoordinatorService({
    ...deps,
    documents: { read: vi.fn(), create: vi.fn(), describe: vi.fn(), commit },
  });
  const record = await service.ensureProject('project');
  const input = { paths: ['plan.md'], message: 'Save plan', expectedRevision: 'b'.repeat(40) };
  await expect(service.commitDocuments(record.id, input)).rejects.toThrow('document storage');
  expect(resources.prepare).not.toHaveBeenCalled();
  vi.mocked(resources.prepare).mockImplementationOnce(async (_caller, request, ids) => ({
    id: ids.taskId,
    projectId: request.projectId!,
    taskConfig: { version: '1', name: request.name, role: 'coordination' },
    workspaceConfig: {
      version: '2',
      git: { kind: 'management', branchName: `emdash/manage/${ids.taskId}` },
      workspace: { kind: 'new-worktree' },
    },
  }));
  const opened = await service.createDocumentStorage(record.id, 'project');
  vi.mocked(resources.activate).mockClear();
  await expect(service.commitDocuments(record.id, input)).resolves.toEqual({
    hash: 'a'.repeat(40),
  });
  expect(commit).toHaveBeenCalledWith(opened, input);
  expect(resources.activate).not.toHaveBeenCalled();
});

it('persists only an explicitly inspected document remote and rejects a changed selection before push preparation', async () => {
  const { deps, resources } = setup();
  const target = { remote: 'personal', destination: '/fork.git', fingerprint: 'a'.repeat(64) };
  const pushTarget = vi.fn(async () => target);
  const preparePush = vi.fn(async () => ({
    workspaceId: 'docs',
    remote: target.remote,
    expectedRemoteFingerprint: target.fingerprint,
    sourceRef: localBranchRefSchema.parse('refs/heads/emdash/manage/main'),
    targetRef: localBranchRefSchema.parse('refs/heads/emdash/manage/main'),
    oid: 'b'.repeat(40),
  }));
  const service = new CoordinatorService({
    ...deps,
    documents: { read: vi.fn(), describe: vi.fn(), create: vi.fn(), pushTarget, preparePush },
  });
  const main = await service.ensureProject('project');
  expect(main.documentPushTarget).toBeUndefined();
  await expect(
    service.configureDocumentPush(main.id, target.remote, 'c'.repeat(64))
  ).rejects.toThrow('changed');
  expect((await service.getByTask(main.taskId))?.documentPushTarget).toBeUndefined();
  await service.configureDocumentPush(main.id, target.remote, target.fingerprint);
  expect(preparePush).not.toHaveBeenCalled();
  const restored = new CoordinatorService(deps);
  expect((await restored.getByTask(main.taskId))?.documentPushTarget).toEqual(target);
  expect((await restored.getTaskCoordination(main.taskId))?.documentPushTarget).toEqual(target);
  expect(await restored.instructionsForTask(main.taskId)).toContain('/fork.git');
  await expect(
    service.prepareDocumentPush(main.id, 'b'.repeat(40), 'c'.repeat(64))
  ).rejects.toThrow('changed');
  expect(preparePush).not.toHaveBeenCalled();
  await service.prepareDocumentPush(main.id, 'b'.repeat(40), target.fingerprint);
  expect(preparePush).toHaveBeenCalledOnce();
  await service.configureDocumentPush(main.id, null);
  expect((await restored.getByTask(main.taskId))?.documentPushTarget).toBeUndefined();
  expect(resources.start).not.toHaveBeenCalled();
  expect(resources.prepare).not.toHaveBeenCalled();
});

describe('document migration recovery', () => {
  async function migrationSetup() {
    const test = setup();
    const metadata = await test.service.openProject('project');
    await seedLegacyRuntime(test, metadata);
    const main = await test.service.open(metadata.id);
    await test.service.registerDelegation(caller(main), {
      id: 'worker-task',
      projectId: 'project',
      taskConfig: { version: '1', name: 'Worker' },
      workspaceConfig: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });
    const original = structuredClone(await test.service.open(main.id));
    const sourceFiles = new Map([
      ['plans/decision.md', 'selected decision'],
      ['notes/result.md', 'selected result'],
      ['README.md', 'product docs stay with code'],
    ]);
    const copiedFiles = new Map<string, string>();
    const snapshot = (taskId: string, path: string, content: string): ManagementDocument => ({
      coordinatorId: main.id,
      workspaceId: `workspace:${taskId}`,
      path,
      content,
      revision: `disk:${createHash('sha256').update(content).digest('hex')}`,
    });
    const documents = {
      describe: vi.fn(),
      create: vi.fn(),
      read: vi.fn(async (record: Coordinator, path: string, revision?: string) => {
        const taskId = record.documentStorage?.taskId;
        if (!taskId) throw new Error('Missing target binding');
        const content = copiedFiles.get(`${taskId}/${path}`);
        if (content === undefined) throw new Error('Missing copied document');
        const result = snapshot(taskId, path, content);
        if (revision && revision !== result.revision) throw new Error('Destination changed');
        return result;
      }),
      readMigrationSource: vi.fn(
        async (_record: Coordinator, source: DocumentStorage, path: string) => {
          const content =
            source.taskId === main.taskId
              ? sourceFiles.get(path)
              : copiedFiles.get(`${source.taskId}/${path}`);
          if (content === undefined) throw new Error('Missing source document');
          return snapshot(source.taskId, path, content);
        }
      ),
      copyMigrationDocument: vi.fn(
        async (_record: Coordinator, target: DocumentStorage, file: ManagementDocument) => {
          const key = `${target.taskId}/${file.path}`;
          if (copiedFiles.has(key) && copiedFiles.get(key) !== file.content)
            throw new Error('Destination changed');
          copiedFiles.set(key, file.content);
          return snapshot(target.taskId, file.path, file.content);
        }
      ),
    };
    vi.mocked(test.resources.prepare).mockImplementation(async (_caller, request, ids) => ({
      id: ids.taskId,
      projectId: request.projectId!,
      taskConfig: { version: '1', name: request.name },
      workspaceConfig: {
        version: '2',
        git: { kind: 'management', branchName: `emdash/manage/${ids.taskId}` },
        workspace: { kind: 'new-worktree' },
      },
    }));
    const service = () => new CoordinatorService({ ...test.deps, documents });
    const input = {
      requestId: randomUUID(),
      projectId: 'target',
      paths: ['plans/decision.md', 'notes/result.md'],
    };
    return { ...test, main, original, sourceFiles, copiedFiles, documents, service, input };
  }

  it('records a root filename without treating it as an object property', async () => {
    const test = await migrationSetup();
    test.sourceFiles.set('__proto__', 'plain document');
    const prepared = await test
      .service()
      .prepareDocumentMigration(test.main.id, { ...test.input, paths: ['__proto__'] });
    if (!prepared.documentMigration) throw new Error('Missing migration');
    const completed = await test
      .service()
      .runDocumentMigration(test.main.id, prepared.documentMigration.id);
    expect(completed.documentMigration?.copied).toEqual([
      { path: '__proto__', revision: expect.stringMatching(/^disk:/) },
    ]);
    expect((await test.service().getByTask(test.main.taskId))?.documentMigration?.phase).toBe(
      'complete'
    );
    expect(test.sourceFiles.get('__proto__')).toBe('plain document');
  });

  it('exposes active and pending storage references but releases the source reference after a verified move', async () => {
    const test = await migrationSetup();
    const service = test.service();
    const prepared = await service.prepareDocumentMigration(test.main.id, test.input);
    if (!prepared.documentMigration) throw new Error('Missing migration');
    expect(await service.documentStorageReferences('target')).toHaveLength(1);
    expect(await service.documentStorageReferences('project')).toHaveLength(1);
    const completed = await service.runDocumentMigration(
      test.main.id,
      prepared.documentMigration.id
    );
    expect(await service.documentStorageReferences('target')).toHaveLength(1);
    expect(await service.documentStorageReferences('project')).toHaveLength(0);
    const next = await service.prepareDocumentMigration(test.main.id, {
      ...test.input,
      requestId: randomUUID(),
      projectId: 'another-target',
    });
    if (!next.documentMigration) throw new Error('Missing migration');
    expect(await service.documentStorageReferences('another-target')).toHaveLength(1);
    await service.cancelDocumentMigration(test.main.id, next.documentMigration.id);
    expect(await service.documentStorageReferences('another-target')).toHaveLength(0);
    expect((await service.getByTask(test.main.taskId))?.documentStorage?.taskId).toBe(
      completed.documentStorage?.taskId
    );
  });

  it.each(['copy', 'verified', 'publish'] as const)(
    'resumes after a failure at %s without replacing source identity or allocating another destination',
    async (fault) => {
      const test = await migrationSetup();
      const service = test.service();
      const prepared = await service.prepareDocumentMigration(test.main.id, test.input);
      const migration = prepared.documentMigration;
      if (!migration) throw new Error('Missing migration');
      expect(test.resources.create).not.toHaveBeenCalled();
      const repeated = await service.prepareDocumentMigration(test.main.id, {
        ...test.input,
        paths: [...test.input.paths].reverse(),
      });
      expect(repeated.documentMigration?.target.taskId).toBe(migration.target.taskId);
      await expect(
        service.prepareDocumentMigration(test.main.id, { ...test.input, paths: ['README.md'] })
      ).rejects.toThrow('different parameters');
      let injected = false;
      if (fault === 'copy') {
        const copy = test.documents.copyMigrationDocument.getMockImplementation();
        if (!copy) throw new Error('Missing copy operation');
        test.documents.copyMigrationDocument.mockImplementation(async (...args) => {
          if (!injected && test.copiedFiles.size === 1) {
            injected = true;
            throw new Error('Injected interruption');
          }
          return copy(...args);
        });
      } else {
        const save = test.deps.store.setOrThrow;
        vi.spyOn(test.deps.store, 'setOrThrow').mockImplementation(async (id, record) => {
          if (
            !injected &&
            record.documentMigration?.phase === (fault === 'verified' ? 'verified' : 'complete')
          ) {
            injected = true;
            throw new Error('Injected interruption');
          }
          await save(id, record);
        });
      }
      await expect(service.runDocumentMigration(test.main.id, migration.id)).rejects.toThrow(
        'Injected interruption'
      );
      const interrupted = test.records.get(test.main.id);
      expect(interrupted?.documentStorage).toBeUndefined();
      expect(interrupted?.legacyRuntime?.params).toEqual(test.original?.legacyRuntime?.params);
      expect(interrupted?.legacyRuntime?.conversationId).toBe(
        test.original?.legacyRuntime?.conversationId
      );
      expect(interrupted?.tasks).toEqual(test.original?.tasks);
      expect(interrupted?.documentMigration?.error).toContain('Injected interruption');
      const resumed = await test.service().runDocumentMigration(test.main.id, migration.id);
      expect(resumed.documentMigration?.phase).toBe('complete');
      expect(resumed.documentStorage?.taskId).toBe(migration.target.taskId);
      expect(resumed.documentStorageHistory?.[0].params).toEqual(
        test.original?.legacyRuntime?.params
      );
      expect(resumed.legacyRuntime?.params).toEqual(test.original?.legacyRuntime?.params);
      expect(resumed.tasks).toEqual(test.original?.tasks);
      expect(resumed.taskId).toBe(test.main.taskId);
      expect(resumed.conversationId).toBe(test.main.conversationId);
      expect(test.resources.create).toHaveBeenCalledOnce();
      expect(test.resources.prepare).toHaveBeenCalledTimes(2);
      expect(test.resources.start).not.toHaveBeenCalled();
      expect(test.sourceFiles.get('README.md')).toBe('product docs stay with code');
      expect([...test.copiedFiles.keys()].some((path) => path.endsWith('/README.md'))).toBe(false);
      await test.service().runDocumentMigration(test.main.id, migration.id);
      expect(test.resources.create).toHaveBeenCalledOnce();
    }
  );

  it('rejects source changes, permits cancelling the plan and freezes fresh versions for another migration', async () => {
    const test = await migrationSetup();
    const prepared = await test.service().prepareDocumentMigration(test.main.id, test.input);
    const migration = prepared.documentMigration;
    if (!migration) throw new Error('Missing migration');
    test.sourceFiles.set('plans/decision.md', 'edited after preparation');
    await expect(test.service().runDocumentMigration(test.main.id, migration.id)).rejects.toThrow(
      'Source document changed'
    );
    expect(test.resources.create).not.toHaveBeenCalled();
    await expect(
      test.service().cancelDocumentMigration(test.main.id, 'superseded')
    ).rejects.toThrow('changed');
    const cancelled = await test.service().cancelDocumentMigration(test.main.id, migration.id);
    expect(cancelled.documentStorage).toBeUndefined();
    expect(cancelled.documentMigration?.phase).toBe('cancelled');
    const next = await test
      .service()
      .prepareDocumentMigration(test.main.id, { ...test.input, requestId: randomUUID() });
    if (!next.documentMigration) throw new Error('Missing replacement plan');
    expect(next.documentMigration.target.taskId).not.toBe(migration.target.taskId);
    expect(
      next.documentMigration.files.find((file) => file.path === 'plans/decision.md')?.content
    ).toBe('edited after preparation');
    await test.service().runDocumentMigration(test.main.id, next.documentMigration.id);
    expect(test.sourceFiles.get('plans/decision.md')).toBe('edited after preparation');
  });
});
