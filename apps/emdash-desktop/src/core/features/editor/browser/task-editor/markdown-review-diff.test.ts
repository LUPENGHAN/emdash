import { describe, expect, it } from 'vitest';
import { diffLineHunks } from './markdown-review-diff';

describe('line hunks', () => {
  it('groups a replacement into one hunk', () => {
    expect(diffLineHunks('a\nb\nc', 'a\nB\nc')).toEqual([
      { oldStart: 1, oldLines: ['b'], newLines: ['B'] },
    ]);
  });

  it('keeps an insertion at its insertion point', () => {
    expect(diffLineHunks('a\nc', 'a\nb\nc')).toEqual([
      { oldStart: 1, oldLines: [], newLines: ['b'] },
    ]);
  });

  it('keeps a deletion at its source line', () => {
    expect(diffLineHunks('a\nb\nc', 'a\nc')).toEqual([
      { oldStart: 1, oldLines: ['b'], newLines: [] },
    ]);
  });

  it('separates distant edits into distinct hunks', () => {
    expect(diffLineHunks('a\nb\nc\nd', 'A\nb\nC\nd')).toEqual([
      { oldStart: 0, oldLines: ['a'], newLines: ['A'] },
      { oldStart: 2, oldLines: ['c'], newLines: ['C'] },
    ]);
  });

  it('returns no hunks for identical text', () => {
    expect(diffLineHunks('same\ntext', 'same\ntext')).toEqual([]);
  });
});
