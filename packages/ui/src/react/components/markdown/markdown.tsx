import { cx } from '@styles/utilities/cx';
import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import type { ExtraProps, Options as ReactMarkdownOptions } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { ExpandableImage } from '../image-viewer/expandable-image';
import { rehypeHeadingIds, type MarkdownHeading } from './heading-ids';
import { useHighlightedCode } from './highlight';
import { normalizeLatexDelimiters } from './markdown-latex';
import { MermaidBlock } from './mermaid-block';
import { sanitizeSchema } from './sanitize-schema';
import * as styles from './markdown.css';

export type MarkdownVariant = 'full' | 'compact';

export interface MarkdownProps {
  content: string;
  /** `full` renders document-scale typography; `compact` is denser for previews. */
  variant?: MarkdownVariant;
  className?: string;
  /**
   * Allow embedded HTML in the source (rehype-raw). Defaults to on for the
   * `full` variant only; all HTML passes through the sanitize schema.
   */
  allowHtml?: boolean;
  /**
   * Link-opening injection point. Called on anchor click with the href; return
   * true to claim the click (default navigation is prevented). Hosts should
   * route external links through their open-external flow here — unhandled
   * links fall back to the anchor's target="_blank" behavior.
   */
  onOpenLink?: (href: string) => boolean | void;
  /**
   * Optional callback for resolving non-external image src values (e.g.
   * relative paths inside a workspace). Should return a `data:` URI string, or
   * `null` to render a "not found" placeholder. When omitted, local images are
   * not resolved.
   */
  resolveImage?: (src: string) => Promise<string | null>;
  /**
   * Prefix for heading ids. Headings get no id unless this is set. Use a
   * different prefix per preview so two copies of the same document do not
   * share document-wide ids.
   */
  headingIdPrefix?: string;
  /**
   * Called after commit with the rendered headings (h1–h6, non-empty text)
   * whenever they change. Requires `headingIdPrefix`.
   */
  onHeadings?: (headings: MarkdownHeading[]) => void;
  /** Expose exact source offsets on selectable text in the document editor. */
  sourceOffsets?: boolean;
  /** Wrap these source ranges in `<mark>` elements so annotations stay visible. */
  annotationMarks?: readonly MarkdownAnnotationMark[];
}

export type MarkdownAnnotationMark = {
  id: string;
  start: number;
  end: number;
  status: string;
};

type SourceNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: SourceNode[];
};

function rehypeSourceOffsets(source: string) {
  return (tree: SourceNode) => {
    function visit(node: SourceNode): SourceNode {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        node.type === 'text' &&
        node.value?.trim() &&
        start !== undefined &&
        end !== undefined &&
        source.slice(start, end) === node.value
      ) {
        return {
          type: 'element',
          tagName: 'span',
          properties: { dataMdSourceStart: start },
          children: [node],
        };
      }
      if (node.children && !['code', 'pre', 'table', 'svg', 'math'].includes(node.tagName ?? '')) {
        node.children = node.children.map(visit);
      }
      return node;
    }
    visit(tree);
  };
}

function textSegment(value: string, start: number, end: number): SourceNode {
  return {
    type: 'text',
    value,
    position: { start: { offset: start }, end: { offset: end } },
  };
}

function splitAnnotatedText(
  node: SourceNode,
  marks: readonly MarkdownAnnotationMark[]
): SourceNode[] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const value = node.value;
  if (start === undefined || end === undefined || !value) return [node];
  const overlapping = marks
    .map((mark) => ({ mark, from: Math.max(start, mark.start), to: Math.min(end, mark.end) }))
    .filter((entry) => entry.to > entry.from)
    .sort((left, right) => left.from - right.from || right.to - left.to);
  if (overlapping.length === 0) return [node];
  const boundaries = new Set<number>([start, end]);
  for (const entry of overlapping) {
    boundaries.add(entry.from);
    boundaries.add(entry.to);
  }
  const sorted = Array.from(boundaries).sort((left, right) => left - right);
  const segments: SourceNode[] = [];
  for (let index = 0; index < sorted.length - 1; index++) {
    const from = sorted[index]!;
    const to = sorted[index + 1]!;
    if (to <= from) continue;
    const text = value.slice(from - start, to - start);
    if (!text) continue;
    const covering = overlapping.find((entry) => entry.from <= from && entry.to >= to)?.mark;
    if (covering) {
      segments.push({
        type: 'element',
        tagName: 'mark',
        properties: {
          className: ['markdown-annotation-mark'],
          dataAnnotationId: covering.id,
          dataAnnotationStatus: covering.status,
          dataMdSourceStart: from,
        },
        children: [textSegment(text, from, to)],
      });
    } else {
      // Keep a source anchor for every segment: the preview selection mapper
      // reads the immediate parent's offset, not the original text node's.
      segments.push({
        type: 'element',
        tagName: 'span',
        properties: { dataMdSourceStart: from },
        children: [textSegment(text, from, to)],
      });
    }
  }
  return segments;
}

function rehypeAnnotationMarks(marks: readonly MarkdownAnnotationMark[]) {
  return (tree: SourceNode) => {
    function visitChildren(children: SourceNode[]): SourceNode[] {
      return children.flatMap((child) => {
        if (child.type === 'text') return splitAnnotatedText(child, marks);
        if (child.children) child.children = visitChildren(child.children);
        return [child];
      });
    }
    tree.children = visitChildren(tree.children ?? []);
  };
}

type RehypePlugins = NonNullable<ReactMarkdownOptions['rehypePlugins']>;
type RemarkPlugins = NonNullable<ReactMarkdownOptions['remarkPlugins']>;
type Components = NonNullable<ReactMarkdownOptions['components']>;

const REMARK_PLUGINS: RemarkPlugins = [remarkGfm, remarkMath];

// Sanitize must run before rehype-katex: user input is sanitized while KaTeX's
// trusted output passes through untouched (see sanitize-schema.ts). Heading ids
// are assigned after sanitize, which would otherwise clobber them.
function buildRehypePlugins(
  allowHtml: boolean,
  headingIds: Parameters<typeof rehypeHeadingIds>[0] | undefined,
  source: string | undefined,
  annotationMarks: readonly MarkdownAnnotationMark[] | undefined
): RehypePlugins {
  const plugins: RehypePlugins = allowHtml ? [rehypeRaw] : [];
  plugins.push([rehypeSanitize, sanitizeSchema]);
  if (headingIds) plugins.push([rehypeHeadingIds, headingIds]);
  if (source !== undefined) plugins.push([rehypeSourceOffsets, source]);
  if (annotationMarks && annotationMarks.length > 0)
    plugins.push([rehypeAnnotationMarks, annotationMarks]);
  plugins.push(rehypeKatex);
  return plugins;
}

function sameHeadings(left: MarkdownHeading[], right: MarkdownHeading[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (heading, index) =>
        heading.id === right[index]?.id &&
        heading.sourceLine === right[index]?.sourceLine &&
        heading.text === right[index]?.text &&
        heading.depth === right[index]?.depth
    )
  );
}

// ── Images ────────────────────────────────────────────────────────────────────

/** Resolves a local image src via the provided callback and renders as a base64 data URI. */
function ResolvedImage({
  src,
  alt,
  resolveImage,
  containerClassName,
  imageClassName,
}: {
  src: string;
  alt: string;
  resolveImage: (src: string) => Promise<string | null>;
  containerClassName: string;
  imageClassName: string;
}) {
  // The result is tagged with the src it was resolved for: react-markdown reuses
  // this instance when the src at the same position changes, and a result for
  // a previous src must not be shown for the new one.
  const [resolved, setResolved] = React.useState<{ src: string; dataUrl: string | null } | null>(
    null
  );

  React.useEffect(() => {
    let cancelled = false;
    resolveImage(src)
      .then((result) => {
        if (!cancelled) setResolved({ src, dataUrl: result || null });
      })
      .catch(() => {
        if (!cancelled) setResolved({ src, dataUrl: null });
      });
    return () => {
      cancelled = true;
    };
  }, [src, resolveImage]);

  if (resolved?.src !== src) {
    return <span className={styles.imagePlaceholder}>Loading image...</span>;
  }
  if (!resolved.dataUrl) {
    return <span className={styles.imagePlaceholder}>[Image not found: {src}]</span>;
  }
  return (
    <ExpandableImage
      src={resolved.dataUrl}
      alt={alt}
      containerClassName={containerClassName}
      className={imageClassName}
    />
  );
}

// ── Code blocks ───────────────────────────────────────────────────────────────

function getCodeBlock(children: React.ReactNode, className?: string) {
  const language = /language-(\w+)/.exec(className || '')?.[1] ?? '';
  const isBlock = className?.includes('language-') ?? false;
  const code = String(children).replace(/\n$/, '');
  return { code, isBlock, language };
}

/** Shiki-highlighted block code; renders plain text while the grammar loads. */
function HighlightedCode({ code, language }: { code: string; language: string }) {
  const lines = useHighlightedCode(code, language);
  return (
    <code className={styles.codeBlockFull}>
      {lines
        ? lines.map((line, lineIndex) => (
            <span key={lineIndex}>
              {line.map((token, tokenIndex) => (
                <span key={tokenIndex} style={token.color ? { color: token.color } : undefined}>
                  {token.content}
                </span>
              ))}
              {'\n'}
            </span>
          ))
        : code}
    </code>
  );
}

function renderMermaidCodeBlock(
  children: React.ReactNode,
  className: string | undefined,
  compact?: boolean
) {
  const { code, isBlock, language } = getCodeBlock(children, className);
  if (!isBlock || language !== 'mermaid') return null;
  return <MermaidBlock source={code} compact={compact} />;
}

function isOnlyMermaidBlockChild(children: React.ReactNode): boolean {
  const child = Array.isArray(children) ? children[0] : children;
  return React.isValidElement(child) && child.type === MermaidBlock;
}

// ── Component maps ────────────────────────────────────────────────────────────

type WithChildren = { children?: React.ReactNode };
type HeadingProps = { children?: React.ReactNode; id?: string };
type WithChildrenAndClass = { children?: React.ReactNode; className?: string };
type AnchorProps = { href?: string; children?: React.ReactNode };
type ImgProps = React.ComponentPropsWithoutRef<'img'> & ExtraProps;

function handleAnchorClick(
  href: string | undefined,
  onOpenLink: MarkdownProps['onOpenLink'],
  event: React.MouseEvent
) {
  if (!href) return;
  if (onOpenLink?.(href)) {
    event.preventDefault();
  }
}

function useFullComponents(
  resolveImage: MarkdownProps['resolveImage'],
  onOpenLink: MarkdownProps['onOpenLink']
): Components {
  return React.useMemo(
    () => ({
      h1: ({ id, children }: HeadingProps) => (
        <h1 id={id} className={styles.h1Full}>
          {children}
        </h1>
      ),
      h2: ({ id, children }: HeadingProps) => (
        <h2 id={id} className={styles.h2Full}>
          {children}
        </h2>
      ),
      h3: ({ id, children }: HeadingProps) => (
        <h3 id={id} className={styles.h3Full}>
          {children}
        </h3>
      ),
      h4: ({ id, children }: HeadingProps) => (
        <h4 id={id} className={styles.h4Full}>
          {children}
        </h4>
      ),
      h5: ({ id, children }: HeadingProps) => (
        <h5 id={id} className={styles.h5Full}>
          {children}
        </h5>
      ),
      h6: ({ id, children }: HeadingProps) => (
        <h6 id={id} className={styles.h6Full}>
          {children}
        </h6>
      ),
      p: ({ children }: WithChildren) => <p className={styles.paragraphFull}>{children}</p>,
      ul: ({ children }: WithChildren) => <ul className={styles.unorderedListFull}>{children}</ul>,
      ol: ({ children }: WithChildren) => <ol className={styles.orderedListFull}>{children}</ol>,
      li: ({ children }: WithChildren) => <li className={styles.listItem}>{children}</li>,
      code: ({ children, className }: WithChildrenAndClass) => {
        const mermaidBlock = renderMermaidCodeBlock(children, className);
        if (mermaidBlock) return mermaidBlock;

        const { code, isBlock, language } = getCodeBlock(children, className);
        if (isBlock) {
          return <HighlightedCode code={code} language={language} />;
        }
        return <code className={styles.inlineCodeFull}>{children}</code>;
      },
      pre: ({ children }: WithChildren) =>
        isOnlyMermaidBlockChild(children) ? (
          <>{children}</>
        ) : (
          <pre className={styles.preFull}>{children}</pre>
        ),
      a: ({ href, children }: AnchorProps) => (
        <a
          href={href}
          className={styles.link}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => handleAnchorClick(href, onOpenLink, event)}
        >
          {children}
        </a>
      ),
      blockquote: ({ children }: WithChildren) => (
        <blockquote className={styles.blockquoteFull}>{children}</blockquote>
      ),
      table: ({ children }: WithChildren) => (
        <div className={styles.tableWrapperFull}>
          <table className={styles.tableFull}>{children}</table>
        </div>
      ),
      thead: ({ children }: WithChildren) => (
        <thead className={styles.tableHeadFull}>{children}</thead>
      ),
      th: ({ children }: WithChildren) => (
        <th className={styles.tableHeaderCellFull}>{children}</th>
      ),
      td: ({ children }: WithChildren) => <td className={styles.tableCellFull}>{children}</td>,
      hr: () => <hr className={styles.dividerFull} />,
      img: ({ node: _node, src, alt, className, ...props }: ImgProps) => {
        const isExternal = typeof src === 'string' && /^https?:\/\//i.test(src);
        if (!isExternal && resolveImage && src) {
          return (
            <ResolvedImage
              src={src}
              alt={alt || ''}
              resolveImage={resolveImage}
              containerClassName={styles.imageContainerFull}
              imageClassName={styles.imageFull}
            />
          );
        }
        return (
          <ExpandableImage
            src={src}
            alt={alt || ''}
            containerClassName={styles.imageContainerFull}
            className={cx(styles.imageFull, className)}
            {...props}
          />
        );
      },
      strong: ({ children }: WithChildren) => <strong className={styles.strong}>{children}</strong>,
      input: ({
        checked,
        disabled: _disabled,
        ...props
      }: React.ComponentPropsWithoutRef<'input'>) => (
        <input
          type="checkbox"
          checked={checked}
          readOnly
          aria-disabled="true"
          tabIndex={-1}
          className={styles.taskCheckbox}
          {...props}
        />
      ),
    }),
    [resolveImage, onOpenLink]
  );
}

function useCompactComponents(onOpenLink: MarkdownProps['onOpenLink']): Components {
  return React.useMemo(
    () => ({
      h1: ({ id, children }: HeadingProps) => (
        <h2 id={id} className={styles.h1Compact}>
          {children}
        </h2>
      ),
      h2: ({ id, children }: HeadingProps) => (
        <h3 id={id} className={styles.h1Compact}>
          {children}
        </h3>
      ),
      h3: ({ id, children }: HeadingProps) => (
        <h4 id={id} className={styles.h3Compact}>
          {children}
        </h4>
      ),
      p: ({ children }: WithChildren) => <p className={styles.paragraphCompact}>{children}</p>,
      ul: ({ children }: WithChildren) => (
        <ul className={styles.unorderedListCompact}>{children}</ul>
      ),
      ol: ({ children }: WithChildren) => <ol className={styles.orderedListCompact}>{children}</ol>,
      li: ({ children }: WithChildren) => <li className={styles.listItem}>{children}</li>,
      code: ({ children, className }: WithChildrenAndClass) => {
        const mermaidBlock = renderMermaidCodeBlock(children, className, true);
        if (mermaidBlock) return mermaidBlock;

        const { isBlock } = getCodeBlock(children, className);
        if (isBlock) {
          return <code className={styles.codeBlockCompact}>{children}</code>;
        }
        return <code className={styles.inlineCodeCompact}>{children}</code>;
      },
      pre: ({ children }: WithChildren) =>
        isOnlyMermaidBlockChild(children) ? (
          <>{children}</>
        ) : (
          <pre className={styles.preCompact}>{children}</pre>
        ),
      blockquote: ({ children }: WithChildren) => (
        <blockquote className={styles.blockquoteCompact}>{children}</blockquote>
      ),
      table: ({ children }: WithChildren) => (
        <div className={styles.tableWrapperCompact}>
          <table className={styles.tableCompact}>{children}</table>
        </div>
      ),
      thead: ({ children }: WithChildren) => (
        <thead className={styles.tableHeadCompact}>{children}</thead>
      ),
      th: ({ children }: WithChildren) => (
        <th className={styles.tableHeaderCellCompact}>{children}</th>
      ),
      td: ({ children }: WithChildren) => <td className={styles.tableCellCompact}>{children}</td>,
      hr: () => <hr className={styles.dividerCompact} />,
      strong: ({ children }: WithChildren) => <strong className={styles.strong}>{children}</strong>,
      a: ({ href, children }: AnchorProps) => (
        <a
          href={href}
          className={styles.linkCompact}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => handleAnchorClick(href, onOpenLink, event)}
        >
          {children}
        </a>
      ),
      img: ({ node: _node, src, alt, className, ...props }: ImgProps) => (
        <ExpandableImage
          src={src}
          alt={alt || ''}
          containerClassName={styles.imageContainerCompact}
          className={cx(styles.imageCompact, className)}
          {...props}
        />
      ),
    }),
    [onOpenLink]
  );
}

// ── Markdown ──────────────────────────────────────────────────────────────────

/**
 * General-purpose markdown renderer: GFM + math (KaTeX) + sanitized HTML +
 * shiki code highlighting + Mermaid diagrams + expandable images.
 *
 * Math rendering requires `katex/dist/katex.min.css` to be loaded by the host.
 */
export function Markdown({
  content,
  variant = 'full',
  className,
  allowHtml = variant === 'full',
  resolveImage,
  onOpenLink,
  headingIdPrefix,
  onHeadings,
  sourceOffsets,
  annotationMarks,
}: MarkdownProps) {
  const normalizedContent = React.useMemo(() => normalizeLatexDelimiters(content), [content]);
  const fullComponents = useFullComponents(resolveImage, onOpenLink);
  const compactComponents = useCompactComponents(onOpenLink);

  // The heading plugin runs while ReactMarkdown renders; report after commit.
  const renderedHeadings = React.useRef<MarkdownHeading[]>([]);
  const reported = React.useRef<{
    headings: MarkdownHeading[];
    to: MarkdownProps['onHeadings'];
  }>({ headings: [], to: undefined });
  const rehypePlugins = React.useMemo(
    () =>
      buildRehypePlugins(
        allowHtml,
        headingIdPrefix === undefined
          ? undefined
          : {
              prefix: headingIdPrefix,
              onHeadings: (headings) => {
                renderedHeadings.current = headings;
              },
            },
        sourceOffsets && normalizedContent === content ? content : undefined,
        annotationMarks
      ),
    [allowHtml, headingIdPrefix, sourceOffsets, normalizedContent, content, annotationMarks]
  );

  React.useEffect(() => {
    const headings = headingIdPrefix === undefined ? [] : renderedHeadings.current;
    const last = reported.current;
    if (last.to === onHeadings && sameHeadings(last.headings, headings)) return;
    reported.current = { headings, to: onHeadings };
    onHeadings?.(headings);
  });

  const components = variant === 'full' ? fullComponents : compactComponents;

  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {normalizedContent}
      </ReactMarkdown>
    </div>
  );
}
