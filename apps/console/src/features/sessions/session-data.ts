'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SessionResponse as Session,
  Turn,
  TurnList,
} from '@cloud-opencode/contracts/public-api';
import { apiJson, apiQuery, ConsoleApiError, sessionPath } from '../api';
import { TURN_TERMINAL_STATUSES } from '@cloud-opencode/contracts/public-api';
import { mergeById } from './presentation';

function mergeTurns(current: Turn[], incoming: Turn[]) {
  const cached = new Map(current.map((turn) => [turn.id, turn]));
  return mergeById(
    current,
    incoming.filter((turn) => {
      const previous = cached.get(turn.id);
      if (!previous) return true;
      if (previous.lastSeq > turn.lastSeq) return false;
      if (TURN_TERMINAL_STATUSES.has(previous.status) && previous.status !== turn.status)
        return false;
      return (
        previous.status !== 'aborting' ||
        turn.status === 'aborting' ||
        TURN_TERMINAL_STATUSES.has(turn.status)
      );
    }),
  );
}

export function useSessionData(
  id: string,
  selectedTurnId: string | undefined,
  onChange: (session: Session) => void,
) {
  const [session, setSession] = useState<Session>();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<unknown>();
  const [turnError, setTurnError] = useState<unknown>();
  const [loadingMore, setLoadingMore] = useState(false);
  const scope = useRef<AbortController | null>(null);
  const sessionRequest = useRef(0);
  const turnListRequest = useRef(0);
  const firstPageLoaded = useRef(false);

  const applySession = useCallback(
    (value: Session) => {
      setSession(value);
      onChange(value);
    },
    [onChange],
  );
  const adoptSession = useCallback(
    (value: Session) => {
      sessionRequest.current++;
      setSessionError(undefined);
      applySession(value);
    },
    [applySession],
  );
  const applyTurn = useCallback((turn: Turn) => {
    setTurns((before) => mergeTurns(before, [turn]));
  }, []);

  const refresh = useCallback(async () => {
    const signal = scope.current?.signal;
    if (!signal || signal.aborted) return;
    const request = ++sessionRequest.current;
    try {
      const value = await apiJson<Session>(sessionPath(id), { signal });
      if (signal.aborted || request !== sessionRequest.current) return;
      applySession(value);
      setSessionError(undefined);
      return value;
    } catch (error) {
      if (!signal.aborted && request === sessionRequest.current) setSessionError(error);
    }
  }, [applySession, id]);

  const refreshTurns = useCallback(
    async (after?: string) => {
      const signal = scope.current?.signal;
      if (!signal || signal.aborted) return;
      const request = ++turnListRequest.current;
      try {
        const page = await apiQuery<TurnList>(
          `${sessionPath(id)}/turns`,
          { cursor: after, limit: '25' },
          signal,
        );
        if (signal.aborted || request !== turnListRequest.current) return;
        setTurns((before) => mergeTurns(before, page.items));
        if (after || !firstPageLoaded.current) setCursor(page.nextCursor);
        firstPageLoaded.current = true;
        setTurnError(undefined);
      } catch (error) {
        if (!signal.aborted && request === turnListRequest.current) setTurnError(error);
      }
    },
    [id],
  );

  useEffect(() => {
    const abort = new AbortController();
    scope.current = abort;
    void refresh();
    void refreshTurns();
    return () => abort.abort();
  }, [refresh, refreshTurns]);

  const liveId = session?.activeTurnId;
  useEffect(() => {
    if (!liveId && !selectedTurnId) return;
    const abort = new AbortController();
    setTurnError(undefined);
    for (const target of new Set([liveId, selectedTurnId])) {
      if (!target) continue;
      void apiJson<Turn>(`${sessionPath(id)}/turns/${encodeURIComponent(target)}`, {
        signal: abort.signal,
      })
        .then((turn) => {
          if (!abort.signal.aborted) applyTurn(turn);
        })
        .catch((error: unknown) => {
          if (!abort.signal.aborted) setTurnError(error);
        });
    }
    return () => abort.abort();
  }, [applyTurn, id, liveId, selectedTurnId]);

  const missing =
    sessionError instanceof ConsoleApiError && sessionError.code === 'SESSION_NOT_FOUND';
  useEffect(() => {
    if (!session || missing) return;
    const transitional = ['provisioning', 'starting', 'busy', 'stopping', 'deleting'].includes(
      session.phase,
    );
    const timer = window.setInterval(() => void refresh(), transitional ? 2500 : 12_000);
    return () => window.clearInterval(timer);
  }, [missing, refresh, session?.id, session?.phase]); // Poll cadence follows the phase, not each response.

  async function moreTurns() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      await refreshTurns(cursor);
    } finally {
      setLoadingMore(false);
    }
  }

  return {
    session,
    turns,
    sessionError,
    turnError,
    moreTurns,
    loadingMore,
    hasMore: cursor !== null,
    refresh,
    refreshTurns,
    adoptSession,
    applyTurn,
  };
}
