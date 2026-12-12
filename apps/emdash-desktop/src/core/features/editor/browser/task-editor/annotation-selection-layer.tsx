import { MessageSquarePlus } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { AnnotationPopover, type PendingSelection } from './annotation-popover';
import { useEditorContext } from './editor-provider';
import { readMarkdownPreviewRange } from './markdown-annotation-anchor';

const TRIGGER_WIDTH = 78;
const TRIGGER_HEIGHT = 28;
const GAP = 8;

function triggerPosition(rect: DOMRect): { left: number; top: number } {
  let left = rect.right + GAP;
  let top = rect.bottom + GAP;
  if (left + TRIGGER_WIDTH > window.innerWidth - GAP) {
    left = Math.max(GAP, rect.left - TRIGGER_WIDTH - GAP);
  }
  if (top + TRIGGER_HEIGHT > window.innerHeight - GAP) {
    top = Math.max(GAP, rect.top - TRIGGER_HEIGHT - GAP);
  }
  return { left, top };
}

function lastSelectionRect(range: Range): DOMRect | null {
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 || rect.height > 0
  );
  const rect = rects.at(-1) ?? range.getBoundingClientRect();
  return rect.width === 0 && rect.height === 0 ? null : rect;
}

export const AnnotationSelectionLayer = observer(function AnnotationSelectionLayer({
  taskId,
  tab,
  sshConnectionId,
  previewRoot,
}: {
  taskId: string;
  tab: FileTabResource;
  sshConnectionId?: string | null;
  previewRoot: RefObject<HTMLDivElement | null>;
}) {
  const { onSelectionChange } = useEditorContext();
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [editing, setEditing] = useState<PendingSelection | null>(null);

  useEffect(() => {
    setPending(null);
    setEditing(null);
  }, [tab.path, tab.viewMode]);

  useEffect(() => {
    if (tab.viewMode !== 'source' && tab.viewMode !== 'rich') return;
    return onSelectionChange((snapshot) => {
      if (!snapshot || snapshot.end <= snapshot.start) {
        setPending(null);
        return;
      }
      const quote = snapshot.content.slice(snapshot.start, snapshot.end);
      if (!quote.trim()) {
        setPending(null);
        return;
      }
      setPending({
        start: snapshot.start,
        end: snapshot.end,
        content: snapshot.content,
        quote,
        rect: snapshot.rect,
      });
    });
  }, [onSelectionChange, tab.viewMode]);

  useEffect(() => {
    if (tab.viewMode !== 'preview' && tab.viewMode !== 'rich') return;
    let timer: number | undefined;
    const read = () => {
      const root = previewRoot.current;
      const selection = window.getSelection();
      if (root?.querySelector('[data-markdown-rich-editor="true"]')) return;
      if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) {
        setPending(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) {
        setPending(null);
        return;
      }
      const rect = lastSelectionRect(range);
      if (!rect) {
        setPending(null);
        return;
      }
      const mapped = readMarkdownPreviewRange(root, range);
      if (!mapped) {
        setPending(null);
        return;
      }
      if (!mapped.ok) {
        setPending({
          start: 0,
          end: 0,
          content: tab.bufferText(),
          quote: '',
          rect,
          blocked: mapped.reason,
        });
        return;
      }
      const content = tab.bufferText();
      const quote = content.slice(mapped.start, mapped.end);
      if (!quote.trim()) {
        setPending(null);
        return;
      }
      setPending({
        start: mapped.start,
        end: mapped.end,
        content,
        quote,
        rect,
      });
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 120);
    };
    const hide = () => setPending(null);
    document.addEventListener('selectionchange', schedule);
    const scrollNode = previewRoot.current;
    scrollNode?.addEventListener('scroll', hide, { passive: true });
    window.addEventListener('resize', hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', schedule);
      scrollNode?.removeEventListener('scroll', hide);
      window.removeEventListener('resize', hide);
    };
  }, [previewRoot, tab, tab.viewMode]);

  const close = () => {
    setEditing(null);
    setPending(null);
  };

  return (
    <>
      {pending && !editing ? (
        <SelectionTrigger rect={pending.rect} onClick={() => setEditing(pending)} />
      ) : null}
      {editing ? (
        <AnnotationPopover
          taskId={taskId}
          tab={tab}
          sshConnectionId={sshConnectionId}
          selection={editing}
          onClose={close}
        />
      ) : null}
    </>
  );
});

function SelectionTrigger({ rect, onClick }: { rect: DOMRect; onClick: () => void }) {
  const [position, setPosition] = useState(() => triggerPosition(rect));
  useEffect(() => {
    setPosition(triggerPosition(rect));
  }, [rect]);
  return createPortal(
    <button
      type="button"
      aria-label="为所选文字添加标注"
      className="surface-elevated fixed z-50 flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs shadow-sm"
      style={{ left: position.left, top: position.top }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      <MessageSquarePlus className="size-3.5" />
      标注
    </button>,
    document.body
  );
}
