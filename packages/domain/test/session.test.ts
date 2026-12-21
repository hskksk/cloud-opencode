import { describe, expect, it } from 'vitest';
import {
  RuntimeIdSchema,
  TurnIdSchema,
  type RuntimeState,
  type TurnId,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  deriveSessionPhase,
  evaluateAbortTurn,
  evaluateDeleteSession,
  evaluateIdleStop,
  evaluateRuntimeCallbackGate,
  evaluateSendMessage,
  evaluateStartRuntime,
  evaluateStopRuntime,
  evaluateUpdateSession,
  type RuntimeSnapshot,
  type SessionSnapshot,
  type TurnDispatchState,
  type TurnSnapshot,
} from '../src/index.js';

const runtimeId = RuntimeIdSchema.parse('rtm_01JRUNTIME000000000001');
const turnId = TurnIdSchema.parse('trn_01JTURN0000000000000001');
const otherTurnId = TurnIdSchema.parse('trn_01JTURN0000000000000002');
const at = '2026-12-18T00:10:00Z';

function runtime(state: RuntimeState, generation = 1): RuntimeSnapshot {
  return { id: runtimeId, generation, state };
}

function turn(
  status: TurnStatus,
  dispatchState: TurnDispatchState = status === 'pending' ? 'queued' : 'accepted',
  id: TurnId = turnId,
): TurnSnapshot {
  const terminal = status === 'completed' || status === 'failed' || status === 'aborted';
  return {
    id,
    status,
    dispatchState,
    failureReason: status === 'failed' ? 'llm_error' : null,
    endedAt: terminal ? at : null,
  };
}

function stopped(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    deletingAt: null,
    volumeState: 'ready',
    opencodeSessionState: 'ready',
    currentRuntime: null,
    activeTurn: null,
    ...overrides,
  };
}

describe('deriveSessionPhase', () => {
  it.each([
    {
      name: 'deleting overrides provisioning, error, recovery, and active Turn',
      session: stopped({
        deletingAt: at,
        volumeState: 'provisioning',
        opencodeSessionState: 'recovery_required',
        currentRuntime: runtime('error'),
        activeTurn: turn('pending'),
      }),
      phase: 'deleting',
    },
    {
      name: 'volume provisioning beats error and runtime starting',
      session: stopped({ volumeState: 'provisioning', currentRuntime: runtime('error') }),
      phase: 'provisioning',
    },
    {
      name: 'volume error is error',
      session: stopped({ volumeState: 'error' }),
      phase: 'error',
    },
    {
      name: 'runtime error is error',
      session: stopped({ currentRuntime: runtime('error') }),
      phase: 'error',
    },
    {
      name: 'recovery_required is error',
      session: stopped({ opencodeSessionState: 'recovery_required' }),
      phase: 'error',
    },
    {
      name: 'pending active Turn with stopped runtime is starting',
      session: stopped({ activeTurn: turn('pending', 'queued') }),
      phase: 'starting',
    },
    {
      name: 'pending active Turn with ready runtime is starting',
      session: stopped({
        currentRuntime: runtime('ready'),
        activeTurn: turn('pending', 'dispatching'),
      }),
      phase: 'starting',
    },
    {
      name: 'runtime starting is starting',
      session: stopped({ currentRuntime: runtime('starting') }),
      phase: 'starting',
    },
    {
      name: 'pending active Turn beats runtime stopping',
      session: stopped({
        currentRuntime: runtime('stopping'),
        activeTurn: turn('pending', 'dispatching'),
      }),
      phase: 'starting',
    },
    {
      name: 'running active Turn is busy',
      session: stopped({ currentRuntime: runtime('ready'), activeTurn: turn('running') }),
      phase: 'busy',
    },
    {
      name: 'aborting active Turn is busy',
      session: stopped({ currentRuntime: runtime('ready'), activeTurn: turn('aborting') }),
      phase: 'busy',
    },
    {
      name: 'busy active Turn beats runtime stopping',
      session: stopped({ currentRuntime: runtime('stopping'), activeTurn: turn('running') }),
      phase: 'busy',
    },
    {
      name: 'runtime stopping without active Turn is stopping',
      session: stopped({ currentRuntime: runtime('stopping') }),
      phase: 'stopping',
    },
    {
      name: 'terminal active Turn is ignored for stopping',
      session: stopped({
        currentRuntime: runtime('stopping'),
        activeTurn: turn('completed', 'accepted'),
      }),
      phase: 'stopping',
    },
    {
      name: 'ready runtime with no active Turn is idle',
      session: stopped({ currentRuntime: runtime('ready') }),
      phase: 'idle',
    },
    {
      name: 'busy runtime with no active Turn is idle',
      session: stopped({ currentRuntime: runtime('busy') }),
      phase: 'idle',
    },
    {
      name: 'ready volume without runtime is stopped',
      session: stopped(),
      phase: 'stopped',
    },
    {
      name: 'ready volume with stopped runtime snapshot is stopped',
      session: stopped({ currentRuntime: runtime('stopped') }),
      phase: 'stopped',
    },
    {
      name: 'ready volume with stale terminal active Turn is stopped',
      session: stopped({ activeTurn: turn('completed', 'accepted') }),
      phase: 'stopped',
    },
    {
      name: 'impossible state falls back to error',
      session: stopped({ volumeState: null }),
      phase: 'error',
    },
  ])('$name', ({ session, phase }) => {
    expect(deriveSessionPhase(session)).toBe(phase);
  });
});

describe('send / update / delete rules', () => {
  it.each([
    { name: 'normal send allowed', session: stopped(), expected: { ok: true } },
    {
      name: 'deleting rejects everything',
      session: stopped({ deletingAt: at, volumeState: 'error', activeTurn: turn('running') }),
      expected: { ok: false, code: 'SESSION_DELETING' },
    },
    {
      name: 'volume error returns VOLUME_EXPIRED',
      session: stopped({ volumeState: 'error' }),
      expected: { ok: false, code: 'VOLUME_EXPIRED' },
    },
    {
      name: 'volume deleted returns VOLUME_EXPIRED',
      session: stopped({ volumeState: 'deleted' }),
      expected: { ok: false, code: 'VOLUME_EXPIRED' },
    },
    {
      name: 'provisioning volume still accepts Turn',
      session: stopped({ volumeState: 'provisioning' }),
      expected: { ok: true },
    },
    {
      name: 'stopping runtime rejects send',
      session: stopped({ currentRuntime: runtime('stopping') }),
      expected: { ok: false, code: 'RUNTIME_STOPPING' },
    },
    {
      name: 'pending Turn makes session busy',
      session: stopped({ activeTurn: turn('pending') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'running Turn makes session busy',
      session: stopped({ activeTurn: turn('running') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'aborting Turn makes session busy',
      session: stopped({ activeTurn: turn('aborting') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'recovery_required rejects send',
      session: stopped({ opencodeSessionState: 'recovery_required' }),
      expected: { ok: false, code: 'SESSION_RECOVERY_REQUIRED' },
    },
    {
      name: 'incomplete reconciliation rejects send',
      session: stopped({ hasIncompleteReconciliation: true }),
      expected: { ok: false, code: 'SESSION_RECOVERY_REQUIRED' },
    },
    {
      name: 'stale terminal active Turn does not block send',
      session: stopped({ activeTurn: turn('completed', 'accepted') }),
      expected: { ok: true },
    },
    {
      name: 'runtime error does not block acceptance',
      session: stopped({ currentRuntime: runtime('error') }),
      expected: { ok: true },
    },
    {
      name: 'stopping beats busy when both exist',
      session: stopped({ currentRuntime: runtime('stopping'), activeTurn: turn('running') }),
      expected: { ok: false, code: 'RUNTIME_STOPPING' },
    },
  ])('$name', ({ session, expected }) => {
    expect(evaluateSendMessage(session)).toEqual(expected);
  });

  it('rejects PATCH only while deleting', () => {
    expect(evaluateUpdateSession(stopped())).toEqual({ ok: true });
    expect(evaluateUpdateSession(stopped({ deletingAt: at }))).toEqual({
      ok: false,
      code: 'SESSION_DELETING',
    });
  });

  it.each([
    {
      name: 'first delete of idle session',
      session: stopped({ currentRuntime: runtime('ready') }),
      idempotent: false,
      abortActiveTurn: false,
      activeTurnId: null,
    },
    {
      name: 'first delete with pending Turn requests abort',
      session: stopped({ activeTurn: turn('pending') }),
      idempotent: false,
      abortActiveTurn: true,
      activeTurnId: turnId,
    },
    {
      name: 'repeated delete stays idempotent and keeps deleting Turn abort',
      session: stopped({ deletingAt: at, activeTurn: turn('running') }),
      idempotent: true,
      abortActiveTurn: true,
      activeTurnId: turnId,
    },
    {
      name: 'repeated delete with no active Turn',
      session: stopped({ deletingAt: at, currentRuntime: runtime('stopping', 3) }),
      idempotent: true,
      abortActiveTurn: false,
      activeTurnId: null,
    },
  ])('$name', ({ session, idempotent, abortActiveTurn, activeTurnId }) => {
    expect(evaluateDeleteSession(session)).toEqual({
      ok: true,
      idempotent,
      keepRuntimeGeneration: true,
      abortActiveTurn,
      activeTurnId,
    });
  });
});

describe('runtime start / stop rules', () => {
  it.each([
    {
      name: 'deleting rejected',
      session: stopped({ deletingAt: at }),
      expected: { ok: false, code: 'SESSION_DELETING' },
    },
    {
      name: 'volume error rejected',
      session: stopped({ volumeState: 'error' }),
      expected: { ok: false, code: 'VOLUME_EXPIRED' },
    },
    {
      name: 'recovery_required rejected',
      session: stopped({ opencodeSessionState: 'recovery_required' }),
      expected: { ok: false, code: 'SESSION_RECOVERY_REQUIRED' },
    },
    {
      name: 'incomplete reconciliation rejected',
      session: stopped({ hasIncompleteReconciliation: true }),
      expected: { ok: false, code: 'SESSION_RECOVERY_REQUIRED' },
    },
    {
      name: 'runtime stopping rejected',
      session: stopped({ currentRuntime: runtime('stopping') }),
      expected: { ok: false, code: 'RUNTIME_STOPPING' },
    },
    {
      name: 'already starting is noop',
      session: stopped({ currentRuntime: runtime('starting') }),
      expected: { ok: true, action: 'noop', requiresVolumeReady: false },
    },
    {
      name: 'already ready is noop',
      session: stopped({ currentRuntime: runtime('ready') }),
      expected: { ok: true, action: 'noop', requiresVolumeReady: false },
    },
    {
      name: 'already busy is noop',
      session: stopped({ currentRuntime: runtime('busy') }),
      expected: { ok: true, action: 'noop', requiresVolumeReady: false },
    },
    {
      name: 'error runtime requests recovery',
      session: stopped({ currentRuntime: runtime('error') }),
      expected: { ok: true, action: 'recover', requiresVolumeReady: false },
    },
    {
      name: 'no runtime starts',
      session: stopped(),
      expected: { ok: true, action: 'start', requiresVolumeReady: false },
    },
    {
      name: 'stopped runtime starts next generation',
      session: stopped({ currentRuntime: runtime('stopped') }),
      expected: { ok: true, action: 'start', requiresVolumeReady: false },
    },
    {
      name: 'provisioning volume requires wait',
      session: stopped({ volumeState: 'provisioning' }),
      expected: { ok: true, action: 'start', requiresVolumeReady: true },
    },
    {
      name: 'pending Turn can start runtime',
      session: stopped({ activeTurn: turn('pending') }),
      expected: { ok: true, action: 'start', requiresVolumeReady: false },
    },
  ])('$name', ({ session, expected }) => {
    expect(evaluateStartRuntime(session)).toEqual(expected);
  });

  it.each([
    {
      name: 'deleting rejects manual stop',
      session: stopped({ deletingAt: at }),
      expected: { ok: false, code: 'SESSION_DELETING' },
    },
    {
      name: 'deleting rejects stop even with active Turn',
      session: stopped({ deletingAt: at, activeTurn: turn('running') }),
      expected: { ok: false, code: 'SESSION_DELETING' },
    },
    {
      name: 'active pending Turn rejects stop',
      session: stopped({ activeTurn: turn('pending') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'active running Turn rejects stop',
      session: stopped({ activeTurn: turn('running') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'active aborting Turn rejects stop',
      session: stopped({ activeTurn: turn('aborting') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
    {
      name: 'no runtime is already stopped',
      session: stopped(),
      expected: { ok: true, action: 'already_stopped' },
    },
    {
      name: 'stopped runtime is already stopped',
      session: stopped({ currentRuntime: runtime('stopped') }),
      expected: { ok: true, action: 'already_stopped' },
    },
    {
      name: 'stopping runtime is already stopping',
      session: stopped({ currentRuntime: runtime('stopping') }),
      expected: { ok: true, action: 'already_stopping' },
    },
    {
      name: 'ready runtime stops with manual reason',
      session: stopped({ currentRuntime: runtime('ready') }),
      expected: { ok: true, action: 'stop', reason: 'manual' },
    },
    {
      name: 'starting runtime stops with cancel reason',
      session: stopped({ currentRuntime: runtime('starting') }),
      expected: { ok: true, action: 'stop', reason: 'cancel' },
    },
    {
      name: 'error runtime stops with recovery reason',
      session: stopped({ currentRuntime: runtime('error') }),
      expected: { ok: true, action: 'stop', reason: 'recovery' },
    },
    {
      name: 'busy runtime without active Turn rejects stop',
      session: stopped({ currentRuntime: runtime('busy') }),
      expected: { ok: false, code: 'SESSION_BUSY' },
    },
  ])('$name', ({ session, expected }) => {
    expect(evaluateStopRuntime(session)).toEqual(expected);
  });
});

describe('abort rules', () => {
  it('rejects API abort while deleting but allows delete-origin abort', () => {
    const session = stopped({
      deletingAt: at,
      activeTurn: turn('running'),
      currentRuntime: runtime('busy'),
    });
    expect(evaluateAbortTurn(session, { at })).toEqual({
      ok: false,
      code: 'SESSION_DELETING',
    });
    const deleteOrigin = evaluateAbortTurn(session, { at, origin: 'delete' });
    expect(deleteOrigin.ok).toBe(true);
    if (!deleteOrigin.ok) return;
    expect(deleteOrigin.nextState.status).toBe('aborting');
    expect(deleteOrigin.immediateTerminal).toBe(false);
  });

  it.each([
    {
      name: 'no active Turn returns NO_ACTIVE_TURN',
      session: stopped(),
      requestedTurnId: null,
      expectedCode: 'NO_ACTIVE_TURN',
    },
    {
      name: 'already terminal active Turn returns NO_ACTIVE_TURN',
      session: stopped({ activeTurn: turn('completed', 'accepted') }),
      requestedTurnId: null,
      expectedCode: 'NO_ACTIVE_TURN',
    },
    {
      name: 'different requested turnId returns NO_ACTIVE_TURN',
      session: stopped({ activeTurn: turn('running') }),
      requestedTurnId: otherTurnId,
      expectedCode: 'NO_ACTIVE_TURN',
    },
  ])('$name', ({ session, requestedTurnId, expectedCode }) => {
    expect(evaluateAbortTurn(session, { at, requestedTurnId })).toEqual({
      ok: false,
      code: expectedCode,
    });
  });

  it('aborts pending queued Turn immediately and cancels dispatch', () => {
    const result = evaluateAbortTurn(stopped({ activeTurn: turn('pending', 'queued') }), {
      at,
      requestedTurnId: turnId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.turnId).toBe(turnId);
    expect(result.immediateTerminal).toBe(true);
    expect(result.nextState).toMatchObject({
      status: 'aborted',
      dispatchState: 'queued',
      failureReason: null,
      endedAt: at,
    });
    expect(result.effects.map((effect) => effect.type)).toEqual([
      'cancel_dispatch_operation',
      'append_event',
      'release_active_turn',
    ]);
  });

  it.each([
    {
      name: 'pending dispatching abort becomes aborting with reconcile operation',
      status: 'pending' as const,
      dispatchState: 'dispatching' as const,
      expectedEffects: ['register_dispatch_reconcile_operation'],
    },
    {
      name: 'pending reconciling abort becomes aborting with reconcile operation',
      status: 'pending' as const,
      dispatchState: 'reconciling' as const,
      expectedEffects: ['register_dispatch_reconcile_operation'],
    },
    {
      name: 'running abort becomes aborting with interrupt operation',
      status: 'running' as const,
      dispatchState: 'accepted' as const,
      expectedEffects: ['register_interrupt_operation'],
    },
    {
      name: 'aborting abort is idempotent and ensures interrupt operation',
      status: 'aborting' as const,
      dispatchState: 'accepted' as const,
      expectedEffects: ['ensure_interrupt_operation'],
    },
  ])('$name', ({ status, dispatchState, expectedEffects }) => {
    const result = evaluateAbortTurn(stopped({ activeTurn: turn(status, dispatchState) }), { at });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.immediateTerminal).toBe(false);
    expect(result.nextState.status).toBe('aborting');
    expect(result.effects.map((effect) => effect.type)).toEqual(expectedEffects);
  });
});

describe('runtime callback gate and idle stop', () => {
  it.each([
    {
      name: 'no current runtime rejects',
      input: { deletingAt: null, currentRuntime: null, targetRuntimeGeneration: 1 },
      expected: { ok: false, code: 'RUNTIME_NOT_CURRENT' },
    },
    {
      name: 'different runtime ID rejects',
      input: {
        deletingAt: null,
        currentRuntime: { id: runtimeId, generation: 2 },
        targetRuntimeId: RuntimeIdSchema.parse('rtm_01JRUNTIME000000000002'),
        targetRuntimeGeneration: 2,
      },
      expected: { ok: false, code: 'RUNTIME_NOT_CURRENT' },
    },
    {
      name: 'older generation is stale',
      input: {
        deletingAt: null,
        currentRuntime: { id: runtimeId, generation: 2 },
        targetRuntimeId: runtimeId,
        targetRuntimeGeneration: 1,
      },
      expected: { ok: false, code: 'STALE_RUNTIME_GENERATION' },
    },
    {
      name: 'newer generation is mismatch',
      input: {
        deletingAt: null,
        currentRuntime: { id: runtimeId, generation: 2 },
        targetRuntimeId: runtimeId,
        targetRuntimeGeneration: 3,
      },
      expected: { ok: false, code: 'RUNTIME_GENERATION_MISMATCH' },
    },
    {
      name: 'current generation accepted',
      input: {
        deletingAt: null,
        currentRuntime: { id: runtimeId, generation: 2 },
        targetRuntimeId: runtimeId,
        targetRuntimeGeneration: 2,
      },
      expected: { ok: true, preserveDeleting: false },
    },
    {
      name: 'current generation during deleting accepted but deleting preserved',
      input: {
        deletingAt: at,
        currentRuntime: { id: runtimeId, generation: 2 },
        targetRuntimeId: runtimeId,
        targetRuntimeGeneration: 2,
      },
      expected: { ok: true, preserveDeleting: true },
    },
  ])('$name', ({ input, expected }) => {
    expect(
      evaluateRuntimeCallbackGate({
        targetRuntimeId: runtimeId,
        ...input,
      }),
    ).toEqual(expected);
  });

  it.each([
    {
      name: 'deleting ignores idle stop',
      session: stopped({ deletingAt: at, currentRuntime: runtime('ready') }),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'deleting' },
    },
    {
      name: 'recovery_required ignores idle stop',
      session: stopped({
        opencodeSessionState: 'recovery_required',
        currentRuntime: runtime('ready'),
      }),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'recovery_required' },
    },
    {
      name: 'active Turn ignores idle stop',
      session: stopped({ currentRuntime: runtime('ready'), activeTurn: turn('running') }),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'active_turn' },
    },
    {
      name: 'missing runtime ignores idle stop',
      session: stopped(),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'runtime_not_ready' },
    },
    {
      name: 'starting runtime ignores idle stop',
      session: stopped({ currentRuntime: runtime('starting') }),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'runtime_not_ready' },
    },
    {
      name: 'busy runtime ignores idle stop',
      session: stopped({ currentRuntime: runtime('busy') }),
      elapsed: 900000,
      expected: { ok: true, action: 'ignore', reason: 'runtime_not_ready' },
    },
    {
      name: 'not enough idle time ignores',
      session: stopped({ currentRuntime: runtime('ready') }),
      elapsed: 599999,
      expected: { ok: true, action: 'ignore', reason: 'not_idle' },
    },
    {
      name: 'idle timeout reached stops',
      session: stopped({ currentRuntime: runtime('ready') }),
      elapsed: 600000,
      expected: { ok: true, action: 'stop', reason: 'idle' },
    },
  ])('$name', ({ session, elapsed, expected }) => {
    expect(evaluateIdleStop({ session, idleElapsedMs: elapsed, idleTimeoutMs: 600000 })).toEqual(
      expected,
    );
  });
});
