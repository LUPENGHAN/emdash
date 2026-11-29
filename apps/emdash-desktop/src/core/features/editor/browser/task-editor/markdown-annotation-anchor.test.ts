import { describe, expect, it } from 'vitest';
import { anchorMarkdown, locateMarkdownAnchor } from './markdown-annotation-anchor';

describe('Markdown annotation anchors', () => {
  it('keeps the exact selected occurrence when the revision matches', () => {
    const text = '待确认\n已确认\n待确认';
    const start = text.lastIndexOf('待确认');
    expect(locateMarkdownAnchor(text, anchorMarkdown(text, start, text.length), true)).toBe(start);
  });

  it('relocates a shifted selection with context, but declines an ambiguous match', () => {
    const text = '开头\n需要改的文字\n末尾';
    const anchor = anchorMarkdown(text, 3, 9);
    expect(locateMarkdownAnchor(`新标题\n${text}`, anchor, false)).toBe(7);
    expect(locateMarkdownAnchor(`${text}\n${text}`, anchor, false)).toBeNull();
    expect(locateMarkdownAnchor('另外一版', anchor, false)).toBeNull();
  });
});
