import type { RefObject } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { AnnotationSelectionLayer } from '@core/features/editor/browser/task-editor/annotation-selection-layer';
import { MarkdownAnnotations } from '@core/features/editor/browser/task-editor/markdown-annotations';
import { PaneProvider } from '@core/features/workbench/contributions/browser/tabs/pane-provider';
import type { Pane } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';

const seam = vi.hoisted(() => {
  const selectionListeners = new Set<(selection: unknown) => void>();
  return {
    select: vi.fn(),
    replace: vi.fn(),
    register: vi.fn(),
    read: vi.fn(),
    subscribe: vi.fn(),
    send: vi.fn(),
    readFile: vi.fn(),
    target: {
      id: 'agent',
      title: 'Review agent',
      type: 'acp',
      providerId: 'codex',
      projectId: 'project',
    },
    other: {
      id: 'other',
      title: 'Review agent',
      type: 'pty',
      providerId: 'codex',
      projectId: 'project',
    },
    visible: vi.fn<() => string | undefined>(),
    onSelectionChange: (listener: (selection: unknown) => void) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    emitSelection: (selection: unknown) => {
      for (const listener of selectionListeners) listener(selection);
    },
  };
});
vi.mock('@core/features/workbench/api/browser/tabs/use-pane-scope', () => ({
  usePaneScope: () => ({ isFocused: true }),
}));
vi.mock('@core/features/editor/browser/task-editor/editor-provider', () => ({
  useEditorContext: () => ({
    getSelectionOffsets: seam.select,
    replaceOffsets: seam.replace,
    onSelectionChange: seam.onSelectionChange,
  }),
}));
vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => ({
    registerMarkdownAnnotationBatch: seam.register,
    readMarkdownAnnotationBatch: seam.read,
    markdownAnnotationEvents: { subscribe: seam.subscribe },
  }),
}));
vi.mock('@core/features/conversations/api/browser/conversation-selectors', () => ({
  getConversationsForTask: () => ({
    conversations: new Map(
      [seam.other, seam.target].map((data) => [data.id, { data, status: 'idle' }])
    ),
  }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: () => ({
    paneLayout: {
      focusedPane: { activeEntry: { kind: 'file' } },
      groups: [
        { pane: { activeEntry: { kind: 'acp-chat', state: { conversationId: seam.visible() } } } },
      ],
    },
  }),
}));
vi.mock(
  '@core/features/conversations/api/browser/send-to-conversation',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@core/features/conversations/api/browser/send-to-conversation')
    >()),
    sendToConversation: seam.send,
  })
);
vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({ fs: { readText: seam.readFile } }),
}));

it('sends immediately from the inline Save and send action', async () => {
  const taskId = crypto.randomUUID();
  const content = '前言\nAlpha\n末尾';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previewRoot = { current: null };
  const tab = {
    path: '/workspace/a.md',
    viewMode: 'source',
    bufferText: () => content,
    readOnly: false,
    setViewMode: vi.fn(),
  } as unknown as FileTabResource;
  const annotationKeyPrefix = `emdash.markdown-annotations:${taskId}:`;
  seam.register.mockResolvedValue(undefined);
  seam.send.mockResolvedValue('accepted');
  seam.visible.mockReturnValue('agent');
  seam.register.mockClear();
  seam.send.mockClear();

  try {
    flushSync(() =>
      root.render(
        <PaneProvider
          group={{ paneId: 'editor', pane: {} } as Pane}
          canSplit={false}
          splitPane={() => {}}
          splitPaneDown={() => {}}
        >
          <input aria-label="编辑器" onBlur={() => seam.emitSelection(null)} />
          <AnnotationSelectionLayer
            taskId={taskId}
            tab={tab}
            previewRoot={previewRoot as RefObject<HTMLDivElement | null>}
          />
        </PaneProvider>
      )
    );
    await page.getByLabelText('编辑器').click();
    const start = content.indexOf('Alpha');
    flushSync(() =>
      seam.emitSelection({
        start,
        end: start + 'Alpha'.length,
        content,
        rect: new DOMRect(120, 120, 0, 16),
      })
    );

    await page.getByRole('button', { name: '为所选文字添加标注' }).click();
    await expect.element(page.getByLabelText('意见或修改建议')).toBeVisible();
    flushSync(() => seam.emitSelection(null));
    await page.getByLabelText('意见或修改建议').fill('Change first');
    await page.getByRole('button', { name: '保存并发送' }).click();

    await vi.waitFor(() => expect(seam.send).toHaveBeenCalledOnce());
    expect(seam.send.mock.calls[0]?.[1]).toEqual(seam.target);
    const stored = Object.keys(localStorage)
      .filter((key) => key.startsWith(annotationKeyPrefix))
      .map((key) => JSON.parse(localStorage.getItem(key)!) as { status: string });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.status).toBe('sent');
  } finally {
    root.unmount();
    host.remove();
    Object.keys(localStorage)
      .filter((key) => key.startsWith(annotationKeyPrefix))
      .forEach((key) => localStorage.removeItem(key));
  }
});

it('creates selections from the inline trigger, batches them, and receives results', async () => {
  seam.register.mockClear();
  seam.send.mockClear();
  const taskId = crypto.randomUUID();
  seam.visible.mockReturnValue(undefined);
  seam.send.mockResolvedValue('written');
  const contentA = '前言\nAlpha\n末尾';
  const contentB = 'Beta\n附录';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previewRoot = { current: null };
  const render = (path: string, content: string, panelOpen: boolean) => {
    const tab = {
      path,
      viewMode: 'source',
      bufferText: () => content,
      readOnly: false,
      setViewMode: vi.fn(),
    } as unknown as FileTabResource;
    flushSync(() =>
      root.render(
        <>
          <AnnotationSelectionLayer
            taskId={taskId}
            tab={tab}
            previewRoot={previewRoot as RefObject<HTMLDivElement | null>}
          />
          <MarkdownAnnotations taskId={taskId} tab={tab} open={panelOpen} onClose={() => {}} />
        </>
      )
    );
  };
  const selectInSource = (content: string, selected: string) => {
    const start = content.indexOf(selected);
    flushSync(() =>
      seam.emitSelection({
        start,
        end: start + selected.length,
        content,
        rect: new DOMRect(120, 120, 0, 16),
      })
    );
  };
  const annotationKeyPrefix = `emdash.markdown-annotations:${taskId}:`;
  const resultState: {
    notify?: (event: { batchId: string }) => void;
    batchId?: string;
    results: unknown[];
  } = { results: [] };
  seam.subscribe.mockImplementation(async (_taskId, options) => {
    resultState.notify = options.onEvent;
    return () => {
      resultState.notify = undefined;
    };
  });
  seam.read.mockImplementation(async ({ batchId }) => ({ batchId, results: resultState.results }));
  seam.register.mockImplementation(async ({ batchId }) => {
    resultState.batchId = batchId;
  });
  seam.readFile
    .mockResolvedValueOnce({ success: true, data: { content: contentA } })
    .mockResolvedValueOnce({ success: true, data: { content: contentB } });
  seam.replace.mockReturnValue(true);

  try {
    render('/workspace/a.md', contentA, false);
    selectInSource(contentA, 'Alpha');
    await page.getByRole('button', { name: '为所选文字添加标注' }).click();
    await page.getByLabelText('意见或修改建议').fill('Change first');
    await page.getByLabelText('意见或修改建议').click();
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() =>
      expect(
        Object.keys(localStorage).filter((key) => key.startsWith(annotationKeyPrefix))
      ).toHaveLength(1)
    );

    render('/workspace/b.md', contentB, false);
    selectInSource(contentB, 'Beta');
    await page.getByRole('button', { name: '为所选文字添加标注' }).click();
    await page.getByLabelText('意见或修改建议').fill('Review second');
    await page.getByLabelText('意见或修改建议').click();
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() =>
      expect(
        Object.keys(localStorage).filter((key) => key.startsWith(annotationKeyPrefix))
      ).toHaveLength(2)
    );

    render('/workspace/b.md', contentB, true);
    await page.getByRole('checkbox', { name: /a\.md/ }).click();
    await page.getByRole('checkbox', { name: /b\.md/ }).click();
    await expect.element(page.getByRole('button', { name: '提交选中标注' })).toBeDisabled();
    await page.getByLabelText('目标 Agent 对话').selectOptions('other');
    await page.getByRole('button', { name: '提交选中标注' }).click();
    await vi.waitFor(() => expect(seam.send).toHaveBeenCalledOnce());
    expect(seam.send.mock.calls[0]?.[1]).toEqual(seam.other);
    const prompt = seam.send.mock.calls[0]![2] as string;
    expect(prompt).toContain('/workspace/a.md');
    expect(prompt).toContain('/workspace/b.md');
    const [a, b] = seam.register.mock.calls[0]![0].annotationIds;
    resultState.results = [
      { id: a, summary: 'Use Approved', replacement: 'Approved' },
      { id: b, summary: 'No change', replacement: null },
    ];
    await vi.waitFor(() => expect(resultState.notify).toBeDefined());
    resultState.notify?.({ batchId: resultState.batchId! });
    await page.getByRole('button', { name: '接受回答' }).click();
  } finally {
    root.unmount();
    host.remove();
    Object.keys(localStorage)
      .filter((key) => key.startsWith(annotationKeyPrefix))
      .forEach((key) => localStorage.removeItem(key));
  }
});
