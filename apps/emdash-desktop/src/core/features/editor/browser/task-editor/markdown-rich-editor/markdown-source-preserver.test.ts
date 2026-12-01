import { describe, expect, it } from 'vitest';
import { splitMarkdownDocument } from './markdown-rich-codec';
import { createMarkdownSourcePreserver } from './markdown-source-preserver';

describe('Markdown source preserver', () => {
  it('changes content without canonicalizing emphasis markers', () => {
    const source = 'Text with _old_ value.\n\nOther.\n';
    const preserver = createMarkdownSourcePreserver(
      splitMarkdownDocument(source),
      'Text with *old* value.\n\nOther.\n'
    );
    expect(preserver?.apply('Text with *new* value.\n\nOther.\n')).toBe(
      'Text with _new_ value.\n\nOther.\n'
    );
  });

  it('keeps list continuation indentation outside the edit', () => {
    const source = '- item\n  continuation old\n- next\n';
    const preserver = createMarkdownSourcePreserver(
      splitMarkdownDocument(source),
      '- item\ncontinuation old\n- next\n'
    );
    expect(preserver?.apply('- item\ncontinuation new\n- next\n')).toBe(
      '- item\n  continuation new\n- next\n'
    );
  });

  it('preserves extra blank lines while editing later content', () => {
    const source = 'First.\n\n\nSecond old.\n';
    const preserver = createMarkdownSourcePreserver(
      splitMarkdownDocument(source),
      'First.\n\nSecond old.\n'
    );
    expect(preserver?.apply('First.\n\nSecond new.\n')).toBe('First.\n\n\nSecond new.\n');
  });

  it('removes the original marker when a normalized mark is toggled off', () => {
    const source = '_italic_\n';
    const preserver = createMarkdownSourcePreserver(splitMarkdownDocument(source), '*italic*\n');
    expect(preserver?.apply('italic\n')).toBe('italic\n');
  });

  it('preserves front matter and CRLF line endings', () => {
    const source = '---\r\ntitle: Test\r\n---\r\nText _old_.\r\n';
    const document = splitMarkdownDocument(source);
    const preserver = createMarkdownSourcePreserver(document, 'Text *old*.\n');
    expect(preserver?.apply('Text *new*.\n')).toBe('---\r\ntitle: Test\r\n---\r\nText _new_.\r\n');
  });
});
