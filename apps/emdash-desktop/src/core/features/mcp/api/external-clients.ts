import { z } from 'zod';

export const externalClient = z.enum(['codex', 'claude', 'antigravity']);
export type ExternalClient = z.infer<typeof externalClient>;
export const externalClientTarget = z.union([
  externalClient,
  z.object({ root: z.string().min(1) }),
]);
export type ExternalClientTarget = z.infer<typeof externalClientTarget>;
export const externalInstallation = z.object({
  client: externalClient,
  root: z.string().optional(),
  name: z.string().optional(),
  configPath: z.string(),
  authorized: z.boolean(),
  state: z.enum(['available', 'enabled', 'conflict', 'error']),
  detail: z.string().optional(),
});
export type ExternalInstallation = z.infer<typeof externalInstallation>;
