import { toast } from '@emdash/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { GLOBAL_TODO_LIST, type Requirement } from '../types';
import { getRequirementsClient } from './client';

const requirementsQueryKey = (projectId: string) => ['requirements', projectId] as const;

type RequirementUpdate = {
  id: string;
  title?: string;
  detail?: string;
  status?: Requirement['status'];
  parentId?: string;
};

function showError(error: Error) {
  toast.error(error.message);
}

/** A project's requirements list, refreshed whenever anyone (an agent too) changes it. */
export function useRequirements(projectId?: string) {
  const queryClient = useQueryClient();
  const listId = projectId ?? GLOBAL_TODO_LIST;
  const scope = projectId === undefined ? { scope: 'global' as const } : { projectId };
  const queryKey = requirementsQueryKey(listId);
  const { data, error, isLoading } = useQuery({
    queryKey,
    queryFn: async () => (await getRequirementsClient()).list(scope),
  });

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getRequirementsClient().then(async (client) => {
      const next = await client.events.subscribe(undefined, {
        onEvent: (event) => {
          if (event.projectId !== listId) return;
          void queryClient.invalidateQueries({ queryKey: requirementsQueryKey(listId) });
        },
        onGap: () => {
          void queryClient.invalidateQueries({ queryKey: requirementsQueryKey(listId) });
        },
      });
      if (disposed) next();
      else unsubscribe = next;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [listId, queryClient]);

  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const add = useMutation<
    Requirement,
    Error,
    { title: string; detail?: string; parentId?: string }
  >({
    mutationFn: async (input) => (await getRequirementsClient()).add({ ...scope, ...input }),
    onSuccess: refresh,
    onError: showError,
  });
  const update = useMutation<Requirement, Error, RequirementUpdate>({
    mutationFn: async (input) => (await getRequirementsClient()).update({ ...scope, ...input }),
    onSuccess: refresh,
    onError: showError,
  });
  const remove = useMutation<void, Error, string>({
    mutationFn: async (id) => (await getRequirementsClient()).remove({ ...scope, id }),
    onSuccess: refresh,
    onError: showError,
  });

  return {
    items: data ?? [],
    error,
    isLoading,
    add: add.mutateAsync,
    isAdding: add.isPending,
    update: update.mutateAsync,
    remove: remove.mutateAsync,
  };
}
