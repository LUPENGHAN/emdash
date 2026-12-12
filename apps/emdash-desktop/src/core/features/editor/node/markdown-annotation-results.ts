import { and, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { kv, tasks } from '@core/services/app-db/node/schema';
import {
  markdownAnnotationBatch,
  type markdownAnnotationBatchInput,
  type MarkdownAnnotationResult,
} from '../api/markdown-annotation-results';
import { markdownAnnotationEvents } from './markdown-annotation-events';

type Batch = z.infer<typeof markdownAnnotationBatch>;
type Registration = z.infer<typeof markdownAnnotationBatchInput>;

export function markdownAnnotationWireOperations(db: AppDb) {
  return {
    registerMarkdownAnnotationBatch: (input: Registration) =>
      registerMarkdownAnnotationBatch(db, input),
    readMarkdownAnnotationBatch: ({ taskId, batchId }: Pick<Registration, 'taskId' | 'batchId'>) =>
      readMarkdownAnnotationBatch(db, taskId, batchId),
  };
}

function key(batchId: string) {
  return `markdown-annotation-batches:${batchId}`;
}

function decodeBatch(value: string | undefined) {
  return value === undefined ? null : markdownAnnotationBatch.parse(JSON.parse(value));
}

export function registerMarkdownAnnotationBatch(db: AppDb, input: Registration): void {
  if (new Set(input.annotationIds).size !== input.annotationIds.length)
    throw new Error('标注 ID 不得重复。');
  db.transaction((tx) => {
    const conversation = tx
      .select({ id: conversations.id })
      .from(conversations)
      .innerJoin(tasks, eq(tasks.id, conversations.taskId))
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(tasks.id, input.taskId),
          isNull(tasks.deletedAt),
          isNull(tasks.archivedAt),
          isNull(conversations.untrackedAt)
        )
      )
      .get();
    if (!conversation) throw new Error('目标对话不属于当前任务或不可用。');
    const existing = decodeBatch(
      tx
        .select({ value: kv.value })
        .from(kv)
        .where(eq(kv.key, key(input.batchId)))
        .get()?.value
    );
    if (existing) {
      if (
        existing.taskId !== input.taskId ||
        (existing.fingerprint !== undefined && existing.fingerprint !== input.fingerprint) ||
        existing.conversationId !== input.conversationId ||
        JSON.stringify(existing.annotationIds) !== JSON.stringify(input.annotationIds)
      )
        throw new Error('标注批次已登记，不能更改收件人或内容。');
      if (
        input.delivery &&
        (!existing.delivery || input.delivery.updatedAt >= existing.delivery.updatedAt)
      ) {
        tx.update(kv)
          .set({
            value: JSON.stringify({ ...existing, delivery: input.delivery }),
            updatedAt: Date.now(),
          })
          .where(eq(kv.key, key(input.batchId)))
          .run();
      }
      return;
    }
    const batch: Batch = { ...input, results: [] };
    tx.insert(kv)
      .values({ key: key(input.batchId), value: JSON.stringify(batch), updatedAt: Date.now() })
      .run();
  });
}

export function readMarkdownAnnotationBatch(db: AppDb, taskId: string, batchId: string) {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(eq(kv.key, key(batchId)))
    .get();
  const batch = decodeBatch(row?.value);
  return batch?.taskId === taskId ? batch : null;
}

export function submitMarkdownAnnotationResults(
  db: AppDb,
  caller: { taskId: string; conversationId: string },
  batchId: string,
  results: MarkdownAnnotationResult[]
): void {
  const outcome = db.transaction((tx) => {
    const batch = decodeBatch(
      tx
        .select({ value: kv.value })
        .from(kv)
        .where(eq(kv.key, key(batchId)))
        .get()?.value
    );
    if (!batch || batch.taskId !== caller.taskId || batch.conversationId !== caller.conversationId)
      throw new Error('该标注批次未投递给当前对话。');
    function rejectResult(code: string, message: string) {
      if (!batch!.results.length) {
        const now = Date.now();
        const resultError = { code, message, updatedAt: now };
        tx.update(kv)
          .set({ value: JSON.stringify({ ...batch, resultError }), updatedAt: now })
          .where(eq(kv.key, key(batchId)))
          .run();
      }
      return message;
    }
    const relatedCount = results.reduce(
      (total, result) => total + (result.related_edits?.length ?? 0),
      0
    );
    if (relatedCount > 50)
      return rejectResult('related_edits_limit', '关联修改超过 50 条，请减少后重试。');
    const byId = new Map(results.map((result) => [result.id, result]));
    if (
      byId.size !== results.length ||
      byId.size !== batch.annotationIds.length ||
      !batch.annotationIds.every((id) => byId.has(id))
    )
      return rejectResult(
        'annotation_ids_mismatch',
        '请为批次中的每条标注提交一条结果，且不要包含其他标注。'
      );
    const ordered = batch.annotationIds.map((id) => byId.get(id)!);
    if (batch.results.length) {
      if (JSON.stringify(batch.results) !== JSON.stringify(ordered))
        throw new Error('此批次已提交结果；请让用户重新打开标注后再次提交。');
      return false;
    }
    tx.update(kv)
      .set({
        value: JSON.stringify({ ...batch, resultError: undefined, results: ordered }),
        updatedAt: Date.now(),
      })
      .where(eq(kv.key, key(batchId)))
      .run();
    return true;
  });
  if (outcome) markdownAnnotationEvents.emit(caller.taskId, { batchId });
  if (typeof outcome === 'string') throw new Error(outcome);
}
