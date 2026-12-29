import { expect, it } from 'vitest';
import {
  canSendSessionTurn,
  SessionResponseSchema,
  ScopedSessionSchema,
} from '../src/public-api.js';

const session = {
  id: 'ses_scoped',
  ownerId: 'owner',
  title: null,
  phase: 'stopped',
  opencodeSessionId: null,
  activeTurnId: null,
  agent: null,
  model: null,
  source: null,
  network: { domains: [] },
  volume: { id: 'vol_scoped', provider: 'vercel_drive', expiresAt: null, lastPersistedAt: null },
  metadata: {},
  createdAt: '2026-12-27T00:00:00Z',
  updatedAt: '2026-12-27T00:00:00Z',
  lastActivityAt: null,
};

it('distinguishes scoped sessions and admits a new send only when stopped', () => {
  expect(canSendSessionTurn(SessionResponseSchema.parse(session))).toBe(true);
  expect(canSendSessionTurn(SessionResponseSchema.parse({ ...session, phase: 'busy' }))).toBe(
    false,
  );
  expect(ScopedSessionSchema.safeParse({ ...session, phase: 'idle' }).success).toBe(false);
  expect(ScopedSessionSchema.safeParse({ ...session, runtime: {} }).success).toBe(false);
});
