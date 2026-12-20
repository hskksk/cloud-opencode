import { describe, expect, it } from 'vitest';
import {
  OPENCODE_SESSION_STATES,
  TURN_RECONCILIATION_STATES,
  evaluateManualRecovery,
  evaluateReconciliationOutcome,
  transitionOpencodeSessionState,
  transitionReconciliationState,
  type OpencodeSessionEvent,
  type OpencodeSessionState,
  type ReconciliationEvent,
  type TurnReconciliationState,
} from '../src/index.js';

describe('opencode_session_state machine', () => {
  const allowed: Record<string, OpencodeSessionState> = {
    'uninitialized:allocate_id': 'creating',
    'creating:create_confirmed': 'ready',
    'creating:create_failed_retry': 'creating',
    'creating:mark_recovery_required': 'recovery_required',
    'ready:mark_recovery_required': 'recovery_required',
    'recovery_required:recovery_completed': 'ready',
  };
  const events: OpencodeSessionEvent[] = [
    'allocate_id',
    'create_confirmed',
    'create_failed_retry',
    'mark_recovery_required',
    'recovery_completed',
  ];

  it.each(
    OPENCODE_SESSION_STATES.flatMap((state) =>
      events.map((event) => ({ state, event, key: `${state}:${event}` })),
    ),
  )('covers $key', ({ state, event, key }) => {
    const expected = allowed[key];
    const result = transitionOpencodeSessionState(state, event);
    if (expected) {
      expect(result).toEqual({ ok: true, state: expected });
    } else {
      expect(result).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION', state });
    }
  });

  it('never allocates a second OpenCode session ID', () => {
    for (const state of ['creating', 'ready', 'recovery_required'] as const) {
      expect(transitionOpencodeSessionState(state, 'allocate_id').ok).toBe(false);
    }
  });
});

describe('turn_reconciliations state machine', () => {
  it.each([
    { state: null, event: 'start' as const, expected: { ok: true, state: 'pending' } },
    {
      state: null,
      event: 'begin_drain' as const,
      expected: { ok: false, code: 'ILLEGAL_TRANSITION', state: null },
    },
    {
      state: 'pending' as const,
      event: 'begin_drain' as const,
      expected: { ok: true, state: 'draining' },
    },
    {
      state: 'pending' as const,
      event: 'cursor_confirmed' as const,
      expected: { ok: false, code: 'ILLEGAL_TRANSITION', state: 'pending' },
    },
    {
      state: 'pending' as const,
      event: 'cursor_unconfirmed' as const,
      expected: { ok: true, state: 'error' },
    },
    {
      state: 'draining' as const,
      event: 'cursor_confirmed' as const,
      expected: { ok: true, state: 'complete' },
    },
    {
      state: 'draining' as const,
      event: 'cursor_unconfirmed' as const,
      expected: { ok: true, state: 'error' },
    },
    {
      state: 'draining' as const,
      event: 'begin_drain' as const,
      expected: { ok: false, code: 'ILLEGAL_TRANSITION', state: 'draining' },
    },
    ...(['complete', 'error'] as const).flatMap((state: TurnReconciliationState) =>
      (
        ['start', 'begin_drain', 'cursor_confirmed', 'cursor_unconfirmed'] as ReconciliationEvent[]
      ).map((event) => ({
        state,
        event,
        expected: { ok: false as const, code: 'ILLEGAL_TRANSITION' as const, state },
      })),
    ),
  ])('covers $state + $event', ({ state, event, expected }) => {
    expect(transitionReconciliationState(state, event)).toEqual(expected);
  });

  it('lists all reconciliation states', () => {
    expect(TURN_RECONCILIATION_STATES).toEqual(['pending', 'draining', 'complete', 'error']);
  });
});

describe('quarantine reconciliation outcomes', () => {
  it.each([
    {
      name: 'confirmed cursor reopens session without terminal turn',
      cursorConfirmed: true,
      terminalTurn: null,
      expected: {
        reconciliationState: 'complete',
        opencodeSessionState: 'ready',
        newPromptAllowed: true,
        turnTerminal: null,
        releaseActiveTurn: false,
      },
    },
    {
      name: 'confirmed cursor finalizes failed turn and allows next prompt',
      cursorConfirmed: true,
      terminalTurn: { status: 'failed' as const, failureReason: 'llm_error' as const },
      expected: {
        reconciliationState: 'complete',
        opencodeSessionState: 'ready',
        newPromptAllowed: true,
        turnTerminal: { status: 'failed', failureReason: 'llm_error' },
        releaseActiveTurn: true,
      },
    },
    {
      name: 'confirmed cursor finalizes aborted turn with null reason',
      cursorConfirmed: true,
      terminalTurn: { status: 'aborted' as const },
      expected: {
        reconciliationState: 'complete',
        opencodeSessionState: 'ready',
        newPromptAllowed: true,
        turnTerminal: { status: 'aborted', failureReason: null },
        releaseActiveTurn: true,
      },
    },
    {
      name: 'unconfirmed cursor sets recovery_required and blocks prompts',
      cursorConfirmed: false,
      terminalTurn: null,
      expected: {
        reconciliationState: 'error',
        opencodeSessionState: 'recovery_required',
        newPromptAllowed: false,
        turnTerminal: null,
        releaseActiveTurn: false,
      },
    },
    {
      name: 'unconfirmed cursor can still fail turn but blocks prompts',
      cursorConfirmed: false,
      terminalTurn: { status: 'failed' as const, failureReason: 'internal_error' as const },
      expected: {
        reconciliationState: 'error',
        opencodeSessionState: 'recovery_required',
        newPromptAllowed: false,
        turnTerminal: { status: 'failed', failureReason: 'internal_error' },
        releaseActiveTurn: true,
      },
    },
    {
      name: 'unconfirmed cursor can still abort turn but blocks prompts',
      cursorConfirmed: false,
      terminalTurn: { status: 'aborted' as const },
      expected: {
        reconciliationState: 'error',
        opencodeSessionState: 'recovery_required',
        newPromptAllowed: false,
        turnTerminal: { status: 'aborted', failureReason: null },
        releaseActiveTurn: true,
      },
    },
  ])('$name', ({ cursorConfirmed, terminalTurn, expected }) => {
    expect(evaluateReconciliationOutcome({ cursorConfirmed, terminalTurn })).toEqual(expected);
  });

  it.each([
    {
      current: 'recovery_required' as const,
      cursorConfirmed: true,
      expected: { opencodeSessionState: 'ready', newPromptAllowed: true },
    },
    {
      current: 'recovery_required' as const,
      cursorConfirmed: false,
      expected: { opencodeSessionState: 'recovery_required', newPromptAllowed: false },
    },
    {
      current: 'ready' as const,
      cursorConfirmed: false,
      expected: { opencodeSessionState: 'ready', newPromptAllowed: true },
    },
    {
      current: 'creating' as const,
      cursorConfirmed: false,
      expected: { opencodeSessionState: 'creating', newPromptAllowed: true },
    },
  ])('manual recovery from $current with cursorConfirmed=$cursorConfirmed', (input) => {
    expect(
      evaluateManualRecovery({
        current: input.current,
        cursorConfirmed: input.cursorConfirmed,
      }),
    ).toEqual(input.expected);
  });
});
