import { Button, Popover, Textarea } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { getConversationsForTask } from '@core/features/conversations/api/browser/conversation-selectors';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { anchorMarkdown, markdownRevision } from './markdown-annotation-anchor';
import {
  nextAnnotationOrder,
  readAnnotations,
  saveAnnotation,
  type MarkdownAnnotation,
} from './markdown-annotation-store';
import { sendAnnotationBatch, targetAcceptsAnnotation } from './markdown-annotation-submit';

export type PendingSelection = {
  start: number;
  end: number;
  content: string;
  quote: string;
  rect: DOMRect;
  blocked?: 'unmappable' | 'cross-block';
};

const blockedMessages = {
  'cross-block': '这个选区跨了多个段落，请只选一段，或分开标注。',
  unmappable: '这段内容无法精确对应到源码，请切到源码后标注。',
} as const;

export const AnnotationPopover = observer(function AnnotationPopover({
  taskId,
  tab,
  sshConnectionId,
  selection,
  onClose,
}: {
  taskId: string;
  tab: FileTabResource;
  sshConnectionId?: string | null;
  selection: PendingSelection;
  onClose(): void;
}) {
  const [question, setQuestion] = useState('');
  const [conversationId, setConversationId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const createdRef = useRef<MarkdownAnnotation | null>(null);

  const manager = getConversationsForTask(taskId);
  const conversations = manager ? Array.from(manager.conversations.values()) : [];
  const conversationIds = conversations.map((entry) => entry.data.id).join(',');

  useEffect(() => {
    if (conversationId && conversations.some((entry) => entry.data.id === conversationId)) return;
    const first = conversations.find(targetAcceptsAnnotation) ?? conversations[0];
    setConversationId(first?.data.id ?? '');
    // conversations is derived from the registry; the id list is the stable dependency.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [conversationIds, conversationId]);

  const anchor = useMemo(() => ({ getBoundingClientRect: () => selection.rect }), [selection.rect]);
  const target = conversations.find((entry) => entry.data.id === conversationId);
  const canSend = Boolean(target && targetAcceptsAnnotation(target));

  async function persist(): Promise<MarkdownAnnotation> {
    if (createdRef.current) return createdRef.current;
    if (!question.trim()) throw new Error('请先写下意见。');
    if (selection.quote.length > 8_000) throw new Error('选区太长，请拆成多条标注。');
    const entry: MarkdownAnnotation = {
      id: crypto.randomUUID(),
      path: tab.path,
      anchor: anchorMarkdown(selection.content, selection.start, selection.end),
      revision: await markdownRevision(selection.content),
      question: question.trim(),
      createdAt: Date.now(),
      order: nextAnnotationOrder(readAnnotations(taskId)),
      status: 'draft',
    };
    saveAnnotation(taskId, entry);
    createdRef.current = entry;
    return entry;
  }

  async function save() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await persist();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function saveAndSend() {
    if (busy) return;
    if (!manager || !target) {
      setError('请选择目标对话。');
      return;
    }
    if (!targetAcceptsAnnotation(target)) {
      setError('目标对话当前不可投递，可以先保存到待提交。');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const entry = await persist();
      await sendAnnotationBatch({
        taskId,
        manager,
        target,
        entries: [entry],
        sshConnectionId,
        bufferText: (path) => (path === tab.path ? selection.content : undefined),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      void save();
    }
  }

  if (selection.blocked) {
    return (
      <Popover.Root open modal={false} onOpenChange={(next) => !next && onClose()}>
        <Popover.Content
          anchor={anchor}
          side="bottom"
          align="start"
          sideOffset={8}
          className="w-80 p-3 text-sm"
        >
          <p>{blockedMessages[selection.blocked]}</p>
          <div className="mt-2 flex justify-end gap-2">
            {selection.blocked === 'unmappable' && (
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  tab.setViewMode('source');
                  onClose();
                }}
              >
                切到源码
              </Button>
            )}
            <Button type="button" size="xs" variant="ghost" onClick={onClose}>
              关闭
            </Button>
          </div>
        </Popover.Content>
      </Popover.Root>
    );
  }

  return (
    <Popover.Root open modal={false} onOpenChange={(next) => !next && onClose()}>
      <Popover.Content
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={8}
        className="w-[360px] p-3"
      >
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <blockquote className="max-h-20 overflow-auto text-xs whitespace-pre-wrap text-foreground-muted">
            {selection.quote}
          </blockquote>
          <Textarea
            autoFocus
            aria-label="意见或修改建议"
            className="min-h-20 text-sm"
            maxLength={2_000}
            placeholder="写下需要改进的地方，或想问的问题"
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <p className="text-[11px] text-foreground-passive">
            Enter 保存 · Shift+Enter 换行 · Esc 取消
          </p>
          {conversations.length > 0 ? (
            <label className="flex items-center gap-2 text-xs">
              发送到
              <select
                aria-label="目标 Agent 对话"
                className="min-w-0 flex-1 rounded border border-border bg-background px-1 py-0.5"
                value={conversationId}
                onChange={(event) => setConversationId(event.target.value)}
              >
                {conversations.map((entry) => (
                  <option key={entry.data.id} value={entry.data.id}>
                    {entry.data.title}
                    {targetAcceptsAnnotation(entry) ? '' : '（暂不可投递）'}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-xs text-foreground-passive">任务里还没有对话，暂时只能保存。</p>
          )}
          {error && (
            <p role="alert" className="text-destructive text-xs">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy || !canSend || !question.trim()}
              onClick={() => void saveAndSend()}
            >
              保存并发送
            </Button>
            <Button type="submit" size="xs" disabled={busy || !question.trim()}>
              保存
            </Button>
          </div>
        </form>
      </Popover.Content>
    </Popover.Root>
  );
});
