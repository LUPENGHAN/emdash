import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { anchorMarkdown } from '@core/features/editor/browser/task-editor/markdown-annotation-anchor';
import type { MarkdownAnnotation } from '@core/features/editor/browser/task-editor/markdown-annotation-store';
import type { ReviewSession } from '@core/features/editor/browser/task-editor/markdown-review-session';
import { MarkdownReviewView } from '@core/features/editor/browser/task-editor/markdown-review-view';

const seam = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('@core/features/editor/browser/task-editor/editor-provider', () => ({
  useEditorContext: () => ({ replaceOffsets: seam.replace }),
}));

it('accepts a review hunk into the draft buffer and marks the annotation applied', async () => {
  const taskId = crypto.randomUUID();
  const base = '第一段\n旧句子\n第三段';
  const start = base.indexOf('旧句子');
  const annotation: MarkdownAnnotation = {
    id: 'a',
    path: '/docs/plan.md',
    anchor: anchorMarkdown(base, start, start + 3),
    revision: 'revision',
    question: '改一下',
    createdAt: 1,
    order: 1,
    batchId: 'b',
    status: 'sent',
  };
  const session: ReviewSession = {
    id: 'b',
    taskId,
    batchId: 'b',
    status: 'reviewing',
    files: [{ path: '/docs/plan.md', baseText: base }],
    hunks: [
      {
        id: 'h',
        path: '/docs/plan.md',
        oldStart: 1,
        oldLines: ['旧句子'],
        newLines: ['新句子'],
        annotationIds: ['a'],
        state: 'pending',
      },
    ],
    conflicts: [],
    hunksBuilt: true,
    createdAt: 0,
  };
  const tab = {
    path: '/docs/plan.md',
    bufferText: () => base,
    readOnly: false,
  } as unknown as FileTabResource;
  seam.replace.mockReturnValue(true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <MarkdownReviewView
        taskId={taskId}
        tab={tab}
        annotations={[annotation]}
        sessions={[session]}
        open
        onClose={() => {}}
      />
    )
  );
  try {
    await expect.element(page.getByRole('button', { name: '接受' })).toBeVisible();
    const acceptButton = [...document.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '接受'
    );
    acceptButton?.click();
    expect(seam.replace).toHaveBeenCalledWith(
      '第一段\n新句子\n第三段',
      0,
      base.length,
      base,
      '/docs/plan.md'
    );
    const stored = JSON.parse(
      localStorage.getItem(`emdash.markdown-annotations:${taskId}:a`) ?? 'null'
    ) as { status?: string } | null;
    expect(stored?.status).toBe('applied');
  } finally {
    root.unmount();
    host.remove();
    localStorage.removeItem(`emdash.markdown-annotations:${taskId}:a`);
    localStorage.removeItem(`emdash.markdown-review-sessions:${taskId}:b`);
  }
});
