import { Button, Input, Textarea, toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useId, useState, type FormEvent } from 'react';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { openModal } from '@core/manifests/browser/modal-api';
import { MAIN_AGENT_HOST_PROJECT_ID } from '@core/primitives/projects/api';
import { getRequirementsClient } from '../api/browser/client';
import { useRequirements } from '../api/browser/use-requirements';
import type { Requirement } from '../api/types';

export const GlobalTodoPanel = observer(function GlobalTodoPanel({
  addWorkspaceItem,
}: {
  addWorkspaceItem?: (input: { title: string; detail: string }) => Promise<void>;
}) {
  const heading = useId();
  const list = useRequirements();
  const [editing, setEditing] = useState<Requirement | null>(null);
  const [scope, setScope] = useState('global');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [starting, setStarting] = useState(false);
  const projects = Array.from(getProjectManagerStore().projects.values()).filter(
    (project) =>
      project.data && !project.data.archivedAt && project.id !== MAIN_AGENT_HOST_PROJECT_ID
  );

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const title = String(data.get('title')).trim();
    const detail = String(data.get('detail')).trim();
    if (!title || pending) return;
    setPending(true);
    try {
      if (editing) await list.update({ id: editing.id, title, detail });
      else if (scope === 'global') await list.add({ title, detail });
      else if (scope === 'workspace' && addWorkspaceItem) {
        await addWorkspaceItem({ title, detail });
        toast.success('已添加到本工作区的工作事项');
      } else {
        const project = projects.find(({ id }) => scope === `project:${id}`);
        if (!project) throw new Error('所选项目不可用，请重新选择作用域。');
        await (await getRequirementsClient()).add({ projectId: project.id, title, detail });
        toast.success(`已添加到项目「${project.name}」的需求列表`);
      }
      if (!editing) form.reset();
      setEditing(null);
    } catch (error) {
      if (!editing && scope !== 'global')
        toast.error('无法添加待办', { description: String(error) });
    } finally {
      setPending(false);
    }
  }

  async function startTasks(item: Requirement) {
    if (starting) return;
    setStarting(true);
    try {
      for (const project of projects.filter(({ id }) => projectIds.includes(id))) {
        const result = await openModal('taskModal', {
          projectId: project.id,
          initialName: item.title,
          initialPrompt: [item.title, item.detail].filter(Boolean).join('\n\n'),
        });
        if (!result.success) break;
      }
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby={heading}>
      <h2 className="text-sm font-medium" id={heading}>
        全局 Todo
      </h2>
      <p className="text-xs text-foreground-muted">
        应用级待办，可在任意主任务工作区查看。执行时再选择目标项目。
      </p>
      <form
        key={editing?.id ?? 'new'}
        className="grid gap-2"
        onSubmit={(event) => void save(event)}
      >
        {!editing && (
          <>
            <label htmlFor={`${heading}-scope`}>添加到</label>
            <select
              id={`${heading}-scope`}
              name="scope"
              value={scope}
              className="rounded border border-border bg-background px-2 py-1"
              onChange={(event) => setScope(event.target.value)}
            >
              <option value="global">全局 Todo</option>
              {addWorkspaceItem && <option value="workspace">本工作区 · 工作事项</option>}
              {projects.map((project) => (
                <option key={project.id} value={`project:${project.id}`}>
                  {project.name} · 项目需求
                </option>
              ))}
            </select>
          </>
        )}
        <label htmlFor={`${heading}-title`}>
          {editing || scope === 'global' ? '全局待办标题' : '待办标题'}
        </label>
        <Input
          id={`${heading}-title`}
          name="title"
          required
          maxLength={200}
          defaultValue={editing?.title}
        />
        <label htmlFor={`${heading}-detail`}>说明（可选）</label>
        <Textarea
          id={`${heading}-detail`}
          name="detail"
          maxLength={10000}
          defaultValue={editing?.detail}
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={pending}>
            {editing ? '保存修改' : scope === 'global' ? '添加全局 Todo' : '添加待办'}
          </Button>
          {editing && (
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
              取消
            </Button>
          )}
        </div>
      </form>
      {list.error ? <p role="alert">无法读取全局 Todo：{list.error.message}</p> : null}
      {!list.isLoading && !list.error && !list.items.length && <p>还没有全局 Todo。</p>}
      {list.items.some((item) => item.status === 'open') && (
        <fieldset className="flex max-h-40 flex-col gap-1 overflow-auto">
          <legend>执行项目（可多选）</legend>
          {projects.map((project) => (
            <div key={project.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                id={`${heading}-${project.id}`}
                name="project"
                checked={projectIds.includes(project.id)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setProjectIds((ids) =>
                    checked ? [...ids, project.id] : ids.filter((id) => id !== project.id)
                  );
                }}
              />
              <label htmlFor={`${heading}-${project.id}`}>{project.name}</label>
            </div>
          ))}
        </fieldset>
      )}
      <ul className="space-y-2">
        {list.items.map((item) => (
          <li key={item.id} className="space-y-1 rounded border border-border p-2">
            <p className="font-medium">
              {item.title} · {item.status === 'done' ? '已完成' : '待办'}
            </p>
            {item.detail && <p className="text-sm whitespace-pre-wrap">{item.detail}</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="xs" type="button" variant="ghost" onClick={() => setEditing(item)}>
                编辑
              </Button>
              <Button
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => {
                  void list
                    .update({ id: item.id, status: item.status === 'done' ? 'open' : 'done' })
                    .catch(() => {});
                }}
              >
                {item.status === 'done' ? '重新打开' : '标记完成'}
              </Button>
              {item.status === 'open' && (
                <Button
                  size="xs"
                  type="button"
                  disabled={
                    starting || !projects.some((project) => projectIds.includes(project.id))
                  }
                  onClick={() => void startTasks(item)}
                >
                  创建项目任务
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
});
