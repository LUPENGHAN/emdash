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
  delivery?: {
    conversationId: string;
    title: string;
    channel: 'acp' | 'pty';
    fingerprint: string;
    phase: 'sending' | 'accepted' | 'queued' | 'written' | 'rejected' | 'unknown';
    updatedAt: number;
    code?: string;
    reason?: string;
  };
};

const statusLabels: Record<AnnotationStatus, string> = {
  draft: '待提交',
  sending: '投递状态未知，请核对目标对话',
  sent: '投递状态未知，请核对目标对话',
  applied: '已接受到草稿',
  accepted: '已接受回答',
  rejected: '已拒绝',
  conflict: '选区冲突',
};

export function annotationDeliveryLabel(entry: MarkdownAnnotation, hasResult = false): string {
  const delivery = entry.delivery;
  const awaiting = entry.status === 'sending' || entry.status === 'sent';
  const status = awaiting && hasResult ? '待审阅' : statusLabels[entry.status];
  if (!delivery) return status;
  const recipient = `${delivery.title} (${delivery.conversationId.slice(0, 8)})`;
  if ((!awaiting && entry.status !== 'draft') || hasResult) return `${recipient} · ${status}`;
  const phases = {
    sending: '投递中，中断后请核对目标对话',
    accepted: '已接收，等待 Agent 回应',
    queued: '已排队，等待 Agent 回应',
    written: '已写入终端，等待 Agent 回应',
    rejected: '未送达，可重试',
    unknown: '投递状态未知，请核对目标对话',
  };
  return [recipient, phases[delivery.phase], delivery.reason].filter(Boolean).join(' · ');
}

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
