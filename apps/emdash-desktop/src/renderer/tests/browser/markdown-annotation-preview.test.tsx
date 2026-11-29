import { Markdown, type MarkdownAnnotationMark } from '@emdash/ui/react/components';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { readMarkdownPreviewRange } from '@core/features/editor/browser/task-editor/markdown-annotation-anchor';

function render(source: string, annotationMarks?: readonly MarkdownAnnotationMark[]) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(<Markdown content={source} sourceOffsets annotationMarks={annotationMarks} />)
  );
  return {
    host,
    cleanup: () => {
      root.unmount();
      host.remove();
    },
  };
}

it('maps the second rendered occurrence to its actual Markdown source position', () => {
  const source = '重复\n\n**重复**\n';
  const { host, cleanup } = render(source);
  try {
    const text = host.querySelector('strong span')?.firstChild;
    expect(text).toBeInstanceOf(Text);
    const range = document.createRange();
    range.setStart(text!, 0);
    range.setEnd(text!, 2);
    expect(readMarkdownPreviewRange(host, range)).toEqual({
      ok: true,
      start: source.lastIndexOf('重复'),
      end: source.lastIndexOf('重复') + 2,
    });
  } finally {
    cleanup();
  }
});

it('maps a selection that spans bold and plain text in the same paragraph', () => {
  const source = '前缀 **加粗** 后缀';
  const { host, cleanup } = render(source);
  try {
    const bold = host.querySelector('strong span')?.firstChild as Text;
    const plain = Array.from(host.querySelectorAll('p > span')).find(
      (span) => span.textContent === ' 后缀'
    )?.firstChild as Text;
    const range = document.createRange();
    range.setStart(bold, 0);
    range.setEnd(plain, 2);
    expect(readMarkdownPreviewRange(host, range)).toEqual({
      ok: true,
      start: source.indexOf('加粗'),
      end: source.indexOf(' 后缀') + 2,
    });
  } finally {
    cleanup();
  }
});

it('reports a selection crossing two blocks', () => {
  const source = '第一段\n\n第二段';
  const { host, cleanup } = render(source);
  try {
    const first = host.querySelector('p > span')?.firstChild as Text;
    const second = host.querySelectorAll('p > span')[1]?.firstChild as Text;
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(second, 2);
    expect(readMarkdownPreviewRange(host, range)).toEqual({ ok: false, reason: 'cross-block' });
  } finally {
    cleanup();
  }
});

it('wraps annotated ranges and keeps selection mapping inside them', () => {
  const source = '前缀 **加粗** 后缀';
  const start = source.indexOf('加粗');
  const end = source.indexOf(' 后缀') + 2;
  const { host, cleanup } = render(source, [{ id: 'a', start, end, status: 'draft' }]);
  try {
    const marks = host.querySelectorAll('mark[data-annotation-id="a"]');
    expect(marks).toHaveLength(2);
    expect(marks[0]?.textContent).toBe('加粗');
    expect(marks[1]?.textContent).toBe(' 后');
    const text = marks[0]?.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 2);
    expect(readMarkdownPreviewRange(host, range)).toEqual({
      ok: true,
      start: source.indexOf('加粗'),
      end: source.indexOf('加粗') + 2,
    });
  } finally {
    cleanup();
  }
});

it('reports text that has no source mapping', () => {
  const source = '说明 `代码` 结尾';
  const { host, cleanup } = render(source);
  try {
    const code = host.querySelector('code')?.firstChild as Text;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, 2);
    expect(readMarkdownPreviewRange(host, range)).toEqual({ ok: false, reason: 'unmappable' });
  } finally {
    cleanup();
  }
});
