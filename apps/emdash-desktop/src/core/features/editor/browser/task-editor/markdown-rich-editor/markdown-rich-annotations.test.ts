import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { markdownSelectionToSource, sourceQuotesToEditorRanges } from './markdown-rich-annotations';
import { splitMarkdownDocument } from './markdown-rich-codec';
import { createMarkdownRichExtensions } from './markdown-rich-extensions';

describe('Markdown rich annotation mapping', () => {
  const editors: Editor[] = [];

  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
  });

  it('maps a rich-text selection back to the exact Markdown source offsets', () => {
    const source = '# Heading\n\nParagraph with **bold** text.\n';
    const editor = createEditor(source);
    const range = findTextRange(editor, 'bold');

    const mapped = markdownSelectionToSource(
      editor,
      splitMarkdownDocument(source),
      range.start,
      range.end
    );

    expect(mapped).not.toBeNull();
    expect(mapped?.content).toBe(source);
    expect(mapped && mapped.content.slice(mapped.start, mapped.end)).toBe('bold');
  });

  it('maps selections without normalizing the original Markdown style', () => {
    const source = '_italic_ value.\n\n\nOther.\n';
    const editor = createEditor(source);
    const range = findTextRange(editor, 'italic');

    const mapped = markdownSelectionToSource(
      editor,
      splitMarkdownDocument(source),
      range.start,
      range.end
    );

    expect(mapped?.content).toBe(source);
    expect(mapped && mapped.content.slice(mapped.start, mapped.end)).toBe('italic');
    expect(mapped?.start).toBe(1);
  });

  it('maps the intended repeated source quote into the rich document', () => {
    const source = 'repeat first\n\nrepeat second\n';
    const editor = createEditor(source);
    const sourceStart = source.lastIndexOf('repeat');

    const [range] = sourceQuotesToEditorRanges(editor, source, [
      { id: 'annotation-2', quote: 'repeat', sourceStart, status: 'sent' },
    ]);

    expect(range).toMatchObject({ id: 'annotation-2', status: 'sent' });
    expect(editor.state.doc.textBetween(range!.start, range!.end)).toBe('repeat');
    expect(range!.start).toBeGreaterThan(findTextRange(editor, 'repeat').start);
  });

  function createEditor(source: string): Editor {
    const editor = new Editor({
      content: source,
      contentType: 'markdown',
      element: null,
      extensions: createMarkdownRichExtensions(),
    });
    editors.push(editor);
    return editor;
  }
});

function findTextRange(editor: Editor, query: string): { end: number; start: number } {
  let match: { end: number; start: number } | undefined;
  editor.state.doc.descendants((node, position) => {
    if (!node.isText || !node.text || match) return;
    const offset = node.text.indexOf(query);
    if (offset === -1) return;
    match = { start: position + offset, end: position + offset + query.length };
  });
  if (!match) throw new Error(`Text not found: ${query}`);
  return match;
}
