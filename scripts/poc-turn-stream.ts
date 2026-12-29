import { setTimeout as delay } from 'node:timers/promises';
import { journalEvent, sseFrames } from '../packages/contracts/src/sse.js';
import type { SseEvent, TurnTerminalData } from '../packages/contracts/src/public-api.js';

type OpencodeEvent = Extract<SseEvent, { event: 'opencode.event' }>['data'];

interface ProviderFailure {
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  readonly kind: 'free_limit' | 'no_route' | 'request_failed';
}

function readProviderFailure(event: OpencodeEvent): ProviderFailure | null {
  const error = event.data.error;
  if (typeof error !== 'object' || error === null) return null;
  const { status, retryAfterMs, type } = error as Record<string, unknown>;
  const httpStatus =
    typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : null;
  const retryDelay =
    typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : null;
  const kind =
    type === 'provider.free-limit'
      ? 'free_limit'
      : type === 'provider.no-route'
        ? 'no_route'
        : 'request_failed';
  if (httpStatus === null && retryDelay === null && kind === 'request_failed') return null;
  return { status: httpStatus, retryAfterMs: retryDelay, kind };
}

class TurnText {
  private readonly messages = new Map<string, Map<number, string>>();
  private activePart: string | null = null;

  append(event: OpencodeEvent, write: (text: string) => void): void {
    if (event.type !== 'session.text.delta' && event.type !== 'session.text.ended') return;
    const { assistantMessageID, ordinal } = event.data;
    const value = event.type === 'session.text.delta' ? event.data.delta : event.data.text;
    if (
      typeof assistantMessageID !== 'string' ||
      typeof ordinal !== 'number' ||
      !Number.isSafeInteger(ordinal) ||
      ordinal < 0 ||
      typeof value !== 'string'
    ) {
      return;
    }

    const parts = this.messages.get(assistantMessageID) ?? new Map<number, string>();
    this.messages.set(assistantMessageID, parts);
    const previous = parts.get(ordinal) ?? '';
    const current = event.type === 'session.text.delta' ? previous + value : value;
    parts.set(ordinal, current);

    const appendOnly = current.startsWith(previous);
    const fragment = appendOnly ? current.slice(previous.length) : current;
    if (!fragment) return;
    const part = JSON.stringify([assistantMessageID, ordinal]);
    if (this.activePart !== null && (this.activePart !== part || !appendOnly)) write('\n');
    this.activePart = part;
    write(fragment);
  }

  toString(): string {
    return [...this.messages.values()]
      .flatMap((parts) =>
        [...parts].sort(([left], [right]) => left - right).map(([, text]) => text),
      )
      .join('\n');
  }
}

export async function followTurn(
  open: (lastSeq: number | null) => Promise<Response>,
  signal: AbortSignal,
  write: (text: string) => void,
  onEvent?: (event: SseEvent) => void,
): Promise<TurnTerminalData & { text: string; providerFailure: ProviderFailure | null }> {
  let lastSeq: number | null = null;
  let providerFailure: ProviderFailure | null = null;
  const text = new TurnText();
  while (!signal.aborted) {
    try {
      const response = await open(lastSeq);
      if (
        !response.body ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')
      ) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Control Plane returned an invalid SSE response');
      }
      for await (const frame of sseFrames(response.body)) {
        const item = journalEvent(frame);
        if (!item) continue;
        const { event, seq } = item;
        if (event?.event === 'stream.continue') {
          if (event.data.afterSeq !== lastSeq) throw new Error('SSE continuation cursor mismatch');
          break;
        }
        if (seq === null || seq <= (lastSeq ?? -1)) continue;
        if (seq !== (lastSeq ?? -1) + 1) throw new Error('SSE journal gap');
        lastSeq = seq;
        if (event) onEvent?.(event);

        switch (event?.event) {
          case 'opencode.event':
            if (event.data.type === 'session.execution.failed') {
              providerFailure = readProviderFailure(event.data);
            }
            text.append(event.data, write);
            break;
          case 'turn.completed':
          case 'turn.failed':
          case 'turn.aborted':
            return { ...event.data, text: text.toString(), providerFailure };
        }
      }
    } catch (error) {
      // Fetch and its body stream reject with TypeError on a broken connection.
      if (signal.aborted) throw signal.reason;
      if (!(error instanceof TypeError)) throw error;
    }
    await delay(500, undefined, { signal });
  }
  throw signal.reason;
}
