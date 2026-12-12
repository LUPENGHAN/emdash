import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { assignHeadingIds, type MarkdownHeading } from './heading-ids';
import { sanitizeSchema } from './sanitize-schema';

// Keep original source positions for Monaco, including nested and raw HTML headings.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw)
  .use(rehypeSanitize, sanitizeSchema);

export function markdownSourceHeadings(source: string): MarkdownHeading[] {
  const tree = parser.runSync(parser.parse(source));
  return assignHeadingIds(tree, '');
}
