import { createClient } from '@supabase/supabase-js';

/** Realtime carries only a wake-up hint. The journal in Postgres is authoritative. */
export interface RealtimeWake {
  readonly turnId: string;
  readonly lastSeq: number;
}

export interface RealtimeWakeSubscription {
  close(): Promise<void> | void;
}

export interface RealtimeSubscribeInput {
  readonly turnId: string;
  readonly onWake: (wake: RealtimeWake) => void;
  /** Called when the live subscription drops and the relay should reconnect with backoff. */
  readonly onDisconnect?: (error?: unknown) => void;
}

export interface RealtimeWakeService {
  publishWake(wake: RealtimeWake): Promise<void>;
  subscribe(input: RealtimeSubscribeInput): Promise<RealtimeWakeSubscription>;
}

export const REALTIME_WAKE_EVENT = 'turn.wake';
export const REALTIME_TOPIC_PREFIX = 'turn:';
const REALTIME_PUBLISH_TIMEOUT_MS = 5_000;

export function realtimeTopicForTurn(turnId: string): string {
  return `${REALTIME_TOPIC_PREFIX}${turnId}`;
}

/** Server-side default when Supabase Realtime is not configured. */
export class NoopRealtimeWakeService implements RealtimeWakeService {
  async publishWake(): Promise<void> {
    return;
  }

  async subscribe(): Promise<RealtimeWakeSubscription> {
    return { close: () => undefined };
  }
}

export interface SupabaseRealtimeOptions {
  readonly url: string;
  readonly secretKey: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly publishTimeoutMs?: number;
}

/**
 * Server-only Supabase Realtime adapter. The secret key never leaves the
 * Control Plane process; SSE responses only contain journal data. Publish uses
 * the Realtime HTTP Broadcast endpoint so serverless functions do not have to
 * keep a WebSocket alive just to notify a write.
 */
export class SupabaseRealtimeWakeService implements RealtimeWakeService {
  private readonly url: string;
  private readonly secretKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly publishTimeoutMs: number;

  constructor(options: SupabaseRealtimeOptions) {
    this.url = options.url.replace(/\/+$/, '');
    this.secretKey = options.secretKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.publishTimeoutMs = options.publishTimeoutMs ?? REALTIME_PUBLISH_TIMEOUT_MS;
  }

  async publishWake(wake: RealtimeWake): Promise<void> {
    const payload = { turnId: wake.turnId, lastSeq: wake.lastSeq };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.publishTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.url}/realtime/v1/api/broadcast`, {
        method: 'POST',
        headers: {
          apikey: this.secretKey,
          authorization: `Bearer ${this.secretKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messages: [
            {
              topic: realtimeTopicForTurn(wake.turnId),
              event: REALTIME_WAKE_EVENT,
              payload,
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Realtime broadcast failed with status ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async subscribe(input: RealtimeSubscribeInput): Promise<RealtimeWakeSubscription> {
    const client = createClient(this.url, this.secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const topic = realtimeTopicForTurn(input.turnId);
    const channel = client.channel(topic, {
      config: {
        broadcast: { self: false, ack: false },
      },
    });
    channel.on('broadcast', { event: REALTIME_WAKE_EVENT }, (message: unknown) => {
      const payload =
        typeof message === 'object' && message !== null
          ? (message as { payload?: unknown }).payload
          : undefined;
      if (typeof payload !== 'object' || payload === null) return;
      const record = payload as Record<string, unknown>;
      if (record.turnId !== input.turnId) return;
      if (typeof record.lastSeq !== 'number' || !Number.isFinite(record.lastSeq)) return;
      input.onWake({ turnId: input.turnId, lastSeq: record.lastSeq });
    });
    let closed = false;
    channel.subscribe((status, error) => {
      if (closed) return;
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        input.onDisconnect?.(error);
      }
    });
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await client.removeChannel(channel);
        } finally {
          try {
            client.realtime.disconnect();
          } catch {
            // The client may already be disconnected.
          }
        }
      },
    };
  }
}

export function createRealtimeWakeServiceFromEnv(input: {
  readonly url?: string | null | undefined;
  readonly secretKey?: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
}): RealtimeWakeService {
  if (!input.url || !input.secretKey) {
    return new NoopRealtimeWakeService();
  }
  return new SupabaseRealtimeWakeService({
    url: input.url,
    secretKey: input.secretKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
}
