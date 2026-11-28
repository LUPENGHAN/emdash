import { toast } from '@emdash/ui/react/primitives';
import { Layers3, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { getCoordinationClient } from '../api/browser/client';
import { getLegacyWorkspaceTaskId } from '../api/types';

export function MainAgentSidebarItem({
  projectId,
  nested,
}: {
  projectId: string;
  nested: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const { navigate } = useNavigate();
  return (
    <button
      type="button"
      disabled={busy}
      aria-label="打开主任务工作区"
      data-testid="project-main-agent"
      data-project-id={projectId}
      className={`flex h-8 w-full items-center gap-2 rounded-lg text-sm hover:bg-background-tertiary-1 ${nested ? 'pl-10' : 'pl-7'}`}
      onClick={() => {
        setBusy(true);
        void getCoordinationClient()
          .then((client) => client.openProject({ projectId }))
          .then(async (record) => {
            const next = await (await getCoordinationClient()).openWorkspaceTask({ id: record.id });
            const taskId = getLegacyWorkspaceTaskId(record) ?? next.taskId;
            if (!taskId) throw new Error('统一协调区的 Task 尚未准备完成。');
            const manager = getTaskManagerStore(next.projectId);
            if (!manager) throw new Error('该项目当前不可用。');
            await manager.loadTasks();
            navigate(taskViewDef({ projectId: next.projectId, taskId }));
          })
          .catch((error) => toast.error('无法打开主任务工作区', { description: String(error) }))
          .finally(() => setBusy(false));
      }}
    >
      {busy ? <Loader2 className="size-4 animate-spin" /> : <Layers3 className="size-4" />}
      <span>主任务工作区</span>
    </button>
  );
}
