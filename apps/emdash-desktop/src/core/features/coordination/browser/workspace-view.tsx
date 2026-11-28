import { Button } from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useState } from 'react';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { BorderlessTitlebar } from '@core/features/workbench/contributions/browser/BorderlessTitlebar';
import { homeViewDef } from '@core/features/workbench/contributions/views';
import { useNavigate, useViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { defineViewRuntime } from '@core/primitives/views/react';
import { getCoordinationClient } from '../api/browser/client';
import { mainTaskWorkspaceViewDef } from '../contributions/views';

/** Compatibility route: old workspace URLs now resolve into the ordinary Task workbench. */
export function WorkspaceMainPanel() {
  const params = useViewParams(mainTaskWorkspaceViewDef);
  const id = params?.workspaceId ?? '';
  const { navigate } = useNavigate();
  const [openAttempt, setOpenAttempt] = useState(0);
  const [openError, setOpenError] = useState<string>();
  const query = useQuery({
    queryKey: ['coordinator-workspace', id],
    queryFn: async () => (await getCoordinationClient()).open({ id }),
    enabled: Boolean(id),
  });

  useEffect(() => {
    if (!query.data) return;
    let cancelled = false;
    setOpenError(undefined);
    void getCoordinationClient()
      .then((client) => client.openWorkspaceTask({ id: query.data!.id }))
      .then(async (target) => {
        const manager = getTaskManagerStore(target.projectId);
        if (!manager) throw new Error('统一协调区所属项目当前不可用。');
        await manager.loadTasks();
        if (!cancelled) navigate(taskViewDef(target));
      })
      .catch((error) => {
        if (!cancelled) setOpenError(String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [navigate, openAttempt, query.data]);

  return (
    <div className="h-full overflow-auto bg-background text-foreground">
      <BorderlessTitlebar />
      {query.error ? (
        <p className="p-6" role="alert">
          无法打开统一协调区：{String(query.error)}
        </p>
      ) : openError ? (
        <div className="space-y-3 p-6" role="alert">
          <p>无法打开统一协调区：{openError}</p>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setOpenAttempt((value) => value + 1)}
          >
            重试
          </Button>
        </div>
      ) : (
        <p className="p-6">正在打开统一协调区…</p>
      )}
    </div>
  );
}

export const mainTaskWorkspaceViewRuntime = defineViewRuntime(mainTaskWorkspaceViewDef, {
  slots: { wrap: Fragment, main: WorkspaceMainPanel },
  resolve: ({ workspaceId }) =>
    workspaceId ? { kind: 'ok' } : { kind: 'redirect', ref: homeViewDef() },
});
