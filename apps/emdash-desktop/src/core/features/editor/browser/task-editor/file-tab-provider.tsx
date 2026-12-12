import type { HostFileRef } from '@emdash/core/primitives/path/api';
import { EmptyState } from '@emdash/ui/react/components';
import { toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import type { FilePayload } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import type { MarkdownAnnotationResult } from '@core/features/editor/api/markdown-annotation-results';
import { getMachinesStore } from '@core/features/machines/contributions/app-stores';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { resolveWorkspacePath } from '@core/features/workspaces/api/browser/workspace-path';
import { openModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import {
  hostFileRefFromNativePath,
  hostPathFromNative,
  relativePathWithin,
} from '@core/primitives/desktop-runtime/api';
import type {
  TabEntry,
  TabHandle,
  TabProvider,
  TabViewContext,
  TabContentProps,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { registerLanguageContext } from '../lsp/language-services';
import { AnnotationInspectPopover } from './annotation-inspect-popover';
import { AnnotationSelectionLayer } from './annotation-selection-layer';
import { EditorProvider, useEditorContext, type EditorInsertPosition } from './editor-provider';
import { FileContentPreview } from './file-content-preview';
import { FileContentRenderer } from './file-content-renderer';
import { FileContentToolbar } from './file-content-toolbar';
import { FILE_CONTENT_TYPES } from './file-content-types';
import { FileStatusPlaceholder } from './file-status-placeholder';
import { FileTabBarItem, FileTabBarItemDragPreview } from './file-tab-item';
import { useAnnotations } from './markdown-annotation-store';
import { MarkdownAnnotations } from './markdown-annotations';
import { importMarkdownImages } from './markdown-image-import';
import {
  buildReviewSessionHunks,
  pendingReviewCount,
  saveReviewSession,
  useReviewSessions,
} from './markdown-review-session';
import { MarkdownReviewView } from './markdown-review-view';
import { insertIntoMarkdownRichEditor } from './markdown-rich-editor/markdown-rich-events';
import { MarkdownSourceOutline } from './markdown-source-outline';
import { RecoveredStaleBanner } from './recovered-stale-banner';
import { SourceAnnotationMarks } from './source-annotation-marks';
import { useMarkdownAnnotationResults } from './use-markdown-annotation-results';

export interface FileOpenArgs {
  path: string;
  external?: FilePayload['external'];
  snapshot?: FilePayload['snapshot'];
}

/**
 * Mounts EditorProvider unconditionally so the Monaco instance persists across
 * tab switches. The Monaco host is overlaid and visibility-toggled rather than
 * unmounted, so cursor position and scroll survive kind transitions.
 */
const FileTabContent = observer(function FileTabContent({ host, ctx }: TabContentProps) {
  return (
    <EditorProvider>
      <FileContent host={host} ctx={ctx} />
    </EditorProvider>
  );
});

/** Renders the Monaco source and/or preview for the currently active file tab. */
const FileContent = observer(function FileContent({ host, ctx }: TabContentProps) {
  const taskCtx = ctx as TaskTabContext;
  const workspace = useWorkspace();
  const { insertText, getPositionAtClientPoint, layoutEditor } = useEditorContext();
  const [importingImages, setImportingImages] = useState(false);
  const [imageDragActive, setImageDragActive] = useState(false);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [previewInspect, setPreviewInspect] = useState<{ id: string; rect: DOMRect } | null>(null);
  const annotations = useAnnotations(taskCtx.taskId);
  const sessions = useReviewSessions(taskCtx.taskId);
  const { results } = useMarkdownAnnotationResults(
    taskCtx.taskId,
    annotations.flatMap((entry) => entry.batchId ?? [])
  );
  const fileDragDepth = useRef(0);
  const previewRoot = useRef<HTMLDivElement>(null);
  const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(
    taskCtx.projectId
  );
  const activeTab = host.resolvedTabs.find((t) => t.isActive);
  const activeFile = activeTab?.kind === 'file' ? (activeTab.resource as FileTabResource) : null;

  // Content state comes from the tab's OpenFileStore entry: anything that is
  // not ready (bounded loading, seam errors, orphaned) renders a placeholder
  // instead of the source/preview surfaces.
  const status = activeFile?.contentStatus;
  const blocked = status !== undefined && status.kind !== 'ready';

  const def = activeFile ? FILE_CONTENT_TYPES[activeFile.fileKind] : null;
  const showSource =
    !blocked && def ? def.editable && (activeFile!.viewMode === 'source' || !def.Preview) : false;
  const showPreview =
    !blocked && def
      ? !!def.Preview &&
        (activeFile!.viewMode === 'preview' || activeFile!.viewMode === 'rich' || !def.editable)
      : false;
  const canToggle = def ? def.editable && !!def.Preview : false;
  const handlesImageDrop = activeFile?.fileKind === 'markdown';
  const canImportImages =
    handlesImageDrop &&
    activeFile?.viewMode !== 'preview' &&
    !activeFile?.readOnly &&
    !blocked &&
    !liveActionDisabledReason;
  const annotationsAvailable =
    activeFile?.fileKind === 'markdown' &&
    activeFile.inWorkspace &&
    !blocked &&
    !liveActionDisabledReason;
  const reviewCount = activeFile ? pendingReviewCount(sessions, activeFile.path) : 0;
  const inspectedAnnotation = previewInspect
    ? annotations.find((entry) => entry.id === previewInspect.id)
    : undefined;

  useEffect(() => {
    if (!showSource) return;
    // Monaco can be mounted while this layer is hidden. Lay it out on the next
    // frame, after the visibility change has reached the browser.
    const frame = window.requestAnimationFrame(layoutEditor);
    return () => window.cancelAnimationFrame(frame);
  }, [layoutEditor, showSource]);

  useEffect(() => {
    for (const session of sessions) {
      if (session.status !== 'reviewing') continue;
      if (session.hunksBuilt) continue;
      const batchAnnotations = annotations.filter((entry) => entry.batchId === session.batchId);
      if (batchAnnotations.length === 0) continue;
      const batchResults = new Map<string, MarkdownAnnotationResult>();
      for (const entry of batchAnnotations) {
        const result = results[`${session.batchId}:${entry.id}`];
        if (result) batchResults.set(entry.id, result);
      }
      if (batchResults.size !== batchAnnotations.length) continue;
      saveReviewSession(buildReviewSessionHunks(session, batchAnnotations, batchResults));
    }
  }, [annotations, results, sessions]);

  const importImages = useCallback(
    async (
      files: readonly File[],
      position?: EditorInsertPosition | null,
      clientPoint?: { x: number; y: number }
    ) => {
      if (!activeFile || activeFile.fileKind !== 'markdown') return;
      if (!canImportImages) {
        toast.error('无法导入图片', {
          description: liveActionDisabledReason ?? '当前 Markdown 文件不可写。',
        });
        return;
      }
      setImportingImages(true);
      try {
        const imported = await importMarkdownImages({
          documentPath: activeFile.path,
          sshConnectionId: workspace.sshConnectionId,
          files,
        });
        const markdown = imported.map((image) => image.markdown).join('\n');
        if (activeFile.viewMode === 'rich') {
          insertIntoMarkdownRichEditor({
            path: activeFile.path,
            markdown,
            clientX: clientPoint?.x,
            clientY: clientPoint?.y,
          });
          toast.success(imported.length > 1 ? `已导入 ${imported.length} 张图片` : '图片已导入');
          return;
        }
        if (!insertText(markdown, position)) throw new Error('编辑器尚未准备好，请稍后重试。');
        activeFile.setViewMode('source');
        toast.success(imported.length > 1 ? `已导入 ${imported.length} 张图片` : '图片已导入');
      } catch (error) {
        toast.error('图片导入失败', {
          description: error instanceof Error ? error.message : '请稍后重试。',
        });
      } finally {
        setImportingImages(false);
      }
    },
    [activeFile, canImportImages, insertText, liveActionDisabledReason, workspace.sshConnectionId]
  );

  const isFileDrag = (event: DragEvent<HTMLDivElement>) =>
    Array.from(event.dataTransfer.types).includes('Files');

  const handleFileDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!handlesImageDrop || !isFileDrag(event)) return;
    event.preventDefault();
    fileDragDepth.current += 1;
    setImageDragActive(true);
  };

  const handleFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!handlesImageDrop || !isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canImportImages ? 'copy' : 'none';
  };

  const handleFileDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!handlesImageDrop || !isFileDrag(event)) return;
    fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
    if (fileDragDepth.current === 0) setImageDragActive(false);
  };

  const handleFileDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!handlesImageDrop || !isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const position = getPositionAtClientPoint(event.clientX, event.clientY);
    fileDragDepth.current = 0;
    setImageDragActive(false);
    void importImages(Array.from(event.dataTransfer.files), position, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      onDragEnterCapture={handleFileDragEnter}
      onDragOverCapture={handleFileDragOver}
      onDragLeaveCapture={handleFileDragLeave}
      onDropCapture={handleFileDrop}
    >
      {activeFile && (
        <FileContentToolbar
          tab={activeFile}
          canToggle={canToggle}
          importingImages={importingImages}
          onImportImages={(files) => void importImages(files)}
          annotationCount={annotationsAvailable ? annotations.length : undefined}
          annotationsOpen={annotationsOpen}
          onToggleAnnotations={() => setAnnotationsOpen((value) => !value)}
          reviewCount={annotationsAvailable ? reviewCount : undefined}
          onOpenReview={() => setReviewOpen(true)}
        />
      )}
      {annotationsAvailable && activeFile && (
        <AnnotationSelectionLayer
          taskId={taskCtx.taskId}
          tab={activeFile}
          sshConnectionId={workspace.sshConnectionId}
          previewRoot={previewRoot}
        />
      )}
      {annotationsAvailable && activeFile && (
        <SourceAnnotationMarks
          taskId={taskCtx.taskId}
          tab={activeFile}
          onOpenPanel={() => setAnnotationsOpen(true)}
        />
      )}
      {annotationsAvailable && activeFile && (
        <MarkdownAnnotations
          taskId={taskCtx.taskId}
          tab={activeFile}
          sshConnectionId={workspace.sshConnectionId}
          open={annotationsOpen}
          onClose={() => setAnnotationsOpen(false)}
          onOpenReview={() => setReviewOpen(true)}
        />
      )}
      {annotationsAvailable && activeFile && (
        <MarkdownReviewView
          taskId={taskCtx.taskId}
          tab={activeFile}
          annotations={annotations}
          sessions={sessions}
          open={reviewOpen}
          onClose={() => setReviewOpen(false)}
        />
      )}
      {activeFile && <RecoveredStaleBanner tab={activeFile} />}
      {activeFile && liveActionDisabledReason && !blocked && (
        <div
          className="border-b bg-background-secondary px-2 py-1 text-xs text-foreground-muted"
          tabIndex={0}
          role="note"
        >
          {liveActionDisabledReason}
        </div>
      )}
      <div className="relative flex-1 overflow-hidden">
        <div
          className="@container absolute inset-0 flex"
          style={{ visibility: showSource ? 'visible' : 'hidden' }}
        >
          <div className="min-w-0 flex-1">
            <FileContentRenderer />
          </div>
          {showSource && activeFile?.fileKind === 'markdown' && (
            <MarkdownSourceOutline key={activeFile.path} tab={activeFile} />
          )}
        </div>
        {activeFile && blocked && liveActionDisabledReason ? (
          <div className="absolute inset-0">
            <EmptyState label="File unavailable" description={liveActionDisabledReason} />
          </div>
        ) : activeFile && blocked ? (
          <div className="absolute inset-0">
            <FileStatusPlaceholder resource={activeFile} />
          </div>
        ) : null}
        {activeFile && showPreview && (
          <div
            className="absolute inset-0"
            ref={previewRoot}
            onClickCapture={(event) => {
              const target = event.target as HTMLElement;
              const mark = target.closest<HTMLElement>('[data-annotation-id]');
              const id = mark?.dataset.annotationId;
              if (!id) return;
              event.preventDefault();
              event.stopPropagation();
              setPreviewInspect({ id, rect: mark.getBoundingClientRect() });
            }}
          >
            <FileContentPreview tab={activeFile} />
          </div>
        )}
        {previewInspect && inspectedAnnotation && (
          <AnnotationInspectPopover
            taskId={taskCtx.taskId}
            annotation={inspectedAnnotation}
            rect={previewInspect.rect}
            onClose={() => setPreviewInspect(null)}
            onOpenPanel={() => setAnnotationsOpen(true)}
          />
        )}
        {imageDragActive ? (
          <div className="border-accent pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-lg border-2 border-dashed bg-(--em-surface)/90 text-sm font-medium text-foreground shadow-lg">
            {canImportImages ? '松开即可导入图片' : '当前 Markdown 文件不可写'}
          </div>
        ) : null}
      </div>
    </div>
  );
});

const languageContexts = new WeakMap<FileTabResource, () => void>();

export const fileTabProvider: TabProvider<'file', FilePayload, FileTabResource, FileOpenArgs> =
  createTabProvider({
    kind: 'file',
    mount: 'single',
    resourceKey: (s: FilePayload) => {
      if (s.snapshot) return `${s.path}\0${JSON.stringify(s.snapshot.ref)}`;
      if (s.external) return `${s.path}\0${JSON.stringify(s.external.fileRef.host)}`;
      return s.path;
    },

    onBeforeOpen: (args: FileOpenArgs, ctx: TabViewContext): FilePayload | null => {
      const taskCtx = ctx as TaskTabContext;
      return {
        path: resolveWorkspacePath(taskCtx.workspacePath, args.path),
        ...(args.external ? { external: args.external } : {}),
        ...(args.snapshot ? { snapshot: args.snapshot } : {}),
      };
    },

    initialize(
      entry: TabEntry<FilePayload>,
      handle: TabHandle,
      ctx: TabViewContext
    ): FileTabResource {
      const taskCtx = ctx as TaskTabContext;
      // Identity resolution happens here at the edge (spec §10): the tab path
      // is absolute after onBeforeOpen (workspace-resolved when it was
      // relative), and the task's workspace binding carries the host (local
      // vs. ssh connection) — including for paths outside the workspace root.
      const path = entry.state.path;
      const connectionId = taskCtx.getRemoteConnectionId?.();
      let ref: HostFileRef | null = null;
      try {
        ref =
          entry.state.snapshot?.fileRef ??
          entry.state.external?.fileRef ??
          hostFileRefFromNativePath(path, connectionId);
      } catch {
        ref = null;
      }
      const inWorkspace = isWithinWorkspace(taskCtx.workspacePath, path);
      const releaseLanguage =
        !entry.state.snapshot && ref && taskCtx.workspacePath
          ? registerLanguageContext(
              ref,
              hostFileRefFromNativePath(taskCtx.workspacePath, connectionId),
              { projectId: taskCtx.projectId, taskId: taskCtx.taskId }
            )
          : undefined;
      const resource = new FileTabResource(entry.state, {
        ref,
        handle,
        inWorkspace: entry.state.snapshot || entry.state.external ? false : inWorkspace,
        displayPath:
          entry.state.snapshot?.label ??
          entry.state.external?.label ??
          displayPathFor(path, inWorkspace, connectionId),
        snapshot: entry.state.snapshot,
      });
      if (releaseLanguage) languageContexts.set(resource, releaseLanguage);
      return resource;
    },

    dispose(_entry: TabEntry<FilePayload>, resource: FileTabResource): void {
      languageContexts.get(resource)?.();
      languageContexts.delete(resource);
      resource.dispose();
    },

    async onBeforeClose(
      entry: TabEntry<FilePayload>,
      resource: FileTabResource,
      ctx: TabViewContext
    ): Promise<boolean> {
      const fileEntry = resource.entry;
      if (!fileEntry?.dirty) return true;
      const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(
        (ctx as TaskTabContext).projectId
      );
      if (liveActionDisabledReason) {
        toast.error('Unsaved file kept open', { description: liveActionDisabledReason });
        return false;
      }

      const fileName = entry.state.path.split('/').pop() ?? entry.state.path;
      const unsavedOutcome = await openModal('unsavedChangesModal', { fileName });
      if (!unsavedOutcome.success) return false;
      if (unsavedOutcome.data === 'discard') {
        openFileStore.reloadFromDisk(fileEntry);
        return true;
      }

      try {
        const saved = await openFileStore.save(fileEntry);
        if (saved.success) return true;
        if (saved.error.type !== 'conflict') return false;

        const conflictOutcome = await openModal('conflictDialog', {
          filePath: entry.state.path,
        });
        if (!conflictOutcome.success) return false;
        if (conflictOutcome.data) {
          openFileStore.reloadFromDisk(fileEntry);
          return true;
        }

        const overwritten = await openFileStore.save(fileEntry, { overwrite: true });
        return overwritten.success;
      } catch {
        return false;
      }
    },

    TabBarItem: FileTabBarItem,
    TabBarItemDragPreview: FileTabBarItemDragPreview,
    TabContent: FileTabContent,
  });

function isWithinWorkspace(workspacePath: string | undefined, path: string): boolean {
  if (!workspacePath) return false;
  try {
    relativePathWithin(hostPathFromNative(workspacePath), hostPathFromNative(path));
    return true;
  } catch {
    return false;
  }
}

/**
 * Files with no containing workspace root display an absolute path,
 * host-prefixed when the task runs on a remote host (spec §5).
 */
function displayPathFor(
  path: string,
  inWorkspace: boolean,
  connectionId: string | undefined
): string {
  if (inWorkspace || !connectionId) return path;
  const machine = getMachinesStore().connections.find((config) => config.id === connectionId);
  return `${machine?.name ?? connectionId}:${path}`;
}
