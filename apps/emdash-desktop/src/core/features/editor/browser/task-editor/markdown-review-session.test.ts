import { describe, expect, it } from 'vitest';
import { anchorMarkdown } from './markdown-annotation-anchor';
import type { MarkdownAnnotation } from './markdown-annotation-store';
import {
  applyReviewHunk,
  buildReviewSessionHunks,
  type ReviewHunk,
  type ReviewSession,
} from './markdown-review-session';

function annotation(
  base: string,
  quote: string,
  id: string,
  batchId = 'batch'
): MarkdownAnnotation {
  const start = base.indexOf(quote);
  return {
    id,
    path: '/docs/plan.md',
    anchor: anchorMarkdown(base, start, start + quote.length),
    revision: 'revision',
    question: `改 ${quote}`,
    createdAt: 1,
    order: 1,
    batchId,
    status: 'sent',
  };
}

function session(base: string): ReviewSession {
  return {
    id: 'batch',
    taskId: 'task',
    batchId: 'batch',
    status: 'reviewing',
    files: [{ path: '/docs/plan.md', baseText: base }],
    hunks: [],
    conflicts: [],
    hunksBuilt: false,
    createdAt: 0,
  };
}

describe('review sessions', () => {
  it('merges one replacement into a hunk with its source annotation', () => {
    const base = '第一段\n旧句子\n第三段';
    const built = buildReviewSessionHunks(
      session(base),
      [annotation(base, '旧句子', 'a')],
      new Map([['a', { id: 'a', summary: '改', replacement: '新句子' }]])
    );
    expect(built.hunks).toHaveLength(1);
    expect(built.hunks[0]).toMatchObject({
      oldStart: 1,
      oldLines: ['旧句子'],
      newLines: ['新句子'],
      annotationIds: ['a'],
      state: 'pending',
    });
    expect(built.conflicts).toEqual([]);
  });

  it('adds Agent-proposed related edits to the diff', () => {
    const base = '第一段\n旧句子\n中间\n第三段';
    const built = buildReviewSessionHunks(
      session(base),
      [annotation(base, '旧句子', 'a')],
      new Map([
        [
          'a',
          {
            id: 'a',
            summary: '改',
            replacement: '新句子',
            related_edits: [
              {
                path: '/docs/plan.md',
                quote: '第三段',
                summary: '后面也要跟着改',
                replacement: '新的第三段',
              },
            ],
          },
        ],
      ])
    );
    expect(built.hunks).toHaveLength(2);
    expect(built.hunks.some((hunk) => hunk.related?.length === 1)).toBe(true);
    expect(built.conflicts).toEqual([]);
  });

  it('reports a related edit that targets another document', () => {
    const base = '第一段\n旧句子\n第三段';
    const built = buildReviewSessionHunks(
      session(base),
      [annotation(base, '旧句子', 'a')],
      new Map([
        [
          'a',
          {
            id: 'a',
            summary: '改',
            replacement: '新句子',
            related_edits: [
              {
                path: '/docs/other.md',
                quote: '第三段',
                summary: '别处',
                replacement: '新的第三段',
              },
            ],
          },
        ],
      ])
    );
    expect(built.conflicts).toHaveLength(1);
  });

  it('reports a replacement that overlaps an earlier one', () => {
    const base = '开头\n重复的文字\n结尾';
    const built = buildReviewSessionHunks(
      session(base),
      [annotation(base, '重复的文字', 'a'), annotation(base, '重复的文字', 'b')],
      new Map([
        ['a', { id: 'a', summary: '第一处', replacement: '第一版' }],
        ['b', { id: 'b', summary: '第二处', replacement: '第二版' }],
      ])
    );
    expect(built.hunks).toHaveLength(1);
    expect(built.conflicts).toHaveLength(1);
    expect(built.conflicts[0]?.annotationId).toBe('b');
  });

  it('applies a hunk to the draft text', () => {
    const base = '第一段\n旧句子\n第三段';
    const built = buildReviewSessionHunks(
      session(base),
      [annotation(base, '旧句子', 'a')],
      new Map([['a', { id: 'a', summary: '改', replacement: '新句子' }]])
    );
    const hunk = built.hunks[0]!;
    expect(applyReviewHunk(built, hunk, base)).toEqual({
      text: '第一段\n新句子\n第三段',
    });
  });

  it('accounts for an accepted insertion before a later hunk', () => {
    const base = 'a\nb\nc';
    const first: ReviewHunk = {
      id: 'first',
      path: '/docs/plan.md',
      oldStart: 0,
      oldLines: [],
      newLines: ['x'],
      annotationIds: ['insert'],
      state: 'accepted',
    };
    const second: ReviewHunk = {
      id: 'second',
      path: '/docs/plan.md',
      oldStart: 1,
      oldLines: ['b'],
      newLines: ['B'],
      annotationIds: ['replace'],
      state: 'pending',
    };
    const review: ReviewSession = {
      ...session(base),
      hunks: [first, second],
    };
    expect(applyReviewHunk(review, second, 'a\nx\nb\nc')).toEqual({
      text: 'a\nx\nB\nc',
    });
  });

  it('refuses a hunk whose source text no longer exists', () => {
    const base = '第一段\n旧句子\n第三段';
    const hunk: ReviewHunk = {
      id: 'h',
      path: '/docs/plan.md',
      oldStart: 1,
      oldLines: ['旧句子'],
      newLines: ['新句子'],
      annotationIds: ['a'],
      state: 'pending',
    };
    const review: ReviewSession = { ...session(base), hunks: [hunk] };
    expect(applyReviewHunk(review, hunk, '完全不同\n的内容')).toEqual({
      error: '这段内容已经变化，无法自动应用。',
    });
  });
});
