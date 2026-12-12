import '@emdash/ui/style.css';
import '@renderer/index.css';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { setMarkdownPreviewTheme } from '@core/features/editor/browser/renderers/markdown-preview-theme';
import { FileContentPreview } from '@core/features/editor/browser/task-editor/file-content-preview';
import { FileContentToolbar } from '@core/features/editor/browser/task-editor/file-content-toolbar';

const mocks = vi.hoisted(() => ({
  readImageFile: vi.fn(async () => ({
    success: true,
    data: { dataUrl: 'data:image/png;base64,rich-image', truncated: false },
  })),
  replaceOffsets: vi.fn(
    (_next: string, _start: number, _end: number, _expected: string, _path: string) => true
  ),
  reportSelection: vi.fn(),
  saveCurrentFile: vi.fn(),
}));

vi.mock('@core/features/files/api/browser/file-content', () => ({
  readImageFile: mocks.readImageFile,
}));

vi.mock('@core/features/editor/browser/task-editor/editor-provider', () => ({
  useEditorContext: () => ({
    replaceOffsets: mocks.replaceOffsets,
    reportSelection: mocks.reportSelection,
    saveCurrentFile: mocks.saveCurrentFile,
  }),
}));

vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ taskId: 'task-1' }),
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/workspace' }),
}));

vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: vi.fn() } }),
}));

vi.mock('@core/primitives/external-links/browser', () => ({
  useMarkdownLinkOpener: () => vi.fn(),
}));

vi.mock('@core/features/editor/browser/task-editor/markdown-annotation-store', () => ({
  useAnnotations: () => [],
}));

vi.mock('@core/features/editor/browser/renderers/markdown-renderer', () => ({
  MarkdownEditorRenderer: () => <div data-testid="safe-preview">safe preview</div>,
}));

import { MarkdownRichSurface } from '@core/features/editor/browser/task-editor/markdown-rich-editor/markdown-rich-surface';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('Markdown rich editor', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    mocks.replaceOffsets.mockClear();
    mocks.reportSelection.mockClear();
    mocks.saveCurrentFile.mockClear();
    localStorage.removeItem('emdash.markdown-preview-theme-v2');
    document.documentElement.classList.add('emlight');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.documentElement.classList.remove('emlight');
  });

  it('edits a paragraph as Markdown through the shared buffer seam', async () => {
    const tab = fakeTab('Paragraph.\n');
    await act(async () => root.render(<MarkdownRichSurface tab={tab} />));

    const editor = host.querySelector('[data-markdown-rich-editor="true"]');
    expect(editor?.getAttribute('role')).toBe('textbox');
    expect(editor?.getAttribute('aria-multiline')).toBe('true');

    const block = host.querySelector<HTMLSelectElement>('select[aria-label="段落格式"]')!;
    await act(async () => {
      block.value = 'h2';
      block.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(mocks.replaceOffsets).toHaveBeenCalledWith(
        '## Paragraph.\n',
        0,
        'Paragraph.\n'.length,
        'Paragraph.\n',
        '/workspace/README.md'
      );
    });
  });

  it('opens independent preview and returns to editable rich text from the toolbar', async () => {
    const view = observable.box<'rich' | 'preview' | 'source'>('rich');
    const tab = Object.assign(fakeTab('# Topic\n'), {
      fileKind: 'markdown' as const,
      setViewMode: (mode: 'rich' | 'preview' | 'source') => runInAction(() => view.set(mode)),
    });
    Object.defineProperty(tab, 'viewMode', { get: () => view.get() });
    await act(async () =>
      root.render(
        <>
          <FileContentToolbar
            tab={tab}
            canToggle
            importingImages={false}
            onImportImages={() => {}}
          />
          <FileContentPreview tab={tab} />
        </>
      )
    );
    await act(async () => findButton('预览').click());
    expect(view.get()).toBe('preview');
    expect(host.querySelector('[data-testid="safe-preview"]')).not.toBeNull();
    await act(async () => findButton('富文本').click());
    expect(host.querySelector('[data-markdown-rich-editor]')).not.toBeNull();
    expect(mocks.replaceOffsets).not.toHaveBeenCalled();
  });

  it('turns a leading Markdown heading marker into a heading', async () => {
    const source = 'Paragraph.\n';
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));
    setSelection(host.querySelector('p')?.firstChild, 0);
    await act(async () => {
      await userEvent.keyboard('# ');
    });

    await vi.waitFor(() => {
      expect(lastReplacement()).toBe('# Paragraph.\n');
    });
    expect(host.querySelector('h1')?.textContent).toBe('Paragraph.');
    expect(host.querySelector('nav[aria-label="大纲"]')?.textContent).toContain('Paragraph.');
  });

  it('places the editable caret in the second matching heading', async () => {
    host.style.width = '1100px';
    await act(async () =>
      root.render(<MarkdownRichSurface tab={fakeTab('# Topic\n\n## Topic\n')} />)
    );
    const links = host.querySelectorAll<HTMLButtonElement>('nav[aria-label="大纲"] li button');
    expect([...links].map((button) => button.textContent)).toEqual(['Topic', 'Topic']);
    await act(async () => links[1]!.click());
    await vi.waitFor(() =>
      expect(host.querySelector('h2')?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true
      )
    );
    expect(links[1]!.getAttribute('aria-current')).toBe('location');
  });

  it.each([
    ['- ', 'ul', '- Paragraph.\n'],
    ['> ', 'blockquote', '> Paragraph.\n'],
  ])('applies the %s Markdown block shortcut', async (shortcut, selector, markdown) => {
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab('Paragraph.\n')} />));
    setSelection(host.querySelector('p')?.firstChild, 0);

    await act(async () => userEvent.keyboard(shortcut));

    await vi.waitFor(() => expect(lastReplacement()).toBe(markdown));
    expect(host.querySelector(selector)?.textContent).toBe('Paragraph.');
  });

  it('applies bold to the current rich-text selection', async () => {
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab('Paragraph.\n')} />));
    setSelection(host.querySelector('p')?.firstChild, 0, 'Paragraph'.length);
    await vi.waitFor(() => {
      expect(mocks.reportSelection.mock.calls.find(([selection]) => selection)?.[0]).toMatchObject({
        start: 0,
        end: 'Paragraph'.length,
      });
    });

    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('button[aria-label="加粗"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await vi.waitFor(() => expect(lastReplacement()).toBe('**Paragraph**.\n'));
    expect(host.querySelector('strong')?.textContent).toBe('Paragraph');
  });

  it('edits a normalized document without rewriting its original Markdown style', async () => {
    const source = '_Old_ value.\n\n\nOther.\n';
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));
    const text = host.querySelector('em')?.firstChild;
    setSelection(text, 0, 'Old'.length);
    await vi.waitFor(() => {
      expect(mocks.reportSelection.mock.calls.find(([selection]) => selection)?.[0]).toMatchObject({
        start: 1,
        end: 4,
      });
    });

    await act(async () => userEvent.keyboard('New'));

    await vi.waitFor(() => expect(lastReplacement()).toBe('_New_ value.\n\n\nOther.\n'));
  });

  it('uses the selected Markdown theme in editable mode', async () => {
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab('# Heading\n')} />));
    expect(host.querySelector('.markdown-document--catppuccin')).not.toBeNull();
    await act(async () => setMarkdownPreviewTheme('dracula'));
    await vi.waitFor(() => {
      expect(host.querySelector('.markdown-document--dracula')).not.toBeNull();
    });
  });

  it('shows heading hierarchy, list markers, and inline emphasis', async () => {
    const source = '# Heading\n\n## Section\n\n* First\n* **Second**\n';
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));

    const headingOne = host.querySelector('h1')!;
    const headingTwo = host.querySelector('h2')!;
    const list = host.querySelector('ul')!;
    const strong = host.querySelector('strong')!;

    expect(getComputedStyle(list).listStyleType).toBe('disc');
    expect(parseFloat(getComputedStyle(headingOne).fontSize)).toBeGreaterThan(
      parseFloat(getComputedStyle(headingTwo).fontSize)
    );
    expect(Number(getComputedStyle(strong).fontWeight)).toBeGreaterThanOrEqual(700);
    expect(list.textContent).toContain('First');
    expect(strong.textContent).toBe('Second');
  });

  it('renders Mermaid fences as diagrams while ordinary code remains editable', async () => {
    const source = [
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
    ].join('\n');
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));

    await vi.waitFor(() => {
      const diagram = host.querySelector(
        '[data-markdown-rich-mermaid="true"] [aria-label="Expand Mermaid diagram preview"] svg'
      );
      expect(diagram).not.toBeNull();
    });
    expect(host.querySelector('pre code.language-ts')?.textContent).toBe('const answer = 42;');
    expect(findButton('编辑图源码')).toBeVisible();
  });

  it('edits Mermaid source in place and returns focus to the view toggle', async () => {
    const source = ['```mermaid', 'flowchart LR', '  A --> B', '```', ''].join('\n');
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));
    await vi.waitFor(() => {
      expect(
        host.querySelector(
          '[data-markdown-rich-mermaid="true"] [aria-label="Expand Mermaid diagram preview"] svg'
        )
      ).not.toBeNull();
    });
    const initialDiagram = host.querySelector(
      '[data-markdown-rich-mermaid="true"] [aria-label="Expand Mermaid diagram preview"] svg'
    )?.innerHTML;
    mocks.replaceOffsets.mockClear();

    const editButton = findButton('编辑图源码');
    await act(async () => {
      editButton.click();
      await nextAnimationFrame();
    });
    const sourceCode = host.querySelector<HTMLElement>(
      '[data-markdown-rich-mermaid="true"] code.language-mermaid'
    )!;
    await vi.waitFor(() => {
      expect(sourceCode.closest('pre')?.classList.contains('hidden')).toBe(false);
      expect(sourceCode.contains(window.getSelection()?.anchorNode ?? null)).toBe(true);
    });
    expect(mocks.replaceOffsets).not.toHaveBeenCalled();

    const sourceText = firstTextDescendant(sourceCode);
    expect(sourceText).toBeInstanceOf(Text);
    const editableSource = sourceText?.textContent ?? '';
    await act(async () => {
      setSelection(sourceText, editableSource.lastIndexOf('B'), editableSource.length);
    });
    await act(async () => userEvent.keyboard('C'));

    await vi.waitFor(() => {
      expect(lastReplacement()).toBe(source.replace('A --> B', 'A --> C'));
    });
    const viewButton = findButton('查看图');
    await act(async () => {
      viewButton.click();
      await nextAnimationFrame();
    });
    await vi.waitFor(() => {
      const diagram = host.querySelector(
        '[data-markdown-rich-mermaid="true"] [aria-label="Expand Mermaid diagram preview"] svg'
      );
      expect(diagram?.innerHTML).not.toBe(initialDiagram);
      expect(sourceCode.textContent).toContain('A --> C');
      expect(document.activeElement).toBe(viewButton);
    });
  });

  it('isolates an invalid Mermaid block and keeps its source available', async () => {
    const source = [
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```mermaid',
      'not a diagram %%%',
      '```',
      '',
    ].join('\n');
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));

    await vi.waitFor(() => {
      const blocks = host.querySelectorAll('[data-markdown-rich-mermaid="true"]');
      expect(blocks).toHaveLength(2);
      expect(
        blocks[0]?.querySelector('[aria-label="Expand Mermaid diagram preview"] svg')
      ).not.toBeNull();
      expect(blocks[1]?.querySelector('[role="alert"]')?.textContent).toContain(
        'Unable to render Mermaid diagram.'
      );
      expect(blocks[1]?.textContent).toContain('not a diagram %%%');
    });
  });

  it('saves through the existing file command from the rich editor', async () => {
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab('Paragraph.\n')} />));
    const editor = host.querySelector<HTMLElement>('[data-markdown-rich-editor="true"]')!;

    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 's', metaKey: true, cancelable: true })
      );
    });

    expect(mocks.saveCurrentFile).toHaveBeenCalledOnce();
  });

  it('renders workspace-relative images inside the rich document', async () => {
    await act(async () =>
      root.render(<MarkdownRichSurface tab={fakeTab('![diagram](./diagram.png)\n')} />)
    );

    await vi.waitFor(() => {
      const image = host.querySelector<HTMLImageElement>('img[alt="diagram"]');
      expect(image?.src).toBe('data:image/png;base64,rich-image');
    });
  });

  it('reports a rich DOM selection with exact Markdown source offsets', async () => {
    const source = 'Paragraph with **bold text**.\n';
    await act(async () => root.render(<MarkdownRichSurface tab={fakeTab(source)} />));
    const text = host.querySelector('strong')?.firstChild;
    expect(text).toBeInstanceOf(Text);

    await act(async () => {
      const range = document.createRange();
      range.setStart(text!, 0);
      range.setEnd(text!, 'bold'.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });

    await vi.waitFor(() => {
      const snapshot = mocks.reportSelection.mock.calls.find(([value]) => value)?.[0];
      expect(snapshot).toMatchObject({
        content: source,
        start: source.indexOf('bold'),
        end: source.indexOf('bold') + 'bold'.length,
      });
    });
  });

  it('keeps unsupported Markdown in safe preview without a third mode', async () => {
    const tab = fakeTab('Paragraph with <span>HTML</span>.\n');
    await act(async () => root.render(<MarkdownRichSurface tab={tab} />));
    expect(host.querySelector('[data-testid="safe-preview"]')).not.toBeNull();
    expect(host.textContent).toContain('文档包含 HTML、JSX 或 MDX');
    expect(tab.setViewMode).not.toHaveBeenCalled();
  });
});

function fakeTab(content: string): FileTabResource {
  return {
    bufferText: () => content,
    bufferVersion: 1,
    path: '/workspace/README.md',
    readOnly: false,
    setViewMode: vi.fn(),
  } as unknown as FileTabResource;
}

function setSelection(startNode: Node | null | undefined, start: number, end = start) {
  expect(startNode).toBeInstanceOf(Text);
  const range = document.createRange();
  range.setStart(startNode!, start);
  range.setEnd(startNode!, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}

function lastReplacement(): string | undefined {
  return mocks.replaceOffsets.mock.calls.at(-1)?.[0];
}

function findButton(label: string): HTMLButtonElement {
  const button = [...hostButtons()].find((candidate) => candidate.textContent === label);
  expect(button).toBeInstanceOf(HTMLButtonElement);
  return button!;
}

function hostButtons(): NodeListOf<HTMLButtonElement> {
  return document.querySelectorAll('button');
}

function firstTextDescendant(element: Element): Text | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
