import { Image } from '@tiptap/extension-image';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { createContext, useContext, useEffect, useState } from 'react';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import { readImageFile } from '@core/features/files/api/browser/file-content';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';

export const MarkdownRichFileContext = createContext('');

export const MarkdownRichImage = Image.extend({
  addNodeView() {
    return ReactNodeViewRenderer(MarkdownRichImageView);
  },
}).configure({ allowBase64: false, inline: false });

function MarkdownRichImageView({ node, selected }: NodeViewProps) {
  const workspace = useWorkspace();
  const containingFilePath = useContext(MarkdownRichFileContext);
  const src = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const title = typeof node.attrs.title === 'string' ? node.attrs.title : undefined;
  const [resolved, setResolved] = useState<string | null>(() =>
    /^(?:https?:|data:)/.test(src) ? src : null
  );

  useEffect(() => {
    if (/^(?:https?:|data:)/.test(src)) {
      setResolved(src);
      return;
    }
    const imagePath = resolveWorkspaceResourcePath({
      workspacePath: workspace.path,
      containingFilePath,
      resourcePath: src,
    });
    if (!imagePath) {
      setResolved(null);
      return;
    }
    let cancelled = false;
    void readImageFile(hostFileRefFromNativePath(imagePath, workspace.sshConnectionId)).then(
      (result) => {
        if (cancelled) return;
        setResolved(result.success && !result.data.truncated ? result.data.dataUrl : null);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [containingFilePath, src, workspace.path, workspace.sshConnectionId]);

  return (
    <NodeViewWrapper
      as="figure"
      className={`my-4 rounded-md ${selected ? 'outline-2 outline-offset-2 outline-border-primary' : ''}`}
      data-drag-handle
    >
      {resolved ? (
        <img src={resolved} alt={alt} title={title} className="mx-auto max-w-full rounded-md" />
      ) : (
        <div className="rounded-md border border-dashed border-border px-4 py-6 text-center text-xs text-foreground-muted">
          {alt || src || '无法显示图片'}
        </div>
      )}
      {title ? (
        <figcaption className="mt-1 text-center text-xs text-foreground-muted">{title}</figcaption>
      ) : null}
    </NodeViewWrapper>
  );
}
