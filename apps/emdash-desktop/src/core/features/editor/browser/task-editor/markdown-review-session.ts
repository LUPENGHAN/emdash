import { useMemo, useSyncExternalStore } from 'react';
import type { MarkdownAnnotationResult } from '@core/features/editor/api/markdown-annotation-results';
import { locateMarkdownAnchor } from './markdown-annotation-anchor';
import type { MarkdownAnnotation } from './markdown-annotation-store';
import { diffLineHunks, hunkCurrentStart, type LineHunk } from './markdown-review-diff';

export type ReviewHunk = LineHunk & {
  id: string;
  path: string;
  annotationIds: string[];
  /** Present when part of this hunk came from an Agent-proposed follow-up edit. */
  related?: Array<{ parentId: string; summary: string }>;
  state: 'pending' | 'accepted' | 'rejected';
};

export type ReviewConflict = {
  path: string;
  annotationId: string;
  reason: string;
};

export type ReviewSession = {
  id: string;
  taskId: string;
  batchId: string;
  status: 'reviewing' | 'saved' | 'discarded';
  files: Array<{ path: string; baseText: string }>;
  hunks: ReviewHunk[];
  conflicts: ReviewConflict[];
  /** Set once the result has been merged, even when it produced no changes. */
  hunksBuilt: boolean;
  createdAt: number;
};

const KEY_PREFIX = 'emdash.markdown-review-sessions:';
const EVENT = 'emdash:markdown-review-sessions';

function taskPrefix(taskId: string): string {
  return `${KEY_PREFIX}${taskId}:`;
}

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(EVENT, listener);
  };
}

function readTaskSnapshot(taskId: string): string {
  const prefix = taskPrefix(taskId);
  return JSON.stringify(
    Object.keys(localStorage)
      .filter((key) => key.startsWith(prefix))
      .sort()
      .map((key) => localStorage.getItem(key))
      .filter((value): value is string => Boolean(value))
  );
}

export function readReviewSessions(taskId: string): ReviewSession[] {
  return (JSON.parse(readTaskSnapshot(taskId)) as string[]).map(
    (value) => JSON.parse(value) as ReviewSession
  );
}

export function readReviewSession(taskId: string, batchId: string): ReviewSession | null {
  const raw = localStorage.getItem(`${taskPrefix(taskId)}${batchId}`);
  return raw ? (JSON.parse(raw) as ReviewSession) : null;
}

export function saveReviewSession(session: ReviewSession): void {
  localStorage.setItem(`${taskPrefix(session.taskId)}${session.batchId}`, JSON.stringify(session));
  window.dispatchEvent(new Event(EVENT));
}

export function removeReviewSession(taskId: string, batchId: string): void {
  localStorage.removeItem(`${taskPrefix(taskId)}${batchId}`);
  window.dispatchEvent(new Event(EVENT));
}

export function useReviewSessions(taskId: string): ReviewSession[] {
  const raw = useSyncExternalStore(subscribe, () => readTaskSnapshot(taskId));
  return useMemo(() => {
    return (JSON.parse(raw) as string[]).map((value) => JSON.parse(value) as ReviewSession);
  }, [raw]);
}

export function createReviewSessionBase({
  taskId,
  batchId,
  documents,
}: {
  taskId: string;
  batchId: string;
  documents: ReadonlyArray<{ path: string; baseText: string }>;
}): ReviewSession {
  const session: ReviewSession = {
    id: batchId,
    taskId,
    batchId,
    status: 'reviewing',
    files: documents.map((document) => ({ ...document })),
    hunks: [],
    conflicts: [],
    hunksBuilt: false,
    createdAt: Date.now(),
  };
  saveReviewSession(session);
  return session;
}

function locateQuote(text: string, quote: string, before?: string, after?: string): number | null {
  const matches: number[] = [];
  for (let index = text.indexOf(quote); index >= 0; index = text.indexOf(quote, index + 1)) {
    if (before && !(index >= before.length && text.startsWith(before, index - before.length)))
      continue;
    if (after && !text.startsWith(after, index + quote.length)) continue;
    matches.push(index);
  }
  return matches.length === 1 ? matches[0]! : null;
}

export function buildReviewSessionHunks(
  session: ReviewSession,
  annotations: readonly MarkdownAnnotation[],
  results: ReadonlyMap<string, MarkdownAnnotationResult>
): ReviewSession {
  const hunks: ReviewHunk[] = [];
  const conflicts: ReviewConflict[] = [];

  for (const file of session.files) {
    const edits: Array<{
      start: number;
      end: number;
      replacement: string;
      annotationId: string;
      quote: string;
      related?: { parentId: string; summary: string };
    }> = [];
    for (const annotation of annotations) {
      if (annotation.path !== file.path) continue;
      const result = results.get(annotation.id);
      if (!result || result.replacement === null) continue;
      const start = locateMarkdownAnchor(file.baseText, annotation.anchor, false);
      if (start === null) {
        conflicts.push({
          path: file.path,
          annotationId: annotation.id,
          reason: '找不到原文位置',
        });
        continue;
      }
      edits.push({
        start,
        end: start + annotation.anchor.quote.length,
        replacement: result.replacement,
        annotationId: annotation.id,
        quote: annotation.anchor.quote,
      });

      for (const related of result.related_edits ?? []) {
        if (related.path !== file.path) {
          conflicts.push({
            path: file.path,
            annotationId: annotation.id,
            reason: '关联修改指向了别的文档',
          });
          continue;
        }
        const relatedStart = locateQuote(
          file.baseText,
          related.quote,
          related.context_before,
          related.context_after
        );
        if (relatedStart === null) {
          conflicts.push({
            path: file.path,
            annotationId: annotation.id,
            reason: '关联修改的引文无法唯一定位',
          });
          continue;
        }
        edits.push({
          start: relatedStart,
          end: relatedStart + related.quote.length,
          replacement: related.replacement,
          annotationId: annotation.id,
          quote: related.quote,
          related: { parentId: annotation.id, summary: related.summary },
        });
      }
    }

    edits.sort((left, right) => left.start - right.start);
    const accepted: typeof edits = [];
    let lastEnd = -1;
    for (const edit of edits) {
      if (edit.start < lastEnd) {
        conflicts.push({
          path: file.path,
          annotationId: edit.annotationId,
          reason: '和前一条建议的范围重叠',
        });
        continue;
      }
      accepted.push(edit);
      lastEnd = edit.end;
    }

    let proposed = file.baseText;
    for (const edit of [...accepted].reverse()) {
      proposed = proposed.slice(0, edit.start) + edit.replacement + proposed.slice(edit.end);
    }

    const fileHunks = diffLineHunks(file.baseText, proposed).map((hunk, index) => {
      const hunkStart = hunk.oldStart + 1;
      const hunkEnd = hunk.oldLines.length === 0 ? hunkStart : hunk.oldStart + hunk.oldLines.length;
      const overlapping = accepted.filter((edit) => {
        const startLine = file.baseText.slice(0, edit.start).split('\n').length;
        const endLine = startLine + edit.quote.split('\n').length - 1;
        return startLine <= hunkEnd && endLine >= hunkStart;
      });
      const related = overlapping
        .flatMap((edit) => (edit.related ? [edit.related] : []))
        .filter(
          (entry, position, list) =>
            list.findIndex(
              (candidate) =>
                candidate.parentId === entry.parentId && candidate.summary === entry.summary
            ) === position
        );
      return {
        ...hunk,
        id: `${session.batchId}:${file.path}:${index}`,
        path: file.path,
        annotationIds: Array.from(new Set(overlapping.map((edit) => edit.annotationId))),
        ...(related.length > 0 ? { related } : {}),
        state: 'pending' as const,
      };
    });
    hunks.push(...fileHunks);
  }

  return { ...session, hunks, conflicts, hunksBuilt: true };
}

export function reviewHunksForPath(sessions: readonly ReviewSession[], path: string): ReviewHunk[] {
  return sessions.flatMap((session) => session.hunks.filter((hunk) => hunk.path === path));
}

export function pendingReviewCount(sessions: readonly ReviewSession[], path: string): number {
  return sessions.reduce(
    (count, session) =>
      count +
      session.hunks.filter((hunk) => hunk.path === path && hunk.state === 'pending').length +
      session.conflicts.filter((conflict) => conflict.path === path).length,
    0
  );
}

export function updateReviewHunk(
  session: ReviewSession,
  hunkId: string,
  state: ReviewHunk['state']
): ReviewSession {
  const next = {
    ...session,
    hunks: session.hunks.map((hunk) => (hunk.id === hunkId ? { ...hunk, state } : hunk)),
  };
  saveReviewSession(next);
  return next;
}

export function applyReviewHunk(
  session: ReviewSession,
  hunk: ReviewHunk,
  text: string,
  selectedLines?: ReadonlySet<number>
): { text: string } | { error: string } {
  const accepted = session.hunks.filter(
    (entry) => entry.path === hunk.path && entry.state === 'accepted' && entry.id !== hunk.id
  );
  const start = hunkCurrentStart(hunk, accepted);
  const lines = text.split('\n');
  let at = start;
  if (hunk.oldLines.length > 0) {
    const oldText = hunk.oldLines.join('\n');
    const matches: number[] = [];
    for (let index = 0; index <= lines.length - hunk.oldLines.length; index++) {
      if (lines.slice(index, index + hunk.oldLines.length).join('\n') === oldText)
        matches.push(index);
    }
    if (matches.length === 0) return { error: '这段内容已经变化，无法自动应用。' };
    if (matches.length === 1) at = matches[0]!;
    else {
      matches.sort((left, right) => Math.abs(left - start) - Math.abs(right - start));
      at = matches[0]!;
    }
  }

  let nextLines: string[];
  if (hunk.oldLines.length === 0) {
    const selected = selectedLines
      ? hunk.newLines.filter((_, index) => selectedLines.has(index))
      : hunk.newLines;
    nextLines = [...lines.slice(0, at), ...selected, ...lines.slice(at)];
  } else if (hunk.newLines.length === 0) {
    const kept = selectedLines ? hunk.oldLines.filter((_, index) => !selectedLines.has(index)) : [];
    nextLines = [...lines.slice(0, at), ...kept, ...lines.slice(at + hunk.oldLines.length)];
  } else {
    nextLines = [
      ...lines.slice(0, at),
      ...hunk.newLines,
      ...lines.slice(at + hunk.oldLines.length),
    ];
  }
  return { text: nextLines.join('\n') };
}
