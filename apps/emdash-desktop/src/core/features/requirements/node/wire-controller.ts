import { createController, type Controller } from '@emdash/wire/rpc';
import { requirementsContract } from '../api/contract';
import { GLOBAL_TODO_LIST } from '../api/types';
import { requirementsEvents } from './event-host';
import type { RequirementsService } from './requirements-service';

export function createRequirementsWireController(service: RequirementsService): Controller {
  const listId = (input: { scope: 'global' } | { projectId: string }) =>
    'projectId' in input ? input.projectId : GLOBAL_TODO_LIST;
  return createController(requirementsContract, {
    events: requirementsEvents,
    list: (input) => service.list(listId(input)),
    // The window always writes as the user; only the MCP server adds as an agent.
    add: (input) =>
      service.add(listId(input), { title: input.title, detail: input.detail }, { kind: 'user' }),
    update: (input) =>
      service.update(listId(input), input.id, {
        title: input.title,
        detail: input.detail,
        status: input.status,
        parentId: input.parentId,
      }),
    remove: (input) => service.remove(listId(input), input.id),
  });
}
