import { Button, Popover } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';
import { removeAnnotation, type MarkdownAnnotation } from './markdown-annotation-store';

const statusLabels: Record<MarkdownAnnotation['status'], string> = {
  draft: '待提交',
  sending: '投递中',
  sent: '已交给 Agent · 等待结果',
  applied: '已接受到草稿',
  accepted: '已接受回答',
  rejected: '已拒绝',
  conflict: '选区冲突',
};

export const AnnotationInspectPopover = observer(function AnnotationInspectPopover({
  taskId,
  annotation,
  rect,
  onClose,
  onOpenPanel,
}: {
  taskId: string;
  annotation: MarkdownAnnotation;
  rect: DOMRect;
  onClose(): void;
  onOpenPanel?: () => void;
}) {
  const anchor = useMemo(() => ({ getBoundingClientRect: () => rect }), [rect]);
  return (
    <Popover.Root open modal={false} onOpenChange={(next) => !next && onClose()}>
      <Popover.Content
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={8}
        className="w-80 p-3 text-sm"
      >
        <blockquote className="max-h-20 overflow-auto text-xs whitespace-pre-wrap text-foreground-muted">
          {annotation.anchor.quote}
        </blockquote>
        <p className="mt-2 whitespace-pre-wrap">{annotation.question}</p>
        <p className="mt-1 text-xs text-foreground-passive">{statusLabels[annotation.status]}</p>
        <div className="mt-2 flex justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              removeAnnotation(taskId, annotation.id);
              onClose();
            }}
          >
            删除
          </Button>
          {onOpenPanel && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                onOpenPanel();
                onClose();
              }}
            >
              标注面板
            </Button>
          )}
          <Button type="button" size="xs" onClick={onClose}>
            关闭
          </Button>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
});
