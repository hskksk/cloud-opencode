import type { FailureReason } from '@cloud-opencode/contracts';

export const OPENCODE_SESSION_STATES = [
  'uninitialized',
  'creating',
  'ready',
  'recovery_required',
] as const;
export type OpencodeSessionState = (typeof OPENCODE_SESSION_STATES)[number];

export type OpencodeSessionEvent =
  | 'allocate_id'
  | 'create_confirmed'
  | 'create_failed_retry'
  | 'mark_recovery_required'
  | 'recovery_completed';

export type OpencodeSessionTransitionResult =
  | { ok: true; state: OpencodeSessionState }
  | { ok: false; code: 'ILLEGAL_TRANSITION'; state: OpencodeSessionState };

export function transitionOpencodeSessionState(
  state: OpencodeSessionState,
  event: OpencodeSessionEvent,
): OpencodeSessionTransitionResult {
  switch (state) {
    case 'uninitialized':
      if (event === 'allocate_id') return { ok: true, state: 'creating' };
      break;
    case 'creating':
      if (event === 'create_confirmed') return { ok: true, state: 'ready' };
      if (event === 'create_failed_retry') return { ok: true, state: 'creating' };
      if (event === 'mark_recovery_required') return { ok: true, state: 'recovery_required' };
      break;
    case 'ready':
      if (event === 'mark_recovery_required') return { ok: true, state: 'recovery_required' };
      break;
    case 'recovery_required':
      if (event === 'recovery_completed') return { ok: true, state: 'ready' };
      break;
  }
  return { ok: false, code: 'ILLEGAL_TRANSITION', state };
}

export const TURN_RECONCILIATION_STATES = ['pending', 'draining', 'complete', 'error'] as const;
export type TurnReconciliationState = (typeof TURN_RECONCILIATION_STATES)[number];

export type ReconciliationEvent =
  'start' | 'begin_drain' | 'cursor_confirmed' | 'cursor_unconfirmed';

export type ReconciliationTransitionResult =
  | { ok: true; state: TurnReconciliationState }
  | { ok: false; code: 'ILLEGAL_TRANSITION'; state: TurnReconciliationState | null };

export function transitionReconciliationState(
  state: TurnReconciliationState | null,
  event: ReconciliationEvent,
): ReconciliationTransitionResult {
  if (state === null) {
    if (event === 'start') return { ok: true, state: 'pending' };
    return { ok: false, code: 'ILLEGAL_TRANSITION', state };
  }
  switch (state) {
    case 'pending':
      if (event === 'begin_drain') return { ok: true, state: 'draining' };
      if (event === 'cursor_unconfirmed') return { ok: true, state: 'error' };
      break;
    case 'draining':
      if (event === 'cursor_confirmed') return { ok: true, state: 'complete' };
      if (event === 'cursor_unconfirmed') return { ok: true, state: 'error' };
      break;
    case 'complete':
    case 'error':
      break;
  }
  return { ok: false, code: 'ILLEGAL_TRANSITION', state };
}

export type RequestedTurnTerminal =
  { status: 'failed'; failureReason: FailureReason } | { status: 'aborted' };

export interface ReconciliationOutcomeInput {
  cursorConfirmed: boolean;
  terminalTurn?: RequestedTurnTerminal | null;
}

export interface ReconciliationOutcome {
  reconciliationState: 'complete' | 'error';
  opencodeSessionState: 'ready' | 'recovery_required';
  newPromptAllowed: boolean;
  turnTerminal: {
    status: 'failed' | 'aborted';
    failureReason: FailureReason | null;
  } | null;
  releaseActiveTurn: boolean;
}

/**
 * Quarantine drain result. Even when the Turn is finalized as failed/aborted,
 * an unconfirmed cursor leaves the session in recovery_required and blocks new prompts.
 */
export function evaluateReconciliationOutcome(
  input: ReconciliationOutcomeInput,
): ReconciliationOutcome {
  const cursorConfirmed = input.cursorConfirmed;
  const terminalTurn = input.terminalTurn
    ? input.terminalTurn.status === 'failed'
      ? { status: 'failed' as const, failureReason: input.terminalTurn.failureReason }
      : { status: 'aborted' as const, failureReason: null }
    : null;
  return {
    reconciliationState: cursorConfirmed ? 'complete' : 'error',
    opencodeSessionState: cursorConfirmed ? 'ready' : 'recovery_required',
    newPromptAllowed: cursorConfirmed,
    turnTerminal: terminalTurn,
    releaseActiveTurn: terminalTurn !== null,
  };
}

export interface ManualRecoveryInput {
  current: OpencodeSessionState;
  cursorConfirmed: boolean;
}

export interface ManualRecoveryResult {
  opencodeSessionState: OpencodeSessionState;
  newPromptAllowed: boolean;
}

export function evaluateManualRecovery(input: ManualRecoveryInput): ManualRecoveryResult {
  if (input.current === 'recovery_required' && input.cursorConfirmed) {
    return { opencodeSessionState: 'ready', newPromptAllowed: true };
  }
  return {
    opencodeSessionState: input.current,
    newPromptAllowed: input.current !== 'recovery_required',
  };
}
