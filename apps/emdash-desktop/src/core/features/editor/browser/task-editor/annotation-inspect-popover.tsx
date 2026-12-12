import { Button, Popover } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';
import {
  annotationDeliveryLabel,
  removeAnnotation,
  type MarkdownAnnotation,
} from './markdown-annotation-store';
import { useMarkdownAnnotationResults } from './use-markdown-annotation-results';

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
  const { results, resultErrors } = useMarkdownAnnotationResults(
    taskId,
    annotation.batchId ? [annotation.batchId] : []
  );
  const result = results[`${annotation.batchId}:${annotation.id}`];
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
        <p className="mt-1 text-xs text-foreground-passive">
          {annotationDeliveryLabel(annotation, Boolean(result))}
        </p>
        {result && <p className="mt-2 whitespace-pre-wrap">Agent：{result.summary}</p>}
        {annotation.batchId && !result && resultErrors[annotation.batchId] && (
          <p role="alert">结果回写失败：{resultErrors[annotation.batchId]}</p>
        )}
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
