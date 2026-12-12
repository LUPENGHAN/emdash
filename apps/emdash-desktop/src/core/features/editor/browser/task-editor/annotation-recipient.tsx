import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import type { ConversationStore } from '@core/features/conversations/api/browser/conversation-manager';
import { getConversationsForTask } from '@core/features/conversations/api/browser/conversation-selectors';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import type { TabEntry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { targetAcceptsAnnotation } from './markdown-annotation-submit';

function conversationId(entry: TabEntry | undefined): string | undefined {
  if (entry?.kind !== 'acp-chat' && entry?.kind !== 'conversation') return;
  return (entry.state as { conversationId: string }).conversationId;
}

export function useAnnotationRecipient(taskId: string) {
  const manager = getConversationsForTask(taskId);
  const conversations = manager ? Array.from(manager.conversations.values()) : [];
  const [choice, setChoice] = useState<string>();
  const projectId = conversations[0]?.data.projectId;
  const layout = projectId && getTaskComposition(projectId, taskId)?.paneLayout;
  let currentId: string | undefined;
  if (layout) {
    currentId = conversationId(layout.focusedPane.activeEntry);
    if (!currentId) {
      const visible = layout.groups
        .map(({ pane }) => conversationId(pane.activeEntry))
        .filter(Boolean);
      if (visible.length === 1) currentId = visible[0];
    }
  }
  const id =
    choice ?? currentId ?? (conversations.length === 1 ? conversations[0]?.data.id : undefined);
  const target = id ? manager?.conversations.get(id) : undefined;
  return { manager, conversations, target, setChoice };
}

export const AnnotationRecipient = observer(function AnnotationRecipient({
  conversations,
  target,
  setChoice,
  disabled,
}: {
  conversations: ConversationStore[];
  target?: ConversationStore;
  setChoice(id: string): void;
  disabled: boolean;
}) {
  return (
    <label className="flex min-w-0 items-center gap-2 text-xs">
      发送到
      <select
        aria-label="目标 Agent 对话"
        className="min-w-0 flex-1 rounded border border-border bg-background px-1 py-0.5"
        value={target?.data.id ?? ''}
        disabled={disabled}
        onChange={(event) => setChoice(event.target.value)}
      >
        <option value="">请选择目标对话</option>
        {conversations.map((entry) => {
          const { id, title, providerId, type } = entry.data;
          const duplicate = conversations.some(
            (other) => other !== entry && other.data.title === title
          );
          return (
            <option key={id} value={id}>
              {title}
              {duplicate
                ? ` · ${providerId} · ${type === 'acp' ? 'ACP 聊天' : '终端'} · ${id.slice(0, 8)}`
                : ''}
              {targetAcceptsAnnotation(entry) ? '' : '（暂不可投递）'}
            </option>
          );
        })}
      </select>
    </label>
  );
});
