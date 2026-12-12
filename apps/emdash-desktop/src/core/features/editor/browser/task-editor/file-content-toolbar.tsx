import { Button, ToggleGroup } from '@emdash/ui/react/primitives';
import { Eye, ImagePlus, MessageSquarePlus, Palette } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useRef, type ChangeEvent } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import {
  MARKDOWN_PREVIEW_THEMES,
  setMarkdownPreviewTheme,
  useMarkdownPreviewTheme,
} from '@core/features/editor/browser/renderers/markdown-preview-theme';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { relativeToWorkspace } from '@core/features/workspaces/api/browser/workspace-path';

interface FileContentToolbarProps {
  tab: FileTabResource;
  canToggle: boolean;
  importingImages: boolean;
  onImportImages: (files: readonly File[]) => void;
  annotationCount?: number;
  annotationsOpen?: boolean;
  onToggleAnnotations?: () => void;
  reviewCount?: number;
  onOpenReview?: () => void;
}

/** Top bar shown on every file tab: file path on the left, source/rendered tabs on the right. */
export const FileContentToolbar = observer(function FileContentToolbar({
  tab,
  canToggle,
  importingImages,
  onImportImages,
  annotationCount,
  annotationsOpen,
  onToggleAnnotations,
  reviewCount,
  onOpenReview,
}: FileContentToolbarProps) {
  const workspace = useWorkspace();
  const markdownTheme = useMarkdownPreviewTheme();
  const inputRef = useRef<HTMLInputElement>(null);
  const displayPath = tab.inWorkspace
    ? relativeToWorkspace(workspace.path, tab.path)
    : tab.displayPath;
  const handleImport = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    onImportImages(files);
  };

  return (
    <div className="flex min-h-[41px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-(--em-surface) px-2 py-1">
      <span
        className="min-w-0 flex-1 truncate text-xs text-foreground-passive"
        title={tab.displayPath}
      >
        {displayPath}
      </span>
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {tab.fileKind === 'markdown' && tab.viewMode !== 'source' ? (
          <label className="flex items-center gap-1 text-xs text-foreground-muted">
            <Palette className="size-3.5" aria-hidden="true" />
            <span className="sr-only">Markdown 主题</span>
            <select
              aria-label="Markdown 主题"
              className="rounded border border-border bg-background px-1.5 py-1 text-xs text-foreground"
              value={markdownTheme}
              onChange={(event) =>
                setMarkdownPreviewTheme(
                  event.target.value as (typeof MARKDOWN_PREVIEW_THEMES)[number]['id']
                )
              }
            >
              {MARKDOWN_PREVIEW_THEMES.map((theme) => (
                <option key={theme.id} value={theme.id}>
                  {theme.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {reviewCount !== undefined && reviewCount > 0 && onOpenReview ? (
          <Button size="sm" variant="ghost" title="审阅 Agent 建议" onClick={onOpenReview}>
            <Eye className="size-3.5" />
            审阅 {reviewCount}
          </Button>
        ) : null}
        {annotationCount !== undefined && onToggleAnnotations ? (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={annotationsOpen}
            title="Markdown 标注"
            onClick={onToggleAnnotations}
          >
            <MessageSquarePlus className="size-3.5" />
            标注{annotationCount > 0 ? ` ${annotationCount}` : ''}
          </Button>
        ) : null}
        {tab.fileKind === 'markdown' && tab.viewMode !== 'preview' && !tab.readOnly ? (
          <>
            <input
              ref={inputRef}
              type="file"
              accept="image/*"
              multiple
              className="sr-only"
              aria-label="选择要导入的图片"
              onChange={handleImport}
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={importingImages}
              onClick={() => inputRef.current?.click()}
              title="将图片复制到文档资源目录并插入相对链接"
            >
              <ImagePlus className="size-3.5" />
              {importingImages ? '导入中…' : '导入图片'}
            </Button>
          </>
        ) : null}
        {canToggle && (
          <ToggleGroup.Root
            multiple={false}
            value={[tab.viewMode]}
            onValueChange={([value]) => {
              if (value === 'source' || value === 'preview') tab.setViewMode(value);
              if (tab.fileKind === 'markdown' && value === 'rich') tab.setViewMode(value);
            }}
          >
            <ToggleGroup.Item size="sm" value="source" className="text-xs">
              源码
            </ToggleGroup.Item>
            {tab.fileKind === 'markdown' && (
              <ToggleGroup.Item size="sm" value="rich" className="text-xs">
                富文本
              </ToggleGroup.Item>
            )}
            <ToggleGroup.Item size="sm" value="preview" className="text-xs">
              预览
            </ToggleGroup.Item>
          </ToggleGroup.Root>
        )}
      </div>
    </div>
  );
});
