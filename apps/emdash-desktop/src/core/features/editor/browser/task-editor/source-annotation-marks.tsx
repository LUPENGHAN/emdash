import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { AnnotationInspectPopover } from './annotation-inspect-popover';
import { useEditorContext } from './editor-provider';
import { locateMarkdownAnchor } from './markdown-annotation-anchor';
import { useAnnotations } from './markdown-annotation-store';

const pendingStatuses = new Set(['draft', 'sending', 'sent', 'conflict']);

/**
 * Paints pending annotations into Monaco: a low-saturation inline decoration
 * plus a clickable glyph in the line's gutter. Completed annotations are left
 * out; their history lives in the panel and review view.
 */
export const SourceAnnotationMarks = observer(function SourceAnnotationMarks({
  taskId,
  tab,
  onOpenPanel,
}: {
  taskId: string;
  tab: FileTabResource;
  onOpenPanel?: () => void;
}) {
  const { setAnnotationMarks, onAnnotationActivate } = useEditorContext();
  const annotations = useAnnotations(taskId);
  const [inspect, setInspect] = useState<{ id: string; rect: DOMRect } | null>(null);
  void tab.bufferVersion;

  useEffect(() => {
    const content = tab.bufferText();
    const marks = annotations.flatMap((entry) => {
      if (entry.path !== tab.path || !pendingStatuses.has(entry.status)) return [];
      const start = locateMarkdownAnchor(content, entry.anchor, false);
      if (start === null) return [];
      return [
        {
          id: entry.id,
          start,
          end: start + entry.anchor.quote.length,
          status: entry.status,
          label: entry.question,
        },
      ];
    });
    setAnnotationMarks(marks);
    return () => setAnnotationMarks([]);
  }, [annotations, setAnnotationMarks, tab, tab.bufferVersion]);

  useEffect(
    () => onAnnotationActivate((id, rect) => setInspect({ id, rect })),
    [onAnnotationActivate]
  );

  const annotation = inspect ? annotations.find((entry) => entry.id === inspect.id) : undefined;
  if (!annotation || !inspect) return null;
  return (
    <AnnotationInspectPopover
      taskId={taskId}
      annotation={annotation}
      rect={inspect.rect}
      onClose={() => setInspect(null)}
      onOpenPanel={onOpenPanel}
    />
  );
});
