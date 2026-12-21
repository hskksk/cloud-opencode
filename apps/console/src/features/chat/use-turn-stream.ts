'use client';

import { useEffect, useRef, useState } from 'react';
import type { Turn } from '@cloud-opencode/contracts/public-api';
import { apiJson, requestApi, sessionPath, signOutEvent } from '../api';
import { emptyProjection } from './projection';
import type { TurnProjection } from './projection';
import { subscribeTurn } from './subscribe';
import type { Connection } from './subscribe';

type Snapshot = { projection: TurnProjection; connection: Connection; error?: unknown };

export function useTurnStream(
  sessionId: string,
  turnId: string | undefined,
  applyTurn: (turn: Turn) => void,
) {
  const snapshots = useRef(new Map<string, Snapshot>());
  const [revision, setRevision] = useState(0);
  const [, paint] = useState(0);

  useEffect(() => {
    if (!turnId) return;
    const id = turnId;
    const previous = snapshots.current.get(id);
    if (previous?.connection === 'complete' || previous?.connection === 'expired') return;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    window.addEventListener(signOutEvent, cancel);
    const path = `${sessionPath(sessionId)}/turns/${encodeURIComponent(id)}`;
    const projection = previous?.projection ?? emptyProjection();

    function update(change: Partial<Snapshot>) {
      if (abort.signal.aborted) return;
      const current = snapshots.current.get(id);
      snapshots.current.set(id, { projection, connection: 'connecting', ...current, ...change });
      paint((value) => value + 1);
    }
    void subscribeTurn({
      initial: projection,
      signal: abort.signal,
      open: (after, signal) =>
        requestApi(`${path}/events`, {
          signal,
          headers: {
            Accept: 'text/event-stream',
            ...(after === null ? {} : { 'Last-Event-ID': String(after) }),
          },
        }),
      inspect: (signal) => apiJson<Turn>(path, { signal }),
      onTurn: applyTurn,
      onProjection: (value) => update({ projection: value }),
      onConnection: (connection, error) => update({ connection, error }),
    });
    return () => {
      window.removeEventListener(signOutEvent, cancel);
      abort.abort();
    };
  }, [applyTurn, revision, sessionId, turnId]);

  return {
    snapshots: snapshots.current,
    reconnect: () => setRevision((value) => value + 1),
  };
}
