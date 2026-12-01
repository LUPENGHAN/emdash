export const markdownRichInsertEvent = 'emdash:markdown-rich-insert';

export type MarkdownRichInsertDetail = Readonly<{
  clientX?: number;
  clientY?: number;
  markdown: string;
  path: string;
}>;

export function insertIntoMarkdownRichEditor(detail: MarkdownRichInsertDetail): void {
  window.dispatchEvent(
    new CustomEvent<MarkdownRichInsertDetail>(markdownRichInsertEvent, { detail })
  );
}
