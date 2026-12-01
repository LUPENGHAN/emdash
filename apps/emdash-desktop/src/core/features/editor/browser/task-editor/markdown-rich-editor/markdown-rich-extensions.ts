import { TableKit } from '@tiptap/extension-table';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import { Markdown } from '@tiptap/markdown';
import { StarterKit } from '@tiptap/starter-kit';
import { MarkdownRichAnnotations } from './markdown-rich-annotations';
import { MarkdownRichCodeBlock } from './markdown-rich-code-block';
import { MarkdownRichImage } from './markdown-rich-image';

/** The supported Markdown schema. Keep additions behind round-trip fixtures. */
export function createMarkdownRichExtensions() {
  return [
    StarterKit.configure({
      codeBlock: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: { openOnClick: false },
    }),
    Markdown.configure({ markedOptions: { gfm: true } }),
    MarkdownRichCodeBlock,
    MarkdownRichImage,
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    MarkdownRichAnnotations,
  ];
}
