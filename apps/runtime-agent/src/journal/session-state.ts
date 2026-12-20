import { z } from 'zod';
import { Rfc3339Schema, SessionIdSchema } from '@cloud-opencode/contracts';
import { AgentCursorSchema } from '../cursor.js';
import type { DriveStore } from '../drive.js';
import type { DrivePaths } from '../paths.js';

export const SESSION_STATE_SCHEMA_VERSION = 1 as const;

export const SessionStateSchema = z.strictObject({
  schemaVersion: z.literal(SESSION_STATE_SCHEMA_VERSION),
  sessionId: SessionIdSchema,
  opencodeSessionId: z.string().min(1).nullable(),
  durableCursor: AgentCursorSchema.nullable(),
  recoveryRequired: z.boolean(),
  lastActivityAt: Rfc3339Schema,
  lastTurnId: z.string().min(1).nullable(),
  updatedAt: Rfc3339Schema,
});

export type SessionState = z.infer<typeof SessionStateSchema>;

export function createInitialSessionState(
  sessionId: SessionState['sessionId'],
  nowIso: string,
): SessionState {
  return {
    schemaVersion: SESSION_STATE_SCHEMA_VERSION,
    sessionId,
    opencodeSessionId: null,
    durableCursor: null,
    recoveryRequired: false,
    lastActivityAt: nowIso,
    lastTurnId: null,
    updatedAt: nowIso,
  };
}

export async function readSessionState(
  store: DriveStore,
  paths: DrivePaths,
  sessionId: SessionState['sessionId'],
  nowIso: string,
): Promise<SessionState> {
  const raw = await store.readFile(paths.sessionStatePath);
  if (raw === null) {
    return createInitialSessionState(sessionId, nowIso);
  }
  const state = SessionStateSchema.parse(JSON.parse(raw) as unknown);
  if (state.sessionId !== sessionId) {
    throw new Error('session.json belongs to a different session');
  }
  return state;
}

export async function writeSessionState(
  store: DriveStore,
  paths: DrivePaths,
  state: SessionState,
): Promise<void> {
  await store.writeFileAtomic(paths.sessionStatePath, `${JSON.stringify(state)}\n`);
}
