import { markdownSourceHeadings } from '@emdash/ui/react/components';
import { observer } from 'mobx-react-lite';
import { useDeferredValue, useMemo, useState } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { MarkdownOutlinePanel } from '../renderers/markdown-outline-panel';

export const MarkdownSourceOutline = observer(function MarkdownSourceOutline({
  tab,
}: {
  tab: FileTabResource;
}) {
  void tab.bufferVersion;
  const source = tab.bufferText();
  const deferredSource = useDeferredValue(source);
  const headings = useMemo(
    () => markdownSourceHeadings(deferredSource).filter((h) => h.depth <= 3 && h.sourceLine),
    [deferredSource]
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  return (
    <MarkdownOutlinePanel
      headings={headings}
      activeId={activeId}
      onSelect={(id) => {
        // A click during a deferred edit must resolve against the latest buffer.
        const latest = tab.bufferText();
        const current = latest === deferredSource ? headings : markdownSourceHeadings(latest);
        const line = current.find((heading) => heading.id === id)?.sourceLine;
        if (!line) return;
        setActiveId(id);
        tab.requestSelection({ lineNumber: line, startColumn: 1, endColumn: 1 });
      }}
    />
  );
});
