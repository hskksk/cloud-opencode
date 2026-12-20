import type { V2Event } from '@opencode/client';

/**
 * OpenCode V2 event envelope as delivered by `/api/event` and `/api/experimental/session/{id}/log`.
 * `V2Event` is imported from the pinned `@opencode/client` contract.
 */
export type OpenCodeV2Event = V2Event;

export interface DurableCursor {
  readonly aggregateID: string;
  readonly seq: number;
}

export type OpenCodeEventType = OpenCodeV2Event['type'];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readEventSessionId(event: OpenCodeV2Event): string | null {
  const data = (event as { readonly data?: unknown }).data;
  if (!isRecord(data)) {
    return null;
  }
  return typeof data.sessionID === 'string' ? data.sessionID : null;
}

export function readEventDurableCursor(event: OpenCodeV2Event): DurableCursor | null {
  const durable = (event as { readonly durable?: unknown }).durable;
  if (!isRecord(durable)) {
    return null;
  }
  if (typeof durable.aggregateID !== 'string' || typeof durable.seq !== 'number') {
    return null;
  }
  if (!Number.isInteger(durable.seq) || durable.seq < 0) {
    return null;
  }
  return { aggregateID: durable.aggregateID, seq: durable.seq };
}

export function compareDurableCursors(left: DurableCursor, right: DurableCursor): number | null {
  if (left.aggregateID !== right.aggregateID) {
    return null;
  }
  if (left.seq === right.seq) {
    return 0;
  }
  return left.seq < right.seq ? -1 : 1;
}

export function isEventAtOrBeforeCursor(event: OpenCodeV2Event, cursor: DurableCursor): boolean {
  const eventCursor = readEventDurableCursor(event);
  if (eventCursor === null || eventCursor.aggregateID !== cursor.aggregateID) {
    return false;
  }
  return eventCursor.seq <= cursor.seq;
}
