import { describe, expect, it } from 'vitest';
import {
  chooseTerminal,
  createInitialTurnState,
  deriveScopedPhase,
  evaluateScopedAbort,
  evaluateScopedSend,
  type ScopedSessionInput,
} from '../src/index.js';

const stopped: ScopedSessionInput = {
  deletingAt: null,
  volumeState: 'ready',
  opencodeSessionState: 'ready',
  hasRuntimeReservation: false,
  activeTurnStatus: null,
  cleanupStep: null,
  reconciliation: 'none',
};

describe('scoped Session admission', () => {
  it.each<{
    changes: Partial<ScopedSessionInput>;
    phase: string;
    code?: string;
  }>([
    {
      changes: { deletingAt: 'now', cleanupStep: 'blocked' },
      phase: 'deleting',
      code: 'SESSION_DELETING',
    },
    { changes: { volumeState: null }, phase: 'error', code: 'VOLUME_EXPIRED' },
    { changes: { volumeState: 'deleted' }, phase: 'error', code: 'VOLUME_EXPIRED' },
    { changes: { volumeState: 'error' }, phase: 'error', code: 'VOLUME_EXPIRED' },
    { changes: { cleanupStep: 'blocked' }, phase: 'error', code: 'SESSION_RECOVERY_REQUIRED' },
    {
      changes: { opencodeSessionState: 'recovery_required' },
      phase: 'error',
      code: 'SESSION_RECOVERY_REQUIRED',
    },
    { changes: { reconciliation: 'blocked' }, phase: 'error', code: 'SESSION_RECOVERY_REQUIRED' },
    {
      changes: { cleanupStep: 'verify', hasRuntimeReservation: true },
      phase: 'stopping',
      code: 'RUNTIME_STOPPING',
    },
    { changes: { volumeState: 'provisioning' }, phase: 'provisioning', code: 'SESSION_BUSY' },
    { changes: { activeTurnStatus: 'pending' }, phase: 'starting', code: 'SESSION_BUSY' },
    { changes: { activeTurnStatus: 'running' }, phase: 'busy', code: 'SESSION_BUSY' },
    { changes: { activeTurnStatus: 'aborting' }, phase: 'busy', code: 'SESSION_BUSY' },
    { changes: {}, phase: 'stopped' },
    { changes: { reconciliation: 'recoverable_dirty' }, phase: 'stopped' },
    { changes: { hasRuntimeReservation: true }, phase: 'error', code: 'SESSION_RECOVERY_REQUIRED' },
  ])('derives $phase for $changes', ({ changes, phase, code }) => {
    const input = { ...stopped, ...changes };
    expect(deriveScopedPhase(input)).toBe(phase);
    expect(evaluateScopedSend(input)).toEqual(code ? { ok: false, code } : { ok: true });
  });
});

describe('scoped Turn results', () => {
  it('requires cleanup when a queued Turn has already reserved a Runtime', () => {
    const input = { state: createInitialTurnState(), resultRecorded: false };
    expect(evaluateScopedAbort({ ...input, hasRuntimeReservation: false })).toBe('abort_queued');
    expect(evaluateScopedAbort({ ...input, hasRuntimeReservation: true })).toBe('finish');
  });

  it('keeps a timeout failure when the interrupt confirmation arrives', () => {
    expect(
      chooseTerminal({
        deadlineReached: true,
        abortRequested: true,
        execution: 'interrupted',
      }),
    ).toEqual({ status: 'failed', failureReason: 'turn_timeout' });
    expect(
      chooseTerminal({
        runtimeLifetimeExceeded: true,
        deadlineReached: true,
      }),
    ).toEqual({ status: 'failed', failureReason: 'runtime_lifetime_exceeded' });
  });

  it('keeps a recorded completion after a late abort or cleanup overrun', () => {
    expect(
      chooseTerminal({
        deadlineReached: true,
        abortRequested: true,
        execution: 'completed',
        flushConfirmed: true,
      }),
    ).toEqual({ status: 'completed', failureReason: null });
    expect(
      evaluateScopedAbort({
        state: { ...createInitialTurnState(), status: 'running', dispatchState: 'accepted' },
        resultRecorded: true,
        hasRuntimeReservation: true,
      }),
    ).toBe('ignore');
  });

  it('requires flush confirmation for a successful execution', () => {
    expect(chooseTerminal({ execution: 'completed' })).toEqual({
      status: 'failed',
      failureReason: 'journal_sync_failed',
    });
    expect(chooseTerminal({ abortRequested: true, execution: 'not_sent' })).toEqual({
      status: 'aborted',
      failureReason: null,
    });
  });
});
