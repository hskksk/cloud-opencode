import { and, eq } from 'drizzle-orm';
import {
  managedSessions,
  runtimes,
  turns,
  withAppOwnerScope,
  type Db,
  type ManagedSessionRow,
  type RuntimeRow,
  type TurnRow,
} from '@cloud-opencode/db';

export const ACTIVE_TURN_STATUSES = ['pending', 'running', 'aborting'] as const;

export function isTerminalTurnStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

export interface TurnHandlerSnapshot {
  readonly session: ManagedSessionRow | null;
  readonly turn: TurnRow | null;
  readonly runtime: RuntimeRow | null;
}

export async function loadTurnHandlerSnapshot(
  db: Db,
  ownerId: string,
  sessionId: string,
  turnId: string,
): Promise<TurnHandlerSnapshot> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const sessionRows = await tx
      .select()
      .from(managedSessions)
      .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
    const turnRows = await tx
      .select()
      .from(turns)
      .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId), eq(turns.sessionId, sessionId)));
    const session = sessionRows[0] ?? null;
    const turn = turnRows[0] ?? null;
    const runtimeId = turn?.runtimeId ?? session?.currentRuntimeId ?? null;
    const runtimeRows = runtimeId
      ? await tx
          .select()
          .from(runtimes)
          .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)))
      : [];
    return {
      session,
      turn,
      runtime: runtimeRows[0] ?? null,
    };
  });
}
