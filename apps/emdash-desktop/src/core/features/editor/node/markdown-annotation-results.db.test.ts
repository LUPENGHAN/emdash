import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createInProcessWire } from '@emdash/wire/rpc';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openFixture } from '@tooling/utils/db';
import { expect, it, vi } from 'vitest';
import { startAgentControlServer } from '@core/features/agent-control/node/agent-control-server';
import { resolveAgentCaller } from '@core/features/agent-control/node/resolve-caller';
import { conversations } from '@core/services/app-db/node/schema';
import { editorContract } from '../api/contract';
import {
  markdownAnnotationWireOperations,
  submitMarkdownAnnotationResults,
} from './markdown-annotation-results';
import { createEditorWireController } from './wire-controller';

it('accepts a complete two-document result only from the target MCP conversation and reads it through Wire', async () => {
  const fixture = await openFixture('baseline');
  const getCaller = (id: string) => resolveAgentCaller(fixture.db, async () => null, id);
  const source = fixture.db
    .select()
    .from(conversations)
    .all()
    .find((row) => row.untrackedAt === null && row.provider !== null);
  expect(source).toBeDefined();
  const target = (await getCaller(source!.id))!;
  expect(target).toBeTruthy();
  const otherId = randomUUID();
  fixture.db
    .insert(conversations)
    .values({ ...source!, id: otherId })
    .run();
  const wire = createEditorWireController({
    annotationResults: markdownAnnotationWireOperations(fixture.db),
    editorBuffer: {} as never,
    runtimes: {} as never,
  });
  const batchId = randomUUID();
  const annotationIds = [randomUUID(), randomUUID()];
  const registration = {
    batchId,
    taskId: target.taskId,
    conversationId: target.conversationId,
    annotationIds,
  };
  const query = { batchId, taskId: target.taskId };
  const results = [
    { id: annotationIds[0]!, summary: 'Change first document', replacement: 'Verified' },
    { id: annotationIds[1]!, summary: 'Second document is fine', replacement: null },
  ];
  const server = await startAgentControlServer({
    secret: Buffer.from('isolated-markdown-test'),
    version: '1.0.0',
    preferredPort: 0,
    resolveCaller: getCaller,
    dispatch: async (caller, action) => {
      if (action.kind !== 'submit_markdown_annotation_results')
        throw new Error('Unexpected MCP action');
      submitMarkdownAnnotationResults(fixture.db, caller, action.batchId, action.results);
      return { text: 'Saved for review' };
    },
    requirements: {} as never,
    memory: {} as never,
    usageLimits: async () => ({ agents: [] }),
  });
  const agent = new Client({ name: 'annotation-test-agent', version: '1.0.0' });
  const other = new Client({ name: 'annotation-test-other', version: '1.0.0' });
  const connection = createInProcessWire(editorContract, wire);
  const onEvent = vi.fn();
  try {
    await connection.client.markdownAnnotationEvents.subscribe(target.taskId, { onEvent });
    await wire.call('registerMarkdownAnnotationBatch', registration);
    await wire.call('registerMarkdownAnnotationBatch', registration);
    await agent.connect(
      new StreamableHTTPClientTransport(new URL(server.urlFor(target.conversationId)))
    );
    await other.connect(new StreamableHTTPClientTransport(new URL(server.urlFor(otherId))));
    const submit = (client: Client, batch: typeof results) =>
      client.callTool({
        name: 'submit_markdown_annotation_results',
        arguments: { batch_id: batchId, results: batch },
      });
    expect((await submit(other, results)).isError).toBe(true);
    expect(await wire.call('readMarkdownAnnotationBatch', query)).not.toHaveProperty('resultError');
    expect((await submit(agent, results.slice(0, 1))).isError).toBe(true);
    expect(await wire.call('readMarkdownAnnotationBatch', query)).toEqual({
      ...registration,
      results: [],
      resultError: expect.objectContaining({ code: 'annotation_ids_mismatch' }),
    });
    expect((await submit(agent, [...results].reverse())).isError).not.toBe(true);
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith({ batchId }));
    expect((await submit(agent, results)).isError).not.toBe(true);
    expect((await submit(agent, [{ ...results[0]!, replacement: '' }, results[1]!])).isError).toBe(
      true
    );
    expect(await wire.call('readMarkdownAnnotationBatch', query)).toEqual({
      ...registration,
      results,
    });
    expect(
      await wire.call('readMarkdownAnnotationBatch', { ...query, taskId: 'other-task' })
    ).toBeNull();

    const receipt = { channel: 'acp', phase: 'accepted', updatedAt: 5 };
    await wire.call('registerMarkdownAnnotationBatch', { ...registration, delivery: receipt });
    await wire.call('registerMarkdownAnnotationBatch', {
      ...registration,
      delivery: { ...receipt, phase: 'sending', updatedAt: 3 },
    });
    expect(await wire.call('readMarkdownAnnotationBatch', query)).toEqual({
      ...registration,
      results,
      delivery: receipt,
    });

    if (process.env.EMDASH_TEST_LOCAL_MODEL) {
      const url = new URL(process.env.EMDASH_TEST_LOCAL_MODEL);
      if (url.hostname !== '127.0.0.1') throw new Error('验收模型必须运行在本地。');
      const actualBatchId = randomUUID();
      await wire.call('registerMarkdownAnnotationBatch', {
        ...registration,
        batchId: actualBatchId,
      });
      const cwd = await mkdtemp(join(tmpdir(), 'emdash-markdown-agent-check-'));
      const config = {
        enabled_providers: ['local-acceptance'],
        provider: {
          'local-acceptance': {
            npm: '@ai-sdk/openai-compatible',
            name: 'Local acceptance model',
            options: { baseURL: url.href, apiKey: 'local-only' },
            models: {
              default_model: {
                name: 'Local acceptance model',
                tool_call: true,
                limit: { context: 32768, output: 2048 },
              },
            },
          },
        },
        mcp: {
          emdash: { type: 'remote', url: server.urlFor(target.conversationId), oauth: false },
        },
        permission: { '*': 'deny', emdash_submit_markdown_annotation_results: 'allow' },
      };
      const prompt = `Use the Emdash MCP submit_markdown_annotation_results tool now; do not reply without calling it. batch_id: ${actualBatchId}. Review exactly two synthetic files: a.md has selected word "before" and requests replacement "Verified", id ${annotationIds[0]}; b.md has selected word "after" and asks a question only, id ${annotationIds[1]}. Return both results in the tool call, with a summary for each and the replacement "Verified" for a.md and null for b.md.`;
      const execution = await promisify(execFile)(
        'opencode',
        ['run', '--standalone', '--archived', '--model', 'local-acceptance/default_model', prompt],
        {
          cwd,
          timeout: 180_000,
          env: {
            PATH: process.env.PATH,
            HOME: cwd,
            XDG_CONFIG_HOME: join(cwd, 'config'),
            XDG_DATA_HOME: join(cwd, 'data'),
            XDG_STATE_HOME: join(cwd, 'state'),
            XDG_CACHE_HOME: join(cwd, 'cache'),
            OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
            OPENCODE_DISABLE_AUTOUPDATE: '1',
            OPENCODE_DISABLE_MODELS_FETCH: '1',
          },
        }
      );
      const saved = await wire.call('readMarkdownAnnotationBatch', {
        ...query,
        batchId: actualBatchId,
      });
      expect(saved, execution.stdout + execution.stderr).toMatchObject({
        results: [
          { id: annotationIds[0], replacement: 'Verified' },
          { id: annotationIds[1], replacement: null },
        ],
      });
    }
  } finally {
    await Promise.all([agent.close(), other.close()]);
    await connection.dispose();
    await server.close();
    fixture.close();
  }
}, 200_000);
