import { Editor } from '@tiptap/core';
import { createMarkdownRichExtensions } from './markdown-rich-extensions';
import { createMarkdownSourcePreserver } from './markdown-source-preserver';

export const MARKDOWN_RICH_MAX_BYTES = 600 * 1024;

export type MarkdownRichUnsupportedReason =
  | 'html'
  | 'footnotes'
  | 'reference-links'
  | 'mixed-line-endings'
  | 'source-map-failed'
  | 'parse-failed';

export type MarkdownRichDecision =
  | { kind: 'editable'; document: MarkdownDocumentParts }
  | { kind: 'safe-preview'; reason: 'readonly' | MarkdownRichUnsupportedReason }
  | { kind: 'source-fallback'; reason: 'too-large' };

export type MarkdownDocumentParts = Readonly<{
  body: string;
  frontMatter: string;
  lineEnding: '\n' | '\r\n';
  trailingNewline: boolean;
}>;

const encoder = new TextEncoder();

export function checkMarkdownRichEligibility(
  source: string,
  readOnly = false
): MarkdownRichDecision {
  if (encoder.encode(source).byteLength > MARKDOWN_RICH_MAX_BYTES) {
    return { kind: 'source-fallback', reason: 'too-large' };
  }
  if (hasMixedLineEndings(source)) {
    return { kind: 'safe-preview', reason: 'mixed-line-endings' };
  }

  const document = splitMarkdownDocument(source);
  const unsupported = unsupportedReason(document.body);
  if (unsupported) return { kind: 'safe-preview', reason: unsupported };

  let canonicalBody: string;
  try {
    canonicalBody = canonicalMarkdownBody(document);
  } catch {
    return { kind: 'safe-preview', reason: 'parse-failed' };
  }
  if (!createMarkdownSourcePreserver(document, canonicalBody)) {
    return { kind: 'safe-preview', reason: 'source-map-failed' };
  }
  if (readOnly) return { kind: 'safe-preview', reason: 'readonly' };
  return { kind: 'editable', document };
}

export function splitMarkdownDocument(source: string): MarkdownDocumentParts {
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = source.endsWith(lineEnding);
  const firstLineEnd = source.indexOf(lineEnding);
  if (firstLineEnd === -1) {
    return { body: source, frontMatter: '', lineEnding, trailingNewline };
  }

  const delimiter = source.slice(0, firstLineEnd);
  if (delimiter !== '---' && delimiter !== '+++') {
    return { body: source, frontMatter: '', lineEnding, trailingNewline };
  }

  let lineStart = firstLineEnd + lineEnding.length;
  while (lineStart <= source.length) {
    const nextLineEnd = source.indexOf(lineEnding, lineStart);
    const lineEnd = nextLineEnd === -1 ? source.length : nextLineEnd;
    if (source.slice(lineStart, lineEnd) === delimiter) {
      const bodyStart = nextLineEnd === -1 ? lineEnd : nextLineEnd + lineEnding.length;
      return {
        body: source.slice(bodyStart),
        frontMatter: source.slice(0, bodyStart),
        lineEnding,
        trailingNewline,
      };
    }
    if (nextLineEnd === -1) break;
    lineStart = nextLineEnd + lineEnding.length;
  }

  return { body: source, frontMatter: '', lineEnding, trailingNewline };
}

export function serializeMarkdownDocument(
  markdownBody: string,
  document: MarkdownDocumentParts
): string {
  const originalBody = document.body.replaceAll('\r\n', '\n');
  let normalizedBody = preserveOriginalLineStyle(
    preserveUnchangedTables(markdownBody.replaceAll('\r\n', '\n'), originalBody),
    originalBody
  );
  if (normalizedBody.startsWith('\n|') && originalBody.startsWith('|')) {
    normalizedBody = normalizedBody.slice(1);
  }
  let body = normalizedBody.replaceAll('\n', document.lineEnding);
  while (body.endsWith(document.lineEnding)) body = body.slice(0, -document.lineEnding.length);
  if (document.trailingNewline && body) body += document.lineEnding;
  return document.frontMatter + body;
}

function preserveOriginalLineStyle(output: string, original: string): string {
  const outputLines = output.replace(/\n$/, '').split('\n');
  const originalLines = original.replace(/\n$/, '').split('\n');
  if (outputLines.length !== originalLines.length) return output;

  return outputLines
    .map((outputLine, index) => {
      const originalLine = originalLines[index]!;
      if (lineStyleSignature(outputLine) === lineStyleSignature(originalLine)) {
        return originalLine;
      }

      const outputBullet = outputLine.match(/^(\s*)[-+*](\s+(?:\[[ xX]\]\s+)?)/);
      const originalBullet = originalLine.match(/^(\s*)[-+*](\s+(?:\[[ xX]\]\s+)?)/);
      if (outputBullet && originalBullet && outputBullet[1] === originalBullet[1]) {
        return (
          originalLine.slice(0, originalBullet[0].length) + outputLine.slice(outputBullet[0].length)
        );
      }

      const outputOrdered = outputLine.match(/^(\s*\d+)[.)](\s+)/);
      const originalOrdered = originalLine.match(/^(\s*\d+)[.)](\s+)/);
      if (outputOrdered && originalOrdered && outputOrdered[1] === originalOrdered[1]) {
        return (
          originalLine.slice(0, originalOrdered[0].length) +
          outputLine.slice(outputOrdered[0].length)
        );
      }
      return outputLine;
    })
    .join('\n');
}

function lineStyleSignature(line: string): string {
  return line
    .replace(/^(\s*)[+*](\s+(?:\[[ xX]\]\s+)?)/, '$1-$2')
    .replace(/^(\s*\d+)\)(\s+)/, '$1.$2');
}

function preserveUnchangedTables(output: string, original: string): string {
  const outputTables = markdownTableBlocks(output);
  const originalTables = markdownTableBlocks(original);
  let result = output;
  for (let index = Math.min(outputTables.length, originalTables.length) - 1; index >= 0; index--) {
    const next = outputTables[index]!;
    const before = originalTables[index]!;
    if (tableSignature(next.text) !== tableSignature(before.text)) continue;
    result =
      result.slice(0, next.envelopeStart) +
      original.slice(before.envelopeStart, before.envelopeEnd) +
      result.slice(next.envelopeEnd);
  }
  return result;
}

function markdownTableBlocks(
  source: string
): { end: number; envelopeEnd: number; envelopeStart: number; start: number; text: string }[] {
  const lines = source.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const blocks: {
    end: number;
    envelopeEnd: number;
    envelopeStart: number;
    start: number;
    text: string;
  }[] = [];
  for (let line = 1; line < lines.length; line += 1) {
    if (!isTableDelimiter(lines[line]!)) continue;
    const startLine = line - 1;
    let endLine = line + 1;
    while (endLine < lines.length && lines[endLine]!.includes('|') && lines[endLine]!.trim()) {
      endLine += 1;
    }
    let envelopeStartLine = startLine;
    while (envelopeStartLine > 0 && !lines[envelopeStartLine - 1]!.trim()) {
      envelopeStartLine -= 1;
    }
    let envelopeEndLine = endLine;
    while (envelopeEndLine < lines.length && !lines[envelopeEndLine]!.trim()) {
      envelopeEndLine += 1;
    }
    const start = offsets[startLine]!;
    const end = endLine < lines.length ? offsets[endLine]! : source.length;
    blocks.push({
      start,
      end,
      envelopeStart: offsets[envelopeStartLine]!,
      envelopeEnd: envelopeEndLine < lines.length ? offsets[envelopeEndLine]! : source.length,
      text: source.slice(start, end),
    });
    line = endLine - 1;
  }
  return blocks;
}

function isTableDelimiter(line: string): boolean {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length > 1 && cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
}

function tableSignature(table: string): string {
  return table
    .trim()
    .split('\n')
    .filter((_, index) => index !== 1)
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim())
        .join('|')
    )
    .join('\n');
}

function canonicalMarkdownBody(document: MarkdownDocumentParts): string {
  const editor = new Editor({
    content: document.body,
    contentType: 'markdown',
    element: null,
    extensions: createMarkdownRichExtensions(),
  });
  try {
    return editor.getMarkdown();
  } finally {
    editor.destroy();
  }
}

function hasMixedLineEndings(source: string): boolean {
  return source.includes('\r\n') && source.replaceAll('\r\n', '').includes('\n');
}

function unsupportedReason(body: string): MarkdownRichUnsupportedReason | null {
  const prose = stripMarkdownCode(body);
  if (/<!--|<\/?[A-Za-z][\w.:-]*(?:\s[^<>]*)?\/?>/.test(prose)) return 'html';
  if (/^\[\^[^\]]+\]:\s+/m.test(prose)) return 'footnotes';
  if (/^\[[^\]]+\]:\s+\S+/m.test(prose)) return 'reference-links';
  return null;
}

function stripMarkdownCode(content: string): string {
  let result = '';
  let activeFence: '`' | '~' | null = null;
  for (const line of content.split('\n')) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1]![0] as '`' | '~';
      activeFence = activeFence === marker ? null : marker;
      result += '\n';
      continue;
    }
    result += activeFence ? '\n' : `${line.replace(/`+[^`\n]*`+/g, '')}\n`;
  }
  return result;
}
