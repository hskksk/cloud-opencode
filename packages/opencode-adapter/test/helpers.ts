import { readFileSync } from 'node:fs';
import type { OpenCodeV2Event } from '../src/index.js';

export function loadJsonFixture<T>(url: URL): T {
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

export interface EventOverrides {
  readonly id: string;
  readonly type: string;
  readonly sessionId?: string;
  readonly data?: Record<string, unknown>;
  readonly durableSeq?: number;
  readonly aggregateID?: string;
  readonly created?: number;
  readonly metadata?: Record<string, unknown>;
}

export function makeEvent(overrides: EventOverrides): OpenCodeV2Event {
  const {
    id,
    type,
    sessionId = 'ses_custom',
    data = {},
    durableSeq,
    aggregateID = sessionId,
    created = 1766000000000,
    metadata = {},
  } = overrides;
  return {
    id,
    created,
    metadata,
    type,
    ...(durableSeq === undefined ? {} : { durable: { aggregateID, seq: durableSeq, version: 1 } }),
    location: { directory: '/vol/workspace' },
    data: { sessionID: sessionId, ...data },
  } as unknown as OpenCodeV2Event;
}
