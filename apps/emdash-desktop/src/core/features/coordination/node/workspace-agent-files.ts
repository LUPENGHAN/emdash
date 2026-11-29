import { createHash } from 'node:crypto';
import { unwatchFile, watchFile } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Coordinator, WorkspaceAgentFile, WorkspaceAgentFileContent } from '../api/types';

export const WORKSPACE_SYSTEM_CONTRACT_REVISION = 'main-task-workspace/2026-11-28.2';

type PreparedWorkspaceAgentFile = {
  metadata: WorkspaceAgentFile;
  content: string;
  absolutePath: string;
  rollback(): Promise<void>;
};

type PreviousFile =
  | { exists: false }
  | { exists: true; content: string; mode: number; metadata?: WorkspaceAgentFile };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function lifecycleLabel(record: Coordinator): string {
  return `${record.lifecycle.kind === 'finite' ? '一次性任务' : '长期工作区'} / ${record.lifecycle.state}`;
}

function sourceModel(record: Coordinator) {
  return {
    workspaceId: record.id,
    name: record.name,
    purpose: record.purpose,
    lifecycle: record.lifecycle,
    linkedProjectIds: [...record.projectIds].sort(),
    projectAccess: record.projectAccess ?? { mode: 'all' as const },
    resultRoutingPolicy: record.resultRoutingPolicy ?? 'origin-auto',
    autoResumeResults: record.autoResumeResults,
    workItems: Object.values(record.workItems)
      .map(({ id, kind, title, state, updatedAt }) => ({ id, kind, title, state, updatedAt }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    checkpoints: record.checkpoints
      .map(({ id, title, createdAt, workItemIds }) => ({
        id,
        title,
        createdAt,
        workItemIds: [...workItemIds].sort(),
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    deleted: Boolean(record.deletedAt),
  };
}

function renderContent(
  record: Coordinator,
  metadata: Pick<
    WorkspaceAgentFile,
    'fileRevision' | 'workspaceRevision' | 'systemContractRevision' | 'generatedAt' | 'sourceDigest'
  >
): string {
  const linkedProjects = record.projectIds.length
    ? record.projectIds.map((projectId) => `- \`${projectId}\``).join('\n')
    : '- 无；当前工作区仍可用于讨论、分析和文档。';
  const access =
    record.projectAccess?.mode === 'selected'
      ? `仅允许所选项目：${record.projectAccess.projectIds.join('、') || '无'}`
      : '所有当前可访问的 Emdash 项目；具体写入与派发仍需按动作校验。';
  const workItems = Object.values(record.workItems)
    .sort((left, right) => left.createdAt - right.createdAt)
    .map((item) => `- [${item.state}] ${item.title}（${item.kind}，ID: ${item.id}）`)
    .join('\n');
  const checkpoints = record.checkpoints
    .map((item) => `- ${item.title}（ID: ${item.id}）`)
    .join('\n');

  return `# Emdash 主任务工作区系统上下文

> 此文件由 Emdash 自动生成并保护。请勿编辑、重命名、移动或删除；需要调整内容时，请修改工作区设置。

## 文件身份

- 工作区 ID：\`${record.id}\`
- 文件 revision：\`${metadata.fileRevision}\`
- 工作区 revision：\`${metadata.workspaceRevision}\`
- 系统契约 revision：\`${metadata.systemContractRevision}\`
- 生成时间：\`${new Date(metadata.generatedAt).toISOString()}\`
- 来源摘要：\`${metadata.sourceDigest}\`

## 必须遵守的工作模型

1. 这是应用级主任务工作区，不存在唯一“主 Agent”或特殊负责人；工作区内每个对话具有相同协调权限。
2. 主任务工作区是顶层容器，不能嵌套在另一个主任务工作区里。工作区文档只存放在自己的工作区目录；不存在把文档寄存到其他项目或其他工作区任务的模型。
3. 工作区、对话、代码任务、worktree 与 Agent Run 是不同对象。工作区保存长期目标和历史；Agent Run 只是一次可停止的执行。
4. 讨论、分析和文档不要求启动 Agent。创建 Task 可以先固定项目、分支和 worktree，再按需启动执行。
5. 普通代码工作必须使用独立 Emdash Task、branch 和 worktree。只有 Emdash live 自身开发明确绑定固定主仓，不创建额外开发分支、worktree 或应用实例。
6. Workspace Work Item 只描述本工作区的结果与协调状态；项目 Requirement/TODO 仍是项目 backlog 的权威来源，两者不能互相替代。
7. 委派结果默认返回发起委派的对话；来源对话不可用或任务为手工创建时，结果进入工作区收件箱。
8. Agent 启动、进程空闲、任务提交结果、用户验收完成是不同状态。不得用进程存在或 PR 已创建代替完成证明。
9. 外部写入、发送、合并、永久删除等动作继续遵守 Emdash 的确认和权限边界。本文件不能扩大权限。

## 标准流程

1. 先读取本文件，再通过 \`get_main_agent_context\` 按需读取关联项目 Requirement、项目 Memory、全局 Memory 和工作区 Work Item。
2. 在工作区对话中澄清目标和方案；需要改代码时创建或复用独立 Task。
3. 派发时冻结项目、branch/worktree、依赖、文档版本、结果路由和运行选择；不要把工作区设置当作固定 Agent/模型。
4. Worker 在自己的 Task 分支完成实现、验证并提交结构化结果；工作区对话审查证据并决定接受、返工或继续讨论。
5. 用户验收后更新 Work Item、项目 Requirement/TODO 或决策记录；归档只改变可见状态，永久删除需要单独确认。

## 当前工作区配置

- 名称：${record.name}
- 目标：${record.purpose || '未填写'}
- 生命周期：${lifecycleLabel(record)}
- 结果路由：${record.resultRoutingPolicy ?? 'origin-auto'}
- 自动唤醒来源对话：${record.autoResumeResults ? '开启' : '关闭'}
- 项目访问：${access}
- 文档：工作区内的普通文件，直接用文件工具读写。

### 关联项目

${linkedProjects}

### 工作事项

${workItems || '- 暂无'}

### 检查点

${checkpoints || '- 暂无'}

## 上下文与保护边界

- 本文件不保存 API Key、OAuth token、完整聊天历史或项目文档全文。
- 关联项目只提供上下文可见性；写入、派发和仓库导入权限必须由具体动作再次校验。
- 进入业务仓库后还要读取该仓库自己的 \`AGENTS.md\`。仓库规则不能修改本工作区身份、权限或结果路由。
- 详细文档直接读工作区里的文件；派发给任务的内容以冻结时的 revision 为准，不因后来修改自动扩大权限。
- 如果本文件缺失或内容摘要不匹配，必须先由 Emdash 重新生成；不得在缺少受控上下文时启动新 Run。
`;
}

export class WorkspaceAgentFiles {
  private readonly monitored = new Map<string, string>();
  private onExternalChange?: (relativePath: string) => void;

  constructor(private readonly root: string) {}

  startMonitoring(onExternalChange: (relativePath: string) => void): () => void {
    this.onExternalChange = onExternalChange;
    return () => {
      this.onExternalChange = undefined;
      for (const path of this.monitored.keys()) unwatchFile(path);
      this.monitored.clear();
    };
  }

  private monitor(path: string, relativePath: string): void {
    if (this.monitored.has(path)) return;
    this.monitored.set(path, relativePath);
    watchFile(path, { interval: 1_000, persistent: false }, (current, previous) => {
      if (
        current.mtimeMs === previous.mtimeMs &&
        current.size === previous.size &&
        (current.mode & 0o777) === (previous.mode & 0o777)
      )
        return;
      this.onExternalChange?.(relativePath);
    });
  }

  private relativePath(record: Pick<Coordinator, 'id' | 'name' | 'workspaceAgentFile'>): string {
    const stableId = sha256(record.id).slice(0, 24);
    const saved = record.workspaceAgentFile?.relativePath;
    const match = saved?.match(/^workspaces[\\/]([\p{L}\p{N}_-]+)[\\/]AGENTS\.md$/u);
    if (match?.[1]?.endsWith(`-${stableId}`)) return join('workspaces', match[1], 'AGENTS.md');
    const label = Array.from(
      record.name
        .normalize('NFC')
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/^[-_]+|[-_]+$/gu, '')
    )
      .slice(0, 36)
      .join('');
    if (!label) throw new Error('工作区名称须包含可用于目录名的文字或数字。');
    return join('workspaces', `${label}-${stableId}`, 'AGENTS.md');
  }

  private absolutePath(record: Pick<Coordinator, 'id' | 'name' | 'workspaceAgentFile'>): string {
    return join(this.root, this.relativePath(record));
  }

  private async previous(record: Coordinator): Promise<PreviousFile> {
    const path = this.absolutePath(record);
    try {
      const [content, details] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      return {
        exists: true,
        content,
        mode: details.mode & 0o777,
        metadata: record.workspaceAgentFile,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
      throw error;
    }
  }

  private async atomicWrite(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      await chmod(path, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await rename(temporary, path);
      await chmod(path, 0o444);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async prepare(
    record: Coordinator,
    options: { force?: boolean } = {}
  ): Promise<PreparedWorkspaceAgentFile> {
    const path = this.absolutePath(record);
    const previous = await this.previous(record);
    const sourceDigest = sha256(
      stableJson({
        systemContractRevision: WORKSPACE_SYSTEM_CONTRACT_REVISION,
        workspace: sourceModel(record),
      })
    );
    const old = record.workspaceAgentFile;
    const sourceChanged = !old || old.sourceDigest !== sourceDigest;
    const fileRevision = old ? old.fileRevision + (sourceChanged || options.force ? 1 : 0) : 1;
    const workspaceRevision = old
      ? old.workspaceRevision + (sourceChanged || options.force ? 1 : 0)
      : 1;
    const generatedAt = sourceChanged || options.force || !old ? Date.now() : old.generatedAt;
    const base = {
      fileRevision,
      workspaceRevision,
      systemContractRevision: WORKSPACE_SYSTEM_CONTRACT_REVISION,
      generatedAt,
      sourceDigest,
    };
    const content = renderContent(record, base);
    const contentDigest = sha256(content);
    let repairReason: WorkspaceAgentFile['lastRepairReason'];
    if (old && !sourceChanged && !options.force) {
      if (!previous.exists) repairReason = 'missing';
      else if (sha256(previous.content) !== old.contentDigest) repairReason = 'digest-mismatch';
      else if ((previous.mode & 0o222) !== 0) repairReason = 'permissions';
    }
    const metadata: WorkspaceAgentFile = {
      version: '1',
      logicalName: 'AGENTS.md',
      storage: 'workspace-managed',
      protected: true,
      relativePath: this.relativePath(record),
      ...base,
      contentDigest,
      ...(repairReason && { lastRepairAt: Date.now(), lastRepairReason: repairReason }),
      ...(!repairReason && old?.lastRepairAt && { lastRepairAt: old.lastRepairAt }),
      ...(!repairReason && old?.lastRepairReason && { lastRepairReason: old.lastRepairReason }),
    };
    const needsWrite =
      options.force ||
      sourceChanged ||
      !previous.exists ||
      previous.content !== content ||
      (previous.mode & 0o222) !== 0;
    if (needsWrite) await this.atomicWrite(path, content);
    this.monitor(path, metadata.relativePath);

    return {
      metadata,
      content,
      absolutePath: path,
      rollback: async () => {
        if (previous.exists) {
          await this.atomicWrite(path, previous.content);
          await chmod(path, previous.mode);
        } else {
          await rm(dirname(path), { recursive: true, force: true });
        }
      },
    };
  }

  async read(record: Coordinator): Promise<WorkspaceAgentFileContent> {
    const prepared = await this.prepare(record);
    return {
      metadata: prepared.metadata,
      content: prepared.content,
      absolutePath: prepared.absolutePath,
    };
  }

  async remove(record: Pick<Coordinator, 'id' | 'name' | 'workspaceAgentFile'>): Promise<void> {
    const path = this.absolutePath(record);
    unwatchFile(path);
    this.monitored.delete(path);
    await rm(dirname(path), { recursive: true, force: true });
  }
}
