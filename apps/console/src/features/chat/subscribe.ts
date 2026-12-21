import { TURN_TERMINAL_STATUSES } from '@cloud-opencode/contracts/public-api';
import type { Turn } from '@cloud-opencode/contracts/public-api';
import { ConsoleApiError } from '../api';
import { emptyProjection, project } from './projection';
import type { TurnProjection } from './projection';
import { journalEvent, sseFrames } from './sse';

export type Connection =
  'connecting' | 'connected' | 'reconnecting' | 'complete' | 'expired' | 'error';

type Options = {
  initial: TurnProjection;
  signal: AbortSignal;
  open: (after: number | null, signal: AbortSignal) => Promise<Response>;
  inspect: (signal: AbortSignal) => Promise<Turn>;
  onTurn: (turn: Turn) => void;
  onProjection: (projection: TurnProjection) => void;
  onConnection: (state: Connection, error?: unknown) => void;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
};

function delay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, Math.min(ms, 2_147_483_647));
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function subscribeTurn(options: Options) {
  const { signal, open, inspect, onProjection, onConnection, onTurn, pause = delay } = options;
  let state = options.initial;
  let attempts = 0;
  let reset = false;

  async function inspectTurn() {
    const turn = await inspect(signal);
    if (!signal.aborted) onTurn(turn);
    return turn;
  }

  onConnection(state.seq === null ? 'connecting' : 'reconnecting');
  while (!signal.aborted) {
    let problem: unknown;
    let retryAfter: number | undefined;
    const startedAt = Date.now();
    try {
      const response = await open(state.seq, signal);
      if (
        !response.body ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')
      ) {
        throw new Error('Invalid SSE response');
      }
      if (signal.aborted) {
        await response.body.cancel().catch(() => {});
        return;
      }
      onConnection('connected');
      let continued = false;
      for await (const frame of sseFrames(response.body)) {
        if (signal.aborted) return;
        const item = journalEvent(frame);
        if (!item) continue;
        if (item.event?.event === 'stream.continue') {
          if (state.seq !== item.event.data.afterSeq)
            throw new Error('SSE continuation cursor mismatch');
          continued = true;
          break;
        }
        if (item.seq === null || item.seq <= (state.seq ?? -1)) continue;
        if (item.seq !== (state.seq ?? -1) + 1) throw new Error('SSE journal gap');
        state = project(state, item.seq, item.event);
        attempts = 0;
        onProjection(state);
        if (state.status && TURN_TERMINAL_STATUSES.has(state.status)) {
          onConnection('complete');
          await inspectTurn().catch(() => {});
          return;
        }
      }
      if (signal.aborted) return;
      if (continued && (attempts === 0 || Date.now() - startedAt >= 1000)) {
        attempts++;
        continue;
      }
    } catch (error) {
      if (signal.aborted) return;
      problem = error;
      if (error instanceof ConsoleApiError) {
        if (error.code === 'JOURNAL_EXPIRED') {
          onConnection('expired', error);
          await inspectTurn().catch(() => {});
          return;
        }
        if (error.code === 'INVALID_CURSOR' && !reset) {
          reset = true;
          await inspectTurn().catch(() => {});
          if (signal.aborted) return;
          state = emptyProjection();
          onProjection(state);
          continue;
        }
        if (
          (error.status < 500 && error.status !== 429) ||
          error.code === 'CONTROL_PLANE_UNAUTHORIZED'
        ) {
          onConnection('error', error);
          return;
        }
        retryAfter = error.retryAt;
      }
    }
    if (signal.aborted) return;
    if (!retryAfter) {
      try {
        const latest = await inspectTurn();
        if (signal.aborted) return;
        if (TURN_TERMINAL_STATUSES.has(latest.status) && state.seq === latest.lastSeq) {
          onConnection('complete');
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ConsoleApiError) {
          if (
            (error.status < 500 && error.status !== 429) ||
            error.code === 'CONTROL_PLANE_UNAUTHORIZED'
          ) {
            onConnection('error', error);
            return;
          }
          retryAfter = error.retryAt;
        }
      }
    }
    onConnection('reconnecting', problem);
    const backoff = Math.min(1000 * 2 ** attempts, 12_000);
    attempts = Math.min(attempts + 1, 5);
    await pause(Math.max(backoff, (retryAfter ?? 0) - Date.now()), signal);
  }
}
