import {
  OpencodeEventDataSchema,
  RuntimeReadyDataSchema,
  RuntimeStartingDataSchema,
  SSE_KEEP_ALIVE,
  SseEventSchema,
  TURN_TERMINAL_STATUSES,
  TurnAcceptedDataSchema,
  TurnStartedDataSchema,
  TurnTerminalDataSchema,
  evaluateJournalCursor,
  resolveJournalCursor,
  serializeSseEvent,
  type SseEvent,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import type { Db } from '@cloud-opencode/db';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';
import { negotiateEventAccept } from '../http/accept.js';
import { readTurnJournal, type JournalEventView } from './journal-reader.js';
import type { RealtimeWakeService, RealtimeWakeSubscription } from './realtime.js';
import { NoopRealtimeWakeService } from './realtime.js';
import { silentLogger, type Logger } from '../util/errors.js';
import type { TurnEventsRelayService as TurnEventsRelayServicePort } from '../services/extensions.js';

export const DEFAULT_RELAY_KEEP_ALIVE_MS = 15_000;
export const DEFAULT_RELAY_FALLBACK_POLL_MS = 2_000;
export const DEFAULT_RELAY_CLOSE_MARGIN_MS = 30_000;
export const DEFAULT_RELAY_MAX_DURATION_MS = 300_000;
export const DEFAULT_RELAY_RECONNECT_BASE_MS = 250;
export const DEFAULT_RELAY_RECONNECT_MAX_MS = 5_000;

export interface RelayTimingOptions {
  readonly keepAliveMs?: number;
  readonly fallbackPollMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly maxDurationMs?: number;
  readonly closeMarginMs?: number;
  readonly now?: () => Date;
}

export interface TurnEventsRelayOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly realtime?: RealtimeWakeService;
  readonly logger?: Logger;
  readonly timing?: RelayTimingOptions;
}

export interface TurnEventsRelayInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly lastEventId?: string | null;
  readonly after?: string | null;
  readonly accept?: string | null;
}

function toSseEvent(row: JournalEventView): SseEvent {
  let data: unknown;
  switch (row.type) {
    case 'turn.accepted':
      data = TurnAcceptedDataSchema.parse(row.payload);
      break;
    case 'runtime.starting':
      data = RuntimeStartingDataSchema.parse(row.payload);
      break;
    case 'runtime.ready':
      data = RuntimeReadyDataSchema.parse(row.payload);
      break;
    case 'turn.started':
      data = TurnStartedDataSchema.parse(row.payload);
      break;
    case 'opencode.event':
      data = OpencodeEventDataSchema.parse(row.payload);
      break;
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.aborted':
      data = TurnTerminalDataSchema.parse(row.payload);
      break;
    default:
      throw new Error(`Unknown journal event type: ${row.type}`);
  }
  return SseEventSchema.parse({ seq: row.seq, event: row.type, data });
}

export function sseResponseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
}

function isTerminalStatus(status: string): status is TurnStatus {
  return TURN_TERMINAL_STATUSES.has(status as TurnStatus);
}

export class TurnEventsRelayServiceImpl implements TurnEventsRelayServicePort {
  private readonly db: Db;
  private readonly realtime: RealtimeWakeService;
  private readonly logger: Logger;
  private readonly keepAliveMs: number;
  private readonly fallbackPollMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxDurationMs: number;
  private readonly closeMarginMs: number;
  private readonly now: () => Date;

  constructor(options: TurnEventsRelayOptions) {
    this.db = options.db;
    this.realtime = options.realtime ?? new NoopRealtimeWakeService();
    this.logger = options.logger ?? silentLogger;
    const timing = options.timing ?? {};
    this.keepAliveMs =
      timing.keepAliveMs ?? options.config.relayKeepAliveMs ?? DEFAULT_RELAY_KEEP_ALIVE_MS;
    this.fallbackPollMs =
      timing.fallbackPollMs ?? options.config.relayFallbackPollMs ?? DEFAULT_RELAY_FALLBACK_POLL_MS;
    this.reconnectBaseMs =
      timing.reconnectBaseMs ??
      options.config.relayReconnectBaseMs ??
      DEFAULT_RELAY_RECONNECT_BASE_MS;
    this.reconnectMaxMs =
      timing.reconnectMaxMs ?? options.config.relayReconnectMaxMs ?? DEFAULT_RELAY_RECONNECT_MAX_MS;
    this.maxDurationMs =
      timing.maxDurationMs ?? options.config.relayMaxDurationMs ?? DEFAULT_RELAY_MAX_DURATION_MS;
    this.closeMarginMs =
      timing.closeMarginMs ?? options.config.relayCloseMarginMs ?? DEFAULT_RELAY_CLOSE_MARGIN_MS;
    this.now = timing.now ?? (() => new Date());
  }

  private validateCursor(
    snapshot: {
      readonly turn: { readonly status: string; readonly lastSeq: number };
      readonly earliestSeq: number | null;
    },
    lastEventId: string | null | undefined,
    after: string | null | undefined,
  ): { after: number } {
    const resolved = resolveJournalCursor({
      lastEventId: lastEventId ?? null,
      after: after ?? null,
    });
    if (!resolved.ok) {
      throw new ApiProblemError('INVALID_CURSOR');
    }
    const lastSeq = Math.max(0, snapshot.turn.lastSeq);
    const decision = evaluateJournalCursor({
      after: resolved.after,
      earliestSeq: snapshot.earliestSeq,
      lastSeq,
    });
    if (!decision.ok) {
      throw new ApiProblemError(decision.code);
    }
    return { after: decision.after };
  }

  async streamTurnEvents(input: TurnEventsRelayInput): Promise<Response> {
    const accept = negotiateEventAccept(input.accept);
    if (!accept.ok) {
      throw new ApiProblemError('NOT_ACCEPTABLE');
    }
    const snapshot = await readTurnJournal(this.db, {
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      afterSeq: -1,
      limit: 1,
      now: this.now(),
    });
    if (!snapshot) {
      throw new ApiProblemError('TURN_NOT_FOUND');
    }
    const cursor = this.validateCursor(snapshot, input.lastEventId, input.after);

    // Terminal turn with cursor already at/after lastSeq, or an empty journal
    // drained through lastSeq: respond 200 with an empty stream and close.
    if (
      (isTerminalStatus(snapshot.turn.status) ||
        snapshot.earliestSeq === null ||
        snapshot.lastSeq < 0) &&
      cursor.after >= Math.max(0, snapshot.lastSeq)
    ) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        { status: 200, headers: sseResponseHeaders() },
      );
    }

    const stream = this.createStream({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      after: cursor.after,
    });
    return new Response(stream, { status: 200, headers: sseResponseHeaders() });
  }

  /**
   * Build the SSE body for a freshly accepted Turn (POST /messages with
   * Accept: text/event-stream). Starts from seq 0 via the normal cursor rules.
   */
  async createAcceptedStream(input: {
    readonly ownerId: string;
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<ReadableStream<Uint8Array>> {
    const snapshot = await readTurnJournal(this.db, {
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      afterSeq: -1,
      limit: 1,
      now: this.now(),
    });
    if (!snapshot) {
      throw new ApiProblemError('TURN_NOT_FOUND');
    }
    const cursor = this.validateCursor(snapshot, null, null);
    if (
      (isTerminalStatus(snapshot.turn.status) ||
        snapshot.earliestSeq === null ||
        snapshot.lastSeq < 0) &&
      cursor.after >= Math.max(0, snapshot.lastSeq)
    ) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
    return this.createStream({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      after: cursor.after,
    });
  }

  private createStream(input: {
    readonly ownerId: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly after: number;
  }): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const db = this.db;
    const logger = this.logger;
    const realtime = this.realtime;
    const keepAliveMs = this.keepAliveMs;
    const fallbackPollMs = this.fallbackPollMs;
    const reconnectBaseMs = this.reconnectBaseMs;
    const reconnectMaxMs = this.reconnectMaxMs;
    const maxDurationMs = this.maxDurationMs;
    const closeMarginMs = this.closeMarginMs;
    const now = this.now;

    let closed = false;
    let clientCancelled = false;
    let lastDelivered = input.after;
    let deadlineReached = false;
    let pendingWake = false;
    const wakeResolvers: Array<() => void> = [];
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let subscription: RealtimeWakeSubscription | null = null;
    let reconnectAttempt = 0;

    const notify = (): void => {
      pendingWake = true;
      for (const resolve of wakeResolvers.splice(0)) resolve();
    };

    const waitForChange = (): Promise<void> => {
      if (closed || deadlineReached) return Promise.resolve();
      if (pendingWake) {
        pendingWake = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        wakeResolvers.push(resolve);
      });
    };

    const cleanup = (): void => {
      if (keepAliveTimer !== null) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = subscription;
      subscription = null;
      if (current) {
        try {
          void current.close();
        } catch {
          // best-effort subscription cleanup
        }
      }
      for (const resolve of wakeResolvers.splice(0)) resolve();
    };

    const scheduleReconnect = (): void => {
      if (closed || reconnectTimer !== null) return;
      const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(reconnectAttempt, 8));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connectRealtime();
      }, delay);
      (reconnectTimer as { unref?: () => void }).unref?.();
    };

    const connectRealtime = async (): Promise<void> => {
      if (closed) return;
      let createdRef: RealtimeWakeSubscription | null = null;
      try {
        const created = await realtime.subscribe({
          turnId: input.turnId,
          onWake: (wake) => {
            if (wake.turnId === input.turnId) {
              notify();
            }
          },
          onDisconnect: () => {
            if (createdRef) {
              void createdRef.close();
              if (subscription === createdRef) subscription = null;
              createdRef = null;
            }
            if (!closed) scheduleReconnect();
          },
        });
        if (closed) {
          await created.close();
          return;
        }
        reconnectAttempt = 0;
        subscription = created;
        createdRef = created;
      } catch (error) {
        logger.warn?.('relay_realtime_subscribe_failed', {
          turnId: input.turnId,
          message: error instanceof Error ? error.message : 'unknown',
        });
        scheduleReconnect();
      }
    };

    return new ReadableStream<Uint8Array>({
      start(controller) {
        const enqueueChunk = (chunk: string): boolean => {
          if (closed || clientCancelled) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            closed = true;
            cleanup();
            return false;
          }
        };

        keepAliveTimer = setInterval(() => {
          if (!closed && !clientCancelled) {
            enqueueChunk(SSE_KEEP_ALIVE);
          }
        }, keepAliveMs);
        (keepAliveTimer as { unref?: () => void }).unref?.();

        fallbackTimer = setInterval(() => {
          if (!closed) notify();
        }, fallbackPollMs);
        (fallbackTimer as { unref?: () => void }).unref?.();

        deadlineTimer = setTimeout(
          () => {
            if (closed) return;
            deadlineReached = true;
            notify();
          },
          Math.max(0, maxDurationMs - closeMarginMs),
        );
        (deadlineTimer as { unref?: () => void }).unref?.();

        void connectRealtime();

        const finish = (): void => {
          if (closed) return;
          closed = true;
          cleanup();
          if (!clientCancelled) {
            try {
              controller.close();
            } catch {
              // stream may already be cancelled
            }
          }
        };

        const closeWithContinue = (): void => {
          const afterSeq = lastDelivered >= 0 ? lastDelivered : Math.max(0, input.after);
          const event = SseEventSchema.parse({
            seq: null,
            event: 'stream.continue',
            data: { afterSeq },
          });
          enqueueChunk(serializeSseEvent(event));
          finish();
        };

        const pump = async (): Promise<void> => {
          while (!closed) {
            if (deadlineReached) {
              closeWithContinue();
              return;
            }
            pendingWake = false;
            let hasMore = false;
            try {
              while (!closed) {
                const snapshot = await readTurnJournal(db, {
                  ownerId: input.ownerId,
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  afterSeq: lastDelivered,
                  limit: 500,
                  now: now(),
                });
                if (!snapshot) {
                  finish();
                  return;
                }
                for (const row of snapshot.events) {
                  if (closed) return;
                  if (deadlineReached) break;
                  if (row.seq <= lastDelivered) continue;
                  const event = toSseEvent(row);
                  if (!enqueueChunk(serializeSseEvent(event))) return;
                  lastDelivered = row.seq;
                }
                if (deadlineReached) break;
                if (snapshot.events.length >= 500) {
                  hasMore = true;
                  break;
                }
                if (
                  isTerminalStatus(snapshot.turn.status) &&
                  lastDelivered >= Math.max(0, snapshot.lastSeq)
                ) {
                  finish();
                  return;
                }
                break;
              }
            } catch (error) {
              if (closed) return;
              logger.warn?.('relay_journal_read_failed', {
                turnId: input.turnId,
                message: error instanceof Error ? error.message : 'unknown',
              });
            }
            if (closed) return;
            if (hasMore) continue;
            if (deadlineReached) continue;
            await waitForChange();
          }
        };

        void pump().catch(() => {
          finish();
        });
      },
      cancel() {
        clientCancelled = true;
        closed = true;
        cleanup();
      },
    });
  }
}
