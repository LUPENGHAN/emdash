import { z } from 'zod';

/**
 * Legacy shape of documents frozen onto delegated tasks. The document storage
 * model is retired; this schema remains only so old coordinator records can be
 * parsed. The service drops `tasks[].documents` on the next save.
 */
export const managementDocumentSchema = z.object({
  coordinatorId: z.string(),
  path: z.string(),
  revision: z.string(),
  content: z.string(),
  workspaceId: z.string(),
});
