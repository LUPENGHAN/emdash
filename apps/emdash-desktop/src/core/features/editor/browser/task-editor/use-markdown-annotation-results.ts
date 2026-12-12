import { useEffect, useState } from 'react';
import { getEditorClient } from '@core/features/editor/api/browser/client';
import type { MarkdownAnnotationResult } from '@core/features/editor/api/markdown-annotation-results';

export type AnnotationResultMap = Record<string, MarkdownAnnotationResult>;

/**
 * Loads the Agent results for the given annotation batches and keeps them in
 * sync with the editor event stream. The map is keyed `${batchId}:${resultId}`.
 */
export function useMarkdownAnnotationResults(
  taskId: string,
  batchIds: readonly string[]
): {
  results: AnnotationResultMap;
  resultErrors: Record<string, string | undefined>;
  error?: string;
} {
  const [results, setResults] = useState<AnnotationResultMap>({});
  const [resultErrors, setResultErrors] = useState<Record<string, string | undefined>>({});
  const [error, setError] = useState<string>();
  const batchKey = Array.from(new Set(batchIds)).sort().join(',');

  useEffect(() => {
    if (!batchKey) return;
    const ids = batchKey.split(',');
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    async function load() {
      try {
        const client = await getEditorClient();
        const refresh = async (batchIdsToRead: string[]) => {
          try {
            const batches = await Promise.all(
              batchIdsToRead.map((batchId) =>
                client.readMarkdownAnnotationBatch({ taskId, batchId })
              )
            );
            if (disposed) return;
            setResults((current) => ({
              ...current,
              ...Object.fromEntries(
                batches.flatMap(
                  (batch) =>
                    batch?.results.map((result) => [`${batch.batchId}:${result.id}`, result]) ?? []
                )
              ),
            }));
            setResultErrors((current) => ({
              ...current,
              ...Object.fromEntries(
                batches.flatMap((batch) =>
                  batch ? [[batch.batchId, batch.resultError?.message]] : []
                )
              ),
            }));
            setError(undefined);
          } catch (cause) {
            if (!disposed) setError(String(cause));
          }
        };
        const stop = await client.markdownAnnotationEvents.subscribe(taskId, {
          onEvent: ({ batchId }) => {
            if (ids.includes(batchId)) void refresh([batchId]);
          },
          onGap: () => {
            void refresh(ids);
          },
        });
        if (disposed) stop();
        else {
          unsubscribe = stop;
          await refresh(ids);
        }
      } catch (cause) {
        if (!disposed) setError(String(cause));
      }
    }
    void load();
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [batchKey, taskId]);

  return { results, resultErrors, error };
}
