import { Button, Textarea, toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useId, useState } from 'react';
import { getConversationsForTask } from '@core/features/conversations/api/browser/conversation-selectors';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import {
  removeAnnotation,
  saveAnnotation,
  useAnnotations,
  type MarkdownAnnotation,
} from './markdown-annotation-store';
import { sendAnnotationBatch } from './markdown-annotation-submit';
import { useMarkdownAnnotationResults } from './use-markdown-annotation-results';

const labels: Record<MarkdownAnnotation['status'], string> = {
  draft: '待提交',
  sending: '投递中（中断后请先检查目标对话）',
  sent: '已交给 Agent · 等待结果',
  applied: '已接受到草稿',
  accepted: '已接受回答',
  rejected: '已拒绝',
  conflict: '选区冲突',
};

export const MarkdownAnnotations = observer(function MarkdownAnnotations({
  taskId,
  tab,
  sshConnectionId,
  open,
  onClose,
  onOpenReview,
}: {
  taskId: string;
  tab: FileTabResource;
  sshConnectionId?: string | null;
  open: boolean;
  onClose(): void;
  onOpenReview?: () => void;
}) {
  const annotations = useAnnotations(taskId);
  const manager = getConversationsForTask(taskId);
  const conversations = manager ? Array.from(manager.conversations.values()) : [];
  const fieldId = useId();
  const [form, setForm] = useState<MarkdownAnnotation | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [conversationId, setConversationId] = useState('');
  const [busy, setBusy] = useState(false);
  const { results, error: resultError } = useMarkdownAnnotationResults(
    taskId,
    annotations.flatMap((entry) => entry.batchId ?? [])
  );

  async function submit() {
    if (!manager || busy) return;
    const target = manager.conversations.get(conversationId);
    if (!target) return;
    const batch = annotations.filter(
      (entry) => selected.includes(entry.id) && entry.status === 'draft'
    );
    if (!batch.length) return;
    setBusy(true);
    try {
      await sendAnnotationBatch({
        taskId,
        manager,
        target,
        entries: batch,
        sshConnectionId,
        bufferText: (path) => (path === tab.path ? tab.bufferText() : undefined),
      });
      setSelected([]);
    } catch (error) {
      toast.error('批量投递未确认', { description: String(error) });
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  return (
    <section
      aria-label="Markdown 标注"
      className="max-h-72 shrink-0 space-y-2 overflow-auto border-b border-border px-2 py-2 text-sm"
    >
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-foreground-muted">
          Markdown 标注（{annotations.length}）
        </span>
        <Button type="button" size="xs" variant="ghost" onClick={onClose}>
          收起
        </Button>
      </div>
      <p role="status" className="sr-only">
        {
          annotations.filter(
            (entry) =>
              entry.batchId &&
              results[`${entry.batchId}:${entry.id}`] &&
              (entry.status === 'sent' || entry.status === 'sending')
          ).length
        }{' '}
        条标注有待审阅的结果
      </p>
      {resultError && (
        <p role="alert">无法读取标注结果：{resultError}。可收起后重新打开标注面板重试。</p>
      )}
      {form && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!form.question.trim()) return;
            saveAnnotation(taskId, { ...form, question: form.question.trim() });
            setForm(null);
          }}
        >
          <blockquote className="max-h-20 overflow-auto whitespace-pre-wrap">
            {form.anchor.quote}
          </blockquote>
          <label htmlFor={`${fieldId}-question`}>问题或修改建议</label>
          <Textarea
            id={`${fieldId}-question`}
            name="question"
            value={form.question}
            required
            maxLength={2_000}
            onChange={(event) => setForm({ ...form, question: event.target.value })}
          />
          <Button type="submit" size="xs">
            保存标注
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setForm(null)}>
            取消
          </Button>
        </form>
      )}
      {annotations.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${fieldId}-conversation`}>目标 Agent 对话</label>
            <select
              id={`${fieldId}-conversation`}
              className="rounded border border-border bg-background"
              value={conversationId}
              onChange={(event) => setConversationId(event.target.value)}
            >
              <option value="">请选择</option>
              {conversations.map(({ data }) => (
                <option value={data.id} key={data.id}>
                  {data.title}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="xs"
              disabled={busy || !conversationId || !selected.length}
              onClick={() => void submit()}
            >
              提交选中标注
            </Button>
          </div>
          <ol className="space-y-2">
            {annotations.map((entry, index) => {
              const result = entry.batchId ? results[`${entry.batchId}:${entry.id}`] : undefined;
              const inReview =
                Boolean(result) && (entry.status === 'sent' || entry.status === 'sending');
              return (
                <li className="space-y-1 rounded border border-border p-2" key={entry.id}>
                  <div className="flex gap-2">
                    <input
                      id={`${fieldId}-${entry.id}`}
                      type="checkbox"
                      disabled={busy || entry.status !== 'draft'}
                      checked={entry.status === 'draft' && selected.includes(entry.id)}
                      onChange={(event) =>
                        setSelected(
                          event.target.checked
                            ? [...selected, entry.id]
                            : selected.filter((id) => id !== entry.id)
                        )
                      }
                    />
                    <label htmlFor={`${fieldId}-${entry.id}`}>
                      {entry.path} · {inReview ? '待审阅' : labels[entry.status]}
                    </label>
                  </div>
                  <blockquote className="max-h-16 overflow-auto whitespace-pre-wrap text-foreground-muted">
                    {entry.anchor.quote}
                  </blockquote>
                  <p className="whitespace-pre-wrap">{entry.question}</p>
                  {result && <p className="whitespace-pre-wrap">Agent：{result.summary}</p>}
                  <div className="flex flex-wrap gap-2">
                    {entry.status === 'draft' && (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          disabled={busy}
                          onClick={() => setForm(entry)}
                        >
                          编辑
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          disabled={busy || index === 0}
                          onClick={() => {
                            const previous = annotations[index - 1];
                            if (previous)
                              saveAnnotation(taskId, { ...entry, order: previous.order - 1 });
                          }}
                        >
                          上移
                        </Button>
                      </>
                    )}
                    {inReview && onOpenReview && (
                      <Button type="button" size="xs" disabled={busy} onClick={onOpenReview}>
                        审阅
                      </Button>
                    )}
                    {inReview && result?.replacement === null && (
                      <Button
                        type="button"
                        size="xs"
                        disabled={busy}
                        onClick={() => saveAnnotation(taskId, { ...entry, status: 'accepted' })}
                      >
                        接受回答
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      disabled={busy}
                      variant="ghost"
                      onClick={() => {
                        removeAnnotation(taskId, entry.id);
                        setSelected(selected.filter((id) => id !== entry.id));
                      }}
                    >
                      移除标注
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
});
