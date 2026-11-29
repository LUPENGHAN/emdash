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
export const markdownAnnotationBatchInput = z.object({
  batchId: z.uuid(),
  taskId: z.string().min(1),
  conversationId: z.string().min(1),
  annotationIds: z.array(z.uuid()).min(1).max(markdownAnnotationBatchSize),
});
export const markdownAnnotationBatch = markdownAnnotationBatchInput.extend({
  results: z.array(markdownAnnotationResult).max(markdownAnnotationBatchSize),
});

export type MarkdownAnnotationRelatedEdit = z.infer<typeof markdownAnnotationRelatedEdit>;
export type MarkdownAnnotationResult = z.infer<typeof markdownAnnotationResult>;
