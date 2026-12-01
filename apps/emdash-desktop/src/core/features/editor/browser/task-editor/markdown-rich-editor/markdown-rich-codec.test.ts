import { describe, expect, it } from 'vitest';
import {
  checkMarkdownRichEligibility,
  serializeMarkdownDocument,
  splitMarkdownDocument,
} from './markdown-rich-codec';

describe('Markdown rich codec', () => {
  it.each([
    [
      'headings and marks',
      '# Heading\n\nParagraph with **bold**, *italic*, ~~strike~~ and `code`.\n',
    ],
    ['canonical lists', '- one\n- two\n\n1. first\n2. second\n'],
    ['alternate list markers', '* one\n* two\n\n1) first\n2) second\n'],
    ['tasks', '- [ ] todo\n- [x] done\n'],
    ['quotes and code', '> quote\n\n---\n\n```ts\nconst value = 1;\n```\n'],
    ['links and images', '[link](./file.md)\n\n![alt](./image.png)\n'],
    ['tables', '| A | B |\n| --- | --- |\n| 1 | 2 |\n'],
    ['tables between prose', 'Before.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter.\n'],
    ['list continuation indentation', '- item\n  continuation\n- next\n'],
    ['alternate emphasis and extra blank lines', '_italic_\n\n\nNext.\n'],
    ['literal underscores', 'The count_tokens operation stays literal.\n'],
    ['CRLF', '# Windows\r\n\r\nParagraph.\r\n'],
  ])('accepts byte-stable Markdown: %s', (_label, source) => {
    expect(checkMarkdownRichEligibility(source)).toMatchObject({ kind: 'editable' });
  });

  it.each([
    ['HTML', 'before <span>inside</span> after\n', 'html'],
    ['comments', 'before <!-- hidden --> after\n', 'html'],
    ['footnotes', 'Text[^1]\n\n[^1]: note\n', 'footnotes'],
    ['references', '[label][target]\n\n[target]: ./file.md\n', 'reference-links'],
    ['mixed endings', '# Heading\r\n\nParagraph\n', 'mixed-line-endings'],
  ])('safely previews %s', (_label, source, reason) => {
    expect(checkMarkdownRichEligibility(source)).toEqual({ kind: 'safe-preview', reason });
  });

  it('preserves front matter outside the rich editor', () => {
    const source = '---\ntitle: Example\n---\n# Heading\n';
    const decision = checkMarkdownRichEligibility(source);
    expect(decision.kind).toBe('editable');
    if (decision.kind !== 'editable') return;
    expect(decision.document.frontMatter).toBe('---\ntitle: Example\n---\n');
    expect(decision.document.body).toBe('# Heading\n');
  });

  it('restores line endings and the final newline', () => {
    const document = splitMarkdownDocument('# Heading\r\n');
    expect(serializeMarkdownDocument('# Changed', document)).toBe('# Changed\r\n');
  });

  it('routes read-only compatible documents to safe preview', () => {
    expect(checkMarkdownRichEligibility('# Heading\n', true)).toEqual({
      kind: 'safe-preview',
      reason: 'readonly',
    });
  });
});
