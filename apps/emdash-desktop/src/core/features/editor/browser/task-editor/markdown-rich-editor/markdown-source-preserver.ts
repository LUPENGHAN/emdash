import { diffChars, diffLines, type Change } from 'diff';
import type { MarkdownDocumentParts } from './markdown-rich-codec';

const alignmentTimeoutMs = 500;

type Boundary = { after: number; before: number };

export type MarkdownSourcePreserver = Readonly<{
  apply(nextCanonicalBody: string): string | null;
}>;

/**
 * Keeps the source spelling that Tiptap normalizes and projects only user edits
 * from the canonical Markdown back onto the original body.
 */
export function createMarkdownSourcePreserver(
  document: MarkdownDocumentParts,
  canonicalBody: string
): MarkdownSourcePreserver | null {
  const originalBody = document.body.replaceAll('\r\n', '\n');
  const canonical = normalizeCanonicalBody(canonicalBody, document.trailingNewline);
  const alignment = alignCanonicalToOriginal(canonical, originalBody);
  if (!alignment) return null;

  return {
    apply(nextCanonicalBody) {
      const nextCanonical = normalizeCanonicalBody(nextCanonicalBody, document.trailingNewline);
      const changes = diffChars(canonical, nextCanonical, { timeout: alignmentTimeoutMs });
      if (!changes) return null;
      const edits = canonicalEdits(changes);
      let body = originalBody;
      for (let index = edits.length - 1; index >= 0; index -= 1) {
        const edit = edits[index]!;
        const mapped = mapEdit(edit, alignment);
        if (!mapped) return null;
        body = body.slice(0, mapped.start) + edit.replacement + body.slice(mapped.end);
      }
      if (document.lineEnding === '\r\n') body = body.replaceAll('\n', '\r\n');
      return document.frontMatter + body;
    },
  };
}

function normalizeCanonicalBody(body: string, trailingNewline: boolean): string {
  let normalized = body.replaceAll('\r\n', '\n');
  while (normalized.endsWith('\n')) normalized = normalized.slice(0, -1);
  if (trailingNewline && normalized) normalized += '\n';
  return normalized;
}

type CanonicalEdit = Readonly<{
  end: number;
  replacement: string;
  start: number;
}>;

type Alignment = Readonly<{
  boundaries: readonly Boundary[];
  removedRanges: readonly { end: number; start: number }[];
}>;

function alignCanonicalToOriginal(canonical: string, original: string): Alignment | null {
  const changes = alignmentChanges(canonical, original);
  if (!changes) return null;
  const boundaries: Boundary[] = Array.from({ length: canonical.length + 1 }, () => ({
    after: 0,
    before: 0,
  }));
  const removedRanges: { end: number; start: number }[] = [];
  let canonicalOffset = 0;
  let originalOffset = 0;
  boundaries[0] = { after: 0, before: 0 };

  for (const change of changes) {
    const length = change.value.length;
    if (change.added) {
      const boundary = boundaries[canonicalOffset]!;
      boundary.before = Math.min(boundary.before, originalOffset);
      originalOffset += length;
      boundary.after = originalOffset;
      continue;
    }
    if (change.removed) {
      const start = canonicalOffset;
      for (let offset = 1; offset <= length; offset += 1) {
        boundaries[canonicalOffset + offset] = {
          after: originalOffset,
          before: originalOffset,
        };
      }
      canonicalOffset += length;
      removedRanges.push({ start, end: canonicalOffset });
      continue;
    }
    for (let offset = 1; offset <= length; offset += 1) {
      boundaries[canonicalOffset + offset] = {
        after: originalOffset + offset,
        before: originalOffset + offset,
      };
    }
    canonicalOffset += length;
    originalOffset += length;
  }

  return { boundaries, removedRanges };
}

function alignmentChanges(canonical: string, original: string): Change[] | null {
  const lineChanges = diffLines(canonical, original, {
    newlineIsToken: true,
    timeout: alignmentTimeoutMs,
  });
  if (!lineChanges) return null;
  const changes: Change[] = [];
  for (let index = 0; index < lineChanges.length;) {
    const change = lineChanges[index]!;
    if (!change.added && !change.removed) {
      changes.push(change);
      index += 1;
      continue;
    }
    let canonicalChunk = '';
    let originalChunk = '';
    while (index < lineChanges.length) {
      const changed = lineChanges[index]!;
      if (!changed.added && !changed.removed) break;
      if (changed.removed) canonicalChunk += changed.value;
      if (changed.added) originalChunk += changed.value;
      index += 1;
    }
    const chunkChanges = diffChars(canonicalChunk, originalChunk, {
      timeout: alignmentTimeoutMs,
    });
    if (!chunkChanges) return null;
    changes.push(...chunkChanges);
  }
  return changes;
}

function canonicalEdits(changes: readonly Change[]): CanonicalEdit[] {
  const edits: CanonicalEdit[] = [];
  let canonicalOffset = 0;
  let pending: { replacement: string; start: number } | null = null;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      if (pending) {
        edits.push({
          start: pending.start,
          end: canonicalOffset,
          replacement: pending.replacement,
        });
        pending = null;
      }
      canonicalOffset += change.value.length;
      continue;
    }
    pending ??= { start: canonicalOffset, replacement: '' };
    if (change.added) pending.replacement += change.value;
    if (change.removed) canonicalOffset += change.value.length;
  }
  if (pending) {
    edits.push({ start: pending.start, end: canonicalOffset, replacement: pending.replacement });
  }
  return edits;
}

function mapEdit(edit: CanonicalEdit, alignment: Alignment) {
  const startBoundary = alignment.boundaries[edit.start];
  const endBoundary = alignment.boundaries[edit.end];
  if (!startBoundary || !endBoundary) return null;
  if (edit.start === edit.end) {
    return { start: startBoundary.after, end: startBoundary.after };
  }
  const overlapsRemoved = alignment.removedRanges.some(
    (range) => edit.start < range.end && edit.end > range.start
  );
  return overlapsRemoved
    ? { start: startBoundary.before, end: endBoundary.after }
    : { start: startBoundary.after, end: endBoundary.before };
}
