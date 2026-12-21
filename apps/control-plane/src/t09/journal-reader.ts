import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import {
  withAppOwnerScope,
  turnEvents,
  turns,
  type Db,
  type TurnEventRow,
  type TurnRow,
} from '@cloud-opencode/db';

export interface JournalEventView {
  readonly seq: number;
  readonly eventId: string;
  readonly agentSeq: number | null;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
}

export interface TurnJournalSnapshot {
  readonly turn: TurnRow;
  readonly events: JournalEventView[];
  /** Earliest non-expired seq currently retained (null when the journal is empty). */
  readonly earliestSeq: number | null;
  readonly lastSeq: number;
}

function toView(row: TurnEventRow): JournalEventView {
  return {
    seq: row.seq,
    eventId: row.eventId,
    agentSeq: row.agentSeq,
    type: row.type,
    payload: row.payload,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export async function readTurnJournal(
  db: Db,
  input: {
    ownerId: string;
    sessionId?: string;
    turnId: string;
    afterSeq?: number;
    limit?: number;
    now?: Date;
  },
): Promise<TurnJournalSnapshot | null> {
  const afterSeq = input.afterSeq ?? -1;
  const limit = Math.min(Math.max(1, input.limit ?? 500), 1000);
  const now = input.now ?? new Date();
  return withAppOwnerScope(db, input.ownerId, async (tx) => {
    const turnConditions = [eq(turns.id, input.turnId), eq(turns.ownerId, input.ownerId)];
    if (input.sessionId !== undefined) {
      turnConditions.push(eq(turns.sessionId, input.sessionId));
    }
    const turnRows = await tx
      .select()
      .from(turns)
      .where(and(...turnConditions));
    const turn = turnRows[0];
    if (!turn) return null;

    const liveVisibility = or(isNull(turnEvents.expiresAt), gt(turnEvents.expiresAt, now));
    const events = await tx
      .select()
      .from(turnEvents)
      .where(
        and(
          eq(turnEvents.turnId, input.turnId),
          eq(turnEvents.ownerId, input.ownerId),
          sql`${turnEvents.seq} > ${afterSeq}`,
          liveVisibility,
        ),
      )
      .orderBy(asc(turnEvents.seq))
      .limit(limit);

    const earliestRows = await tx
      .select({ earliest: sql<number | null>`min(${turnEvents.seq})` })
      .from(turnEvents)
      .where(
        and(
          eq(turnEvents.turnId, input.turnId),
          eq(turnEvents.ownerId, input.ownerId),
          liveVisibility,
        ),
      );
    const earliestRaw = earliestRows[0]?.earliest;
    const earliestSeq =
      earliestRaw === null || earliestRaw === undefined ? null : Number(earliestRaw);

    return {
      turn,
      events: events.map(toView),
      earliestSeq,
      lastSeq: turn.lastSeq,
    };
  });
}

export async function getLatestJournalSeq(
  db: Db,
  ownerId: string,
  turnId: string,
): Promise<number | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const rows = await tx
      .select({ lastSeq: turns.lastSeq })
      .from(turns)
      .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)));
    return rows[0]?.lastSeq ?? null;
  });
}
