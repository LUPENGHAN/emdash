export type MarkdownAnchor = {
  quote: string;
  start: number;
  prefix: string;
  suffix: string;
};

const CONTEXT_LENGTH = 48;

export function anchorMarkdown(text: string, start: number, end: number): MarkdownAnchor {
  return {
    quote: text.slice(start, end),
    start,
    prefix: text.slice(Math.max(0, start - CONTEXT_LENGTH), start),
    suffix: text.slice(end, end + CONTEXT_LENGTH),
  };
}

export function locateMarkdownAnchor(
  text: string,
  anchor: MarkdownAnchor,
  sameRevision: boolean
): number | null {
  if (!anchor.quote) return null;
  if (sameRevision) {
    return text.startsWith(anchor.quote, anchor.start) ? anchor.start : null;
  }
  let candidate: number | null = null;
  for (
    let start = text.indexOf(anchor.quote);
    start >= 0;
    start = text.indexOf(anchor.quote, start + 1)
  ) {
    const end = start + anchor.quote.length;
    const prefix = anchor.prefix
      ? start >= anchor.prefix.length &&
        text.startsWith(anchor.prefix, start - anchor.prefix.length)
      : start === 0;
    const suffix = anchor.suffix ? text.startsWith(anchor.suffix, end) : end === text.length;
    if (!prefix && !suffix) continue;
    if (candidate !== null) return null;
    candidate = start;
  }
  return candidate;
}

export type PreviewSelection =
  | { ok: true; start: number; end: number }
  | { ok: false; reason: 'unmappable' | 'cross-block' };

const PREVIEW_BLOCK_SELECTOR = 'p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th';

function previewSourceOffset(node: Node, offset: number): number | null {
  if (node.nodeType !== Node.TEXT_NODE) return null;
  const element = (node as Text).parentElement;
  if (!element?.hasAttribute('data-md-source-start')) return null;
  const start = Number(element.dataset.mdSourceStart);
  return Number.isSafeInteger(start) ? start + offset : null;
}

function previewBlock(node: Node): Element | null {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return element?.closest(PREVIEW_BLOCK_SELECTOR) ?? null;
}

/**
 * Maps a rendered-preview selection back to Markdown source offsets. Both
 * endpoints must sit in text nodes carrying `data-md-source-start`; a selection
 * may span inline formatting (bold, links, inline code) as long as it stays
 * inside one block element.
 */
export function readMarkdownPreviewRange(root: HTMLElement, range: Range): PreviewSelection | null {
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null;
  const start = previewSourceOffset(range.startContainer, range.startOffset);
  const end = previewSourceOffset(range.endContainer, range.endOffset);
  if (start === null || end === null) return { ok: false, reason: 'unmappable' };
  if (end <= start) return null;
  const startBlock = previewBlock(range.startContainer);
  const endBlock = previewBlock(range.endContainer);
  if (!startBlock || !endBlock || startBlock !== endBlock)
    return { ok: false, reason: 'cross-block' };
  return { ok: true, start, end };
}

export async function markdownRevision(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
