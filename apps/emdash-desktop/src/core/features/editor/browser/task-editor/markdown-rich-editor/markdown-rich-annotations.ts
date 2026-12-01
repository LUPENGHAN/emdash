import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { MarkdownDocumentParts } from './markdown-rich-codec';
import { createMarkdownSourcePreserver } from './markdown-source-preserver';

export type MarkdownRichAnnotationRange = Readonly<{
  end: number;
  id: string;
  start: number;
  status: string;
}>;

const decorationKey = new PluginKey<DecorationSet>('markdown-rich-annotations');
const decorationMeta = 'markdown-rich-annotation-ranges';

export const MarkdownRichAnnotations = Extension.create({
  name: 'markdownRichAnnotations',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: decorationKey,
        state: {
          init: () => DecorationSet.empty,
          apply(transaction, value) {
            const ranges = transaction.getMeta(decorationMeta) as
              | readonly MarkdownRichAnnotationRange[]
              | undefined;
            if (ranges) {
              return DecorationSet.create(
                transaction.doc,
                ranges
                  .filter((range) => range.end > range.start)
                  .map((range) =>
                    Decoration.inline(range.start, range.end, {
                      class: 'markdown-annotation-mark',
                      'data-annotation-id': range.id,
                      'data-annotation-status': range.status,
                    })
                  )
              );
            }
            return value.map(transaction.mapping, transaction.doc);
          },
        },
        props: {
          decorations: (state) => decorationKey.getState(state),
        },
      }),
    ];
  },
});

export function setMarkdownRichAnnotationRanges(
  editor: Editor,
  ranges: readonly MarkdownRichAnnotationRange[]
): void {
  editor.view.dispatch(editor.state.tr.setMeta(decorationMeta, ranges));
}

export function markdownSelectionToSource(
  editor: Editor,
  document: MarkdownDocumentParts,
  from: number,
  to: number
): { content: string; end: number; start: number } | null {
  if (to <= from) return null;
  const nonce = Math.random().toString(36).slice(2);
  const startToken = `EMDASHANNOTATIONSTART${nonce.toUpperCase()}`;
  const endToken = `EMDASHANNOTATIONEND${nonce.toUpperCase()}`;
  const startMarks = editor.state.doc.resolve(from).marks();
  const endMarks = editor.state.doc.resolve(to).marks();
  const transaction = editor.state.tr
    .insert(to, editor.schema.text(endToken, endMarks))
    .insert(from, editor.schema.text(startToken, startMarks));
  const canonical = editor.getMarkdown();
  const markedCanonical = editor.storage.markdown.manager.serialize(transaction.doc.toJSON());
  const marked = createMarkdownSourcePreserver(document, canonical)?.apply(markedCanonical);
  if (marked === null || marked === undefined) return null;
  const start = marked.indexOf(startToken);
  const endWithToken = marked.indexOf(endToken, start + startToken.length);
  if (start === -1 || endWithToken === -1) return null;
  const content = marked.replace(startToken, '').replace(endToken, '');
  let mappedStart = start;
  let mappedEnd = endWithToken - startToken.length;
  const selectedText = editor.state.doc.textBetween(from, to, '\n');
  const selectedTextOffset = content.slice(mappedStart, mappedEnd).indexOf(selectedText);
  if (selectedText && selectedTextOffset !== -1) {
    mappedStart += selectedTextOffset;
    mappedEnd = mappedStart + selectedText.length;
  }
  return { content, start: mappedStart, end: mappedEnd };
}

export function sourceQuotesToEditorRanges(
  editor: Editor,
  source: string,
  marks: readonly {
    id: string;
    quote: string;
    sourceStart: number;
    status: string;
  }[]
): MarkdownRichAnnotationRange[] {
  const flat = flattenEditorText(editor);
  return marks.flatMap((mark) => {
    if (!mark.quote || /[\r\n]/.test(mark.quote)) return [];
    const sourceOrdinal = occurrenceOrdinal(mark.quote, mark.sourceStart, source);
    const flatStart = nthIndexOf(flat.text, mark.quote, sourceOrdinal);
    if (flatStart === -1) return [];
    const start = flat.positions[flatStart];
    const last = flat.positions[flatStart + mark.quote.length - 1];
    if (start === undefined || last === undefined) return [];
    return [{ id: mark.id, status: mark.status, start, end: last + 1 }];
  });
}

function flattenEditorText(editor: Editor): { positions: number[]; text: string } {
  let text = '';
  const positions: number[] = [];
  let sawTextBlock = false;
  editor.state.doc.descendants((node, position) => {
    if (node.isTextblock) {
      if (sawTextBlock) {
        text += '\n';
        positions.push(position);
      }
      sawTextBlock = true;
      return true;
    }
    if (!node.isText || !node.text) return true;
    for (let index = 0; index < node.text.length; index += 1) {
      text += node.text[index];
      positions.push(position + index);
    }
    return false;
  });
  return { positions, text };
}

function occurrenceOrdinal(quote: string, start: number, source: string): number {
  let ordinal = 0;
  let index = source.indexOf(quote);
  while (index !== -1 && index < start) {
    ordinal += 1;
    index = source.indexOf(quote, index + Math.max(1, quote.length));
  }
  return ordinal;
}

function nthIndexOf(content: string, query: string, ordinal: number): number {
  let index = -1;
  for (let count = 0; count <= ordinal; count += 1) {
    index = content.indexOf(query, index + 1);
    if (index === -1) return -1;
  }
  return index;
}
