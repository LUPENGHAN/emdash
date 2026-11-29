import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Coordinator } from '../api/types';
import { WorkspaceAgentFiles } from './workspace-agent-files';

const tempDirectories: string[] = [];

function workspace(overrides: Partial<Coordinator> = {}): Coordinator {
  return {
    version: '14',
    id: 'cross:workspace-one',
    kind: 'cross-project',
    name: '支付重构',
    projectId: 'main-task-storage',
    projectIds: ['portal', 'sso'],
    projectAccess: { mode: 'selected', projectIds: ['portal', 'sso'] },
    taskId: 'compatibility-task',
    conversationId: 'compatibility-conversation',
    primary: {},
    delegationDefaults: {},
    conversations: {},
    agentRuns: {},
    autoResumeResults: false,
    resultRoutingPolicy: 'origin-auto',
    tasks: {},
    events: [],
    purpose: '统一账号与支付流程',
    lifecycle: { kind: 'finite', state: 'active' },
    workItems: {},
    checkpoints: [],
    optimizationRuns: {},
    optimizationSuggestions: {},
    livePromotions: {},
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe('protected workspace AGENTS.md', () => {
  it('creates a stable read-only file and advances revisions only when sources change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-workspace-context-'));
    tempDirectories.push(root);
    const files = new WorkspaceAgentFiles(root);
    const record = workspace();

    const first = await files.prepare(record);
    record.workspaceAgentFile = first.metadata;
    expect(first.metadata.relativePath).toContain('支付重构-');
    expect(first.metadata).toMatchObject({
      logicalName: 'AGENTS.md',
      protected: true,
      fileRevision: 1,
      workspaceRevision: 1,
    });
    expect(first.content).toContain('不存在唯一“主 Agent”');
    expect(first.content).toContain('portal');
    expect((await stat(first.absolutePath)).mode & 0o222).toBe(0);

    const unchanged = await files.prepare(record);
    expect(unchanged.metadata.fileRevision).toBe(1);
    expect(unchanged.metadata.contentDigest).toBe(first.metadata.contentDigest);

    record.name = '支付重构第二阶段';
    const changed = await files.prepare(record);
    record.workspaceAgentFile = changed.metadata;
    expect(changed.absolutePath).toBe(first.absolutePath);
    expect(changed.metadata.fileRevision).toBe(2);
    expect(changed.content).toContain('支付重构第二阶段');
    expect(changed.metadata.contentDigest).not.toBe(first.metadata.contentDigest);
  });

  it('repairs external edits without silently changing the workspace revision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-workspace-context-'));
    tempDirectories.push(root);
    const files = new WorkspaceAgentFiles(root);
    const record = workspace();
    const first = await files.prepare(record);
    record.workspaceAgentFile = first.metadata;

    await chmod(first.absolutePath, 0o600);
    await writeFile(first.absolutePath, 'tampered', 'utf8');
    const repaired = await files.prepare(record);

    expect(repaired.metadata.fileRevision).toBe(1);
    expect(repaired.metadata.lastRepairReason).toBe('digest-mismatch');
    expect(await readFile(first.absolutePath, 'utf8')).toBe(first.content);
    expect((await stat(first.absolutePath)).mode & 0o222).toBe(0);
  });

  it('can roll back a prepared filesystem update when metadata persistence fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-workspace-context-'));
    tempDirectories.push(root);
    const files = new WorkspaceAgentFiles(root);
    const record = workspace();
    const first = await files.prepare(record);
    record.workspaceAgentFile = first.metadata;

    record.purpose = '会触发新版本但数据库失败';
    const changed = await files.prepare(record);
    expect(await readFile(first.absolutePath, 'utf8')).toContain('会触发新版本但数据库失败');
    await changed.rollback();

    expect(await readFile(first.absolutePath, 'utf8')).toBe(first.content);
    expect((await stat(first.absolutePath)).mode & 0o222).toBe(0);
  });
});
