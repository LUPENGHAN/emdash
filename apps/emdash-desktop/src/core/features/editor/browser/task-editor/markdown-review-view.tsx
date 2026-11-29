import { Button, Dialog, toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { useEditorContext } from './editor-provider';
import { saveAnnotation, type MarkdownAnnotation } from './markdown-annotation-store';
import {
  applyReviewHunk,
  updateReviewHunk,
  type ReviewHunk,
  type ReviewSession,
} from './markdown-review-session';

const stateLabels = {
  pending: '待决定',
  accepted: '已接受',
  rejected: '已拒绝',
} as const;

export const MarkdownReviewView = observer(function MarkdownReviewView({
  taskId,
  tab,
  annotations,
  sessions,
  open,
  onClose,
}: {
  taskId: string;
  tab: FileTabResource;
  annotations: readonly MarkdownAnnotation[];
  sessions: readonly ReviewSession[];
  open: boolean;
  onClose(): void;
}) {
  const { replaceOffsets, saveCurrentFile } = useEditorContext();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [lineSelections, setLineSelections] = useState<Record<string, Set<number>>>({});
  const activeSessions = sessions.filter((session) =>
    session.files.some((file) => file.path === tab.path)
  );
  const hunks = activeSessions.flatMap((session) =>
    session.hunks.filter((hunk) => hunk.path === tab.path).map((hunk) => ({ session, hunk }))
  );
  const conflicts = activeSessions.flatMap((session) =>
    session.conflicts.filter((conflict) => conflict.path === tab.path)
  );

  function defaultLineSelection(hunk: {
    oldLines: string[];
    newLines: string[];
  }): Set<number> | undefined {
    if (hunk.oldLines.length === 0) return new Set(hunk.newLines.map((_, index) => index));
    if (hunk.newLines.length === 0) return new Set(hunk.oldLines.map((_, index) => index));
    return undefined;
  }

  function selectedLines(hunk: ReviewHunk): Set<number> | undefined {
    return lineSelections[hunk.id] ?? defaultLineSelection(hunk);
  }

  function toggleLine(hunk: ReviewHunk, index: number) {
    const current = new Set(selectedLines(hunk));
    if (current.has(index)) current.delete(index);
    else current.add(index);
    setLineSelections((previous) => ({ ...previous, [hunk.id]: current }));
  }

  function accept(session: ReviewSession, hunkId: string) {
    const hunk = session.hunks.find((entry) => entry.id === hunkId);
    if (!hunk) return;
    const buffer = tab.bufferText();
    const applied = applyReviewHunk(session, hunk, buffer, selectedLines(hunk));
    if ('error' in applied) {
      toast.error('无法应用这块改动', { description: applied.error });
      return;
    }
    if (!replaceOffsets(applied.text, 0, buffer.length, buffer, tab.path)) {
      toast.error('无法应用这块改动', { description: '编辑器缓冲区已经变化，请重试。' });
      return;
    }
    updateReviewHunk(session, hunkId, 'accepted');
    for (const annotationId of hunk.annotationIds) {
      const annotation = annotations.find((entry) => entry.id === annotationId);
      if (annotation) saveAnnotation(taskId, { ...annotation, status: 'applied' });
    }
  }

  function discard() {
    const base = [...activeSessions]
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((session) => session.files.find((file) => file.path === tab.path)?.baseText)
      .find((value) => value !== undefined);
    if (base === undefined) return;
    const buffer = tab.bufferText();
    if (!replaceOffsets(base, 0, buffer.length, buffer, tab.path)) {
      toast.error('无法恢复提交前的内容', {
        description: '编辑器缓冲区已经变化，请重试。',
      });
      return;
    }
    for (const session of activeSessions) {
      for (const hunk of session.hunks) {
        if (hunk.state === 'pending') continue;
        updateReviewHunk(session, hunk.id, 'pending');
        for (const annotationId of hunk.annotationIds) {
          const annotation = annotations.find((entry) => entry.id === annotationId);
          if (annotation && (annotation.status === 'applied' || annotation.status === 'rejected'))
            saveAnnotation(taskId, { ...annotation, status: 'sent' });
        }
      }
    }
    setConfirmDiscard(false);
  }

  function reject(session: ReviewSession, hunkId: string) {
    updateReviewHunk(session, hunkId, 'rejected');
    const hunk = session.hunks.find((entry) => entry.id === hunkId);
    if (!hunk) return;
    for (const annotationId of hunk.annotationIds) {
      const annotation = annotations.find((entry) => entry.id === annotationId);
      if (annotation) saveAnnotation(taskId, { ...annotation, status: 'rejected' });
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Content size="lg">
        <Dialog.Header>
          <Dialog.Title>审阅 Agent 建议</Dialog.Title>
          <Dialog.Description>
            {tab.path} · {hunks.filter(({ hunk }) => hunk.state === 'pending').length} 处待决定
          </Dialog.Description>
        </Dialog.Header>
        <Dialog.Body className="space-y-3 p-4" maxHeight="70vh">
          {conflicts.length > 0 && (
            <div className="border-destructive/40 bg-destructive/5 rounded border p-2 text-xs">
              <p className="font-medium">这些建议无法合并：</p>
              <ul className="mt-1 list-disc pl-4">
                {conflicts.map((conflict) => (
                  <li key={`${conflict.annotationId}:${conflict.reason}`}>
                    {annotations.find((entry) => entry.id === conflict.annotationId)?.question ??
                      conflict.annotationId}
                    ：{conflict.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {hunks.length === 0 ? (
            <p className="text-sm text-foreground-muted">当前文件没有可审阅的改动。</p>
          ) : (
            hunks.map(({ session, hunk }) => {
              const questions = hunk.annotationIds
                .map((id) => annotations.find((entry) => entry.id === id)?.question)
                .filter((value): value is string => Boolean(value));
              const selection = selectedLines(hunk);
              const checkOld = hunk.newLines.length === 0;
              const checkNew = hunk.oldLines.length === 0;
              return (
                <section
                  key={hunk.id}
                  className="overflow-hidden rounded border border-border"
                  aria-label={`第 ${hunk.oldStart + 1} 行的改动`}
                >
                  <header className="flex items-center justify-between gap-2 border-b border-border bg-background-secondary px-2 py-1 text-xs">
                    <span className="text-foreground-muted">
                      第 {hunk.oldStart + 1} 行 ·{' '}
                      {hunk.oldLines.length > 0 ? `删除 ${hunk.oldLines.length} 行` : '新增'}
                      {hunk.newLines.length > 0 ? ` · 新增 ${hunk.newLines.length} 行` : ''}
                    </span>
                    <span className="flex items-center gap-2">
                      <span>{stateLabels[hunk.state]}</span>
                      <Button
                        type="button"
                        size="xs"
                        disabled={hunk.state !== 'pending'}
                        onClick={() => accept(session, hunk.id)}
                      >
                        接受
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={hunk.state !== 'pending'}
                        onClick={() => reject(session, hunk.id)}
                      >
                        拒绝
                      </Button>
                    </span>
                  </header>
                  {questions.length > 0 && (
                    <p className="border-b border-border px-2 py-1 text-xs text-foreground-muted">
                      来源：{questions.join(' / ')}
                    </p>
                  )}
                  {hunk.related?.length ? (
                    <p className="border-b border-border px-2 py-1 text-xs text-foreground-muted">
                      关联修改：{hunk.related.map((entry) => entry.summary).join(' / ')}
                    </p>
                  ) : null}
                  <div className="overflow-x-auto font-mono text-xs">
                    {hunk.oldLines.map((line, index) => (
                      <div
                        key={`old-${index}`}
                        className="bg-destructive/10 text-destructive flex items-start gap-1 px-2"
                      >
                        {checkOld && (
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            aria-label={`删除第 ${index + 1} 行`}
                            checked={selection?.has(index) ?? true}
                            onChange={() => toggleLine(hunk, index)}
                          />
                        )}
                        <span className="select-none">−</span>
                        <span className="whitespace-pre">{line || ' '}</span>
                      </div>
                    ))}
                    {hunk.newLines.map((line, index) => (
                      <div
                        key={`new-${index}`}
                        className="flex items-start gap-1 bg-foreground-success/10 px-2 text-foreground-success"
                      >
                        {checkNew && (
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            aria-label={`包含新增第 ${index + 1} 行`}
                            checked={selection?.has(index) ?? true}
                            onChange={() => toggleLine(hunk, index)}
                          />
                        )}
                        <span className="select-none">+</span>
                        <span className="whitespace-pre">{line || ' '}</span>
                      </div>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </Dialog.Body>
        <Dialog.Footer>
          {confirmDiscard ? (
            <>
              <span className="mr-auto text-xs text-foreground-muted">
                放弃会恢复提交前的内容，确定？
              </span>
              <Button type="button" variant="ghost" onClick={() => setConfirmDiscard(false)}>
                取消
              </Button>
              <Button type="button" variant="secondary" onClick={discard}>
                确认放弃
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={hunks.length === 0}
                onClick={() => setConfirmDiscard(true)}
              >
                放弃本次改动
              </Button>
              <Button type="button" variant="secondary" onClick={onClose}>
                关闭
              </Button>
              <Button
                type="button"
                disabled={tab.readOnly}
                onClick={() => {
                  saveCurrentFile();
                  toast.success('已保存当前文件');
                }}
              >
                保存
              </Button>
            </>
          )}
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
});
