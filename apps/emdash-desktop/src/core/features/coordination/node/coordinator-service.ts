import { createHash, randomUUID } from 'node:crypto';
import { KeyedMutex } from '@emdash/shared/concurrency';
import type { AgentCaller, AgentControlResult } from '@core/features/agent-control/api';
import type { TaskDelegationStatus } from '@core/features/agent-control/api/delegations';
import type { DelegationResources } from '@core/features/agent-control/api/node/delegation-resources';
import type { DelegationSelectionSnapshot } from '@core/features/agent-control/api/selection-snapshot';
import type { CreateTaskParams, Task } from '@core/primitives/tasks/api';
import type {
  DeletePreflightResult,
  DeleteTaskOptions,
  TaskDeletePreflightItem,
} from '@core/primitives/tasks/api';
import {
  documentReferencesSchema,
  type ManagementDocumentReference,
  type ManagementDocument,
  type DocumentCommit,
  type DocumentWrite,
  documentMigrationInputSchema,
  type DocumentMigrationInput,
} from '../api/documents';
import {
  canTransitionOptimizationRun,
  requiresOptimizationConfirmation,
  type LivePromotion,
  type OptimizationRisk,
  type OptimizationRun,
  type OptimizationRunState,
  type OptimizationSuggestion,
} from '../api/optimization';
import {
  taskResultSchema,
  agentSelectionSchema,
  coordinatorRecord,
  getCoordinatorActionAvailability,
  type AgentSelection,
  type AssignedTask,
  type Coordinator,
  type CoordinationEvent,
  type TaskResult,
  type ResolvedAgentSelection,
  type ProjectAccess,
  type ResultRoutingPolicy,
  type TakeoverPreview,
  type DocumentStorage,
  type CoordinatorDeleteTaskPreview,
  type CoordinatorPermanentDeleteOptions,
  type CoordinatorPermanentDeletePreview,
  type WorkspaceLifecycle,
  type WorkspaceWorkItem,
  type WorkspaceProjectImport,
  type WorkspaceAgentFileContent,
  type AgentRun,
  type WorkspaceConversation,
} from '../api/types';
import { coordinatorPrincipal, mayAccessProject, mayAccessTask } from './coordinator-access';
import type { CoordinatorDocuments } from './coordinator-documents';
import type { WorkspaceAgentFiles } from './workspace-agent-files';

type Dependencies = {
  delegations?: {
    status(taskId: string): Promise<TaskDelegationStatus | null>;
    retry(caller: AgentCaller, taskId: string): Promise<AgentControlResult>;
  };
  documents?: Pick<CoordinatorDocuments, 'describe' | 'create' | 'read'> &
    Partial<
      Pick<
        CoordinatorDocuments,
        | 'commit'
        | 'pushTargets'
        | 'pushTarget'
        | 'preparePush'
        | 'write'
        | 'readMigrationSource'
        | 'copyMigrationDocument'
      >
    >;
  agentFiles?: WorkspaceAgentFiles;
  store: {
    getOrThrow(id: string): Promise<Coordinator | null>;
    setOrThrow(id: string, value: Coordinator): Promise<void>;
    setManyOrThrow(entries: { key: string; value: Coordinator }[]): Promise<void>;
    delOrThrow?(id: string): Promise<void>;
    getAll(): Promise<Record<string, Coordinator | undefined>>;
  };
  taskDeletion?: {
    getDeletePreflight(taskIds: string[]): Promise<DeletePreflightResult>;
    deleteTask(projectId: string, taskId: string, options?: DeleteTaskOptions): Promise<void>;
    deleteCoordinationTask(
      projectId: string,
      taskId: string,
      options?: DeleteTaskOptions
    ): Promise<void>;
  };
  taskControl?: {
    stop(taskId: string, projectId: string): Promise<void>;
  };
  resources(): DelegationResources;
  defaultAgent(): Promise<string>;
  resolveSelection(selection: AgentSelection): Promise<ResolvedAgentSelection>;
  getConversation(id: string): Promise<{
    taskId: string;
    projectId: string;
    selection: AgentSelection;
  } | null>;
  getTask(
    id: string
  ): Promise<Pick<Task, 'id' | 'projectId' | 'name' | 'type' | 'archivedAt'> | null>;
  assertProjectAvailable(projectId: string): Promise<void>;
  ensureMainAgentHostProject?(): Promise<string>;
  setTaskStatus(taskId: string, status: 'review' | 'done' | 'in_progress'): Promise<void>;
  deliver(
    coordinator: Coordinator,
    eventId: string,
    text: string,
    hiddenContext?: string,
    conversationId?: string,
    taskId?: string,
    projectId?: string
  ): Promise<void>;
  emit(event: CoordinationEvent): void;
  onSchedulingChange?(): void;
  reportError?(error: unknown, id: string): void;
};

const instruction = `You are working in an app-level Emdash main task workspace. Every conversation in this workspace has the same coordination permissions. There is no privileged conversation or lead role. A delegated task returns to the conversation that delegated it according to the route frozen on that task; manual tasks and unavailable origins fall back to the workspace inbox.
Keep workspace work items separate from Project requirements: work items describe this workspace's outcomes and analysis, while requirements remain the Project backlog authority.
Before planning or updating a cross-project solution, call get_main_agent_context to read linked-project requirements, project decisions and global memory together.
Coordinate existing Emdash tasks through MCP.
Use native subagents for parallel analysis, review and bounded work inside this workspace. They share the root Agent environment and do not need separate Emdash tasks.
Create an Emdash task only when work genuinely needs an isolated worktree, branch or independently reviewable delivery unit; do not turn every delegated subtask into a new task process.
Specify a stable request_id when creating a task and reuse it for retries. You may select agent, supplier_id, model and effort. Use depends_on for tasks that must wait for approved prerequisite results. Attach only relevant workspace documents with document_refs; their versions and content are frozen for that task.
If a saved task fails to start, inspect get_task_status and use retry_task with its task ID after fixing the failure. This also works after a receiver switch or explicit task takeover; do not create a replacement task to recover startup.
Use create_pull_request with the assigned task ID and a stable request_id to push its code branch and open a PR. Specify the push remote and target repository/branch when project defaults are insufficient. Inspect get_task_status.pullRequests and use retry_pull_request to resume a saved request without changing its frozen source or target.
Workers must call submit_task_result with commits, checks and unresolved issues. Inspect their changes and evidence before reviewing a result.
When a result notification arrives, call acknowledge_task_results with its event IDs before taking follow-up actions.
Agent startup, an idle process and a created PR do not prove task completion. Do not automatically merge branches or PRs.`;

function optimizationWorkItemState(state: OptimizationRunState): WorkspaceWorkItem['state'] {
  if (state === 'accepted') return 'done';
  if (['waiting_for_approval', 'blocked', 'failed'].includes(state)) return 'waiting';
  if (['ready_to_apply', 'observing', 'rolled_back'].includes(state)) return 'review';
  if (state === 'captured') return 'open';
  return 'in_progress';
}

export class CoordinatorService {
  private readonly locks = new KeyedMutex();
  private readonly deliveries = new KeyedMutex();
  private readonly ownership = new KeyedMutex();
  constructor(private readonly deps: Dependencies) {}
  async list(options: { includeDeleted?: boolean } = {}): Promise<Coordinator[]> {
    const records: Coordinator[] = [];
    for (const [id, value] of Object.entries(await this.deps.store.getAll())) {
      if (!value) continue;
      try {
        const record = this.parseRecord(value);
        if (options.includeDeleted || !record.deletedAt) records.push(record);
      } catch (error) {
        this.deps.reportError?.(error, id);
      }
    }
    return records;
  }
  async ensureProject(projectId: string): Promise<Coordinator> {
    const id = `project:${projectId}`;
    return this.locks.runExclusive(id, async () => {
      const saved = await this.deps.store.getOrThrow(id);
      if (saved) return this.parseRecord(saved);
      const inboxConversationId = randomUUID();
      const record: Coordinator = {
        version: '15',
        id,
        kind: 'project',
        name: '主任务',
        projectId,
        projectIds: [projectId],
        taskId: `workspace:${id}`,
        conversationId: inboxConversationId,
        primary: {},
        delegationDefaults: {},
        conversations: {},
        agentRuns: {},
        inboxConversationId,
        autoResumeResults: false,
        resultRoutingPolicy: 'origin-auto',
        tasks: {},
        events: [],
        purpose: '',
        lifecycle: { kind: 'ongoing', state: 'active' },
        workItems: {},
        checkpoints: [],
        optimizationRuns: {},
        optimizationSuggestions: {},
        livePromotions: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await this.save(record);
      return record;
    });
  }

  async createWorkspaceConversation(
    id: string,
    input: { requestId: string; title: string; draft?: string }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) throw new Error('请先从废纸篓恢复该工作区。');
      const existing = record.conversations[input.requestId];
      if (existing) {
        if (existing.title !== input.title.trim())
          throw new Error('该 request_id 已用于不同的工作区对话。');
        return record;
      }
      const now = Date.now();
      const conversation: WorkspaceConversation = {
        id: input.requestId,
        title: input.title.trim(),
        state: 'draft',
        ...(input.draft !== undefined && { draft: input.draft }),
        runIds: [],
        createdAt: now,
        updatedAt: now,
      };
      record.conversations[conversation.id] = conversation;
      await this.save(record);
      return record;
    });
  }

  async updateWorkspaceConversationDraft(
    id: string,
    workspaceConversationId: string,
    draft: string
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const conversation = record.conversations[workspaceConversationId];
      if (!conversation) throw new Error('工作区对话不存在。');
      conversation.draft = draft;
      conversation.updatedAt = Date.now();
      await this.save(record);
      return record;
    });
  }

  async startConversationRun(
    id: string,
    input: {
      workspaceConversationId: string;
      requestId: string;
      prompt: string;
      selection: AgentSelection;
      permissionMode: 'ask' | 'full';
      transport: 'terminal' | 'chat';
    }
  ): Promise<AgentRun> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) throw new Error('请先从废纸篓恢复该工作区。');
      const conversation = record.conversations[input.workspaceConversationId];
      if (!conversation) throw new Error('工作区对话不存在。');
      const requestFingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            input.workspaceConversationId,
            input.prompt,
            input.selection,
            input.permissionMode,
            input.transport,
          ])
        )
        .digest('hex');
      const existing = Object.values(record.agentRuns).find(
        (run) => run.requestId === input.requestId
      );
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint)
          throw new Error('该 request_id 已用于不同的 Agent Run 参数。');
        if (existing.state !== 'failed') return existing;
        if (!existing.launchParams) throw new Error('失败的运行缺少可重试的启动凭据。');
        const runtime = this.deps.resources();
        existing.state = 'starting';
        existing.error = undefined;
        existing.updatedAt = Date.now();
        await this.save(record);
        try {
          const taskState = await runtime.findTask(existing.taskId, existing.projectId);
          if (taskState === 'deleted') throw new Error('运行任务已被删除。');
          if (taskState === 'missing') await runtime.create(existing.launchParams);
          await runtime.activate(existing.taskId, existing.projectId);
          await runtime.start(existing.launchParams);
          existing.state = 'running';
          existing.updatedAt = Date.now();
          conversation.state = 'active';
          conversation.draft = undefined;
          conversation.error = undefined;
          conversation.updatedAt = existing.updatedAt;
          await this.save(record);
          return existing;
        } catch (error) {
          existing.state = 'failed';
          existing.error = error instanceof Error ? error.message : String(error);
          existing.updatedAt = Date.now();
          conversation.state = 'failed';
          conversation.error = existing.error;
          conversation.updatedAt = existing.updatedAt;
          await this.save(record);
          throw error;
        }
      }
      const resolved = await this.deps.resolveSelection(input.selection);
      if (resolved.errors.length)
        throw new Error(`${resolved.errors.join(' ')} 草稿已保留，请更换运行配置后重试。`);
      const agent = resolved.values.agent;
      const runId = randomUUID();
      const taskId = randomUUID();
      const runtimeConversationId = randomUUID();
      const runtime = this.deps.resources();
      const params = await runtime.prepare(
        {
          taskId,
          conversationId: runtimeConversationId,
          projectId: record.projectId,
          providerId: agent,
          title: conversation.title,
          cwd: null,
        },
        {
          kind: 'create_task',
          projectId: record.projectId,
          name: conversation.title,
          prompt: input.prompt,
          providerId: agent,
          ...(resolved.values.model && { model: resolved.values.model }),
          ...(resolved.values.supplierId && { supplierId: resolved.values.supplierId }),
          ...(resolved.values.connection && { connection: resolved.values.connection }),
          ...(resolved.values.effort !== undefined && { effort: resolved.values.effort }),
          permissionMode: input.permissionMode,
          ui: input.transport === 'chat' ? 'chat' : 'terminal',
        },
        { taskId, conversationId: runtimeConversationId, role: 'coordination' }
      );
      const file = await this.getWorkspaceAgentFileUnlocked(record);
      const now = Date.now();
      const run: AgentRun = {
        id: runId,
        requestId: input.requestId,
        requestFingerprint,
        owner: { kind: 'conversation', conversationId: conversation.id },
        projectId: record.projectId,
        taskId,
        conversationId: runtimeConversationId,
        state: 'starting',
        snapshot: {
          version: '1',
          agent,
          ...(resolved.values.connection && { connection: resolved.values.connection }),
          ...(resolved.values.supplierId && { supplierId: resolved.values.supplierId }),
          ...(resolved.values.model && { model: resolved.values.model }),
          ...(resolved.values.effort !== undefined && { effort: resolved.values.effort }),
          permissionMode: input.permissionMode,
          transport: input.transport,
          fileRevision: file.metadata.fileRevision,
          contentDigest: file.metadata.contentDigest,
          frozenAt: now,
        },
        launchParams: params,
        startedAt: now,
        updatedAt: now,
      };
      record.agentRuns[run.id] = run;
      conversation.runIds.push(run.id);
      conversation.projectId = record.projectId;
      conversation.taskId = taskId;
      conversation.conversationId = runtimeConversationId;
      conversation.draft = input.prompt;
      conversation.updatedAt = now;
      await this.save(record);
      try {
        const state = await runtime.findTask(taskId, record.projectId);
        if (state === 'deleted') throw new Error('运行任务已被删除。');
        if (state === 'missing') await runtime.create(params);
        await runtime.activate(taskId, record.projectId);
        await runtime.start(params);
        run.state = 'running';
        run.updatedAt = Date.now();
        conversation.state = 'active';
        conversation.draft = undefined;
        conversation.error = undefined;
        conversation.updatedAt = run.updatedAt;
        await this.save(record);
        return run;
      } catch (error) {
        run.state = 'failed';
        run.error = error instanceof Error ? error.message : String(error);
        run.updatedAt = Date.now();
        conversation.state = 'failed';
        conversation.error = run.error;
        conversation.updatedAt = run.updatedAt;
        await this.save(record);
        throw error;
      }
    });
  }

  async listAgentRuns(id: string): Promise<AgentRun[]> {
    return Object.values((await this.get(id)).agentRuns).sort(
      (left, right) => right.startedAt - left.startedAt
    );
  }

  async stopAgentRun(id: string, runId: string): Promise<AgentRun> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const run = record.agentRuns[runId];
      if (!run) throw new Error('Agent 运行不存在。');
      if (run.state === 'stopped') return run;
      if (!this.deps.taskControl) throw new Error('当前环境不支持停止 Agent 运行。');
      run.state = 'stopping';
      run.updatedAt = Date.now();
      await this.save(record);
      try {
        await this.deps.taskControl.stop(run.taskId, run.projectId);
        run.state = 'stopped';
        run.stoppedAt = Date.now();
        run.updatedAt = run.stoppedAt;
        const owner =
          run.owner.kind === 'conversation'
            ? record.conversations[run.owner.conversationId]
            : undefined;
        if (owner) {
          owner.state = 'stopped';
          owner.updatedAt = run.updatedAt;
        }
        await this.save(record);
        return run;
      } catch (error) {
        run.state = 'failed';
        run.error = error instanceof Error ? error.message : String(error);
        run.updatedAt = Date.now();
        await this.save(record);
        throw error;
      }
    });
  }

  async restartAgentRun(id: string, runId: string, requestId: string): Promise<AgentRun> {
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify(['restart', runId]))
      .digest('hex');
    const beforeStop = await this.get(id);
    const priorRequest = Object.values(beforeStop.agentRuns).find(
      (run) => run.requestId === requestId
    );
    if (priorRequest) {
      if (priorRequest.requestFingerprint !== requestFingerprint)
        throw new Error('该 request_id 已用于重启另一个 Agent Run。');
      return priorRequest;
    }
    const prior = await this.stopAgentRun(id, runId);
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const existing = Object.values(record.agentRuns).find((run) => run.requestId === requestId);
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint)
          throw new Error('该 request_id 已用于重启另一个 Agent Run。');
        return existing;
      }
      const launchParams = prior.launchParams;
      if (!launchParams) throw new Error('该历史运行没有可重启的启动凭据。');
      const now = Date.now();
      const run: AgentRun = {
        ...prior,
        id: randomUUID(),
        requestId,
        requestFingerprint,
        state: 'starting',
        snapshot: { ...prior.snapshot, frozenAt: now },
        startedAt: now,
        updatedAt: now,
        stoppedAt: undefined,
        error: undefined,
      };
      record.agentRuns[run.id] = run;
      if (run.owner.kind === 'conversation')
        record.conversations[run.owner.conversationId]?.runIds.push(run.id);
      await this.save(record);
      try {
        const runtime = this.deps.resources();
        await runtime.activate(run.taskId, run.projectId);
        await runtime.start(launchParams);
        run.state = 'running';
        run.updatedAt = Date.now();
        if (run.owner.kind === 'conversation') {
          const owner = record.conversations[run.owner.conversationId];
          if (owner) {
            owner.state = 'active';
            owner.updatedAt = run.updatedAt;
          }
        }
        await this.save(record);
        return run;
      } catch (error) {
        run.state = 'failed';
        run.error = error instanceof Error ? error.message : String(error);
        run.updatedAt = Date.now();
        await this.save(record);
        throw error;
      }
    });
  }
  async createCrossProject(input: {
    id: string;
    name: string;
    projectId?: string;
    projectIds: string[];
    primary?: AgentSelection;
    delegationDefaults?: AgentSelection;
    purpose?: string;
    lifecycle?: WorkspaceLifecycle;
  }): Promise<Coordinator> {
    const id = `cross:${input.id}`;
    const name = input.name.trim();
    if (!name) throw new Error('Name the cross-project main task workspace.');
    const projectId = input.projectId ?? (await this.deps.ensureMainAgentHostProject?.());
    if (!projectId) throw new Error('The main task workspace repository is unavailable.');
    const projectIds = [...new Set(input.projectIds)].sort();
    // Runtime selections are deprecated creation inputs. They are intentionally ignored here:
    // workspace metadata must remain creatable even when every provider or model is unavailable.
    agentSelectionSchema.parse(input.primary ?? {});
    agentSelectionSchema.parse(input.delegationDefaults ?? {});
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          name,
          projectId,
          projectIds,
          purpose: input.purpose?.trim() ?? '',
          lifecycle: input.lifecycle ?? { kind: 'finite', state: 'active' },
        })
      )
      .digest('hex');
    return this.locks.runExclusive(id, async () => {
      const saved = await this.deps.store.getOrThrow(id);
      if (saved) {
        const record = this.parseRecord(saved);
        if (record.creationFingerprint !== fingerprint)
          throw new Error('This creation request has different workspace parameters.');
        return record;
      }
      await this.deps.assertProjectAvailable(projectId);
      for (const projectId of projectIds) await this.deps.assertProjectAvailable(projectId);
      const inboxConversationId = randomUUID();
      const record: Coordinator = {
        version: '15',
        id,
        name,
        kind: 'cross-project',
        projectId,
        projectIds,
        taskId: `workspace:${id}`,
        conversationId: inboxConversationId,
        primary: {},
        delegationDefaults: {},
        conversations: {},
        agentRuns: {},
        inboxConversationId,
        autoResumeResults: false,
        resultRoutingPolicy: 'origin-auto',
        tasks: {},
        events: [],
        creationFingerprint: fingerprint,
        purpose: input.purpose?.trim() ?? '',
        lifecycle: input.lifecycle ?? { kind: 'finite', state: 'active' },
        workItems: {},
        checkpoints: [],
        optimizationRuns: {},
        optimizationSuggestions: {},
        livePromotions: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await this.save(record);
      return record;
    });
  }
  async migrateToStandalone(id: string, requestId: string): Promise<Coordinator> {
    const destinationId = `cross:${requestId}`;
    const hostProjectId = await this.deps.ensureMainAgentHostProject?.();
    if (!hostProjectId) throw new Error('The main task workspace repository is unavailable.');
    return this.underLocks(this.locks, [id, destinationId], async () => {
      const source = await this.get(id);
      if (source.projectId === hostProjectId) return source;
      const existing = await this.deps.store.getOrThrow(destinationId);
      if (existing) {
        const parsed = this.parseRecord(existing);
        if (parsed.migratedFromId !== source.id)
          throw new Error('This migration request_id was already used for another workspace.');
        return parsed;
      }
      const now = Date.now();
      const inboxConversationId = randomUUID();
      const destination: Coordinator = {
        ...source,
        id: destinationId,
        kind: 'cross-project',
        projectId: hostProjectId,
        projectIds: [...new Set([...source.projectIds, source.projectId])],
        taskId: `workspace:${destinationId}`,
        conversationId: inboxConversationId,
        primary: {},
        delegationDefaults: {},
        legacyRuntime: undefined,
        conversations: {},
        agentRuns: {},
        inboxConversationId,
        tasks: {},
        events: [],
        creationFingerprint: createHash('sha256')
          .update(JSON.stringify({ migratedFromId: source.id, requestId }))
          .digest('hex'),
        migratedFromId: source.id,
        supersededById: undefined,
        documentStorage: undefined,
        documentMigration: undefined,
        workspaceAgentFile: undefined,
        documentStorageHistory: source.documentStorage
          ? [...(source.documentStorageHistory ?? []), source.documentStorage]
          : source.documentStorageHistory,
        createdAt: now,
        updatedAt: now,
      };
      if (source.lifecycle.kind === 'finite') {
        if (source.lifecycle.state !== 'archived') {
          source.lifecycle.archivedFrom = source.lifecycle.state;
          source.lifecycle.state = 'archived';
        }
      } else if (source.lifecycle.state !== 'archived') {
        source.lifecycle.archivedFrom = source.lifecycle.state;
        source.lifecycle.state = 'archived';
      }
      source.supersededById = destination.id;
      source.updatedAt = now;
      await this.saveMany([source, destination]);
      return destination;
    });
  }
  async rollbackStandaloneMigration(id: string): Promise<Coordinator> {
    const destination = await this.get(id);
    if (!destination.migratedFromId)
      throw new Error('This workspace was not created by migration.');
    return this.underLocks(this.locks, [id, destination.migratedFromId], async () => {
      const latest = await this.get(id);
      const source = await this.get(latest.migratedFromId!);
      if (source.supersededById !== latest.id)
        throw new Error('The migration relationship changed and cannot be rolled back.');
      const now = Date.now();
      if (source.lifecycle.kind === 'finite') {
        source.lifecycle.state = source.lifecycle.archivedFrom ?? 'active';
        source.lifecycle.archivedFrom = undefined;
      } else {
        source.lifecycle.state = source.lifecycle.archivedFrom ?? 'active';
        source.lifecycle.archivedFrom = undefined;
      }
      source.supersededById = undefined;
      latest.lifecycle.archivedFrom =
        latest.lifecycle.state === 'archived' ? undefined : latest.lifecycle.state;
      latest.lifecycle.state = 'archived';
      source.updatedAt = now;
      latest.updatedAt = now;
      await this.saveMany([source, latest]);
      return source;
    });
  }
  async prepareProjectImport(
    id: string,
    input: Pick<WorkspaceProjectImport, 'requestId' | 'repositoryUrl' | 'name' | 'directory'>
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const existing = record.projectImports?.[input.requestId];
      if (existing) {
        if (
          existing.repositoryUrl !== input.repositoryUrl ||
          existing.name !== input.name ||
          existing.directory !== input.directory
        )
          throw new Error('This import request_id was already used with different parameters.');
        if (existing.state === 'ready') return record;
      }
      const now = Date.now();
      record.projectImports ??= {};
      record.projectImports[input.requestId] = {
        ...input,
        state: 'cloning',
        progress: 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.save(record);
      return record;
    });
  }
  async updateProjectImport(
    id: string,
    requestId: string,
    patch: Pick<WorkspaceProjectImport, 'state'> &
      Partial<Pick<WorkspaceProjectImport, 'progress' | 'projectId' | 'error'>>
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const current = record.projectImports?.[requestId];
      if (!current) throw new Error('The project import no longer exists.');
      if (
        ['cancelled', 'ready'].includes(current.state) &&
        ['cloning', 'registering'].includes(patch.state)
      )
        return record;
      record.projectImports![requestId] = {
        ...current,
        ...patch,
        error: patch.error,
        updatedAt: Date.now(),
      };
      await this.save(record);
      return record;
    });
  }
  async getByTask(taskId: string): Promise<Coordinator | null> {
    return (
      (await this.list()).find(
        (record) =>
          record.legacyRuntime?.taskId === taskId ||
          `workspace:${record.id}` === taskId ||
          Object.values(record.agentRuns).some((run) => run.taskId === taskId) ||
          Boolean(record.tasks[taskId])
      ) ?? null
    );
  }
  async notifyTaskChanged(taskId: string): Promise<void> {
    const owner = (await this.list()).find((record) => record.tasks[taskId]);
    if (owner)
      this.deps.emit({
        coordinatorId: owner.id,
        projectId: owner.projectId,
        taskId: owner.taskId,
      });
  }
  async documentStorageReferences(projectId: string) {
    const records = Object.values(await this.deps.store.getAll())
      .filter(Boolean)
      .map((value) => this.parseRecord(value));
    return records
      .filter((record) => {
        const migration = record.documentMigration;
        const pending =
          migration &&
          !['complete', 'cancelled'].includes(migration.phase) &&
          (migration.source.projectId === projectId || migration.target.projectId === projectId);
        return (
          pending ||
          (record.projectId !== projectId && record.documentStorage?.projectId === projectId)
        );
      })
      .map((record) => ({
        coordinatorId: record.id,
        projectId: record.projectId,
        name: record.name,
      }));
  }
  async delegationStatus(id: string, taskId: string) {
    const record = await this.get(id);
    if (!record.tasks[taskId]) throw new Error('This main task workspace does not own the task.');
    return (await this.deps.delegations?.status(taskId)) ?? null;
  }
  async retryTask(id: string, taskId: string): Promise<void> {
    const record = await this.get(id);
    const assignment = record.tasks[taskId];
    if (!assignment) throw new Error('This main task workspace does not own the task.');
    if (assignment.state === 'cancelled') throw new Error('The task was cancelled.');
    if (!this.deps.delegations) throw new Error('Task delegation is unavailable.');
    const responsibleRun = Object.values(record.agentRuns)
      .filter((run) => run.owner.kind === 'conversation')
      .sort((left, right) => right.startedAt - left.startedAt)[0];
    const responsibleTaskId =
      responsibleRun?.taskId ?? record.legacyRuntime?.taskId ?? record.taskId;
    const responsibleConversationId =
      responsibleRun?.conversationId ??
      record.notificationConversationId ??
      record.legacyRuntime?.conversationId ??
      record.conversationId;
    if (!responsibleTaskId || !responsibleConversationId)
      throw new Error('请先从工作区对话启动一个 Agent Run，再重试该任务。');
    const conversation = await this.deps.getConversation(responsibleConversationId);
    if (
      conversation?.taskId !== responsibleTaskId ||
      conversation.projectId !== record.projectId ||
      !conversation.selection.agent
    )
      throw new Error('The responsible main conversation is unavailable.');
    await this.deps.delegations.retry(
      {
        taskId: responsibleTaskId,
        conversationId: responsibleConversationId,
        projectId: record.projectId,
        providerId: conversation.selection.agent,
        title: record.name,
        cwd: null,
      },
      taskId
    );
  }
  async instructionsForTask(taskId: string): Promise<string | undefined> {
    const records = await this.list();
    const main = records.find(
      (record) =>
        record.legacyRuntime?.taskId === taskId ||
        `workspace:${record.id}` === taskId ||
        Object.values(record.agentRuns).some((run) => run.taskId === taskId)
    );
    if (main) {
      const workspaceContext = await this.workspaceAgentFileContext(main);
      return `${workspaceContext}${instruction}
Workspace document push target: ${JSON.stringify(main.documentPushTarget ?? null)}.
Workspace document storage: ${JSON.stringify(main.documentStorage ? { projectId: main.documentStorage.projectId, taskId: main.documentStorage.taskId, state: main.documentStorage.state } : null)}. Use read_management_document and write_management_document to access the configured storage; it may be outside your conversation's working directory. Updating a file requires the returned disk version as expected_revision. Creating or editing a document does not commit or push it.
Keep workspace documents local until a personal fork is explicitly configured. A saved target does not trigger a push. When a push is requested, check get_task_status for this main task to obtain its current documentPushTarget; never substitute a default code remote or push code baseline refs.`;
    }
    const owner = records.find((record) => record.tasks[taskId]);
    const assignment = owner?.tasks[taskId];
    if (owner && assignment) {
      const workspaceFile = this.deps.agentFiles
        ? await this.getWorkspaceAgentFile(owner.id)
        : undefined;
      if (
        workspaceFile &&
        (assignment.workspaceContext?.fileRevision !== workspaceFile.metadata.fileRevision ||
          assignment.workspaceContext?.contentDigest !== workspaceFile.metadata.contentDigest)
      ) {
        await this.locks.runExclusive(owner.id, async () => {
          const latest = await this.get(owner.id);
          const latestAssignment = latest.tasks[taskId];
          if (!latestAssignment) return;
          latestAssignment.workspaceContext = {
            fileRevision: workspaceFile.metadata.fileRevision,
            contentDigest: workspaceFile.metadata.contentDigest,
          };
          await this.save(latest);
        });
      }
      const workspaceContext = workspaceFile
        ? this.formatWorkspaceAgentFileContext(workspaceFile)
        : '';
      return `${workspaceContext}You are executing delegated Emdash task ${taskId}.
Keep code on this task's branch. Before finishing, call submit_task_result with this task ID,
a stable request_id, a summary, commit references, checks actually run and unresolved issues.
Do not mark the task complete yourself. A member of the responsible main task workspace reviews your result.
Approved prerequisite versions: ${JSON.stringify(assignment.dependencyResults ?? [])}. These references do not install changes into this repository; consume the specified commits or versions explicitly.
Frozen workspace documents: ${JSON.stringify(assignment.documents ?? [])}. Use these saved versions as task context. They grant access only to these snapshots, not to the rest of the source workspace document storage. Read a snapshot through read_management_document with its coordinatorId, path and revision.`;
    }
    return undefined;
  }
  private parseRecord(value: unknown): Coordinator {
    const parsed = coordinatorRecord.safeParse(value);
    if (parsed.status !== 'ok') throw new Error(`Cannot read coordinator record: ${parsed.status}`);
    const stored = coordinatorRecord.schema.parse(parsed.data);
    const latestRun = Object.values(stored.agentRuns)
      .filter((run) => run.owner.kind === 'conversation')
      .sort((left, right) => right.startedAt - left.startedAt)[0];
    const record = Object.assign(stored, {
      taskId: latestRun?.taskId ?? stored.legacyRuntime?.taskId ?? `workspace:${stored.id}`,
      conversationId:
        latestRun?.conversationId ??
        stored.legacyRuntime?.conversationId ??
        stored.inboxConversationId ??
        `workspace-inbox:${stored.id}`,
      primary: latestRun
        ? {
            agent: latestRun.snapshot.agent,
            connection: latestRun.snapshot.connection,
            supplierId: latestRun.snapshot.supplierId,
            model: latestRun.snapshot.model,
            effort: latestRun.snapshot.effort,
          }
        : (stored.legacyRuntime?.primary ?? {}),
      delegationDefaults: stored.legacyRuntime?.delegationDefaults ?? {},
      params: stored.legacyRuntime?.params,
    }) as Coordinator;
    if (
      record.name === 'Main agent' ||
      record.name === 'Main Agent' ||
      record.name === '主 Agent'
    ) {
      record.name = '主任务工作区';
    }
    return record;
  }
  private async get(id: string): Promise<Coordinator> {
    const record = await this.deps.store.getOrThrow(id);
    if (!record) throw new Error('The main task workspace no longer exists.');
    return this.parseRecord(record);
  }
  private async save(record: Coordinator): Promise<void> {
    record.version = '15';
    record.updatedAt = Date.now();
    const prepared = await this.deps.agentFiles?.prepare(record);
    if (prepared) record.workspaceAgentFile = prepared.metadata;
    try {
      await this.deps.store.setOrThrow(
        record.id,
        coordinatorRecord.schema.parse(record) as Coordinator
      );
    } catch (error) {
      await prepared
        ?.rollback()
        .catch((rollbackError) => this.deps.reportError?.(rollbackError, record.id));
      throw error;
    }
    this.deps.emit({
      coordinatorId: record.id,
      projectId: record.projectId,
      taskId: this.runtimeTaskId(record),
    });
  }

  private async saveMany(records: Coordinator[]): Promise<void> {
    const prepared = [] as Awaited<ReturnType<WorkspaceAgentFiles['prepare']>>[];
    try {
      for (const record of records) {
        record.version = '15';
        record.updatedAt = Date.now();
        const next = await this.deps.agentFiles?.prepare(record);
        if (next) {
          prepared.push(next);
          record.workspaceAgentFile = next.metadata;
        }
      }
      await this.deps.store.setManyOrThrow(
        records.map((record) => ({
          key: record.id,
          value: coordinatorRecord.schema.parse(record) as Coordinator,
        }))
      );
    } catch (error) {
      await Promise.all(
        prepared.map((entry) =>
          entry
            .rollback()
            .catch((rollbackError) =>
              this.deps.reportError?.(rollbackError, 'workspace-agent-file')
            )
        )
      );
      throw error;
    }
    for (const record of records)
      this.deps.emit({
        coordinatorId: record.id,
        projectId: record.projectId,
        taskId: this.runtimeTaskId(record),
      });
  }

  private runtimeTaskId(record: Coordinator): string | undefined {
    return (
      Object.values(record.agentRuns).find((run) =>
        ['starting', 'running', 'idle', 'stopping'].includes(run.state)
      )?.taskId ?? record.legacyRuntime?.taskId
    );
  }

  private workspaceTaskIds(record: Coordinator): Set<string> {
    return new Set([
      `workspace:${record.id}`,
      ...(record.legacyRuntime ? [record.legacyRuntime.taskId] : []),
      ...Object.values(record.agentRuns).map((run) => run.taskId),
    ]);
  }

  private isWorkspaceCaller(record: Coordinator, caller: AgentCaller): boolean {
    return (
      caller.projectId === record.projectId && this.workspaceTaskIds(record).has(caller.taskId)
    );
  }

  private async workspaceAgentFileContext(record: Coordinator): Promise<string> {
    // Browser-independent service tests may omit the filesystem adapter. Production always wires
    // it, and the explicit file API still fails closed when it is unavailable.
    if (!this.deps.agentFiles) return '';
    const file = await this.getWorkspaceAgentFile(record.id);
    return this.formatWorkspaceAgentFileContext(file);
  }

  private async getWorkspaceAgentFileUnlocked(
    record: Coordinator
  ): Promise<WorkspaceAgentFileContent> {
    if (!this.deps.agentFiles)
      throw new Error('workspace-context-unavailable: the protected AGENTS.md service is missing.');
    const prepared = await this.deps.agentFiles.prepare(record);
    record.workspaceAgentFile = prepared.metadata;
    return {
      metadata: prepared.metadata,
      content: prepared.content,
      absolutePath: prepared.absolutePath,
    };
  }

  private formatWorkspaceAgentFileContext(file: WorkspaceAgentFileContent): string {
    return `<emdash-workspace-agents file_revision="${file.metadata.fileRevision}" content_digest="${file.metadata.contentDigest}">\n${file.content}\n</emdash-workspace-agents>\n`;
  }

  async getWorkspaceAgentFile(id: string): Promise<WorkspaceAgentFileContent> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (!this.deps.agentFiles)
        throw new Error(
          'workspace-context-unavailable: the protected AGENTS.md service is missing.'
        );
      const prepared = await this.deps.agentFiles.prepare(record);
      record.workspaceAgentFile = prepared.metadata;
      try {
        await this.deps.store.setOrThrow(
          record.id,
          coordinatorRecord.schema.parse(record) as Coordinator
        );
      } catch (error) {
        await prepared
          .rollback()
          .catch((rollbackError) => this.deps.reportError?.(rollbackError, record.id));
        throw error;
      }
      return {
        metadata: prepared.metadata,
        content: prepared.content,
        absolutePath: prepared.absolutePath,
      };
    });
  }

  async regenerateWorkspaceAgentFile(id: string): Promise<WorkspaceAgentFileContent> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (!this.deps.agentFiles)
        throw new Error(
          'workspace-context-unavailable: the protected AGENTS.md service is missing.'
        );
      const prepared = await this.deps.agentFiles.prepare(record, { force: true });
      record.workspaceAgentFile = prepared.metadata;
      try {
        await this.deps.store.setOrThrow(
          record.id,
          coordinatorRecord.schema.parse(record) as Coordinator
        );
      } catch (error) {
        await prepared
          .rollback()
          .catch((rollbackError) => this.deps.reportError?.(rollbackError, record.id));
        throw error;
      }
      this.deps.emit({
        coordinatorId: record.id,
        projectId: record.projectId,
        taskId: this.runtimeTaskId(record),
      });
      return {
        metadata: prepared.metadata,
        content: prepared.content,
        absolutePath: prepared.absolutePath,
      };
    });
  }

  async repairWorkspaceAgentFile(relativePath: string): Promise<void> {
    const record = (await this.list({ includeDeleted: true })).find(
      (entry) => entry.workspaceAgentFile?.relativePath === relativePath
    );
    if (!record) return;
    await this.getWorkspaceAgentFile(record.id);
    this.deps.emit({
      coordinatorId: record.id,
      projectId: record.projectId,
      taskId: this.runtimeTaskId(record),
    });
  }
  async openProject(projectId: string): Promise<Coordinator> {
    await this.deps.assertProjectAvailable(projectId);
    const record = await this.ensureProject(projectId);
    return this.open(record.id);
  }
  async openWorkspaceTask(id: string): Promise<{ projectId: string; taskId: string }> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) throw new Error('该工作区位于 Trash（废纸篓），请先恢复。');
      await this.deps.assertProjectAvailable(record.projectId);
      const runtime = this.deps.resources();
      let binding = record.legacyRuntime;
      if (!binding) {
        binding = {
          taskId: randomUUID(),
          conversationId: randomUUID(),
          primary: { agent: await this.deps.defaultAgent() },
          delegationDefaults: {},
        };
        record.legacyRuntime = binding;
      }
      if (!binding.params) {
        const providerId = binding.primary.agent ?? (await this.deps.defaultAgent());
        const params = await runtime.prepare(
          {
            taskId: binding.taskId,
            conversationId: binding.conversationId,
            projectId: record.projectId,
            providerId,
            title: record.name,
            cwd: null,
          },
          {
            kind: 'create_task',
            projectId: record.projectId,
            name: record.name,
          },
          {
            taskId: binding.taskId,
            conversationId: binding.conversationId,
            role: 'coordination',
          }
        );
        params.taskConfig.role = 'coordination';
        params.taskConfig.initialConversation = undefined;
        binding.primary = { ...binding.primary, agent: providerId };
        binding.params = params;
        binding.compatibilityRuntimeState = 'task-only';
        await this.save(record);
      }
      const state = await runtime.findTask(binding.taskId, record.projectId);
      if (state === 'deleted') throw new Error('统一协调区的 Task 已被删除，请先恢复对应项目。');
      if (state === 'missing') await runtime.create(binding.params);
      await runtime.activate(binding.taskId, record.projectId);
      if (binding.compatibilityRuntimeState !== 'provisioned') {
        binding.compatibilityRuntimeState = 'provisioned';
        await this.save(record);
      }
      return { projectId: record.projectId, taskId: binding.taskId };
    });
  }
  async open(id: string): Promise<Coordinator> {
    const record = await this.get(id);
    if (record.deletedAt) throw new Error('该工作区位于 Trash（废纸篓），请先恢复。');
    return record;
  }
  private documentService() {
    if (!this.deps.documents) throw new Error('Workspace documents are unavailable.');
    return this.deps.documents;
  }
  private async documentRecord(id: string) {
    const saved = await this.get(id);
    await this.assertDocumentAvailable(saved);
    if (!saved.documentStorage && !saved.legacyRuntime?.params)
      throw new Error('请先明确启用工作区文档存储；浏览工作区不会自动创建管理 worktree。');
    return saved;
  }
  private async assertDocumentAvailable(saved: Coordinator) {
    await this.deps.assertProjectAvailable(saved.projectId);
    if (saved.documentStorage) {
      await this.deps.assertProjectAvailable(saved.documentStorage.projectId);
      if (saved.documentStorage.state !== 'ready')
        throw new Error(
          'Document storage setup is incomplete. Retry setup using the saved project.'
        );
      const state = await this.deps
        .resources()
        .findTask(saved.documentStorage.taskId, saved.documentStorage.projectId);
      if (state !== 'available')
        throw new Error('The saved document workspace is unavailable. Its binding is preserved.');
    }
  }
  async createDocumentStorage(id: string, projectId: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.deps.assertProjectAvailable(record.projectId);
      await this.deps.assertProjectAvailable(projectId);
      const runtime = this.deps.resources();
      if (
        record.documentMigration &&
        !['complete', 'cancelled'].includes(record.documentMigration.phase)
      )
        throw new Error(
          'Finish or cancel the pending document migration before setting up storage.'
        );
      let storage = record.documentStorage;
      if (storage && storage.projectId !== projectId)
        throw new Error('Use document migration to change the saved storage project.');
      if (!storage) {
        if (
          record.legacyRuntime?.params &&
          record.legacyRuntime.params.workspaceConfig.git.kind !== 'none'
        )
          throw new Error('Use document migration to preserve the documents in this workspace.');
        storage = await this.prepareDocumentTarget(record, projectId);
        record.documentStorage = storage;
        await this.save(record);
      }
      const state = await runtime.findTask(storage.taskId, storage.projectId);
      if (state === 'deleted')
        throw new Error(
          'The document storage task was removed or archived. Its binding is preserved.'
        );
      if (state === 'missing') await runtime.create(storage.params);
      await runtime.activate(storage.taskId, storage.projectId);
      if (storage.state !== 'ready') {
        storage.state = 'ready';
        record.projectIds = [...new Set([...record.projectIds, storage.projectId])];
        await this.save(record);
      }
      return record;
    });
  }
  async cancelDocumentStorageSetup(id: string, taskId: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.deps.assertProjectAvailable(record.projectId);
      const storage = record.documentStorage;
      if (!storage) return record;
      if (storage.taskId !== taskId)
        throw new Error('The document storage setup changed. Refresh before cancelling.');
      if (storage.state !== 'preparing')
        throw new Error('Use document migration to preserve the saved documents.');
      record.documentStorageHistory = [...(record.documentStorageHistory ?? []), storage];
      record.documentStorage = undefined;
      record.documentPushTarget = undefined;
      await this.save(record);
      return record;
    });
  }
  private async prepareDocumentTarget(
    record: Coordinator,
    projectId: string
  ): Promise<DocumentStorage> {
    const taskId = randomUUID();
    const params = await this.deps.resources().prepare(
      {
        taskId: this.runtimeTaskId(record) ?? `workspace:${record.id}`,
        conversationId:
          record.notificationConversationId ??
          record.legacyRuntime?.conversationId ??
          record.inboxConversationId ??
          `workspace-inbox:${record.id}`,
        projectId: record.projectId,
        providerId: 'emdash-workspace',
        title: record.name,
        cwd: null,
      },
      { kind: 'create_task', projectId, name: `${record.name} documents` },
      { taskId, conversationId: randomUUID(), role: 'coordination' }
    );
    if (
      params.workspaceConfig.git.kind !== 'management' ||
      params.workspaceConfig.workspace.kind !== 'new-worktree'
    )
      throw new Error('Choose a Git repository for management document storage.');
    params.taskConfig.role = 'coordination';
    params.taskConfig.initialConversation = undefined;
    return { projectId, taskId, params, state: 'preparing' };
  }
  async prepareDocumentMigration(id: string, input: DocumentMigrationInput): Promise<Coordinator> {
    const selected = documentMigrationInputSchema.parse(input);
    for (const path of selected.paths) this.assertMutableWorkspaceDocumentPath(path, 'move');
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.deps.assertProjectAvailable(record.projectId);
      await this.deps.assertProjectAvailable(selected.projectId);
      const paths = [...new Set(selected.paths)].sort();
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([selected.projectId, paths]))
        .digest('hex');
      if (record.documentMigration?.id === selected.requestId) {
        if (record.documentMigration.fingerprint !== fingerprint)
          throw new Error('This migration request has different parameters.');
        return record;
      }
      if (
        record.documentMigration &&
        !['complete', 'cancelled'].includes(record.documentMigration.phase)
      )
        throw new Error('Finish or cancel the pending document migration first.');
      const source =
        record.documentStorage ??
        (record.legacyRuntime?.params
          ? {
              projectId: record.projectId,
              taskId: record.legacyRuntime.taskId,
              params: record.legacyRuntime.params,
              state: 'ready' as const,
            }
          : undefined);
      if (!source)
        throw new Error('Set up document storage before preparing a document migration.');
      if (source.state !== 'ready')
        throw new Error('Finish the saved document storage setup first.');
      const documents = this.documentService();
      if (!documents.readMigrationSource) throw new Error('Document migration is unavailable.');
      const files: ManagementDocument[] = [];
      for (const path of paths)
        files.push(await documents.readMigrationSource(record, source, path));
      if (
        files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content, 'utf8'), 0) >
        16 * 1024 * 1024
      )
        throw new Error('Choose workspace documents totaling no more than 16 MiB per migration.');
      const target = await this.prepareDocumentTarget(record, selected.projectId);
      record.documentMigration = {
        id: selected.requestId,
        fingerprint,
        source,
        target,
        files,
        copied: [],
        phase: 'prepared',
      };
      await this.save(record);
      return record;
    });
  }
  async runDocumentMigration(id: string, migrationId: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const migration = record.documentMigration;
      if (!migration || migration.id !== migrationId)
        throw new Error('The document migration changed. Refresh before continuing.');
      if (migration.phase === 'complete') return record;
      if (migration.phase === 'cancelled')
        throw new Error('This document migration was cancelled.');
      const documents = this.documentService();
      if (!documents.readMigrationSource || !documents.copyMigrationDocument)
        throw new Error('Document migration is unavailable.');
      const readSource = documents.readMigrationSource.bind(documents);
      const copy = documents.copyMigrationDocument.bind(documents);
      const verifySource = async () => {
        for (const file of migration.files) {
          const actual = await readSource(record, migration.source, file.path);
          if (
            actual.workspaceId !== file.workspaceId ||
            actual.revision !== file.revision ||
            actual.content !== file.content
          )
            throw new Error(
              `Source document changed: ${file.path}. Cancel this plan and prepare a migration from the saved source.`
            );
        }
      };
      try {
        await this.deps.assertProjectAvailable(record.projectId);
        await this.deps.assertProjectAvailable(migration.target.projectId);
        await verifySource();
        const runtime = this.deps.resources();
        const state = await runtime.findTask(migration.target.taskId, migration.target.projectId);
        if (state === 'deleted')
          throw new Error('The migration destination was removed. Original storage is preserved.');
        if (state === 'missing') await runtime.create(migration.target.params);
        await runtime.activate(migration.target.taskId, migration.target.projectId);
        migration.target.state = 'ready';
        migration.phase = 'copying';
        migration.error = undefined;
        await this.save(record);
        for (const file of migration.files) {
          const copied = await copy(record, migration.target, file);
          if (copied.content !== file.content)
            throw new Error(`Document copy verification failed: ${file.path}`);
          migration.copied = [
            ...migration.copied.filter((entry) => entry.path !== file.path),
            { path: file.path, revision: copied.revision },
          ];
          await this.save(record);
        }
        await verifySource();
        for (const file of migration.files) {
          const revision = migration.copied.find((entry) => entry.path === file.path)?.revision;
          if (!revision) throw new Error(`Missing copied document version: ${file.path}`);
          const copied = await documents.read(
            { ...record, documentStorage: migration.target },
            file.path,
            revision
          );
          if (copied.content !== file.content)
            throw new Error(`Document verification failed: ${file.path}`);
        }
        migration.phase = 'verified';
        await this.save(record);
        record.documentStorageHistory = [
          ...(record.documentStorageHistory ?? []).filter(
            (entry) => entry.taskId !== migration.source.taskId
          ),
          migration.source,
        ];
        record.documentStorage = migration.target;
        record.documentPushTarget = undefined;
        record.projectIds = [...new Set([...record.projectIds, migration.target.projectId])];
        migration.phase = 'complete';
        await this.save(record);
        return record;
      } catch (error) {
        const persisted = await this.get(id);
        if (persisted.documentMigration?.id === migrationId) {
          persisted.documentMigration.error =
            error instanceof Error ? error.message : String(error);
          await this.save(persisted);
        }
        throw error;
      }
    });
  }
  async cancelDocumentMigration(id: string, migrationId: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const migration = record.documentMigration;
      if (!migration || migration.id !== migrationId)
        throw new Error('The document migration changed. Refresh before cancelling.');
      if (migration.phase === 'complete')
        throw new Error(
          'The migration is complete. Prepare another migration to move documents again.'
        );
      if (migration.phase === 'cancelled') return record;
      record.documentStorageHistory = [...(record.documentStorageHistory ?? []), migration.target];
      migration.phase = 'cancelled';
      await this.save(record);
      return record;
    });
  }
  async documentWorkspace(id: string) {
    return this.documentService().describe(await this.documentRecord(id));
  }
  async createDocument(id: string, path: string) {
    this.assertMutableWorkspaceDocumentPath(path, 'create');
    return this.documentService().create(await this.documentRecord(id), path);
  }
  async writeDocument(id: string, input: DocumentWrite, caller?: AgentCaller) {
    this.assertMutableWorkspaceDocumentPath(input.path, 'edit');
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.assertDocumentAvailable(record);
      if (caller && !this.isWorkspaceCaller(record, caller))
        throw new Error(
          'Only a conversation in this main task workspace can write workspace documents.'
        );
      const documents = this.documentService();
      if (!documents.write) throw new Error('Workspace document writes are unavailable.');
      const result = await documents.write(record, input);
      this.deps.emit({
        coordinatorId: record.id,
        projectId: record.projectId,
        taskId: this.runtimeTaskId(record),
      });
      return result;
    });
  }
  async documentPushOptions(id: string) {
    const documents = this.documentService();
    if (!documents.pushTargets)
      throw new Error('Workspace document push configuration is unavailable.');
    return documents.pushTargets(await this.documentRecord(id));
  }
  async configureDocumentPush(id: string, remote: string | null, expectedFingerprint?: string) {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.deps.assertProjectAvailable(record.projectId);
      if (remote === null) record.documentPushTarget = undefined;
      else {
        await this.assertDocumentAvailable(record);
        const documents = this.documentService();
        if (!documents.pushTarget)
          throw new Error('Workspace document push configuration is unavailable.');
        const target = await documents.pushTarget(record, remote);
        if (target.fingerprint !== expectedFingerprint)
          throw new Error(
            'The document destination changed. Refresh the remote list before saving.'
          );
        record.documentPushTarget = target;
      }
      await this.save(record);
      return record;
    });
  }
  async prepareDocumentPush(id: string, expectedRevision: string, expectedFingerprint: string) {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      await this.assertDocumentAvailable(record);
      const documents = this.documentService();
      if (!documents.preparePush) throw new Error('Workspace document push is unavailable.');
      if (record.documentPushTarget?.fingerprint !== expectedFingerprint)
        throw new Error(
          'The document push target changed. Review the saved remote before pushing.'
        );
      return documents.preparePush(record, expectedRevision);
    });
  }
  async commitDocuments(id: string, input: DocumentCommit) {
    for (const path of input.paths) this.assertMutableWorkspaceDocumentPath(path, 'commit');
    return this.locks.runExclusive(id, async () => {
      const documents = this.documentService();
      if (!documents.commit) throw new Error('Workspace document commits are unavailable.');
      const record = await this.get(id);
      await this.assertDocumentAvailable(record);
      if (!record.documentStorage && !record.legacyRuntime?.params)
        throw new Error('Set up the workspace document storage before committing.');
      return documents.commit(record, input);
    });
  }
  async readDocument(id: string, path: string, revision?: string, caller?: AgentCaller) {
    if (caller) {
      const records = await this.accessRecords(caller);
      const principal = coordinatorPrincipal(caller, records);
      if (principal.kind === 'worker') {
        const snapshots = (principal.assignment.documents ?? []).filter(
          (doc) =>
            doc.coordinatorId === id &&
            doc.path === path &&
            (!revision || doc.revision === revision)
        );
        if (snapshots.length > 1)
          throw new Error('Choose the explicit version of this task document.');
        if (snapshots.length === 1) return snapshots[0];
      }
    }
    const documents = this.documentService();
    const record = await this.get(id);
    if (
      caller &&
      !(await this.mayAccessTask(
        caller,
        { id: this.runtimeTaskId(record) ?? `workspace:${record.id}`, projectId: record.projectId },
        'read'
      ))
    )
      throw new Error('Workspace document permission denied.');
    await this.deps.assertProjectAvailable(record.projectId);
    // Reading cannot allocate or start a main task workspace on behalf of a worker.
    return documents.read(record, path, revision);
  }

  private assertMutableWorkspaceDocumentPath(path: string, action: string): void {
    if (path.toLocaleLowerCase() !== 'agents.md') return;
    throw new Error(
      `protected-workspace-system-file: cannot ${action} AGENTS.md. Change the workspace settings or use the protected context viewer instead.`
    );
  }
  async update(
    id: string,
    patch: {
      name?: string;
      purpose?: string;
      primary?: AgentSelection;
      delegationDefaults?: AgentSelection;
      projectAccess?: ProjectAccess;
      projectIds?: string[];
    }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) throw new Error('Restore this workspace from Trash before editing it.');
      const name = patch.name?.trim();
      const purpose = patch.purpose?.trim() ?? (patch.purpose === '' ? '' : undefined);
      if (patch.name !== undefined && !name) throw new Error('Name the main task workspace.');
      if (patch.projectAccess?.mode === 'selected')
        for (const projectId of patch.projectAccess.projectIds)
          await this.deps.assertProjectAvailable(projectId);
      if (patch.projectIds)
        for (const projectId of patch.projectIds) await this.deps.assertProjectAvailable(projectId);
      if (patch.primary && record.params)
        throw new Error('Change the active main conversation through its session settings.');
      for (const selection of [patch.primary, patch.delegationDefaults]) {
        if (!selection) continue;
        const resolved = await this.deps.resolveSelection(selection);
        if (resolved.errors.length) throw new Error(resolved.errors.join(' '));
      }
      const next = {
        ...record,
        ...patch,
        ...(name && { name }),
        ...(purpose !== undefined && { purpose }),
      };
      await this.save(next);
      if (patch.projectAccess) this.deps.onSchedulingChange?.();
      return next;
    });
  }

  async addWorkItem(
    id: string,
    input: Pick<WorkspaceWorkItem, 'title' | 'detail'> &
      Partial<Pick<WorkspaceWorkItem, 'kind' | 'origin'>> & { requestId: string }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const title = input.title.trim();
      const detail = input.detail?.trim() || undefined;
      const existing = record.workItems[input.requestId];
      if (existing) {
        if (existing.title !== title || existing.detail !== detail)
          throw new Error('This work item request has different content.');
        return record;
      }
      const now = Date.now();
      record.workItems[input.requestId] = {
        id: input.requestId,
        kind: input.kind ?? 'delivery',
        origin: input.origin ?? { kind: 'user' },
        title,
        ...(detail && { detail }),
        state: 'open',
        taskIds: [],
        createdAt: now,
        updatedAt: now,
      };
      await this.save(record);
      return record;
    });
  }

  async createOptimizationRun(
    id: string,
    input: {
      requestId: string;
      conversationId: string;
      suggestionId?: string;
      executionMode: OptimizationRun['executionMode'];
      experienceConfirmation: OptimizationRun['experienceConfirmation'];
      objective: string;
      observedProblem: string;
      capturedContext: OptimizationRun['capturedContext'];
      baseline: OptimizationRun['baseline'];
      risk: OptimizationRisk;
    }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const existing = record.optimizationRuns[input.requestId];
      if (existing) {
        if (
          existing.objective !== input.objective.trim() ||
          existing.observedProblem !== input.observedProblem.trim()
        )
          throw new Error('This optimization request has different content.');
        return record;
      }
      if (input.suggestionId && !record.optimizationSuggestions[input.suggestionId])
        throw new Error('The optimization suggestion no longer exists.');
      const now = Date.now();
      const workItemId = randomUUID();
      record.workItems[workItemId] = {
        id: workItemId,
        kind: 'experience-improvement',
        origin: input.suggestionId
          ? { kind: 'accepted-suggestion', suggestionId: input.suggestionId }
          : { kind: 'agent', conversationId: input.conversationId },
        title: input.objective.trim().slice(0, 200),
        detail: input.observedProblem.trim(),
        state: 'open',
        taskIds: [],
        createdAt: now,
        updatedAt: now,
      };
      const requiresApproval =
        input.executionMode === 'proposal-first' || requiresOptimizationConfirmation(input.risk);
      record.optimizationRuns[input.requestId] = {
        id: input.requestId,
        workItemId,
        trigger: input.suggestionId
          ? {
              kind: 'accepted-suggestion',
              suggestionId: input.suggestionId,
              conversationId: input.conversationId,
            }
          : { kind: 'manual', conversationId: input.conversationId },
        executionMode: input.executionMode,
        experienceConfirmation: input.experienceConfirmation,
        objective: input.objective.trim(),
        observedProblem: input.observedProblem.trim(),
        capturedContext: input.capturedContext,
        baseline: input.baseline,
        risk: input.risk,
        state: 'captured',
        taskIds: [],
        acceptedResultVersions: [],
        stateHistory: [
          {
            state: 'captured',
            at: now,
            ...(requiresApproval && { reason: '实施前需要确认方案或高风险操作。' }),
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      if (input.suggestionId) {
        const suggestion = record.optimizationSuggestions[input.suggestionId]!;
        suggestion.state = 'accepted';
        suggestion.workItemId = workItemId;
        suggestion.runId = input.requestId;
        suggestion.updatedAt = now;
      }
      await this.save(record);
      return record;
    });
  }

  async transitionOptimizationRun(
    id: string,
    runId: string,
    input: {
      state: OptimizationRunState;
      reason?: string;
      risk?: OptimizationRisk;
      technicalValidationPassed?: boolean;
      userDecision?: 'pending' | 'accepted' | 'continue' | 'rollback';
      note?: string;
    }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const run = record.optimizationRuns[runId];
      if (!run) throw new Error('The optimization run no longer exists.');
      const nextRisk = input.risk ?? run.risk;
      if (input.risk) run.risk = input.risk;
      if (run.state === input.state) return record;
      if (!canTransitionOptimizationRun(run.state, input.state))
        throw new Error(`Cannot move an optimization from ${run.state} to ${input.state}.`);
      if (
        ['implementing', 'applying'].includes(input.state) &&
        requiresOptimizationConfirmation(nextRisk) &&
        run.state !== 'waiting_for_approval'
      )
        throw new Error('High-risk optimization requires explicit approval before implementation.');
      if (input.state === 'ready_to_apply' && input.technicalValidationPassed !== true)
        throw new Error('Technical validation must pass before an optimization can be applied.');
      const now = Date.now();
      run.state = input.state;
      run.updatedAt = now;
      run.stateHistory.push({
        state: input.state,
        at: now,
        ...(input.reason?.trim() && { reason: input.reason.trim() }),
      });
      if (
        input.technicalValidationPassed !== undefined ||
        input.userDecision !== undefined ||
        input.note !== undefined
      ) {
        run.observation = {
          technicalValidationPassed:
            input.technicalValidationPassed ?? run.observation?.technicalValidationPassed ?? false,
          userDecision: input.userDecision ?? run.observation?.userDecision ?? 'pending',
          ...(input.note?.trim() && { note: input.note.trim() }),
          updatedAt: now,
        };
      }
      const item = record.workItems[run.workItemId];
      if (item) {
        item.state = optimizationWorkItemState(input.state);
        item.updatedAt = now;
        item.resolvedAt = input.state === 'accepted' ? now : undefined;
      }
      await this.save(record);
      return record;
    });
  }

  async addOptimizationSuggestion(
    id: string,
    input: Omit<
      OptimizationSuggestion,
      'id' | 'state' | 'workItemId' | 'runId' | 'createdAt' | 'updatedAt'
    > & { requestId: string }
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const duplicate = Object.values(record.optimizationSuggestions).find(
        (suggestion) => suggestion.fingerprint === input.fingerprint && suggestion.state === 'new'
      );
      if (duplicate) return record;
      const now = Date.now();
      record.optimizationSuggestions[input.requestId] = {
        id: input.requestId,
        fingerprint: input.fingerprint,
        title: input.title.trim(),
        observedPattern: input.observedPattern.trim(),
        proposedOutcome: input.proposedOutcome.trim(),
        evidenceRefs: [...input.evidenceRefs],
        confidence: input.confidence,
        state: 'new',
        createdAt: now,
        updatedAt: now,
      };
      await this.save(record);
      return record;
    });
  }

  async updateOptimizationSuggestion(
    id: string,
    suggestionId: string,
    state: 'dismissed' | 'expired'
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const suggestion = record.optimizationSuggestions[suggestionId];
      if (!suggestion) throw new Error('The optimization suggestion no longer exists.');
      if (suggestion.state === 'accepted')
        throw new Error('An accepted optimization suggestion cannot be dismissed.');
      suggestion.state = state;
      suggestion.updatedAt = Date.now();
      await this.save(record);
      return record;
    });
  }

  async recordLivePromotion(
    id: string,
    input: Omit<LivePromotion, 'createdAt' | 'updatedAt'>
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const existing = record.livePromotions[input.id];
      if (existing && existing.toRevision !== input.toRevision)
        throw new Error('This live promotion request has different content.');
      if (input.state === 'healthy' && input.commits.length === 0)
        throw new Error('A healthy live revision must be backed by accepted commits.');
      if (['dependency', 'data-migration'].includes(input.changeClass) && !input.backupSetId)
        throw new Error('Dependency and data changes require a backup set before promotion.');
      if (input.optimizationRunId) {
        const run = record.optimizationRuns[input.optimizationRunId];
        if (!run) throw new Error('The optimization run no longer exists.');
        run.promotionId = input.id;
        run.updatedAt = Date.now();
      }
      const now = Date.now();
      record.livePromotions[input.id] = {
        ...input,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.save(record);
      return record;
    });
  }

  async updateWorkItem(
    id: string,
    workItemId: string,
    patch: Pick<WorkspaceWorkItem, 'state'> & Partial<Pick<WorkspaceWorkItem, 'title' | 'detail'>>
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const item = record.workItems[workItemId];
      if (!item) throw new Error('The work item no longer exists.');
      item.title = patch.title?.trim() || item.title;
      if ('detail' in patch) item.detail = patch.detail?.trim() || undefined;
      item.state = patch.state;
      item.updatedAt = Date.now();
      item.resolvedAt = ['done', 'deferred', 'cancelled'].includes(item.state)
        ? Date.now()
        : undefined;
      await this.save(record);
      return record;
    });
  }

  async checkpoint(id: string, requestId: string, title: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.lifecycle.kind !== 'ongoing')
        throw new Error('Only an ongoing main task workspace can create checkpoints.');
      const existing = record.checkpoints.find((checkpoint) => checkpoint.id === requestId);
      if (existing) {
        if (existing.title !== title.trim())
          throw new Error('Checkpoint request_id was already used with a different title.');
        return record;
      }
      const now = Date.now();
      record.checkpoints.push({
        id: requestId,
        title: title.trim(),
        workItemIds: Object.keys(record.workItems),
        createdAt: now,
      });
      record.lifecycle.lastCheckpointAt = now;
      await this.save(record);
      return record;
    });
  }

  async setLifecycleState(
    id: string,
    action: 'complete' | 'pause' | 'resume' | 'archive' | 'restore',
    note?: string
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) throw new Error('Restore this workspace from Trash first.');
      if (action === 'complete') {
        this.completeFinite(record, note);
      } else if (action === 'pause' || action === 'resume') {
        if (record.lifecycle.kind !== 'ongoing')
          throw new Error('Only an ongoing main task workspace can be paused or resumed.');
        record.lifecycle.state = action === 'pause' ? 'paused' : 'active';
      } else if (action === 'archive') {
        if (record.lifecycle.state !== 'archived')
          record.lifecycle.archivedFrom = record.lifecycle.state;
        record.lifecycle.state = 'archived';
      } else {
        if (record.lifecycle.state !== 'archived') return record;
        if (record.lifecycle.kind === 'finite') {
          record.lifecycle.state = record.lifecycle.archivedFrom ?? 'active';
          record.lifecycle.archivedFrom = undefined;
        } else {
          record.lifecycle.state = record.lifecycle.archivedFrom ?? 'active';
          record.lifecycle.archivedFrom = undefined;
        }
      }
      await this.save(record);
      return record;
    });
  }
  async completeAndArchive(id: string, note?: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      const availability = getCoordinatorActionAvailability(record).completeAndArchive;
      if (!availability.available) throw new Error(availability.reason);
      this.completeFinite(record, note);
      record.lifecycle.archivedFrom = 'completed';
      record.lifecycle.state = 'archived';
      await this.save(record);
      return record;
    });
  }
  async trash(id: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (record.deletedAt) return record;
      const availability = getCoordinatorActionAvailability(record).trash;
      if (!availability.available) throw new Error(availability.reason);
      record.deletedAt = Date.now();
      await this.save(record);
      return record;
    });
  }
  async restoreTrash(id: string): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (!record.deletedAt) return record;
      record.deletedAt = undefined;
      await this.save(record);
      return record;
    });
  }
  async permanentDeletePreview(id: string): Promise<CoordinatorPermanentDeletePreview> {
    const record = await this.get(id);
    if (!this.deps.taskDeletion) throw new Error('Task deletion is unavailable.');
    const resolvedChildren = await Promise.all(
      Object.values(record.tasks).map(async (assignment) => ({
        assignment,
        task: await this.deps.getTask(assignment.taskId),
      }))
    );
    const childTasks = resolvedChildren.filter(
      (entry): entry is typeof entry & { task: NonNullable<typeof entry.task> } => !!entry.task
    );
    const runtimeTaskIds = [
      ...(record.legacyRuntime ? [record.legacyRuntime.taskId] : []),
      ...Object.values(record.agentRuns).map((run) => run.taskId),
      ...(record.documentStorage ? [record.documentStorage.taskId] : []),
    ].filter((taskId, index, all) => all.indexOf(taskId) === index);
    const runtimeTasks = (
      await Promise.all(runtimeTaskIds.map((taskId) => this.deps.getTask(taskId)))
    ).filter((task): task is NonNullable<typeof task> => !!task);
    const mainTask = record.legacyRuntime
      ? (runtimeTasks.find((task) => task.id === record.legacyRuntime?.taskId) ?? null)
      : null;
    const auxiliaryTasks = runtimeTasks.filter((task) => task.id !== mainTask?.id);
    const liveTaskIds = [
      ...runtimeTasks.map((task) => task.id),
      ...childTasks.map(({ task }) => task.id),
    ];
    const preflight = liveTaskIds.length
      ? await this.deps.taskDeletion.getDeletePreflight(liveTaskIds)
      : { tasks: [] };
    const facts = new Map(preflight.tasks.map((item) => [item.taskId, item]));
    return {
      coordinatorId: record.id,
      name: record.name,
      mainTask: mainTask
        ? this.deleteTaskPreview(
            {
              taskId: mainTask.id,
              projectId: mainTask.projectId,
              name: mainTask.name,
            },
            facts.get(mainTask.id)
          )
        : null,
      childTasks: [...auxiliaryTasks, ...childTasks.map(({ task }) => task)].map((task) =>
        this.deleteTaskPreview(
          { taskId: task.id, projectId: task.projectId, name: task.name },
          facts.get(task.id)
        )
      ),
      staleTaskCount:
        resolvedChildren.length - childTasks.length + runtimeTaskIds.length - runtimeTasks.length,
    };
  }
  async permanentlyDelete(id: string, options: CoordinatorPermanentDeleteOptions): Promise<void> {
    await this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (!this.deps.taskDeletion || !this.deps.store.delOrThrow)
        throw new Error('Permanent main task workspace deletion is unavailable.');
      if (options.deleteChildren) {
        for (const assignment of Object.values(record.tasks)) {
          const task = await this.deps.getTask(assignment.taskId);
          if (!task) continue;
          await this.deps.taskDeletion.deleteTask(task.projectId, task.id, {
            deleteWorktree: true,
            deleteBranch: options.deleteChildBranches,
            deleteConversations: true,
          });
        }
      }
      const runtimeTaskIds = [
        ...(record.legacyRuntime ? [record.legacyRuntime.taskId] : []),
        ...Object.values(record.agentRuns).map((run) => run.taskId),
        ...(record.documentStorage ? [record.documentStorage.taskId] : []),
      ].filter((taskId, index, all) => all.indexOf(taskId) === index);
      for (const taskId of runtimeTaskIds) {
        const task = await this.deps.getTask(taskId);
        if (!task) continue;
        await this.deps.taskDeletion.deleteCoordinationTask(task.projectId, task.id, {
          deleteWorktree: true,
          deleteBranch: true,
          deleteConversations: true,
        });
      }
      await this.deps.agentFiles?.remove(record);
      try {
        await this.deps.store.delOrThrow(record.id);
      } catch (error) {
        // The metadata still exists, so restoring the protected context keeps the delete atomic
        // from the user's perspective.
        await this.deps.agentFiles
          ?.prepare(record)
          .catch((restoreError) => this.deps.reportError?.(restoreError, record.id));
        throw error;
      }
      this.deps.emit({
        coordinatorId: record.id,
        projectId: record.projectId,
        taskId: this.runtimeTaskId(record),
      });
    });
  }
  private deleteTaskPreview(
    task: Pick<CoordinatorDeleteTaskPreview, 'taskId' | 'projectId' | 'name'>,
    facts?: TaskDeletePreflightItem
  ): CoordinatorDeleteTaskPreview {
    return {
      ...task,
      hasWorktree: facts?.hasWorktree ?? false,
      hasUncommittedChanges: facts?.hasUncommittedChanges ?? false,
      hasDeletableBranch: facts?.hasDeletableBranch ?? false,
      hostReachable: facts?.hostReachable ?? true,
      changedLines: facts?.changedLines,
      unpushedCommits: facts?.unpushedCommits,
    };
  }
  private completeFinite(record: Coordinator, note?: string): void {
    if (record.lifecycle.kind !== 'finite')
      throw new Error('Ongoing main task workspaces use checkpoints instead of completion.');
    if (Object.values(record.tasks).some((task) => !['done', 'cancelled'].includes(task.state)))
      throw new Error('Finish or cancel active tasks before completing this main task workspace.');
    if (
      Object.values(record.workItems).some(
        (item) => !['done', 'deferred', 'cancelled'].includes(item.state)
      )
    )
      throw new Error(
        'Resolve, defer or cancel open work items before completing this main task workspace.'
      );
    const now = Date.now();
    record.lifecycle.state = 'completed';
    record.lifecycle.completedAt = now;
    record.lifecycle.completionNote = note?.trim() || undefined;
    const workItems = Object.values(record.workItems);
    record.completionReport = {
      generatedAt: now,
      summary: note?.trim() || record.purpose || `${record.name} 已按完成条件结束。`,
      linkedProjectIds: [...record.projectIds],
      workItems: {
        total: workItems.length,
        done: workItems.filter((item) => item.state === 'done').length,
        deferred: workItems.filter((item) => item.state === 'deferred').length,
        cancelled: workItems.filter((item) => item.state === 'cancelled').length,
      },
      tasks: Object.values(record.tasks).map((task) => ({
        taskId: task.taskId,
        name: task.name,
        projectId: task.projectId,
        state: task.state,
        summary: task.result?.summary,
        commits: task.result?.commits ?? [],
        checks: task.result?.checks ?? [],
        unresolved: task.result?.unresolved ?? [],
        prUrls: task.result?.prUrls ?? [],
      })),
      checkpoints: [...record.checkpoints],
    };
  }
  async selectionOptions(id: string, selection: AgentSelection): Promise<ResolvedAgentSelection> {
    const record = await this.get(id);
    await this.deps.assertProjectAvailable(record.projectId);
    return this.deps.resolveSelection(selection);
  }
  async bindConversation(
    id: string,
    conversationId: string | undefined,
    autoResume: boolean
  ): Promise<Coordinator> {
    const record = await this.deliveries.runExclusive(id, () =>
      this.locks.runExclusive(id, async () => {
        const latest = await this.get(id);
        await this.deps.assertProjectAvailable(latest.projectId);
        if (!autoResume) {
          latest.autoResumeResults = false;
          await this.save(latest);
          return latest;
        }
        if (!conversationId)
          throw new Error('Choose a conversation before enabling automatic continuation.');
        const conversation = await this.deps.getConversation(conversationId);
        const workspaceTaskIds = this.workspaceTaskIds(latest);
        if (
          !conversation ||
          !workspaceTaskIds.has(conversation.taskId) ||
          conversation.projectId !== latest.projectId
        )
          throw new Error(
            'Choose an available conversation belonging to this main task workspace.'
          );
        if (latest.notificationConversationId === conversationId && latest.autoResumeResults)
          return latest;
        latest.notificationConversationId = conversationId;
        latest.autoResumeResults = true;
        for (const event of latest.events)
          if (event.state !== 'acknowledged') {
            event.state = 'pending';
            event.error = undefined;
          }
        await this.save(latest);
        return latest;
      })
    );
    void this.deliverPending(id).catch((error) => this.deps.reportError?.(error, id));
    this.deps.onSchedulingChange?.();
    return record;
  }
  async updateResultRoutingPolicy(id: string, policy: ResultRoutingPolicy): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      record.resultRoutingPolicy = policy;
      await this.save(record);
      return record;
    });
  }
  async defaultsForCaller(caller: AgentCaller): Promise<AgentSelection> {
    const record = (await this.list()).find(
      (entry) => this.isWorkspaceCaller(entry, caller) || entry.tasks[caller.taskId]
    );
    if (!record) return {};
    const defaults = record.legacyRuntime?.delegationDefaults ?? {};
    return {
      ...defaults,
      agent: defaults.agent ?? (await this.deps.defaultAgent()),
    };
  }

  async getTaskCoordination(taskId: string) {
    const record = (await this.list()).find(
      (entry) => this.workspaceTaskIds(entry).has(taskId) || entry.tasks[taskId]
    );
    if (!record) return null;
    const mainTaskId = this.runtimeTaskId(record) ?? `workspace:${record.id}`;
    const mainConversationId =
      record.notificationConversationId ??
      record.legacyRuntime?.conversationId ??
      record.inboxConversationId ??
      `workspace-inbox:${record.id}`;
    const isWorkspaceTask = this.workspaceTaskIds(record).has(taskId);
    return {
      coordinatorId: record.id,
      mainTaskId,
      mainConversationId,
      assignment: record.tasks[taskId] ?? null,
      ...(isWorkspaceTask &&
        record.documentPushTarget && { documentPushTarget: record.documentPushTarget }),
      ...(isWorkspaceTask &&
        record.documentStorage && {
          documentStorage: {
            projectId: record.documentStorage.projectId,
            taskId: record.documentStorage.taskId,
            state: record.documentStorage.state,
          },
        }),
    };
  }
  private async accessRecords(caller: AgentCaller, targetTaskId?: string): Promise<Coordinator[]> {
    const records: Coordinator[] = [];
    for (const value of Object.values(await this.deps.store.getAll())) {
      if (!value) continue;
      try {
        records.push(this.parseRecord(value));
      } catch (error) {
        if (
          value.taskId === caller.taskId ||
          `workspace:${value.id}` === caller.taskId ||
          value.tasks?.[caller.taskId] ||
          (targetTaskId &&
            (value.taskId === targetTaskId ||
              `workspace:${value.id}` === targetTaskId ||
              value.tasks?.[targetTaskId]))
        )
          throw error;
        this.deps.reportError?.(error, value.id);
      }
    }
    return records;
  }
  async mayAccessProject(
    caller: AgentCaller,
    projectId: string,
    intent: 'read' | 'delegate'
  ): Promise<boolean> {
    const records = await this.accessRecords(caller);
    return mayAccessProject(caller, coordinatorPrincipal(caller, records), projectId, intent);
  }
  async mayAccessTask(
    caller: AgentCaller,
    target: { id: string; projectId: string },
    intent: 'read' | 'control'
  ): Promise<boolean> {
    return mayAccessTask(caller, await this.accessRecords(caller, target.id), target, intent);
  }
  async assertDelegationGrants(caller: AgentCaller, projectIds: string[]): Promise<void> {
    const records = await this.accessRecords(caller);
    const principal = coordinatorPrincipal(caller, records);
    if (projectIds.length && principal.kind === 'ordinary')
      throw new Error('Project grants require a responsible main task workspace.');
    for (const projectId of projectIds) {
      if (!mayAccessProject(caller, principal, projectId, 'delegate'))
        throw new Error(`Project permission denied: ${projectId}`);
      await this.deps.assertProjectAvailable(projectId);
    }
  }
  async registerDelegation(
    caller: AgentCaller,
    params: CreateTaskParams,
    grantedProjectIds: string[] = [],
    dependsOn: string[] = [],
    documentRefs: ManagementDocumentReference[] = [],
    optimizationRunId?: string,
    requestId?: string
  ): Promise<void> {
    const refs = documentReferencesSchema.parse(documentRefs);
    await this.assertDelegationGrants(caller, grantedProjectIds);
    await this.ownership.runExclusive('ownership', async () => {
      const records = await this.accessRecords(caller, params.id);
      const record = records.find(
        (entry) => this.isWorkspaceCaller(entry, caller) || entry.tasks[caller.taskId]
      );
      if (!record) {
        if (dependsOn.length || refs.length)
          throw new Error(
            'Task dependencies and documents require a responsible main task workspace.'
          );
        return;
      }
      const owner = records.find((entry) => entry.tasks[params.id]);
      if (owner && owner.id !== record.id)
        throw new Error(
          'The task belongs to another main task workspace. Explicitly take it over before controlling it.'
        );
      const workspaceContext = this.deps.agentFiles
        ? (await this.getWorkspaceAgentFile(record.id)).metadata
        : undefined;
      await this.locks.runExclusive(record.id, async () => {
        const latest = await this.get(record.id);
        if (latest.tasks[params.id]) return;
        const principal = coordinatorPrincipal(caller, [latest]);
        if (
          principal.kind === 'ordinary' ||
          !mayAccessProject(caller, principal, params.projectId, 'delegate')
        )
          throw new Error(`Project permission denied: ${params.projectId}`);
        if (
          grantedProjectIds.some(
            (projectId) => !mayAccessProject(caller, principal, projectId, 'delegate')
          )
        )
          throw new Error('Worker project grants exceed the caller permissions.');
        await this.validateDependencies(caller, params.id, dependsOn, records);
        const documents: ManagementDocument[] = [];
        const seen = new Set<string>();
        const savedVersions = new Set<string>();
        for (const ref of refs) {
          const source = ref.coordinatorId ?? latest.id;
          const key = JSON.stringify([source, ref.path, ref.revision]);
          if (seen.has(key)) continue;
          seen.add(key);
          const document = await this.readDocument(source, ref.path, ref.revision, caller);
          const version = JSON.stringify([
            document.coordinatorId,
            document.path,
            document.revision,
          ]);
          if (savedVersions.has(version)) continue;
          savedVersions.add(version);
          documents.push(document);
        }
        if (
          documents.reduce((bytes, doc) => bytes + Buffer.byteLength(doc.content, 'utf8'), 0) >
          2 * 1024 * 1024
        )
          throw new Error('Choose workspace documents totaling no more than 2 MiB for this task.');
        latest.tasks[params.id] = {
          taskId: params.id,
          projectId: params.projectId,
          name: params.taskConfig.name,
          state: dependsOn.length ? 'blocked' : 'assigned',
          dependsOn: [...new Set(dependsOn)],
          ...(documents.length && { documents }),
          taskCreated: false,
          createdAt: Date.now(),
          ...(dependsOn.length && { blockedReason: 'Waiting for dependency review.' }),
          resultVersion: 0,
          submissions: {},
          resultRoute:
            latest.resultRoutingPolicy === 'workspace'
              ? { kind: 'workspace' }
              : {
                  kind: 'conversation',
                  conversationId: caller.conversationId,
                  autoContinue: (latest.resultRoutingPolicy ?? 'origin-auto') === 'origin-auto',
                },
          ...(workspaceContext && {
            workspaceContext: {
              fileRevision: workspaceContext.fileRevision,
              contentDigest: workspaceContext.contentDigest,
            },
          }),
          ...(grantedProjectIds.length && { grantedProjectIds: [...new Set(grantedProjectIds)] }),
        };
        const initialConversation = params.taskConfig.initialConversation;
        if (initialConversation) {
          const selection = (
            params as CreateTaskParams & { selectionSnapshot?: DelegationSelectionSnapshot }
          ).selectionSnapshot;
          const now = Date.now();
          const runId = randomUUID();
          const model = selection?.values.model ?? initialConversation.sourceModel ?? undefined;
          const supplierId = selection?.values.supplierId ?? initialConversation.supplierId;
          const effort = selection?.values.effort ?? initialConversation.effort;
          latest.agentRuns[runId] = {
            id: runId,
            requestId: requestId ?? params.id,
            requestFingerprint:
              selection?.fingerprint ??
              createHash('sha256')
                .update(JSON.stringify(['worker', params.id, requestId]))
                .digest('hex'),
            owner: { kind: 'task', taskId: params.id },
            projectId: params.projectId,
            taskId: params.id,
            conversationId: initialConversation.id,
            state: 'starting',
            snapshot: {
              version: '1',
              agent: selection?.values.agent ?? initialConversation.provider,
              ...(model && { model }),
              ...(supplierId && { supplierId }),
              ...(effort !== undefined && { effort }),
              permissionMode:
                selection?.version === '2'
                  ? selection.values.permissionMode
                  : initialConversation.autoApprove
                    ? 'full'
                    : 'ask',
              transport: initialConversation.type === 'acp' ? 'chat' : 'terminal',
              fileRevision: workspaceContext?.fileRevision ?? 1,
              contentDigest:
                workspaceContext?.contentDigest ?? createHash('sha256').update('').digest('hex'),
              frozenAt: now,
            },
            launchParams: params,
            startedAt: now,
            updatedAt: now,
          };
        }
        if (optimizationRunId) {
          const run = latest.optimizationRuns[optimizationRunId];
          if (!run) throw new Error('The optimization run no longer exists.');
          run.taskIds = [...new Set([...run.taskIds, params.id])];
          run.updatedAt = Date.now();
          const workItem = latest.workItems[run.workItemId];
          if (workItem) {
            workItem.taskIds = [...new Set([...workItem.taskIds, params.id])];
            workItem.updatedAt = Date.now();
          }
        }
        if (!latest.projectIds.includes(params.projectId)) {
          latest.projectIds = [...latest.projectIds, params.projectId];
        }
        await this.save(latest);
      });
    });
  }
  private async validateDependencies(
    caller: AgentCaller,
    taskId: string,
    dependsOn: string[],
    records: Coordinator[]
  ): Promise<void> {
    const tasks = new Map(
      records.flatMap((record) =>
        Object.values(record.tasks).map((task) => [task.taskId, task] as const)
      )
    );
    for (const id of dependsOn) {
      const task = tasks.get(id);
      if (!task || id === taskId)
        throw new Error('Choose an existing coordinated task as a prerequisite.');
      if (!mayAccessTask(caller, records, { id, projectId: task.projectId }, 'read'))
        throw new Error('Dependency task permission denied.');
      const visit = (next: string, seen: Set<string>): boolean => {
        if (next === taskId) return true;
        if (seen.has(next)) return false;
        seen.add(next);
        return (tasks.get(next)?.dependsOn ?? []).some((id) => visit(id, seen));
      };
      if (visit(id, new Set())) throw new Error('Task dependencies would form a cycle.');
    }
  }
  async plannedTasks(projectId: string) {
    return (await this.list()).flatMap((record) =>
      Object.values(record.tasks).filter(
        (task) => task.projectId === projectId && task.taskCreated === false
      )
    );
  }
  async dependencyGate(taskId: string): Promise<string | null> {
    return this.ownership.runExclusive('ownership', async () => {
      const snapshot = await this.list();
      const owner = snapshot.find((record) => record.tasks[taskId]);
      const assignment = owner?.tasks[taskId];
      if (assignment?.state === 'cancelled') return 'This task was cancelled before startup.';
      if (!owner || !assignment?.dependsOn?.length || assignment.dependencyResults) return null;
      const dependencies = assignment.dependsOn;
      const ids = [
        owner.id,
        ...snapshot
          .filter((record) => dependencies.some((id) => record.tasks[id]))
          .map((record) => record.id),
      ];
      return this.underLocks(this.locks, ids, async () => {
        const records = await this.list();
        const latest = await this.get(owner.id);
        const task = latest.tasks[taskId];
        if (!task) throw new Error('The planned task is unavailable.');
        if (task.dependencyResults) return null;
        const actor: AgentCaller = {
          taskId: this.runtimeTaskId(latest) ?? `workspace:${latest.id}`,
          projectId: latest.projectId,
          conversationId:
            latest.notificationConversationId ??
            latest.legacyRuntime?.conversationId ??
            latest.inboxConversationId ??
            `workspace-inbox:${latest.id}`,
          providerId:
            Object.values(latest.agentRuns).sort(
              (left, right) => right.startedAt - left.startedAt
            )[0]?.snapshot.agent ??
            latest.legacyRuntime?.primary.agent ??
            'coordinator',
          title: latest.name,
          cwd: null,
        };
        const snapshots: NonNullable<AssignedTask['dependencyResults']> = [];
        for (const id of dependencies) {
          const predecessor = records.find((record) => record.tasks[id])?.tasks[id];
          if (
            predecessor &&
            !mayAccessTask(actor, records, { id, projectId: predecessor.projectId }, 'read')
          ) {
            const reason = `Dependency ${id} is outside the responsible main task workspace's project scope.`;
            task.state = 'blocked';
            task.blockedReason = reason;
            await this.save(latest);
            return reason;
          }
          const live = predecessor ? await this.deps.getTask(id) : null;
          if (
            !predecessor ||
            !live ||
            predecessor.state !== 'done' ||
            !predecessor.review?.accepted ||
            !predecessor.result
          ) {
            const reason =
              !predecessor || !live
                ? `Dependency ${id} is unavailable.`
                : `Waiting for review of ${predecessor.name}.`;
            if (task.state !== 'blocked' || task.blockedReason !== reason) {
              task.state = 'blocked';
              task.blockedReason = reason;
              await this.save(latest);
            }
            return reason;
          }
          snapshots.push({
            taskId: id,
            projectId: predecessor.projectId,
            version: predecessor.resultVersion,
            commits: predecessor.result.commits,
          });
        }
        task.dependencyResults = snapshots;
        task.state = 'assigned';
        task.blockedReason = undefined;
        await this.save(latest);
        return null;
      });
    });
  }
  async cancelPendingTask(id: string, taskId: string, caller?: AgentCaller): Promise<Coordinator> {
    return this.ownership.runExclusive('ownership', () =>
      this.locks.runExclusive(id, async () => {
        const record = await this.get(id);
        if (caller && !this.isWorkspaceCaller(record, caller))
          throw new Error(
            'Only a conversation in this main task workspace can cancel this planned task.'
          );
        const task = record.tasks[taskId];
        if (!task || task.taskCreated !== false)
          throw new Error('Choose a waiting task that has not started.');
        if (task.state === 'cancelled') return record;
        if (task.state !== 'blocked' || task.dependencyResults)
          throw new Error('Task startup has been admitted. Stop it through its task workspace.');
        task.state = 'cancelled';
        task.blockedReason = 'Cancelled before startup.';
        await this.save(record);
        return record;
      })
    );
  }
  async markTaskCreated(taskId: string): Promise<void> {
    await this.ownership.runExclusive('ownership', async () => {
      const owner = (await this.list()).find((record) => record.tasks[taskId]);
      if (!owner) return;
      await this.locks.runExclusive(owner.id, async () => {
        const latest = await this.get(owner.id);
        const task = latest.tasks[taskId];
        if (!task || task.taskCreated === true) return;
        task.taskCreated = true;
        await this.save(latest);
      });
    });
  }
  async markAgentRunStarted(taskId: string): Promise<void> {
    await this.markWorkerRunState(taskId, 'running');
  }
  async markAgentRunFailed(taskId: string, error: unknown): Promise<void> {
    await this.markWorkerRunState(
      taskId,
      'failed',
      error instanceof Error ? error.message : String(error)
    );
  }
  private async markWorkerRunState(
    taskId: string,
    state: Extract<AgentRun['state'], 'running' | 'failed'>,
    error?: string
  ): Promise<void> {
    const owner = (await this.list({ includeDeleted: true })).find((record) =>
      Object.values(record.agentRuns).some(
        (run) => run.owner.kind === 'task' && run.owner.taskId === taskId
      )
    );
    if (!owner) return;
    await this.locks.runExclusive(owner.id, async () => {
      const record = await this.get(owner.id);
      const run = Object.values(record.agentRuns)
        .filter((entry) => entry.owner.kind === 'task' && entry.owner.taskId === taskId)
        .sort((left, right) => right.startedAt - left.startedAt)[0];
      if (!run) return;
      run.state = state;
      run.error = error;
      run.updatedAt = Date.now();
      await this.save(record);
    });
  }
  private async codeTask(taskId: string, records: Coordinator[]) {
    const live = await this.deps.getTask(taskId);
    if (live) return live;
    const planned = records.find((record) => record.tasks[taskId])?.tasks[taskId];
    return planned?.taskCreated === false
      ? { id: taskId, projectId: planned.projectId, name: planned.name, type: 'task' as const }
      : null;
  }
  async recoveryContext(
    taskId: string,
    fallback: AgentCaller
  ): Promise<{ caller: AgentCaller; projectGrants?: string[] }> {
    const records = await this.accessRecords(fallback, taskId);
    const owner = records.find((record) => record.tasks[taskId]);
    if (!owner) return { caller: fallback };
    await this.deps.assertProjectAvailable(owner.projectId);
    const caller: AgentCaller = {
      taskId: owner.taskId,
      conversationId: owner.conversationId,
      projectId: owner.projectId,
      providerId: owner.primary.agent ?? fallback.providerId,
      title: owner.name,
      cwd: null,
    };
    return {
      caller,
      projectGrants: (owner.tasks[taskId].grantedProjectIds ?? []).filter((id) =>
        mayAccessProject(caller, { kind: 'main', coordinator: owner }, id, 'delegate')
      ),
    };
  }
  private underLocks<T>(mutex: KeyedMutex, ids: string[], action: () => Promise<T>): Promise<T> {
    const keys = [...new Set(ids)].sort();
    const run = (index: number): Promise<T> =>
      index === keys.length ? action() : mutex.runExclusive(keys[index], () => run(index + 1));
    return run(0);
  }
  async takeOverTask(
    id: string,
    taskId: string,
    expectedOwner: string | null,
    caller?: AgentCaller
  ): Promise<Coordinator> {
    const snapshot = await this.list();
    const previous = snapshot.find((record) => record.tasks[taskId]);
    const ids = previous && previous.id !== id ? [id, previous.id] : [id];
    const record = await this.underLocks(this.deliveries, ids, () =>
      this.ownership.runExclusive('ownership', () =>
        this.underLocks(this.locks, ids, async () => {
          // Ownership changes require a complete view; unknown records cannot be silently bypassed.
          const records = Object.values(await this.deps.store.getAll())
            .filter(Boolean)
            .map((value) => this.parseRecord(value));
          const next = records.find((entry) => entry.id === id);
          if (!next) throw new Error('The destination main task workspace is unavailable.');
          if (caller && caller.taskId !== next.taskId)
            throw new Error(
              'Only a conversation in this main task workspace can take over a task.'
            );
          const task = await this.codeTask(taskId, records);
          if (!task || task.archivedAt)
            throw new Error('The target task is unavailable or archived.');
          if (task.type !== 'task' || records.some((entry) => entry.taskId === taskId))
            throw new Error(
              'Main task workspaces and automation runs cannot be taken over as code tasks.'
            );
          await this.deps.assertProjectAvailable(task.projectId);
          const actor: AgentCaller = caller ?? {
            taskId: next.taskId,
            conversationId: next.conversationId,
            projectId: next.projectId,
            providerId: next.primary.agent ?? 'coordinator',
            title: next.name,
            cwd: null,
          };
          if (
            !mayAccessProject(
              actor,
              { kind: 'main', coordinator: next },
              task.projectId,
              'delegate'
            )
          )
            throw new Error(`Project permission denied: ${task.projectId}`);
          const owners = records.filter((entry) => entry.tasks[taskId]);
          if (owners.length > 1)
            throw new Error(
              'The task has multiple recorded owners. Resolve ownership before transferring it.'
            );
          const source = owners[0];
          if (source?.id === id) return next;
          if ((source?.id ?? null) !== expectedOwner || source?.id !== previous?.id)
            throw new Error('The task owner changed. Read its status before taking it over.');
          const assignment = source?.tasks[taskId] ?? {
            taskId,
            projectId: task.projectId,
            name: task.name,
            state: 'assigned' as const,
            resultVersion: 0,
            submissions: {},
          };
          next.tasks[taskId] = {
            ...assignment,
            projectId: task.projectId,
            name: task.name,
            grantedProjectIds: assignment.grantedProjectIds?.filter((projectId) =>
              mayAccessProject(actor, { kind: 'main', coordinator: next }, projectId, 'delegate')
            ),
            ownershipHistory: [
              ...(assignment.ownershipHistory ?? []),
              { from: source?.id ?? null, to: next.id, at: Date.now() },
            ],
          };
          if (source) {
            delete source.tasks[taskId];
            const moved = source.events.filter((event) => event.taskId === taskId);
            source.events = source.events.filter((event) => event.taskId !== taskId);
            next.events.push(
              ...moved.map((event) =>
                event.state === 'acknowledged'
                  ? event
                  : { ...event, state: 'pending' as const, error: undefined }
              )
            );
          }
          const changed = source ? [source, next] : [next];
          await this.saveMany(changed);
          return next;
        })
      )
    );
    void this.deliverPending(id).catch((error) => this.deps.reportError?.(error, id));
    this.deps.onSchedulingChange?.();
    return record;
  }
  async inspectTask(id: string, taskId: string): Promise<TakeoverPreview> {
    const record = await this.get(id);
    const task = await this.codeTask(taskId, await this.list());
    if (!task || task.archivedAt || task.type !== 'task')
      throw new Error('Choose an available code task.');
    await this.deps.assertProjectAvailable(task.projectId);
    const caller: AgentCaller = {
      taskId: this.runtimeTaskId(record) ?? `workspace:${record.id}`,
      conversationId:
        record.notificationConversationId ??
        record.legacyRuntime?.conversationId ??
        record.inboxConversationId ??
        `workspace-inbox:${record.id}`,
      projectId: record.projectId,
      providerId:
        Object.values(record.agentRuns).sort((left, right) => right.startedAt - left.startedAt)[0]
          ?.snapshot.agent ??
        record.legacyRuntime?.primary.agent ??
        'coordinator',
      title: record.name,
      cwd: null,
    };
    if (!mayAccessProject(caller, { kind: 'main', coordinator: record }, task.projectId, 'read'))
      throw new Error(`Project permission denied: ${task.projectId}`);
    const owner = (await this.list()).find((entry) => entry.tasks[taskId]);
    return {
      taskId,
      projectId: task.projectId,
      name: task.name,
      ownerId: owner?.id ?? null,
      ownerName: owner?.name ?? null,
    };
  }

  async submit(
    caller: AgentCaller,
    taskId: string,
    requestId: string,
    input: TaskResult
  ): Promise<{ eventId: string; version: number }> {
    const record = (await this.list()).find((entry) => entry.tasks[taskId]);
    if (!record || (caller.taskId !== taskId && !this.isWorkspaceCaller(record, caller)))
      throw new Error('This task is not assigned to this caller.');
    const result = taskResultSchema.parse(input);
    const fingerprint = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    const receipt = await this.locks.runExclusive(record.id, async () => {
      const latest = await this.get(record.id);
      if (caller.taskId !== taskId && !this.isWorkspaceCaller(latest, caller))
        throw new Error(
          'Only a conversation in this main task workspace can submit another task result.'
        );
      const task = latest.tasks[taskId];
      if (!task) throw new Error('The task owner changed. Retry submitting the result.');
      if (task.taskCreated === false)
        throw new Error('The task has not been created. Wait for its prerequisites.');
      const previous = task.submissions[requestId];
      if (previous && previous.fingerprint !== fingerprint)
        throw new Error('This result request_id has different content.');
      if (previous) {
        const event = latest.events.find(
          (entry) => entry.taskId === taskId && entry.version === previous.version
        );
        if (!event) throw new Error('The result notification is missing.');
        if (task.state === 'review' && task.resultVersion === previous.version)
          await this.deps.setTaskStatus(taskId, 'review');
        return { eventId: event.id, version: previous.version };
      }
      const version = task.resultVersion + 1;
      const eventId = randomUUID();
      task.result = result;
      task.resultVersion = version;
      task.state = 'review';
      task.review = undefined;
      task.submissions[requestId] = { version, fingerprint };
      latest.events.push({ id: eventId, taskId, version, result, state: 'pending' });
      await this.save(latest);
      await this.deps.setTaskStatus(taskId, 'review');
      return { eventId, version };
    });
    void this.deliverPending(record.id).catch(() => {});
    return receipt;
  }
  async acknowledge(caller: AgentCaller, eventIds: string[]): Promise<void> {
    const record = (await this.list()).find((entry) => this.isWorkspaceCaller(entry, caller));
    if (!record)
      throw new Error('Only a conversation in this main task workspace can acknowledge results.');
    await this.locks.runExclusive(record.id, async () => {
      const latest = await this.get(record.id);
      if (eventIds.some((id) => !latest.events.some((event) => event.id === id)))
        throw new Error('Unknown result event ID.');
      for (const event of latest.events)
        if (eventIds.includes(event.id)) event.state = 'acknowledged';
      await this.save(latest);
    });
  }
  async review(
    id: string,
    taskId: string,
    accepted: boolean,
    note: string,
    resultVersion: number,
    caller?: AgentCaller
  ): Promise<Coordinator> {
    return this.locks.runExclusive(id, async () => {
      const record = await this.get(id);
      if (caller && !this.isWorkspaceCaller(record, caller))
        throw new Error('Only a conversation in this main task workspace can review this task.');
      const task = record.tasks[taskId];
      if (!task?.result) throw new Error('This task has no submitted result to review.');
      if (task.resultVersion !== resultVersion)
        throw new Error('The result changed. Review the latest version before accepting.');
      if (task.review && (task.review.accepted !== accepted || task.review.note !== note))
        throw new Error('This result version was already reviewed. Refresh to see the decision.');
      if (!task.review) {
        task.state = accepted ? 'done' : 'changes_requested';
        task.review = { note, accepted, at: Date.now() };
        for (const event of record.events) {
          if (event.taskId !== taskId || event.version !== resultVersion) continue;
          event.state = 'acknowledged';
          event.error = undefined;
        }
        for (const run of Object.values(record.optimizationRuns)) {
          if (!run.taskIds.includes(taskId)) continue;
          if (accepted) {
            run.acceptedResultVersions = [
              ...run.acceptedResultVersions.filter((entry) => entry.taskId !== taskId),
              { taskId, version: resultVersion },
            ];
            if (
              run.taskIds.every((id) => record.tasks[id]?.state === 'done') &&
              canTransitionOptimizationRun(run.state, 'validating')
            ) {
              run.state = 'validating';
              run.stateHistory.push({
                state: 'validating',
                at: Date.now(),
                reason: '关联任务已验收。',
              });
            }
          } else if (run.state === 'validating') {
            run.state = 'implementing';
            run.stateHistory.push({
              state: 'implementing',
              at: Date.now(),
              reason: '任务需要继续修改。',
            });
          }
          run.updatedAt = Date.now();
        }
        await this.save(record);
      }
      await this.deps.setTaskStatus(taskId, accepted ? 'done' : 'in_progress');
      this.deps.onSchedulingChange?.();
      return record;
    });
  }
  /** Restores unconfirmed notifications after process restart and repairs task status projections. */
  async recover(): Promise<void> {
    for (const record of await this.list({ includeDeleted: true })) {
      try {
        await this.locks.runExclusive(record.id, async () => {
          const latest = await this.get(record.id);
          if (latest.deletedAt) {
            // Trash is reversible. Keep its protected context alongside the metadata, but do not
            // revive tasks, conversations or result delivery while it remains deleted.
            if (this.deps.agentFiles) await this.save(latest);
            return;
          }
          let changed = false;
          for (const task of Object.values(latest.tasks)) {
            if (['done', 'cancelled'].includes(task.state)) continue;
            if (await this.deps.getTask(task.taskId)) continue;
            task.state = 'cancelled';
            task.blockedReason = 'Task record no longer exists.';
            changed = true;
          }
          for (const run of Object.values(latest.agentRuns)) {
            if (!['starting', 'running', 'idle', 'stopping'].includes(run.state)) continue;
            if (await this.deps.getTask(run.taskId)) continue;
            run.state = 'failed';
            run.error = '对应的 Task 或运行资源已不存在。';
            run.updatedAt = Date.now();
            changed = true;
          }
          for (const event of latest.events)
            if (event.state === 'queued') {
              event.state = 'pending';
              changed = true;
            }
          // Startup recovery also validates the protected workspace context so migrated records,
          // missing files and external edits are repaired before a new run can start.
          if (changed || this.deps.agentFiles) await this.save(latest);
          for (const task of Object.values(latest.tasks)) {
            if (task.state === 'assigned' || task.state === 'blocked' || task.state === 'cancelled')
              continue;
            const status = task.state === 'changes_requested' ? 'in_progress' : task.state;
            try {
              await this.deps.setTaskStatus(task.taskId, status);
            } catch (error) {
              this.deps.reportError?.(error, task.taskId);
            }
          }
        });
        if (!record.deletedAt) await this.deliverPending(record.id);
      } catch (error) {
        this.deps.reportError?.(error, record.id);
      }
    }
  }
  async resolveResultEventForUser(id: string, eventId: string): Promise<void> {
    await this.deliveries.runExclusive(id, () =>
      this.locks.runExclusive(id, async () => {
        const record = await this.get(id);
        const event = record.events.find((entry) => entry.id === eventId);
        if (!event)
          throw new Error('This result event is no longer assigned to this main task workspace.');
        if (event.state === 'acknowledged') return;
        event.state = 'acknowledged';
        event.error = undefined;
        await this.save(record);
      })
    );
  }
  async deliverPending(id: string): Promise<void> {
    await this.deliveries.runExclusive(id, async () => {
      const record = await this.get(id);
      for (const event of record.events.filter((entry) => entry.state === 'pending')) {
        // Acknowledgments can arrive while another event is being delivered.
        const current = (await this.get(id)).events.find((entry) => entry.id === event.id);
        if (current?.state !== 'pending') continue;
        const assignment = record.tasks[event.taskId];
        const route = assignment?.resultRoute;
        if (!route || route.kind === 'workspace' || !route.autoContinue) continue;
        const origin = await this.deps.getConversation(route.conversationId);
        const originProjectId = origin
          ? this.workspaceTaskIds(record).has(origin.taskId)
            ? record.projectId
            : record.tasks[origin.taskId]?.projectId
          : undefined;
        if (!origin || !originProjectId || origin.projectId !== originProjectId) {
          await this.locks.runExclusive(id, async () => {
            const latest = await this.get(id);
            const task = latest.tasks[event.taskId];
            if (task) task.resultRoute = { kind: 'workspace' };
            await this.save(latest);
          });
          continue;
        }
        const result = event.result;
        try {
          const workspaceContext = await this.workspaceAgentFileContext(record);
          await this.deps.deliver(
            record,
            event.id,
            `Task "${record.tasks[event.taskId]?.name ?? event.taskId}" submitted a result (version ${event.version}): ${result.summary}`,
            `${workspaceContext}${instruction}\nResult event ${event.id}, task ${event.taskId}, version ${event.version}:\n${JSON.stringify(result)}`,
            route.conversationId,
            origin.taskId,
            origin.projectId
          );
          await this.locks.runExclusive(id, async () => {
            const latest = await this.get(id);
            const saved = latest.events.find((entry) => entry.id === event.id);
            if (saved?.state === 'pending') saved.state = 'queued';
            if (saved) saved.error = undefined;
            await this.save(latest);
          });
        } catch (error) {
          await this.locks.runExclusive(id, async () => {
            const latest = await this.get(id);
            const saved = latest.events.find((entry) => entry.id === event.id);
            if (saved?.state === 'pending')
              saved.error = error instanceof Error ? error.message : String(error);
            await this.save(latest);
          });
        }
      }
    });
  }
}
