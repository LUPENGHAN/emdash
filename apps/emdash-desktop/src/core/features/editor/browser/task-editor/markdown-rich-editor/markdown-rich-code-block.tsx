import { MermaidBlock } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { CodeBlock } from '@tiptap/extension-code-block';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import { useCallback, useEffect, useRef, useState } from 'react';

export const MarkdownRichCodeBlock = CodeBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(MarkdownRichCodeBlockView, { contentDOMElementTag: 'span' });
  },
});

function MarkdownRichCodeBlockView(props: NodeViewProps) {
  const language = String(props.node.attrs.language ?? '').toLowerCase();

  if (language !== 'mermaid') {
    return <EditableCodeBlock {...props} language={language} />;
  }

  return <EditableMermaidBlock {...props} />;
}

function EditableCodeBlock({ language }: NodeViewProps & { language: string }) {
  return (
    <NodeViewWrapper as="pre" data-language={language || undefined}>
      <NodeViewContent<'code'>
        as="code"
        className={language ? `language-${language}` : undefined}
        spellCheck={false}
      />
    </NodeViewWrapper>
  );
}

function EditableMermaidBlock({ editor, getPos, node, selected }: NodeViewProps) {
  const [showSource, setShowSource] = useState(false);
  const showSourceRef = useRef(false);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);

  const setSourceVisible = useCallback((visible: boolean) => {
    showSourceRef.current = visible;
    setShowSource(visible);
  }, []);

  const revealSourceForEditorSelection = useCallback(() => {
    const position = getPos();
    if (typeof position !== 'number') return;

    const { from, to } = editor.state.selection;
    const contentStart = position + 1;
    const contentEnd = position + node.nodeSize - 1;
    if (from >= contentStart && to <= contentEnd && !showSourceRef.current) {
      setSourceVisible(true);
    }
  }, [editor, getPos, node.nodeSize, setSourceVisible]);

  useEffect(() => {
    editor.on('selectionUpdate', revealSourceForEditorSelection);
    editor.on('focus', revealSourceForEditorSelection);
    return () => {
      editor.off('selectionUpdate', revealSourceForEditorSelection);
      editor.off('focus', revealSourceForEditorSelection);
    };
  }, [editor, revealSourceForEditorSelection]);

  useEffect(() => {
    if (selected && !showSourceRef.current) setSourceVisible(true);
  }, [selected, setSourceVisible]);

  const editSource = () => {
    setSourceVisible(true);
    requestAnimationFrame(() => {
      const position = getPos();
      if (typeof position === 'number') {
        editor
          .chain()
          .setTextSelection(position + 1)
          .focus()
          .run();
      }
    });
  };

  const showDiagram = () => {
    setSourceVisible(false);
    requestAnimationFrame(() => toggleButtonRef.current?.focus());
  };

  return (
    <NodeViewWrapper
      as="figure"
      className={`my-4 overflow-hidden rounded-md border border-border bg-background-secondary ${
        selected ? 'outline-2 outline-offset-2 outline-border-primary' : ''
      }`}
      data-markdown-rich-mermaid="true"
    >
      <div
        className="flex min-h-9 items-center justify-between gap-3 border-b border-border px-3 py-1.5"
        contentEditable={false}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="text-xs font-medium text-foreground-muted">Mermaid</span>
        <Button
          ref={toggleButtonRef}
          type="button"
          variant="secondary"
          size="sm"
          onClick={(event) => {
            event.stopPropagation();
            if (showSource) showDiagram();
            else editSource();
          }}
        >
          {showSource ? '查看图' : '编辑图源码'}
        </Button>
      </div>

      <div className={showSource ? 'hidden' : 'p-3'} contentEditable={false}>
        <MermaidBlock source={node.textContent} compact />
      </div>

      <pre className={showSource ? 'm-0 rounded-none border-0' : 'hidden'}>
        <NodeViewContent<'code'> as="code" className="language-mermaid" spellCheck={false} />
      </pre>
    </NodeViewWrapper>
  );
}
