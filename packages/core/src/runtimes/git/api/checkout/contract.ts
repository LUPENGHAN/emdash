import {
  defineContract,
  downloadFile,
  fallible,
  liveJob,
  liveModel,
  liveState,
  mutation,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import { gitFileContentStateSchema } from '#runtimes/git/api/checkout/states/content';
import { checkoutHeadStateSchema } from '#runtimes/git/api/checkout/states/head';
import { checkoutStatusStateSchema } from '#runtimes/git/api/checkout/states/status';
import {
  commitErrorSchema,
  downloadErrorSchema,
  gitCommandErrorSchema,
  pullErrorSchema,
  pushErrorSchema,
} from '#runtimes/git/api/errors';
import { gitBranchRefSchema, localBranchRefSchema } from '#runtimes/git/api/repository/states/refs';
import { transferProgressSchema } from '#runtimes/git/api/schemas';
import { checkoutSelectorSchema } from '#runtimes/git/api/selectors';
import {
  baselineSyncErrorSchema,
  baselineSyncResultSchema,
  syncBaselineJobInputSchema,
} from './baseline-sync';
import { gitFileContentKeySchema } from './file-content-key';
import {
  blameResultSchema,
  commitFileSchema,
  commitOptionsSchema,
  commitSchema,
  downloadMetaSchema,
  gitChangeSchema,
  gitCommitHashSchema,
  gitFilePathSchema,
  gitLogOptionsSchema,
  safeGitRevisionSchema,
  gitLogResultSchema,
  normalizedDiffTargetSchema,
  pullJobInputSchema,
  publishJobInputSchema,
  pushJobInputSchema,
  pushBranchJobInputSchema,
  pushTargetSchema,
  readRemoteBranchInputSchema,
} from './schemas';

export const gitCheckoutContract = defineContract({
  syncBaseline: liveJob({
    input: syncBaselineJobInputSchema,
    progress: transferProgressSchema,
    result: baselineSyncResultSchema,
    error: baselineSyncErrorSchema,
  }),
  readHead: fallible({
    input: checkoutSelectorSchema,
    data: checkoutHeadStateSchema,
    error: gitCommandErrorSchema,
  }),
  readRemoteBranch: fallible({
    input: readRemoteBranchInputSchema,
    data: z.object({
      oid: z
        .string()
        .regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/)
        .nullable(),
    }),
    error: gitCommandErrorSchema,
  }),
  model: liveModel({
    key: checkoutSelectorSchema,
    states: {
      status: liveState({ data: checkoutStatusStateSchema }),
      head: liveState({ data: checkoutHeadStateSchema }),
    },
    mutations: {
      stage: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
      unstage: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
      stageAll: mutation({ input: z.object({}), data: z.void(), error: gitCommandErrorSchema }),
      unstageAll: mutation({ input: z.object({}), data: z.void(), error: gitCommandErrorSchema }),
      revert: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
      // `includeUntracked` defaults on so existing callers keep the old
      // reset+clean behavior; the changes panel opts out unless the user
      // checks the untracked box in its confirm dialog.
      revertAll: mutation({
        input: z.object({ includeUntracked: z.boolean().default(true) }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
      commitFiles: mutation({
        input: z.object({
          paths: z.array(gitFilePathSchema).min(1).max(100),
          message: z.string().trim().min(1).max(2000),
          expectedHead: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/),
          expectedBranch: localBranchRefSchema,
        }),
        data: z.object({ hash: z.string() }),
        error: commitErrorSchema,
      }),
      commit: mutation({
        input: z.object({ message: z.string(), options: commitOptionsSchema.optional() }),
        data: z.object({ hash: z.string() }),
        error: commitErrorSchema,
      }),
      switchBranch: mutation({
        input: z.object({ branch: gitBranchRefSchema }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
    },
  }),

  content: liveModel({
    key: gitFileContentKeySchema,
    states: {
      content: liveState({ data: gitFileContentStateSchema }),
    },
    mutations: {},
  }),

  getChangedFiles: fallible({
    input: checkoutSelectorSchema.extend({ target: normalizedDiffTargetSchema }),
    /** `mergeBase`: for a merge-base target, the commit the diff starts from. */
    data: z.object({ files: z.array(gitChangeSchema), mergeBase: z.string().optional() }),
    error: gitCommandErrorSchema,
  }),
  getMergeBase: fallible({
    input: checkoutSelectorSchema.extend({
      baseOid: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/),
      headOid: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/),
    }),
    data: z.object({ oid: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/) }),
    error: gitCommandErrorSchema,
  }),
  getFile: fallible({
    input: gitFileContentKeySchema,
    data: z.object({ content: z.string().nullable() }),
    error: gitCommandErrorSchema,
  }),
  download: downloadFile({
    input: gitFileContentKeySchema,
    meta: downloadMetaSchema,
    error: downloadErrorSchema,
  }),
  getLog: fallible({
    input: checkoutSelectorSchema.extend({ options: gitLogOptionsSchema.optional() }),
    data: gitLogResultSchema,
    error: gitCommandErrorSchema,
  }),
  getCommit: fallible({
    input: checkoutSelectorSchema.extend({ hash: gitCommitHashSchema }),
    data: z.object({ commit: commitSchema.nullable() }),
    error: gitCommandErrorSchema,
  }),
  getCommitFiles: fallible({
    input: checkoutSelectorSchema.extend({ hash: gitCommitHashSchema }),
    data: z.object({ files: z.array(commitFileSchema) }),
    error: gitCommandErrorSchema,
  }),
  blame: fallible({
    input: checkoutSelectorSchema.extend({
      path: gitFilePathSchema,
      ref: safeGitRevisionSchema.optional(),
    }),
    data: blameResultSchema,
    error: gitCommandErrorSchema,
  }),

  inspectPushTarget: fallible({
    input: checkoutSelectorSchema.extend({ remote: z.string().min(1) }),
    data: pushTargetSchema,
    error: gitCommandErrorSchema,
  }),
  pushBranch: liveJob({
    input: pushBranchJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string(), oid: z.string(), targetRef: z.string() }),
    error: pushErrorSchema,
  }),
  push: liveJob({
    input: pushJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pushErrorSchema,
  }),
  publish: liveJob({
    input: publishJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pushErrorSchema,
  }),
  pull: liveJob({
    input: pullJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pullErrorSchema,
  }),
});

export type GitCheckoutContract = typeof gitCheckoutContract;
