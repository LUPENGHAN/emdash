import { z } from 'zod';

export const markdownAnnotationRelatedEdit = z.object({
  path: z.string().min(1).max(4_096),
  quote: z.string().min(1).max(8_000),
  context_before: z.string().max(48).optional(),
  context_after: z.string().max(48).optional(),
  summary: z.string().trim().min(1).max(4_000),
  replacement: z.string().max(16_000),
});

export const markdownAnnotationResult = z.object({
  id: z.uuid(),
  summary: z.string().trim().min(1).max(4_000),
  replacement: z.string().max(16_000).nullable(),
  related_edits: z.array(markdownAnnotationRelatedEdit).max(10).optional(),
});

export const markdownAnnotationBatchSize = 20;
const deliveryReceipt = z.object({
  channel: z.enum(['acp', 'pty']),
  phase: z.enum(['sending', 'accepted', 'queued', 'written', 'rejected', 'unknown']),
  updatedAt: z.number(),
  code: z.string().optional(),
});
export const markdownAnnotationBatchInput = z.object({
  batchId: z.uuid(),
  taskId: z.string().min(1),
  conversationId: z.string().min(1),
  fingerprint: z.string().length(64).optional(),
  delivery: deliveryReceipt.optional(),
  annotationIds: z.array(z.uuid()).min(1).max(markdownAnnotationBatchSize),
});
export const markdownAnnotationBatch = markdownAnnotationBatchInput.extend({
  resultError: z
    .object({ code: z.string(), message: z.string(), updatedAt: z.number() })
    .optional(),
  results: z.array(markdownAnnotationResult).max(markdownAnnotationBatchSize),
});

export type MarkdownAnnotationRelatedEdit = z.infer<typeof markdownAnnotationRelatedEdit>;
export type MarkdownAnnotationResult = z.infer<typeof markdownAnnotationResult>;
