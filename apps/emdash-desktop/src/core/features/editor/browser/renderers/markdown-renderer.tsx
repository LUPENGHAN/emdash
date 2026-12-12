import {
  Markdown,
  type MarkdownAnnotationMark,
  type MarkdownHeading,
} from '@emdash/ui/react/components';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { readImageFile } from '@core/features/files/api/browser/file-content';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { locateMarkdownAnchor } from '../task-editor/markdown-annotation-anchor';
import { useAnnotations } from '../task-editor/markdown-annotation-store';
import { MarkdownOutlinePanel } from './markdown-outline-panel';
import { MarkdownPreviewSearch } from './markdown-preview-search';
import { useMarkdownPreviewTheme } from './markdown-preview-theme';

const pendingAnnotationStatuses = new Set(['draft', 'sending', 'sent', 'conflict']);

interface MarkdownEditorRendererProps {
  tab: FileTabResource;
}

interface MarkdownDocumentPreviewProps {
  content: string;
  containingFilePath: string;
  documentKey: string;
  sourceOffsets?: boolean;
  annotationMarks?: readonly MarkdownAnnotationMark[];
}

/**
 * Renders a markdown file as a formatted preview.
 * The source/preview toggle lives in the FileContent container above this component.
 */
export const MarkdownEditorRenderer = observer(function MarkdownEditorRenderer({
  tab,
}: MarkdownEditorRendererProps) {
  // Reading bufferVersion creates a MobX tracking dependency so this observer
  // component re-renders whenever the buffer content changes or is first populated.
  void tab.bufferVersion;
  const content = tab.bufferText();
  const { taskId } = useTaskViewContext();
  const annotations = useAnnotations(taskId);
  const annotationMarks = useMemo(
    () =>
      annotations.flatMap((entry) => {
        if (entry.path !== tab.path || !pendingAnnotationStatuses.has(entry.status)) return [];
        const start = locateMarkdownAnchor(content, entry.anchor, false);
        if (start === null) return [];
        return [
          {
            id: entry.id,
            start,
            end: start + entry.anchor.quote.length,
            status: entry.status,
          },
        ];
      }),
    [annotations, content, tab.path]
  );

  return (
    <MarkdownDocumentPreview
      content={content}
      containingFilePath={tab.path}
      documentKey={tab.path}
      sourceOffsets
      annotationMarks={annotationMarks}
    />
  );
});

/** Shared document preview for ordinary Markdown files and modified diff sides. */
export function MarkdownDocumentPreview({
  content,
  containingFilePath,
  documentKey,
  sourceOffsets,
  annotationMarks,
}: MarkdownDocumentPreviewProps) {
  const workspace = useWorkspace();
  const workspacePath = workspace.path;
  const { pane, paneId } = usePaneContext();

  const resolveImage = useCallback(
    async (src: string): Promise<string | null> => {
      const imagePath = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath,
        resourcePath: src,
      });
      if (!imagePath) return null;
      const result = await readImageFile(
        hostFileRefFromNativePath(imagePath, workspace.sshConnectionId)
      );
      return result.success && !result.data.truncated ? result.data.dataUrl : null;
    },
    [workspace.sshConnectionId, workspacePath, containingFilePath]
  );

  const openWorkspaceLink = useCallback(
    (href: string): boolean => {
      const target = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath,
        resourcePath: href,
      });
      if (!target) return false;
      pane.open('file', { path: target }, { preview: false });
      return true;
    },
    [workspacePath, containingFilePath, pane]
  );

  const openLink = useMarkdownLinkOpener(openWorkspaceLink);
  const headingPrefix = useMemo(
    () => headingIdPrefix(`${paneId}\0${documentKey}`),
    [paneId, documentKey]
  );
  const [allHeadings, setAllHeadings] = useState<MarkdownHeading[]>([]);
  const markdownTheme = useMarkdownPreviewTheme();
  const headings = useMemo(
    () => allHeadings.filter((heading) => heading.depth <= 3),
    [allHeadings]
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || headings.length === 0) return;
    const elements = headings.flatMap((heading) => {
      const element = root.querySelector(`#${CSS.escape(heading.id)}`);
      return element instanceof HTMLElement ? [element] : [];
    });
    if (elements.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((left, right) => left.boundingClientRect.top - right.boundingClientRect.top);
        const id = visible[0]?.target.id;
        if (id) setActiveId(id);
      },
      { root, rootMargin: '0px 0px -65% 0px', threshold: [0, 1] }
    );
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [headings]);

  const scrollToHeading = useCallback((id: string): boolean => {
    const target = scrollRef.current?.querySelector(`#${CSS.escape(id)}`);
    if (!(target instanceof HTMLElement)) return false;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
    return true;
  }, []);

  const handleLink = useCallback(
    (href: string): boolean | void => {
      if (!href.startsWith('#')) return openLink(href);
      const fragment = safeDecode(href.slice(1));
      if (!scrollToHeading(`${headingPrefix}${fragment}`)) {
        scrollToHeading(`${headingPrefix}${fragment.toLowerCase()}`);
      }
      return true;
    },
    [openLink, scrollToHeading, headingPrefix]
  );

  return (
    // Sized by the pane, not the window: a narrow split floats the outline over the file.
    <div className="@container relative flex h-full min-h-0 bg-(--em-surface)">
      <div className="relative flex h-full min-w-0 flex-1 flex-col">
        <MarkdownPreviewSearch key={documentKey} scrollRef={scrollRef} />
        {/* File content: the interface translation leaves it (and its headings) alone. */}
        <div
          ref={scrollRef}
          translate="no"
          role="region"
          aria-label="Markdown 预览"
          tabIndex={0}
          className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <Markdown
            content={content}
            variant="full"
            className={`markdown-document markdown-document--${markdownTheme} mx-auto w-full px-8 py-8`}
            resolveImage={resolveImage}
            onOpenLink={handleLink}
            headingIdPrefix={headingPrefix}
            onHeadings={setAllHeadings}
            sourceOffsets={sourceOffsets}
            annotationMarks={annotationMarks}
          />
        </div>
      </div>
      <MarkdownOutlinePanel headings={headings} activeId={activeId} onSelect={scrollToHeading} />
    </div>
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function headingIdPrefix(key: string): string {
  let hash = 0;
  for (const char of key) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return `md-${hash.toString(36)}-`;
}
