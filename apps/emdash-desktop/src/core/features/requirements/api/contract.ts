import { defineContract, eventStream, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { Requirement, RequirementsEvent } from './types';
import { GLOBAL_TODO_LIST } from './types';

export const requirementsDomain = 'requirements' as const;

const scope = z.union([
  z.object({ scope: z.literal('global') }),
  z.object({
    scope: z.literal('project').optional(),
    projectId: z.string().refine((id) => id !== GLOBAL_TODO_LIST),
  }),
]);

export const requirementsContract = defineContract({
  list: procedure({
    input: scope,
    output: z.custom<Requirement[]>(),
  }),
  add: procedure({
    input: z.intersection(
      scope,
      z.object({
        title: z.string(),
        detail: z.string().optional(),
        parentId: z.string().optional(),
      })
    ),
    output: z.custom<Requirement>(),
  }),
  update: procedure({
    input: z.intersection(
      scope,
      z.object({
        id: z.string(),
        title: z.string().optional(),
        detail: z.string().optional(),
        status: z.enum(['open', 'done']).optional(),
        parentId: z.string().optional(),
      })
    ),
    output: z.custom<Requirement>(),
  }),
  remove: procedure({
    input: z.intersection(scope, z.object({ id: z.string() })),
    output: z.void(),
  }),
  events: eventStream({ key: z.void(), event: z.custom<RequirementsEvent>() }),
});
