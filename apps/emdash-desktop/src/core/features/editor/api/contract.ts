import { resourceUriSchema } from '@emdash/core/primitives/path/api';
import { defineContract, eventStream, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import { editorLspContract } from './lsp-contract';
import {
  markdownAnnotationBatch,
  markdownAnnotationBatchInput,
} from './markdown-annotation-results';

const editorBufferKeySchema = z.object({ uri: resourceUriSchema });

export const editorDomain = 'editor' as const;

// The editor owns crash recovery and language services. File content and disk
// mutations remain in the files domain.
export const editorContract = defineContract({
  lsp: editorLspContract,
  registerMarkdownAnnotationBatch: procedure({
    input: markdownAnnotationBatchInput,
    output: z.void(),
  }),
  readMarkdownAnnotationBatch: procedure({
    input: markdownAnnotationBatchInput.pick({ taskId: true, batchId: true }),
    output: markdownAnnotationBatch.nullable(),
  }),
  markdownAnnotationEvents: eventStream({
    key: z.string(),
    event: z.object({ batchId: z.uuid() }),
  }),
  saveBuffer: procedure({
    // `baseHash` is the disk text hash the draft was edited from and `baseEtag`
    // is the disk etag, so recovery can tell a stale row (disk moved on) from
    // one that still applies cleanly.
    input: editorBufferKeySchema.extend({
      content: z.string(),
      baseHash: z.string().nullable().optional(),
      baseEtag: z.string().optional(),
    }),
    output: z.void(),
  }),
  clearBuffer: procedure({
    input: editorBufferKeySchema,
    output: z.void(),
  }),
  // Bulk cleanup for a whole root (after discarding all of its changes).
  clearBuffers: procedure({
    input: z.object({ root: resourceUriSchema }),
    output: z.void(),
  }),
  // Retries clears the store refused; false while they are still pending.
  retryFailedClears: procedure({ input: z.void(), output: z.boolean() }),
  getBuffer: procedure({
    input: editorBufferKeySchema,
    output: z.object({ content: z.string(), baseEtag: z.string().optional() }).nullable(),
  }),
  // Recovery enumeration: `root` scopes to buffers under that root ResourceUri
  // prefix; omitting it lists every buffer, including files outside any root.
  listBuffers: procedure({
    input: z.object({ root: resourceUriSchema.optional() }),
    output: z.array(
      z.object({
        uri: resourceUriSchema,
        content: z.string(),
        baseHash: z.string().nullable(),
        updatedAt: z.number(),
      })
    ),
  }),
});

export type EditorContract = typeof editorContract;
