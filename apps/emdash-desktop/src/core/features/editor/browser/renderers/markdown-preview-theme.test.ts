/** @vitest-environment jsdom */
import { afterEach, expect, it } from 'vitest';
import { readMarkdownPreviewTheme, setMarkdownPreviewTheme } from './markdown-preview-theme';

afterEach(() => localStorage.removeItem('emdash.markdown-preview-theme-v2'));

it('defaults to Catppuccin and persists another Markdown reading theme', () => {
  expect(readMarkdownPreviewTheme()).toBe('catppuccin');

  setMarkdownPreviewTheme('one-dark');

  expect(readMarkdownPreviewTheme()).toBe('one-dark');
});
