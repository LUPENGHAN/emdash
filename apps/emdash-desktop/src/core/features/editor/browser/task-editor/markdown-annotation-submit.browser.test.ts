import { expect, it, vi } from 'vitest';
import type {
  ConversationManagerStore,
  ConversationStore,
} from '@core/features/conversations/api/browser/conversation-manager';
import {
  ConversationDeliveryError,
  sendToConversation,
} from '@core/features/conversations/api/browser/send-to-conversation';
import { anchorMarkdown, markdownRevision } from './markdown-annotation-anchor';
import {
  readAnnotations,
  saveAnnotation,
  type MarkdownAnnotation,
} from './markdown-annotation-store';
import { sendAnnotationBatch } from './markdown-annotation-submit';

vi.mock(
  '@core/features/conversations/api/browser/send-to-conversation',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@core/features/conversations/api/browser/send-to-conversation')
    >()),
    sendToConversation: vi.fn(),
  })
);
const register = vi.hoisted(() => vi.fn());
vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => ({ registerMarkdownAnnotationBatch: register }),
}));

it('reuses a rejected batch, changes batch when edited and prevents a second delivery after a missing receipt', async () => {
  const taskId = crypto.randomUUID();
  const text = 'selection';
  const entry: MarkdownAnnotation = {
    id: crypto.randomUUID(),
    path: '/test.md',
    question: 'Why?',
    revision: await markdownRevision(text),
    anchor: anchorMarkdown(text, 0, text.length),
    order: 1,
    createdAt: 1,
    status: 'draft',
  };
  saveAnnotation(taskId, entry);
  const input = {
    taskId,
    entries: [entry],
    bufferText: () => text,
    manager: {} as ConversationManagerStore,
    target: { data: { id: 'target', type: 'acp', title: 'Target' } } as ConversationStore,
  };
  const reject = new ConversationDeliveryError('unavailable', 'rejected', 'not accepted');
  const missing = new ConversationDeliveryError('unavailable', 'unknown', 'receipt missing');
  vi.mocked(sendToConversation)
    .mockRejectedValueOnce(reject)
    .mockRejectedValueOnce(reject)
    .mockRejectedValueOnce(missing);
  await expect(sendAnnotationBatch(input)).rejects.toThrow('not accepted');
  const original = readAnnotations(taskId)[0]!;
  expect(original).toMatchObject({
    status: 'draft',
    delivery: { phase: 'rejected', conversationId: 'target' },
  });
  await expect(sendAnnotationBatch(input)).rejects.toThrow('not accepted');
  expect(readAnnotations(taskId)[0]!.batchId).toBe(original.batchId);
  saveAnnotation(taskId, { ...original, question: 'Updated?' });
  await expect(sendAnnotationBatch(input)).rejects.toThrow('receipt missing');
  const latest = readAnnotations(taskId)[0]!;
  expect(latest.batchId).not.toBe(original.batchId);
  expect(latest).toMatchObject({ status: 'sending', delivery: { phase: 'unknown' } });
  await expect(sendAnnotationBatch(input)).rejects.toThrow('请核对目标对话');
  expect(sendToConversation).toHaveBeenCalledTimes(3);
  expect(vi.mocked(sendToConversation).mock.calls.map((call) => call[3])).toEqual([
    original.batchId,
    original.batchId,
    latest.batchId,
  ]);
});
