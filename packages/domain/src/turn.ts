import type { FailureReason, PromptAcceptedAction, TurnStatus } from '@cloud-opencode/contracts';
import { TURN_TERMINAL_STATUSES } from '@cloud-opencode/contracts';

export const TURN_DISPATCH_STATES = ['queued', 'dispatching', 'accepted', 'reconciling'] as const;
export type TurnDispatchState = (typeof TURN_DISPATCH_STATES)[number];

export type TurnDispatchEvent =
  'claim' | 'prompt_accepted' | 'result_unknown' | 'confirmed_not_sent';

export type DispatchTransitionResult =
  | { ok: true; state: TurnDispatchState }
  | { ok: false; code: 'ILLEGAL_DISPATCH_TRANSITION'; state: TurnDispatchState };

export function transitionDispatchState(
  state: TurnDispatchState,
  event: TurnDispatchEvent,
): DispatchTransitionResult {
  switch (state) {
    case 'queued':
      if (event === 'claim') return { ok: true, state: 'dispatching' };
      if (event === 'prompt_accepted') return { ok: true, state: 'accepted' };
      break;
    case 'dispatching':
      if (event === 'result_unknown') return { ok: true, state: 'reconciling' };
      if (event === 'prompt_accepted') return { ok: true, state: 'accepted' };
      if (event === 'confirmed_not_sent') return { ok: true, state: 'dispatching' };
      break;
    case 'reconciling':
      if (event === 'prompt_accepted') return { ok: true, state: 'accepted' };
      if (event === 'confirmed_not_sent') return { ok: true, state: 'dispatching' };
      break;
    case 'accepted':
      break;
  }
  return { ok: false, code: 'ILLEGAL_DISPATCH_TRANSITION', state };
}

export interface TurnMachineState {
  status: TurnStatus;
  dispatchState: TurnDispatchState;
  failureReason: FailureReason | null;
  endedAt: string | null;
}

export function createInitialTurnState(): TurnMachineState {
  return {
    status: 'pending',
    dispatchState: 'queued',
    failureReason: null,
    endedAt: null,
  };
}

export function isTurnTerminal(status: TurnStatus): boolean {
  return TURN_TERMINAL_STATUSES.has(status);
}

export type TurnEffect =
  | {
      type: 'append_event';
      event: 'turn.started' | 'turn.completed' | 'turn.failed' | 'turn.aborted';
    }
  | { type: 'cancel_dispatch_operation' }
  | { type: 'register_dispatch_reconcile_operation' }
  | { type: 'register_interrupt_operation' }
  | { type: 'ensure_interrupt_operation' }
  | { type: 'respond_prompt_accepted'; action: PromptAcceptedAction }
  | { type: 'release_active_turn' };

export type TurnEvent =
  | { type: 'dispatch_started' }
  | { type: 'dispatch_unknown' }
  | { type: 'prompt_accepted' }
  | { type: 'abort_requested'; at: string }
  | { type: 'dispatch_not_sent_confirmed'; at: string }
  | { type: 'execution_succeeded'; at: string }
  | { type: 'execution_failed'; at: string; failureReason: FailureReason }
  | { type: 'execution_interrupted'; at: string; abortOperationMatches: boolean }
  | { type: 'fail'; at: string; failureReason: FailureReason }
  | { type: 'reconcile_deadline_reached'; at: string };

export type TurnTransitionError =
  'ILLEGAL_TRANSITION' | 'TURN_ALREADY_TERMINAL' | 'ABORT_OPERATION_MISMATCH';

export type TurnTransitionResult =
  | { ok: true; state: TurnMachineState; changed: boolean; effects: readonly TurnEffect[] }
  | { ok: false; code: TurnTransitionError; state: TurnMachineState };

function unchanged(
  state: TurnMachineState,
  effects: readonly TurnEffect[] = [],
): TurnTransitionResult {
  return { ok: true, state, changed: false, effects };
}

function changed(next: TurnMachineState, effects: readonly TurnEffect[]): TurnTransitionResult {
  return { ok: true, state: next, changed: true, effects };
}

function terminalResult(
  state: TurnMachineState,
  status: 'completed' | 'failed' | 'aborted',
  failureReason: FailureReason | null,
  at: string,
  extraEffects: readonly TurnEffect[] = [],
): TurnTransitionResult {
  const next: TurnMachineState = {
    ...state,
    status,
    failureReason: status === 'failed' ? failureReason : null,
    endedAt: at,
  };
  return changed(next, [
    ...extraEffects,
    { type: 'append_event', event: `turn.${status}` },
    { type: 'release_active_turn' },
  ]);
}

export function transitionTurn(state: TurnMachineState, event: TurnEvent): TurnTransitionResult {
  if (isTurnTerminal(state.status)) {
    if (event.type === 'prompt_accepted') {
      // Terminal callbacks must not append turn.started; agent switches to quarantine drain.
      return unchanged(state, [{ type: 'respond_prompt_accepted', action: 'drain_only' }]);
    }
    return { ok: false, code: 'TURN_ALREADY_TERMINAL', state };
  }

  switch (event.type) {
    case 'dispatch_started': {
      if (state.status !== 'pending') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      const dispatch = transitionDispatchState(state.dispatchState, 'claim');
      if (!dispatch.ok) {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      return changed({ ...state, dispatchState: dispatch.state }, []);
    }

    case 'dispatch_unknown': {
      if (state.status !== 'pending') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      const dispatch = transitionDispatchState(state.dispatchState, 'result_unknown');
      if (!dispatch.ok) {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      return changed({ ...state, dispatchState: dispatch.state }, []);
    }

    case 'prompt_accepted': {
      if (state.status === 'running') {
        if (state.dispatchState !== 'accepted') {
          return { ok: false, code: 'ILLEGAL_TRANSITION', state };
        }
        return unchanged(state, [{ type: 'respond_prompt_accepted', action: 'continue' }]);
      }
      if (state.status === 'pending') {
        const dispatch = transitionDispatchState(state.dispatchState, 'prompt_accepted');
        if (!dispatch.ok) {
          return { ok: false, code: 'ILLEGAL_TRANSITION', state };
        }
        return changed({ ...state, status: 'running', dispatchState: dispatch.state }, [
          { type: 'append_event', event: 'turn.started' },
          { type: 'respond_prompt_accepted', action: 'continue' },
        ]);
      }
      // status === 'aborting'
      const wasAccepted = state.dispatchState === 'accepted';
      const dispatch = wasAccepted
        ? { ok: true as const, state: 'accepted' as const }
        : transitionDispatchState(state.dispatchState, 'prompt_accepted');
      if (!dispatch.ok) {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      const effects: TurnEffect[] = [];
      if (!wasAccepted) {
        effects.push({ type: 'append_event', event: 'turn.started' });
      }
      effects.push(
        { type: 'ensure_interrupt_operation' },
        { type: 'respond_prompt_accepted', action: 'interrupt' },
      );
      if (wasAccepted) {
        return unchanged(state, effects);
      }
      return changed({ ...state, status: 'aborting', dispatchState: 'accepted' }, effects);
    }

    case 'abort_requested': {
      if (state.status === 'pending' && state.dispatchState === 'queued') {
        // Only the pre-dispatch queued state can be aborted without touching the agent.
        return terminalResult(state, 'aborted', null, event.at, [
          { type: 'cancel_dispatch_operation' },
        ]);
      }
      if (state.status === 'pending') {
        if (state.dispatchState === 'accepted') {
          return changed({ ...state, status: 'aborting' }, [
            { type: 'ensure_interrupt_operation' },
          ]);
        }
        return changed({ ...state, status: 'aborting' }, [
          { type: 'register_dispatch_reconcile_operation' },
        ]);
      }
      if (state.status === 'running') {
        return changed({ ...state, status: 'aborting' }, [
          { type: 'register_interrupt_operation' },
        ]);
      }
      if (state.status === 'aborting') {
        return unchanged(state, [{ type: 'ensure_interrupt_operation' }]);
      }
      return { ok: false, code: 'ILLEGAL_TRANSITION', state };
    }

    case 'dispatch_not_sent_confirmed': {
      if (state.status !== 'aborting' || state.dispatchState === 'accepted') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      return terminalResult(state, 'aborted', null, event.at, [
        { type: 'cancel_dispatch_operation' },
      ]);
    }

    case 'execution_succeeded': {
      if (state.status !== 'running' && state.status !== 'aborting') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      // If success is confirmed before interrupt takes effect, completed wins the terminal CAS.
      return terminalResult(state, 'completed', null, event.at);
    }

    case 'execution_failed': {
      if (state.status !== 'running' && state.status !== 'aborting') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      return terminalResult(state, 'failed', event.failureReason, event.at);
    }

    case 'execution_interrupted': {
      if (state.status !== 'aborting') {
        return { ok: false, code: 'ABORT_OPERATION_MISMATCH', state };
      }
      if (!event.abortOperationMatches) {
        // shutdown / superseded / inactivity must not be treated as a user abort.
        return { ok: false, code: 'ABORT_OPERATION_MISMATCH', state };
      }
      return terminalResult(state, 'aborted', null, event.at);
    }

    case 'fail': {
      return terminalResult(state, 'failed', event.failureReason, event.at);
    }

    case 'reconcile_deadline_reached': {
      if (state.status !== 'pending' && state.status !== 'aborting') {
        return { ok: false, code: 'ILLEGAL_TRANSITION', state };
      }
      return terminalResult(state, 'failed', 'internal_error', event.at);
    }
  }
}

export type TurnTerminalEventName = 'turn.completed' | 'turn.failed' | 'turn.aborted';

export function terminalEventName(
  status: 'completed' | 'failed' | 'aborted',
): TurnTerminalEventName {
  return `turn.${status}`;
}

export type ScopedAbortAction = 'ignore' | 'abort_queued' | 'finish' | 'interrupt';

export function evaluateScopedAbort(input: {
  state: TurnMachineState;
  hasRuntimeReservation: boolean;
  resultRecorded: boolean;
}): ScopedAbortAction {
  const { state } = input;
  if (isTurnTerminal(state.status) || input.resultRecorded) return 'ignore';
  if (state.dispatchState !== 'queued') return 'interrupt';
  if (!input.hasRuntimeReservation && state.status === 'pending') return 'abort_queued';
  return 'finish';
}

export type ScopedTerminal =
  | { status: 'completed' | 'aborted'; failureReason: null }
  | { status: 'failed'; failureReason: FailureReason };

export interface ScopedTerminalInput {
  runtimeLifetimeExceeded?: boolean;
  runtimeCrashed?: boolean;
  deadlineReached?: boolean;
  deadlineInterrupted?: boolean;
  journalSyncFailed?: boolean;
  startFailure?: 'runtime_start_failed' | 'repository_clone_failed';
  abortRequested?: boolean;
  execution?: 'completed' | 'failed' | 'interrupted' | 'not_sent';
  flushConfirmed?: boolean;
}

/** Select the result after stop and Drive release have been confirmed. */
export function chooseTerminal(input: ScopedTerminalInput): ScopedTerminal {
  if (input.runtimeLifetimeExceeded) {
    return { status: 'failed', failureReason: 'runtime_lifetime_exceeded' };
  }
  if (input.runtimeCrashed) return { status: 'failed', failureReason: 'runtime_crashed' };
  const executionRecorded = input.execution === 'completed' || input.execution === 'failed';
  if (input.deadlineInterrupted || (input.deadlineReached && !executionRecorded)) {
    return { status: 'failed', failureReason: 'turn_timeout' };
  }
  if (
    input.execution !== 'not_sent' &&
    (input.journalSyncFailed || (input.execution === 'completed' && !input.flushConfirmed))
  ) {
    return { status: 'failed', failureReason: 'journal_sync_failed' };
  }
  if (input.startFailure) return { status: 'failed', failureReason: input.startFailure };
  if (
    input.abortRequested &&
    (input.execution === 'interrupted' || input.execution === 'not_sent')
  ) {
    return { status: 'aborted', failureReason: null };
  }
  if (input.execution === 'completed') return { status: 'completed', failureReason: null };
  if (input.execution === 'failed') return { status: 'failed', failureReason: 'llm_error' };
  return { status: 'failed', failureReason: 'internal_error' };
}
