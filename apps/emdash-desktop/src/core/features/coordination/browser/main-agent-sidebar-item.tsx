import { toast } from '@emdash/ui/react/primitives';
import { Layers3, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { getCoordinationClient } from '../api/browser/client';
import { mainTaskWorkspaceViewDef } from '../contributions/views';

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
          .then((record) => navigate(mainTaskWorkspaceViewDef({ workspaceId: record.id })))
          .catch((error) => toast.error('无法打开主任务工作区', { description: String(error) }))
          .finally(() => setBusy(false));
      }}
    >
      {busy ? <Loader2 className="size-4 animate-spin" /> : <Layers3 className="size-4" />}
      <span>主任务工作区</span>
    </button>
  );
}
