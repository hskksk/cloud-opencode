'use client';

import { useEffect, useState } from 'react';
import { apiJson } from './api';

export function usePreviewResource<T>(path?: string, revision?: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    revision?: string;
    attempt: number;
    value?: T;
    error?: unknown;
  }>();

  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    void apiJson<T>(path, { signal: abort.signal }).then(
      (value) => {
        if (!abort.signal.aborted) setResult({ path, revision, attempt, value });
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setResult({ path, revision, attempt, error });
      },
    );
    return () => abort.abort();
  }, [attempt, path, revision]);

  const current =
    result?.path === path && result?.revision === revision && result?.attempt === attempt
      ? result
      : undefined;
  return {
    value: current?.value,
    error: current?.error,
    loading: Boolean(path && !current),
    retry: () => setAttempt((value) => value + 1),
  };
}
