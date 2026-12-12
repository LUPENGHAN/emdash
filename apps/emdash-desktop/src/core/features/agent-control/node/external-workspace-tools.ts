import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  REQUIREMENT_TITLE_MAX,
  REQUIREMENT_DETAIL_MAX,
  type RequirementsOperations,
} from '@core/features/requirements/api/types';
import type { AgentControlAction, AgentControlResult } from '../api';
import type { ExternalScopeBinding, ExternalWorkspaceScope } from './external-workspace-scope';
import { AGENT_IDS } from './mcp-tools';

export interface ExternalWorkspaceToolContext {
  sessionId: string;
  clientName?: string;
  resolve(): Promise<ExternalScopeBinding>;
  select(scopeId: string): Promise<void>;
  requirements: Pick<RequirementsOperations, 'list' | 'add' | 'update'>;
  dispatch(scope: ExternalWorkspaceScope, action: AgentControlAction): Promise<AgentControlResult>;
}

function reply(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function projectInScope(scope: ExternalWorkspaceScope, requested?: string) {
  const id = requested ?? (scope.projectIds.length === 1 ? scope.projectIds[0] : undefined);
  if (!id || !scope.projectIds.includes(id)) throw new Error('请指定当前工作区包含的 project_id。');
  return id;
}

export async function registerExternalWorkspaceTools(
  server: McpServer,
  ctx: ExternalWorkspaceToolContext
) {
  const initial = await ctx.resolve();
  const active = async () => {
    const { scope } = await ctx.resolve();
    if (!scope || scope.id !== initial.scope?.id)
      throw new Error('工作区已变化，请重新查询 whoami。');
    return scope;
  };
  server.registerTool(
    'whoami',
    {
      description: '查询当前外部会话的绑定范围、任务和可选工作区。',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const { scope, candidates } = await ctx.resolve();
      return reply({
        externalSessionId: ctx.sessionId,
        scope,
        candidates: candidates.map(({ id, kind, name }) => ({ id, kind, name })),
        ...(!scope && {
          message: candidates.length
            ? '请选择工作区后继续。'
            : '当前目录未关联 Emdash。请打开已登记的主任务、Task 或仓库目录。',
        }),
      });
    }
  );
  if (initial.candidates.some((candidate) => candidate.id !== initial.scope?.id)) {
    server.registerTool(
      'select_workspace',
      {
        description: '按用户选择，将本次连接绑定到 whoami 列出的工作区。',
        inputSchema: { scope_id: z.string().min(1) },
      },
      async ({ scope_id }) => {
        if (!(await ctx.resolve()).candidates.some((item) => item.id === scope_id))
          throw new Error('该工作区不属于当前连接。');
        await ctx.select(scope_id);
        return reply({ selected: scope_id });
      }
    );
  }
  if (!initial.scope) return;
  const projectId = z.string().min(1).optional();
  server.registerTool(
    'list_requirements',
    {
      description: '查询当前项目的需求。多项目时指定 project_id。',
      annotations: { readOnlyHint: true },
      inputSchema: {
        project_id: projectId,
        status: z.enum(['all', 'open', 'done']).default('open'),
      },
    },
    async ({ project_id, status }) => {
      const rows = await ctx.requirements.list(projectInScope(await active(), project_id));
      return reply(rows.filter((item) => status === 'all' || item.status === status));
    }
  );
  server.registerTool(
    'add_requirement',
    {
      description: '在选定项目的需求清单中新增一项。',
      inputSchema: {
        project_id: projectId,
        title: z.string().trim().min(1).max(REQUIREMENT_TITLE_MAX),
        detail: z.string().max(REQUIREMENT_DETAIL_MAX).optional(),
        parentId: z.string().min(1).optional(),
      },
    },
    async ({ project_id, ...input }) => {
      const scope = await active();
      return reply(
        await ctx.requirements.add(projectInScope(scope, project_id), input, {
          kind: 'external',
          sessionId: ctx.sessionId,
          client: ctx.clientName ?? 'external',
          scopeId: scope.id,
        })
      );
    }
  );
  server.registerTool(
    'complete_requirement',
    {
      description: '将当前项目中已完成的需求标记为完成。',
      inputSchema: { project_id: projectId, id: z.string().min(1) },
    },
    async ({ project_id, id }) =>
      reply(
        await ctx.requirements.update(projectInScope(await active(), project_id), id, {
          status: 'done',
        })
      )
  );
  server.registerTool(
    'update_requirement',
    {
      description: '按 ID 修改当前项目的需求。',
      inputSchema: {
        project_id: projectId,
        id: z.string().min(1),
        title: z.string().trim().min(1).max(REQUIREMENT_TITLE_MAX).optional(),
        detail: z.string().max(REQUIREMENT_DETAIL_MAX).optional(),
      },
    },
    async ({ project_id, id, title, detail }) => {
      if (title === undefined && detail === undefined) throw new Error('请提供新的标题或说明。');
      return reply(
        await ctx.requirements.update(projectInScope(await active(), project_id), id, {
          title,
          detail,
        })
      );
    }
  );
  if (initial.scope.kind === 'project') return;
  server.registerTool(
    'list_tasks',
    { description: '列出当前范围内可查询的任务 ID。', annotations: { readOnlyHint: true } },
    async () => reply((await active()).taskIds)
  );
  server.registerTool(
    'get_task_status',
    {
      description: '查询本工作区分配的任务或当前独立 Task 的状态。',
      annotations: { readOnlyHint: true },
      inputSchema: { task_id: z.string().min(1) },
    },
    async ({ task_id }) => {
      const scope = await active();
      if (!scope.taskIds.includes(task_id)) throw new Error('此任务不属于当前工作区。');
      return {
        content: [
          {
            type: 'text',
            text: (await ctx.dispatch(scope, { kind: 'get_task_status', taskId: task_id })).text,
          },
        ],
      };
    }
  );
  if (initial.scope.kind !== 'main') return;
  server.registerTool(
    'get_main_agent_context',
    { description: '读取当前主任务工作区、关联项目和决策。', annotations: { readOnlyHint: true } },
    async () => ({
      content: [
        {
          type: 'text',
          text: (await ctx.dispatch(await active(), { kind: 'get_main_agent_context' })).text,
        },
      ],
    })
  );
  server.registerTool(
    'create_task',
    {
      description: '在当前主任务所属项目中派发独立任务。重试请复用 request_id。',
      inputSchema: {
        project_id: projectId,
        request_id: z.string().min(1).max(200),
        name: z.string().trim().min(1).max(80),
        base_branch: z.string().min(1).optional(),
        prompt: z.string().min(1).optional(),
        start: z.boolean().optional(),
        agent: z.enum(AGENT_IDS).optional(),
        model: z.string().min(1).optional(),
        supplier_id: z.string().min(1).optional(),
        connection: z.enum(['official', 'gateway']).optional(),
        effort: z.string().min(1).optional(),
        depends_on: z.array(z.string().min(1)).optional(),
        project_grants: z.array(z.string().min(1)).optional(),
      },
    },
    async (input) => {
      const scope = await active();
      const project = projectInScope(scope, input.project_id);
      if (
        input.depends_on?.some((id) => !scope.taskIds.includes(id)) ||
        input.project_grants?.some((id) => !scope.projectIds.includes(id))
      )
        throw new Error('依赖或项目授权超出当前工作区。');
      const result = await ctx.dispatch(scope, {
        kind: 'create_task',
        name: input.name,
        projectId: project,
        requestId: input.request_id,
        baseBranch: input.base_branch,
        prompt: input.prompt,
        start: input.start,
        providerId: input.agent,
        model: input.model,
        supplierId: input.supplier_id,
        connection: input.connection,
        effort: input.effort,
        projectGrants: input.project_grants,
        dependsOn: input.depends_on,
      });
      return { content: [{ type: 'text', text: result.text }] };
    }
  );
}
