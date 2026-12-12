import { Button } from '@emdash/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { getMcpClient } from '../../api/browser/client';
import type {
  ExternalClient,
  ExternalClientTarget,
  ExternalInstallation,
} from '../../api/external-clients';

const names: Record<ExternalClient, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
};
const key = ['mcp', 'externalClients'];

export function ExternalClientsPanel() {
  const cache = useQueryClient();
  const [root, setRoot] = useState('');
  const query = useQuery({
    queryKey: key,
    queryFn: async () => (await getMcpClient()).externalClients(),
  });
  const update = useMutation({
    mutationFn: async ({ client, revoke }: { client: ExternalClientTarget; revoke: boolean }) => {
      const api = await getMcpClient();
      if (revoke) await api.revokeExternalClient(client);
      else await api.installExternalClient(client);
    },
    onSettled: () => cache.invalidateQueries({ queryKey: key }),
  });
  const folders = query.data?.filter((item) => item.root) ?? [];
  const selected = folders.find((item) => item.root === root);
  const row = (installation: ExternalInstallation, label: string) => (
    <div
      key={installation.root ?? installation.client}
      className="flex items-center justify-between gap-3"
    >
      <div className="min-w-0">
        <p className="text-sm">
          {label}
          {installation.state === 'enabled' && ' · 已启用'}
        </p>
        <p className="text-xs break-all text-foreground-muted">{installation.configPath}</p>
        {installation.detail && (
          <p className="text-xs text-foreground-muted">{installation.detail}</p>
        )}
      </div>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        aria-label={`${installation.authorized ? '撤销' : '启用'} ${label}`}
        disabled={
          update.isPending || (!installation.authorized && installation.state !== 'available')
        }
        onClick={() =>
          update.mutate({
            client: installation.root ? { root: installation.root } : installation.client,
            revoke: installation.authorized,
          })
        }
      >
        {installation.authorized ? '撤销' : '启用'}
      </Button>
    </div>
  );
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold">外部 Agent 接入</h2>
        <p className="text-xs text-foreground-muted">
          启用后，重新打开客户端中的已登记工作区，即可使用正在运行的 Emdash 提供的工具。
        </p>
      </div>
      {query.data?.filter((item) => !item.root).map((item) => row(item, names[item.client]))}
      <div className="space-y-2 border-t border-border pt-3">
        <h3 className="text-sm font-medium">Antigravity 桌面工作区</h3>
        <label className="flex items-center gap-2 text-xs">
          工作区
          <select
            aria-label="工作区"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            className="max-w-full min-w-0 rounded border border-border bg-background px-1 py-1"
          >
            <option value="">请选择本地工作区</option>
            {folders.map((item) => (
              <option key={item.root} value={item.root}>
                {item.name} · {item.root}
                {item.authorized ? ' · 已授权' : ''}
              </option>
            ))}
          </select>
        </label>
        {selected && row(selected, '此工作区的 Antigravity')}
      </div>
      {(query.error || update.error) && (
        <p role="alert" className="text-destructive text-xs">
          {(query.error || update.error)?.message}
        </p>
      )}
    </section>
  );
}
