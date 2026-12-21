import { describe, expect, it } from 'vitest';
import {
  TURN_DISPATCH_STATES,
  createInitialTurnState,
  isTurnTerminal,
  transitionDispatchState,
  transitionTurn,
  type TurnDispatchEvent,
  type TurnDispatchState,
  type TurnEffect,
  type TurnEvent,
  type TurnMachineState,
  type TurnTransitionResult,
} from '../src/index.js';

function pending(overrides: Partial<TurnMachineState> = {}): TurnMachineState {
  return { ...createInitialTurnState(), ...overrides };
}

function stateOf(result: TurnTransitionResult): TurnMachineState {
  if (!result.ok) throw new Error(`expected ok transition, got ${result.code}`);
  return result.state;
}

function eventTypes(effects: readonly TurnEffect[]): string[] {
  return effects.map((effect) =>
    effect.type === 'append_event'
      ? `append:${effect.event}`
      : effect.type === 'respond_prompt_accepted'
        ? `respond:${effect.action}`
        : effect.type,
  );
}

describe('dispatch_state transitions', () => {
  const allowed: Record<string, TurnDispatchState> = {
    'queued:claim': 'dispatching',
    'queued:prompt_accepted': 'accepted',
    'dispatching:result_unknown': 'reconciling',
    'dispatching:prompt_accepted': 'accepted',
    'dispatching:confirmed_not_sent': 'dispatching',
    'reconciling:prompt_accepted': 'accepted',
    'reconciling:confirmed_not_sent': 'dispatching',
  };
  const events: TurnDispatchEvent[] = [
    'claim',
    'prompt_accepted',
    'result_unknown',
    'confirmed_not_sent',
  ];

  it.each(
    TURN_DISPATCH_STATES.flatMap((state) =>
      events.map((event) => ({ state, event, key: `${state}:${event}` })),
    ),
  )('covers $key', ({ state, event, key }) => {
    const expected = allowed[key];
    const result = transitionDispatchState(state, event);
    if (expected) {
      expect(result).toEqual({ ok: true, state: expected });
    } else {
      expect(result).toEqual({ ok: false, code: 'ILLEGAL_DISPATCH_TRANSITION', state });
    }
  });
});

describe('Turn state machine', () => {
  const at = '2026-12-18T00:10:00Z';
  const at2 = '2026-12-18T00:11:00Z';

  it('records dispatch claim and unknown result without changing turn status', () => {
    const dispatching = transitionTurn(pending(), { type: 'dispatch_started' });
    expect(dispatching).toEqual({
      ok: true,
      changed: true,
      state: pending({ dispatchState: 'dispatching' }),
      effects: [],
    });
    const reconciling = transitionTurn(stateOf(dispatching), { type: 'dispatch_unknown' });
    expect(reconciling).toEqual({
      ok: true,
      changed: true,
      state: pending({ dispatchState: 'reconciling' }),
      effects: [],
    });
  });

  it.each([
    {
      name: 'pending dispatching prompt accepted -> running + turn.started',
      initial: pending({ dispatchState: 'dispatching' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'running',
      dispatchState: 'accepted',
      changed: true,
      effects: ['append:turn.started', 'respond:continue'],
    },
    {
      name: 'pending reconciling prompt accepted -> running + turn.started',
      initial: pending({ dispatchState: 'reconciling' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'running',
      dispatchState: 'accepted',
      changed: true,
      effects: ['append:turn.started', 'respond:continue'],
    },
    {
      name: 'pending queued prompt accepted is idempotent evidence',
      initial: pending(),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'running',
      dispatchState: 'accepted',
      changed: true,
      effects: ['append:turn.started', 'respond:continue'],
    },
    {
      name: 'running duplicate prompt accepted does not duplicate turn.started',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'running',
      dispatchState: 'accepted',
      changed: false,
      effects: ['respond:continue'],
    },
    {
      name: 'aborting dispatching prompt accepted stays aborting and requests interrupt',
      initial: pending({ status: 'aborting', dispatchState: 'dispatching' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'aborting',
      dispatchState: 'accepted',
      changed: true,
      effects: ['append:turn.started', 'ensure_interrupt_operation', 'respond:interrupt'],
    },
    {
      name: 'aborting reconciling prompt accepted stays aborting and requests interrupt',
      initial: pending({ status: 'aborting', dispatchState: 'reconciling' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'aborting',
      dispatchState: 'accepted',
      changed: true,
      effects: ['append:turn.started', 'ensure_interrupt_operation', 'respond:interrupt'],
    },
    {
      name: 'aborting accepted duplicate prompt accepted keeps interrupt without second started',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'prompt_accepted' } as TurnEvent,
      status: 'aborting',
      dispatchState: 'accepted',
      changed: false,
      effects: ['ensure_interrupt_operation', 'respond:interrupt'],
    },
  ])('$name', ({ initial, event, status, dispatchState, changed, effects }) => {
    const result = transitionTurn(initial, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.status).toBe(status);
    expect(result.state.dispatchState).toBe(dispatchState);
    expect(result.changed).toBe(changed);
    expect(eventTypes(result.effects)).toEqual(effects);
    if (!effects.includes('append:turn.started')) {
      expect(eventTypes(result.effects)).not.toContain('append:turn.started');
    }
  });

  it.each([
    {
      name: 'pending queued abort finalizes immediately without agent dispatch',
      initial: pending(),
      event: { type: 'abort_requested', at } as TurnEvent,
      status: 'aborted',
      dispatchState: 'queued',
      failureReason: null,
      changed: true,
      effects: ['cancel_dispatch_operation', 'append:turn.aborted', 'release_active_turn'],
    },
    {
      name: 'pending dispatching abort waits for dispatch reconciliation',
      initial: pending({ dispatchState: 'dispatching' }),
      event: { type: 'abort_requested', at } as TurnEvent,
      status: 'aborting',
      dispatchState: 'dispatching',
      failureReason: null,
      changed: true,
      effects: ['register_dispatch_reconcile_operation'],
    },
    {
      name: 'pending reconciling abort waits for dispatch reconciliation',
      initial: pending({ dispatchState: 'reconciling' }),
      event: { type: 'abort_requested', at } as TurnEvent,
      status: 'aborting',
      dispatchState: 'reconciling',
      failureReason: null,
      changed: true,
      effects: ['register_dispatch_reconcile_operation'],
    },
    {
      name: 'running abort registers interrupt',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'abort_requested', at } as TurnEvent,
      status: 'aborting',
      dispatchState: 'accepted',
      failureReason: null,
      changed: true,
      effects: ['register_interrupt_operation'],
    },
    {
      name: 'aborting abort is idempotent and keeps interrupt',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'abort_requested', at } as TurnEvent,
      status: 'aborting',
      dispatchState: 'accepted',
      failureReason: null,
      changed: false,
      effects: ['ensure_interrupt_operation'],
    },
  ])('$name', ({ initial, event, status, dispatchState, failureReason, changed, effects }) => {
    const result = transitionTurn(initial, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.status).toBe(status);
    expect(result.state.dispatchState).toBe(dispatchState);
    expect(result.state.failureReason).toBe(failureReason);
    expect(result.state.endedAt).toBe(status === 'aborting' ? null : at);
    expect(result.changed).toBe(changed);
    expect(eventTypes(result.effects)).toEqual(effects);
  });

  it.each([
    {
      name: 'aborting pending dispatching with confirmed not sent aborts',
      initial: pending({ status: 'aborting', dispatchState: 'dispatching' }),
      expectedOk: true,
      status: 'aborted',
      dispatchState: 'dispatching',
      effects: ['cancel_dispatch_operation', 'append:turn.aborted', 'release_active_turn'],
    },
    {
      name: 'aborting reconciling with confirmed not sent aborts',
      initial: pending({ status: 'aborting', dispatchState: 'reconciling' }),
      expectedOk: true,
      status: 'aborted',
      dispatchState: 'reconciling',
      effects: ['cancel_dispatch_operation', 'append:turn.aborted', 'release_active_turn'],
    },
    {
      name: 'aborting accepted cannot use not-sent confirmation',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      expectedOk: false,
      status: 'aborting',
      dispatchState: 'accepted',
      effects: [],
    },
    {
      name: 'running cannot use not-sent confirmation',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      expectedOk: false,
      status: 'running',
      dispatchState: 'accepted',
      effects: [],
    },
    {
      name: 'pending cannot use not-sent confirmation',
      initial: pending({ dispatchState: 'dispatching' }),
      expectedOk: false,
      status: 'pending',
      dispatchState: 'dispatching',
      effects: [],
    },
  ])('$name', ({ initial, expectedOk, status, dispatchState, effects }) => {
    const result = transitionTurn(initial, { type: 'dispatch_not_sent_confirmed', at });
    expect(result.ok).toBe(expectedOk);
    if (!result.ok) {
      expect(result.code).toBe('ILLEGAL_TRANSITION');
      expect(result.state).toEqual(initial);
      return;
    }
    expect(result.state.status).toBe(status);
    expect(result.state.dispatchState).toBe(dispatchState);
    expect(result.state.endedAt).toBe(at);
    expect(eventTypes(result.effects)).toEqual(effects);
  });

  it.each([
    {
      name: 'running execution succeeded completes',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'execution_succeeded', at } as TurnEvent,
      status: 'completed',
      failureReason: null,
      effects: ['append:turn.completed', 'release_active_turn'],
    },
    {
      name: 'aborting execution succeeded completes (success wins before interrupt)',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'execution_succeeded', at } as TurnEvent,
      status: 'completed',
      failureReason: null,
      effects: ['append:turn.completed', 'release_active_turn'],
    },
    {
      name: 'running execution failed fails with reason',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'execution_failed', at, failureReason: 'llm_error' } as TurnEvent,
      status: 'failed',
      failureReason: 'llm_error',
      effects: ['append:turn.failed', 'release_active_turn'],
    },
    {
      name: 'aborting execution failed fails with reason',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'execution_failed', at, failureReason: 'internal_error' } as TurnEvent,
      status: 'failed',
      failureReason: 'internal_error',
      effects: ['append:turn.failed', 'release_active_turn'],
    },
    {
      name: 'aborting execution interrupted matching abort operation aborts',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'execution_interrupted', at, abortOperationMatches: true } as TurnEvent,
      status: 'aborted',
      failureReason: null,
      effects: ['append:turn.aborted', 'release_active_turn'],
    },
  ])('$name', ({ initial, event, status, failureReason, effects }) => {
    const result = transitionTurn(initial, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.status).toBe(status);
    expect(result.state.failureReason).toBe(failureReason);
    expect(result.state.endedAt).toBe(at);
    expect(result.changed).toBe(true);
    expect(eventTypes(result.effects)).toEqual(effects);
  });

  it.each([
    {
      name: 'pending cannot receive execution_succeeded',
      initial: pending({ dispatchState: 'dispatching' }),
      event: { type: 'execution_succeeded', at } as TurnEvent,
      code: 'ILLEGAL_TRANSITION',
    },
    {
      name: 'pending cannot receive execution_failed',
      initial: pending({ dispatchState: 'dispatching' }),
      event: { type: 'execution_failed', at, failureReason: 'llm_error' } as TurnEvent,
      code: 'ILLEGAL_TRANSITION',
    },
    {
      name: 'aborting interrupted without matching abort operation stays unresolved',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'execution_interrupted', at, abortOperationMatches: false } as TurnEvent,
      code: 'ABORT_OPERATION_MISMATCH',
    },
    {
      name: 'running interrupted is not treated as user abort',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'execution_interrupted', at, abortOperationMatches: true } as TurnEvent,
      code: 'ABORT_OPERATION_MISMATCH',
    },
    {
      name: 'pending interrupted is not a user abort',
      initial: pending({ dispatchState: 'dispatching' }),
      event: { type: 'execution_interrupted', at, abortOperationMatches: true } as TurnEvent,
      code: 'ABORT_OPERATION_MISMATCH',
    },
    {
      name: 'running reconcile deadline is not applicable',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'reconcile_deadline_reached', at } as TurnEvent,
      code: 'ILLEGAL_TRANSITION',
    },
  ])('$name', ({ initial, event, code }) => {
    const result = transitionTurn(initial, event);
    expect(result).toEqual({ ok: false, code, state: initial });
  });

  it.each([
    {
      name: 'pending start/clone/prompt failure fails',
      initial: pending(),
      event: { type: 'fail', at, failureReason: 'runtime_start_failed' } as TurnEvent,
      failureReason: 'runtime_start_failed',
      dispatchState: 'queued',
    },
    {
      name: 'running runtime failure fails',
      initial: pending({ status: 'running', dispatchState: 'accepted' }),
      event: { type: 'fail', at, failureReason: 'runtime_crashed' } as TurnEvent,
      failureReason: 'runtime_crashed',
      dispatchState: 'accepted',
    },
    {
      name: 'aborting abnormal failure fails',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'fail', at, failureReason: 'turn_timeout' } as TurnEvent,
      failureReason: 'turn_timeout',
      dispatchState: 'accepted',
    },
    {
      name: 'pending reconcile deadline fails with internal_error',
      initial: pending({ dispatchState: 'reconciling' }),
      event: { type: 'reconcile_deadline_reached', at } as TurnEvent,
      failureReason: 'internal_error',
      dispatchState: 'reconciling',
    },
    {
      name: 'aborting reconcile deadline fails with internal_error',
      initial: pending({ status: 'aborting', dispatchState: 'accepted' }),
      event: { type: 'reconcile_deadline_reached', at } as TurnEvent,
      failureReason: 'internal_error',
      dispatchState: 'accepted',
    },
  ])('$name', ({ initial, event, failureReason, dispatchState }) => {
    const result = transitionTurn(initial, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.status).toBe('failed');
    expect(result.state.failureReason).toBe(failureReason);
    expect(result.state.dispatchState).toBe(dispatchState);
    expect(result.state.endedAt).toBe(at);
    expect(eventTypes(result.effects)).toEqual(['append:turn.failed', 'release_active_turn']);
  });

  it('keeps the first terminal state immutable across every later event', () => {
    const terminals: TurnMachineState[] = [
      pending({ status: 'completed', dispatchState: 'accepted', endedAt: at }),
      pending({
        status: 'failed',
        dispatchState: 'accepted',
        failureReason: 'llm_error',
        endedAt: at,
      }),
      pending({ status: 'aborted', dispatchState: 'queued', endedAt: at }),
    ];
    const events: TurnEvent[] = [
      { type: 'dispatch_started' },
      { type: 'dispatch_unknown' },
      { type: 'abort_requested', at: at2 },
      { type: 'dispatch_not_sent_confirmed', at: at2 },
      { type: 'execution_succeeded', at: at2 },
      { type: 'execution_failed', at: at2, failureReason: 'internal_error' },
      { type: 'execution_interrupted', at: at2, abortOperationMatches: true },
      { type: 'fail', at: at2, failureReason: 'internal_error' },
      { type: 'reconcile_deadline_reached', at: at2 },
    ];
    for (const terminal of terminals) {
      expect(isTurnTerminal(terminal.status)).toBe(true);
      for (const event of events) {
        const result = transitionTurn(terminal, event);
        expect(result).toEqual({ ok: false, code: 'TURN_ALREADY_TERMINAL', state: terminal });
      }
      const callback = transitionTurn(terminal, { type: 'prompt_accepted' });
      expect(callback.ok).toBe(true);
      if (!callback.ok) continue;
      expect(callback.changed).toBe(false);
      expect(callback.state).toEqual(terminal);
      expect(eventTypes(callback.effects)).toEqual(['respond:drain_only']);
    }
  });
});
