import { useSyncExternalStore } from 'react';

export const MARKDOWN_PREVIEW_THEMES = [
  { id: 'catppuccin', label: 'Catppuccin 彩色' },
  { id: 'one-dark', label: 'One Dark 彩色' },
  { id: 'dracula', label: 'Dracula 彩色' },
  { id: 'emdash', label: 'Emdash 原始' },
] as const;

export type MarkdownPreviewTheme = (typeof MARKDOWN_PREVIEW_THEMES)[number]['id'];

const storageKey = 'emdash.markdown-preview-theme-v2';
const changedEvent = 'emdash:markdown-preview-theme';
const fallbackTheme: MarkdownPreviewTheme = 'catppuccin';

function isMarkdownPreviewTheme(value: string | null): value is MarkdownPreviewTheme {
  return MARKDOWN_PREVIEW_THEMES.some((theme) => theme.id === value);
}

export function readMarkdownPreviewTheme(): MarkdownPreviewTheme {
  if (typeof window === 'undefined') return fallbackTheme;
  try {
    const value = window.localStorage.getItem(storageKey);
    return isMarkdownPreviewTheme(value) ? value : fallbackTheme;
  } catch {
    return fallbackTheme;
  }
}

export function setMarkdownPreviewTheme(theme: MarkdownPreviewTheme): void {
  window.localStorage.setItem(storageKey, theme);
  window.dispatchEvent(new Event(changedEvent));
}

function subscribe(listener: () => void): () => void {
  window.addEventListener('storage', listener);
  window.addEventListener(changedEvent, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(changedEvent, listener);
  };
}

export function useMarkdownPreviewTheme(): MarkdownPreviewTheme {
  return useSyncExternalStore(subscribe, readMarkdownPreviewTheme, () => fallbackTheme);
}
