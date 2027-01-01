'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Message, MessageList, Session } from '@cloud-opencode/contracts/public-api';
import { apiQuery, sessionPath } from '../api';
import { mergeById } from './presentation';

const emptyHistory = { items: [] as Message[], nextCursor: null as string | null, paged: false };

export function useSessionHistory(id: string, session: Session | undefined) {
  const [history, setHistory] = useState(emptyHistory);
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  const read = useCallback(
    async (cursor?: string, refreshOnSettle = false) => {
      if (request.current && !refreshOnSettle) return;
      request.current?.abort();
      const abort = new AbortController();
      request.current = abort;
      setPending(true);
      setError(undefined);
      try {
        const page = await apiQuery<MessageList>(
          `${sessionPath(id)}/messages`,
          { order: 'desc', cursor, limit: '25' },
          abort.signal,
        );
        if (abort.signal.aborted) return;
        setHistory((before) => ({
          items: mergeById(before.items, page.items),
          nextCursor: cursor || !before.paged ? page.nextCursor : before.nextCursor,
          paged: before.paged || Boolean(cursor),
        }));
        setLoaded(true);
      } catch (failure) {
        if (!abort.signal.aborted) setError(failure);
      } finally {
        if (request.current === abort) {
          request.current = null;
          if (!abort.signal.aborted) setPending(false);
        }
      }
    },
    [id],
  );

  const settled = Boolean(
    session?.opencodeSessionId && session.phase === 'stopped' && session.activeTurnId === null,
  );
  const activity = session?.lastActivityAt;
  useEffect(() => {
    if (settled) void read(undefined, true);
  }, [activity, read, settled]);

  return { ...history, loaded, pending, error, read };
}
