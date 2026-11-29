import { useMemo, useSyncExternalStore } from 'react';
import type { MarkdownAnchor } from './markdown-annotation-anchor';

export type AnnotationStatus =
  | 'draft'
  | 'sending'
  | 'sent'
  | 'applied'
  | 'accepted'
  | 'rejected'
  | 'conflict';

export type MarkdownAnnotation = {
  id: string;
  path: string;
  anchor: MarkdownAnchor;
  revision: string;
  question: string;
  createdAt: number;
  order: number;
  batchId?: string;
  status: AnnotationStatus;
};

const changed = 'emdash:markdown-annotations';

function storagePrefix(taskId: string): string {
  return `emdash.markdown-annotations:${taskId}:`;
}

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(changed, listener);
  };
}

function readSnapshot(taskId: string): string {
  const prefix = storagePrefix(taskId);
  return JSON.stringify(
    Object.keys(localStorage)
      .filter((key) => key.startsWith(prefix))
      .sort()
      .map((key) => localStorage.getItem(key))
      .filter((value): value is string => Boolean(value))
  );
}

export function readAnnotations(taskId: string): MarkdownAnnotation[] {
  const values = JSON.parse(readSnapshot(taskId)) as string[];
  return values
    .map((value) => JSON.parse(value) as MarkdownAnnotation)
    .sort((left, right) => left.order - right.order || left.createdAt - right.createdAt);
}

export function saveAnnotation(taskId: string, entry: MarkdownAnnotation): void {
  localStorage.setItem(`${storagePrefix(taskId)}${entry.id}`, JSON.stringify(entry));
  window.dispatchEvent(new Event(changed));
}

export function removeAnnotation(taskId: string, id: string): void {
  localStorage.removeItem(`${storagePrefix(taskId)}${id}`);
  window.dispatchEvent(new Event(changed));
}

export function useAnnotations(taskId: string): MarkdownAnnotation[] {
  const raw = useSyncExternalStore(subscribe, () => readSnapshot(taskId));
  return useMemo(() => {
    const values = JSON.parse(raw) as string[];
    return values
      .map((value) => JSON.parse(value) as MarkdownAnnotation)
      .sort((left, right) => left.order - right.order || left.createdAt - right.createdAt);
  }, [raw]);
}

export function nextAnnotationOrder(annotations: readonly MarkdownAnnotation[]): number {
  return Math.max(Date.now(), (annotations.at(-1)?.order ?? 0) + 1);
}
