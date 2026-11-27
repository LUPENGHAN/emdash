import { z } from 'zod';
import { workbenchLayout } from '@core/primitives/layouts/api';
import { defineView } from '@core/primitives/views/api';

export const mainTaskWorkspaceViewDef = defineView({
  id: 'main-task-workspace',
  params: z.object({ workspaceId: z.string().min(1) }),
  layout: workbenchLayout,
  historyKey: ({ workspaceId }) => workspaceId,
  telemetryEvent: 'main_task_workspace_viewed',
});
