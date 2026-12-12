import { Button } from '@emdash/ui/react/primitives';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import {
  Bold,
  Code,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Redo2,
  Strikethrough,
  Table2,
  Undo2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type FormEvent,
  type ReactNode,
} from 'react';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { MarkdownOutlinePanel } from '@core/features/editor/browser/renderers/markdown-outline-panel';
import { useMarkdownPreviewTheme } from '@core/features/editor/browser/renderers/markdown-preview-theme';
import { MarkdownEditorRenderer } from '@core/features/editor/browser/renderers/markdown-renderer';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { useEditorContext } from '../editor-provider';
import { locateMarkdownAnchor } from '../markdown-annotation-anchor';
import { useAnnotations } from '../markdown-annotation-store';
import {
  markdownSelectionToSource,
  setMarkdownRichAnnotationRanges,
  sourceQuotesToEditorRanges,
} from './markdown-rich-annotations';
import {
  checkMarkdownRichEligibility,
  splitMarkdownDocument,
  type MarkdownDocumentParts,
  type MarkdownRichDecision,
} from './markdown-rich-codec';
import { markdownRichInsertEvent, type MarkdownRichInsertDetail } from './markdown-rich-events';
import { createMarkdownRichExtensions } from './markdown-rich-extensions';
import { MarkdownRichFileContext } from './markdown-rich-image';
import {
  createMarkdownSourcePreserver,
  type MarkdownSourcePreserver,
} from './markdown-source-preserver';

const pendingAnnotationStatuses = new Set(['draft', 'sending', 'sent', 'conflict']);

export const MarkdownRichSurface = observer(function MarkdownRichSurface({
  tab,
}: {
  tab: FileTabResource;
}) {
  void tab.bufferVersion;
  const source = tab.bufferText();
  const decision = useMemo(
    () => checkMarkdownRichEligibility(source, tab.readOnly),
    [source, tab.readOnly]
  );

  if (decision.kind === 'source-fallback') {
    return <MarkdownSourceFallback tab={tab} />;
  }
  if (decision.kind === 'safe-preview') {
    return <MarkdownSafePreview tab={tab} decision={decision} />;
  }
  return (
    <MarkdownRichErrorBoundary tab={tab}>
      <MarkdownRichEditor key={tab.path} tab={tab} source={source} document={decision.document} />
    </MarkdownRichErrorBoundary>
  );
});

function MarkdownSourceFallback({ tab }: { tab: FileTabResource }) {
  useEffect(() => tab.setViewMode('source'), [tab]);
  return (
    <div className="flex h-full items-center justify-center text-sm text-foreground-muted">
      文件较大，已切换到源码编辑。
    </div>
  );
}

function MarkdownSafePreview({
  tab,
  decision,
}: {
  tab: FileTabResource;
  decision: Extract<MarkdownRichDecision, { kind: 'safe-preview' }>;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex items-center gap-3 border-b border-border bg-background-secondary px-3 py-2 text-xs text-foreground-muted"
        role="status"
      >
        <span className="min-w-0 flex-1">{safePreviewMessage(decision.reason)}</span>
        {!tab.readOnly ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => tab.setViewMode('source')}
          >
            在源码中编辑
          </Button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        <MarkdownEditorRenderer tab={tab} />
      </div>
    </div>
  );
}

function safePreviewMessage(
  reason: Extract<MarkdownRichDecision, { kind: 'safe-preview' }>['reason']
) {
  switch (reason) {
    case 'readonly':
      return '文件为只读，正在安全预览。';
    case 'html':
      return '文档包含 HTML、JSX 或 MDX，只能在源码中安全编辑。';
    case 'footnotes':
      return '文档包含脚注，只能在源码中安全编辑。';
    case 'reference-links':
      return '文档包含引用式链接，只能在源码中安全编辑。';
    case 'mixed-line-endings':
      return '文档混用了换行格式，只能在源码中安全编辑。';
    case 'source-map-failed':
      return '无法安全映射此文档的原始格式，只能预览或在源码中编辑。';
    case 'parse-failed':
      return '富文本解析失败，已改为安全预览。';
  }
}

function MarkdownRichEditor({
  tab,
  source,
  document,
}: {
  tab: FileTabResource;
  source: string;
  document: MarkdownDocumentParts;
}) {
  const { replaceOffsets, reportSelection, saveCurrentFile } = useEditorContext();
  const { taskId } = useTaskViewContext();
  const workspace = useWorkspace();
  const { pane } = usePaneContext();
  const annotations = useAnnotations(taskId);
  const theme = useMarkdownPreviewTheme();
  const sourceRef = useRef(source);
  const documentRef = useRef(document);
  const sourcePreserverRef = useRef<MarkdownSourcePreserver | null>(null);
  const selectionTimerRef = useRef<number | undefined>(undefined);
  const openWorkspaceLink = useCallback(
    (href: string): boolean => {
      const target = resolveWorkspaceResourcePath({
        workspacePath: workspace.path,
        containingFilePath: tab.path,
        resourcePath: href,
      });
      if (!target) return false;
      pane.open('file', { path: target }, { preview: false });
      return true;
    },
    [pane, tab.path, workspace.path]
  );
  const openLink = useMarkdownLinkOpener(openWorkspaceLink);
  const reportEditorSelection = useCallback(
    (editor: Editor) => {
      window.clearTimeout(selectionTimerRef.current);
      selectionTimerRef.current = window.setTimeout(() => {
        const { from, to } = editor.state.selection;
        const mapped = markdownSelectionToSource(editor, documentRef.current, from, to);
        if (!mapped || mapped.content !== sourceRef.current) {
          reportSelection(null);
          return;
        }
        const quote = mapped.content.slice(mapped.start, mapped.end);
        if (!quote.trim()) {
          reportSelection(null);
          return;
        }
        const coords = editor.view.coordsAtPos(to);
        reportSelection({
          start: mapped.start,
          end: mapped.end,
          content: mapped.content,
          rect: new DOMRect(coords.left, coords.bottom, 0, Math.max(1, coords.bottom - coords.top)),
        });
      }, 120);
    },
    [reportSelection]
  );

  const editor = useEditor(
    {
      content: document.body,
      contentType: 'markdown',
      editorProps: {
        attributes: {
          'aria-label': 'Markdown 富文本编辑器',
          'aria-multiline': 'true',
          'data-markdown-rich-editor': 'true',
          class: `markdown-document markdown-document--${theme} mx-auto min-h-full w-full whitespace-pre-wrap px-8 py-8 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-primary`,
          role: 'textbox',
          spellcheck: 'true',
        },
        handleClick(_view, _position, event) {
          const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href]');
          if (!anchor || (!event.metaKey && !event.ctrlKey)) return false;
          event.preventDefault();
          openLink(anchor.getAttribute('href') ?? '');
          return true;
        },
        handleKeyDown(_view, event) {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            saveCurrentFile();
            return true;
          }
          return false;
        },
      },
      extensions: createMarkdownRichExtensions(),
      onBlur: () => reportSelection(null),
      onSelectionUpdate: ({ editor: activeEditor }) => reportEditorSelection(activeEditor),
      onUpdate: ({ editor: activeEditor, transaction }) => {
        if (!transaction.docChanged) return;
        const expected = sourceRef.current;
        const nextCanonical = activeEditor.getMarkdown();
        const next = sourcePreserverRef.current?.apply(nextCanonical);
        if (next === null || next === undefined) {
          activeEditor.commands.setContent(documentRef.current.body, {
            contentType: 'markdown',
            emitUpdate: false,
          });
          return;
        }
        if (next === expected) return;
        if (replaceOffsets(next, 0, expected.length, expected, tab.path)) {
          sourceRef.current = next;
          documentRef.current = splitMarkdownDocument(next);
          return;
        }
        const latest = tab.bufferText();
        sourceRef.current = latest;
        const latestDecision = checkMarkdownRichEligibility(latest, tab.readOnly);
        if (latestDecision.kind === 'editable') {
          documentRef.current = latestDecision.document;
          activeEditor.commands.setContent(latestDecision.document.body, {
            contentType: 'markdown',
            emitUpdate: false,
          });
          sourcePreserverRef.current = createMarkdownSourcePreserver(
            latestDecision.document,
            activeEditor.getMarkdown()
          );
        }
      },
    },
    [tab.path]
  );

  useEffect(() => {
    if (source === sourceRef.current) {
      documentRef.current = document;
      sourcePreserverRef.current ??= createMarkdownSourcePreserver(document, editor.getMarkdown());
      return;
    }
    sourceRef.current = source;
    documentRef.current = document;
    editor.commands.setContent(document.body, { contentType: 'markdown', emitUpdate: false });
    sourcePreserverRef.current = createMarkdownSourcePreserver(document, editor.getMarkdown());
  }, [document, editor, source]);

  useEffect(() => {
    editor.view.dom.className = `ProseMirror markdown-document markdown-document--${theme} mx-auto min-h-full w-full whitespace-pre-wrap px-8 py-8 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-primary`;
  }, [editor, theme]);

  useEffect(() => {
    const marks = annotations.flatMap((annotation) => {
      if (annotation.path !== tab.path || !pendingAnnotationStatuses.has(annotation.status))
        return [];
      const sourceStart = locateMarkdownAnchor(source, annotation.anchor, false);
      if (sourceStart === null) return [];
      return [
        {
          id: annotation.id,
          quote: annotation.anchor.quote,
          sourceStart,
          status: annotation.status,
        },
      ];
    });
    setMarkdownRichAnnotationRanges(editor, sourceQuotesToEditorRanges(editor, source, marks));
  }, [annotations, editor, source, tab.path]);

  useEffect(() => {
    const insert = (event: Event) => {
      const detail = (event as CustomEvent<MarkdownRichInsertDetail>).detail;
      if (detail.path !== tab.path) return;
      if (detail.clientX !== undefined && detail.clientY !== undefined) {
        const position = editor.view.posAtCoords({ left: detail.clientX, top: detail.clientY });
        if (position) editor.commands.setTextSelection(position.pos);
      }
      editor.chain().focus().insertContent(detail.markdown, { contentType: 'markdown' }).run();
    };
    window.addEventListener(markdownRichInsertEvent, insert);
    return () => window.removeEventListener(markdownRichInsertEvent, insert);
  }, [editor, tab.path]);

  useEffect(
    () => () => {
      window.clearTimeout(selectionTimerRef.current);
      reportSelection(null);
    },
    [reportSelection]
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--em-surface)">
      <MarkdownFormattingToolbar editor={editor} />
      {document.frontMatter ? <FrontMatterBanner content={document.frontMatter} /> : null}
      <div className="@container relative flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
          <MarkdownRichFileContext.Provider value={tab.path}>
            <EditorContent editor={editor} />
          </MarkdownRichFileContext.Provider>
        </div>
        <RichTextOutline editor={editor} />
      </div>
    </div>
  );
}

function RichTextOutline({ editor }: { editor: Editor }) {
  const { doc, cursor } = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      doc: current.state.doc,
      cursor: current.state.selection.head,
    }),
    equalityFn: (a, b) => !!b && a.doc === b.doc && a.cursor === b.cursor,
  });
  const headings = useMemo(() => {
    const entries: { id: string; depth: number; text: string; position: number }[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name !== 'heading') return !node.isTextblock;
      const depth = Number(node.attrs.level);
      const text = node.textContent.trim();
      if (depth <= 3 && text) entries.push({ id: String(pos), depth, text, position: pos + 1 });
      return false;
    });
    return entries;
  }, [doc]);
  return (
    <MarkdownOutlinePanel
      headings={headings}
      activeId={headings.filter((heading) => heading.position <= cursor).at(-1)?.id ?? null}
      onSelect={(id) => {
        const heading = headings.find((entry) => entry.id === id);
        if (heading)
          editor.chain().focus().setTextSelection(heading.position).scrollIntoView().run();
      }}
    />
  );
}

function MarkdownFormattingToolbar({ editor }: { editor: Editor }) {
  const [linkOpen, setLinkOpen] = useState(false);
  const [link, setLink] = useState('');
  const state = useEditorState({
    editor,
    selector: ({ editor: activeEditor }) => ({
      block: activeEditor.isActive('heading', { level: 1 })
        ? 'h1'
        : activeEditor.isActive('heading', { level: 2 })
          ? 'h2'
          : activeEditor.isActive('heading', { level: 3 })
            ? 'h3'
            : 'paragraph',
      bold: activeEditor.isActive('bold'),
      bulletList: activeEditor.isActive('bulletList'),
      blockquote: activeEditor.isActive('blockquote'),
      code: activeEditor.isActive('code'),
      codeBlock: activeEditor.isActive('codeBlock'),
      italic: activeEditor.isActive('italic'),
      link: activeEditor.isActive('link'),
      orderedList: activeEditor.isActive('orderedList'),
      strike: activeEditor.isActive('strike'),
      taskList: activeEditor.isActive('taskList'),
    }),
  });

  const applyLink = (event: FormEvent) => {
    event.preventDefault();
    const href = link.trim();
    if (href) editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    else editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkOpen(false);
  };

  return (
    <div
      className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border bg-background px-2 py-1"
      role="toolbar"
      aria-label="Markdown 格式"
    >
      <select
        aria-label="段落格式"
        className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
        value={state.block}
        onChange={(event) => {
          const value = event.target.value;
          if (value === 'paragraph') editor.chain().focus().setParagraph().run();
          else
            editor
              .chain()
              .focus()
              .setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 })
              .run();
        }}
      >
        <option value="paragraph">正文</option>
        <option value="h1">H1 · #</option>
        <option value="h2">H2 · ##</option>
        <option value="h3">H3 · ###</option>
      </select>
      <FormatButton
        label="加粗"
        pressed={state.bold}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <Bold />
      </FormatButton>
      <FormatButton
        label="斜体"
        pressed={state.italic}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <Italic />
      </FormatButton>
      <FormatButton
        label="删除线"
        pressed={state.strike}
        onClick={() => editor.chain().focus().toggleStrike().run()}
      >
        <Strikethrough />
      </FormatButton>
      <FormatButton
        label="行内代码"
        pressed={state.code}
        onClick={() => editor.chain().focus().toggleCode().run()}
      >
        <Code />
      </FormatButton>
      <FormatButton
        label="无序列表"
        pressed={state.bulletList}
        onClick={() => editor.chain().focus().toggleBulletList().run()}
      >
        <List />
      </FormatButton>
      <FormatButton
        label="有序列表"
        pressed={state.orderedList}
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
      >
        <ListOrdered />
      </FormatButton>
      <FormatButton
        label="任务列表"
        pressed={state.taskList}
        onClick={() => editor.chain().focus().toggleTaskList().run()}
      >
        <ListChecks />
      </FormatButton>
      <FormatButton
        label="引用"
        pressed={state.blockquote}
        onClick={() => editor.chain().focus().toggleBlockquote().run()}
      >
        <Quote />
      </FormatButton>
      <FormatButton
        label="代码块"
        pressed={state.codeBlock}
        onClick={() => editor.chain().focus().toggleCodeBlock().run()}
      >
        <Code />
      </FormatButton>
      <FormatButton
        label="插入表格"
        onClick={() =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      >
        <Table2 />
      </FormatButton>
      <FormatButton
        label="编辑链接"
        pressed={state.link}
        onClick={() => {
          setLink(editor.getAttributes('link').href ?? '');
          setLinkOpen((value) => !value);
        }}
      >
        <Link2 />
      </FormatButton>
      <FormatButton label="撤销" onClick={() => editor.chain().focus().undo().run()}>
        <Undo2 />
      </FormatButton>
      <FormatButton label="重做" onClick={() => editor.chain().focus().redo().run()}>
        <Redo2 />
      </FormatButton>
      <span
        className="ml-auto px-1 text-[11px] whitespace-nowrap text-foreground-muted"
        aria-label="Markdown 快捷输入：井号加空格是标题，减号加空格是列表，大于号加空格是引用"
        title="行首输入后按空格即可转换"
      >
        快捷输入：#␠ 标题 · -␠ 列表 · &gt;␠ 引用
      </span>
      {linkOpen ? (
        <form className="ml-1 flex items-center gap-1" onSubmit={applyLink}>
          <label className="sr-only" htmlFor="markdown-rich-link">
            链接地址
          </label>
          <input
            id="markdown-rich-link"
            className="h-7 w-56 rounded border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
            value={link}
            onChange={(event) => setLink(event.target.value)}
            autoFocus
          />
          <Button type="submit" size="xs">
            应用
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              editor.chain().focus().extendMarkRange('link').unsetLink().run();
              setLinkOpen(false);
            }}
          >
            移除
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function FormatButton({
  children,
  label,
  onClick,
  pressed,
}: {
  children: ReactNode;
  label: string;
  onClick: () => void;
  pressed?: boolean;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      icon
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      className="aria-pressed:bg-background-secondary"
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function FrontMatterBanner({ content }: { content: string }) {
  return (
    <div className="border-b border-border bg-background-secondary px-3 py-2 text-xs text-foreground-muted">
      <div className="mb-1 font-medium">Front matter（请在源码中编辑）</div>
      <pre className="max-h-24 overflow-auto font-mono whitespace-pre-wrap">
        {content.trimEnd()}
      </pre>
    </div>
  );
}

class MarkdownRichErrorBoundary extends Component<
  { children: ReactNode; tab: FileTabResource },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Markdown rich editor failed', error, info);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 text-sm text-foreground-muted"
        role="alert"
      >
        <p>富文本编辑器无法打开此文件。</p>
        <Button type="button" size="sm" onClick={() => this.props.tab.setViewMode('source')}>
          切换到源码
        </Button>
      </div>
    );
  }
}
