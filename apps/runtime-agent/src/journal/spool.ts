import { z } from 'zod';
import {
  AgentEventSchema,
  AgentSeqSchema,
  EventIdSchema,
  OpencodeEventEnvelopeSchema,
  Rfc3339Schema,
  TurnIdSchema,
  type AgentEvent,
  type OpencodeEventEnvelope,
} from '@cloud-opencode/contracts';
import type { DriveStore } from '../drive.js';
import type { DrivePaths } from '../paths.js';
import { TurnStateSchema, type TurnState } from './turn-state.js';

export const ACK_SCHEMA_VERSION = 1 as const;

export const SpoolEventSchema = z.strictObject({
  turnId: TurnIdSchema,
  agentSeq: AgentSeqSchema,
  eventId: EventIdSchema,
  receivedAt: Rfc3339Schema,
  rawEvent: OpencodeEventEnvelopeSchema,
});
export type SpoolEvent = z.infer<typeof SpoolEventSchema>;

export const AckFileSchema = z.strictObject({
  schemaVersion: z.literal(ACK_SCHEMA_VERSION),
  turnId: TurnIdSchema,
  ackAgentSeq: z.number().int().min(-1),
  lastSeq: z.number().int().min(-1).optional(),
  updatedAt: Rfc3339Schema,
});
export type AckFile = z.infer<typeof AckFileSchema>;

export function toAgentEvent(record: SpoolEvent): AgentEvent {
  const parsed = AgentEventSchema.parse({
    agentSeq: record.agentSeq,
    eventId: record.eventId,
    rawEvent: record.rawEvent,
    receivedAt: record.receivedAt,
  });
  return parsed;
}

export function normalizeOpencodeEvent(raw: unknown): OpencodeEventEnvelope | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const candidate: Record<string, unknown> = {
    id: record.id,
    created: record.created,
    type: record.type,
    data: record.data,
  };
  if (record.durable !== undefined) {
    candidate.durable = record.durable;
  }
  if (record.location !== undefined) {
    candidate.location = record.location;
  }
  const parsed = OpencodeEventEnvelopeSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function parseSpoolContent(content: string): SpoolEvent[] {
  const records: SpoolEvent[] = [];
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.length === 0) {
      continue;
    }
    try {
      records.push(SpoolEventSchema.parse(JSON.parse(line) as unknown));
    } catch (error) {
      const isTrailingFragment = index === lines.length - 1 && !content.endsWith('\n');
      if (isTrailingFragment) {
        // A crash during append can leave a partial final line; earlier durable lines remain valid.
        continue;
      }
      throw error;
    }
  }
  return records;
}

export async function readSpoolEvents(
  store: DriveStore,
  paths: DrivePaths,
  turnId: string,
): Promise<SpoolEvent[]> {
  const raw = await store.readFile(paths.eventsPath(turnId));
  if (raw === null) {
    return [];
  }
  return parseSpoolContent(raw);
}

export async function appendSpoolEvent(
  store: DriveStore,
  paths: DrivePaths,
  event: SpoolEvent,
): Promise<void> {
  const parsed = SpoolEventSchema.parse(event);
  await store.appendLineDurable(paths.eventsPath(parsed.turnId), JSON.stringify(parsed));
}

export async function readTurnState(
  store: DriveStore,
  paths: DrivePaths,
  turnId: string,
): Promise<TurnState | null> {
  const raw = await store.readFile(paths.turnStatePath(turnId));
  if (raw === null) {
    return null;
  }
  return TurnStateSchema.parse(JSON.parse(raw) as unknown);
}

export async function writeTurnState(
  store: DriveStore,
  paths: DrivePaths,
  state: TurnState,
): Promise<void> {
  await store.writeFileAtomic(
    paths.turnStatePath(state.turnId),
    `${JSON.stringify(TurnStateSchema.parse(state))}\n`,
  );
}

export async function readAckFile(
  store: DriveStore,
  paths: DrivePaths,
  turnId: string,
): Promise<AckFile | null> {
  const raw = await store.readFile(paths.ackPath(turnId));
  if (raw === null) {
    return null;
  }
  return AckFileSchema.parse(JSON.parse(raw) as unknown);
}

export async function writeAckFile(
  store: DriveStore,
  paths: DrivePaths,
  input: {
    turnId: string;
    ackAgentSeq: number;
    lastSeq?: number;
    nowIso: string;
  },
): Promise<AckFile> {
  const ack: AckFile = {
    schemaVersion: ACK_SCHEMA_VERSION,
    turnId: TurnIdSchema.parse(input.turnId),
    ackAgentSeq: input.ackAgentSeq,
    ...(input.lastSeq === undefined ? {} : { lastSeq: input.lastSeq }),
    updatedAt: Rfc3339Schema.parse(input.nowIso),
  };
  await store.writeFileAtomic(paths.ackPath(input.turnId), `${JSON.stringify(ack)}\n`);
  return ack;
}

export function lastAgentSeqOf(events: readonly SpoolEvent[]): number {
  const last = events[events.length - 1];
  return last === undefined ? -1 : last.agentSeq;
}

export function latestDurableCursorOfEvents(
  events: readonly SpoolEvent[],
): { aggregateID: string; seq: number } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const durable = event?.rawEvent.durable;
    if (
      durable !== undefined &&
      typeof durable.aggregateID === 'string' &&
      typeof durable.seq === 'number' &&
      Number.isInteger(durable.seq) &&
      durable.seq >= 0
    ) {
      return { aggregateID: durable.aggregateID, seq: durable.seq };
    }
  }
  return null;
}
