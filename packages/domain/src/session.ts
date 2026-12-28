import type {
  RuntimeId,
  RuntimeState,
  SessionPhase,
  TurnId,
  TurnStatus,
} from '@cloud-opencode/contracts';
import { TURN_ACTIVE_STATUSES } from '@cloud-opencode/contracts';
import type { OpencodeSessionState } from './recovery.js';
import type { RuntimeStopReason } from './runtime.js';
import type { TurnEffect, TurnMachineState } from './turn.js';
import { isTurnTerminal, transitionTurn } from './turn.js';
import type { VolumeState } from './volume.js';

export interface RuntimeSnapshot {
  id: RuntimeId;
  generation: number;
  state: RuntimeState;
}

export interface TurnSnapshot extends TurnMachineState {
  id: TurnId;
}

export interface SessionSnapshot {
  deletingAt: string | null;
  volumeState: VolumeState | null;
  opencodeSessionState: OpencodeSessionState;
  currentRuntime: RuntimeSnapshot | null;
  activeTurn: TurnSnapshot | null;
  hasIncompleteReconciliation?: boolean;
}

export type SessionPhaseInput = Pick<
  SessionSnapshot,
  'deletingAt' | 'volumeState' | 'opencodeSessionState' | 'currentRuntime' | 'activeTurn'
>;

function activeTurnStatus(turn: TurnSnapshot | null): TurnStatus | null {
  if (!turn || isTurnTerminal(turn.status)) {
    return null;
  }
  return TURN_ACTIVE_STATUSES.has(turn.status) ? turn.status : null;
}

/**
 * Derive the public Session phase from source rows. Priority follows
 * docs/design/data-model.md §8.4 and never updates a stored phase column.
 */
export function deriveSessionPhase(input: SessionPhaseInput): SessionPhase {
  const runtimeState = input.currentRuntime?.state ?? null;
  const activeStatus = activeTurnStatus(input.activeTurn);

  if (input.deletingAt !== null) return 'deleting';
  if (input.volumeState === 'provisioning') return 'provisioning';
  if (
    input.volumeState === 'error' ||
    runtimeState === 'error' ||
    input.opencodeSessionState === 'recovery_required'
  ) {
    return 'error';
  }
  if (activeStatus === 'pending' || runtimeState === 'starting') return 'starting';
  if (activeStatus === 'running' || activeStatus === 'aborting') return 'busy';
  if (runtimeState === 'stopping') return 'stopping';
  if ((runtimeState === 'ready' || runtimeState === 'busy') && activeStatus === null) {
    return 'idle';
  }
  if (
    input.volumeState === 'ready' &&
    (input.currentRuntime === null || runtimeState === 'stopped')
  ) {
    return 'stopped';
  }
  return 'error';
}

export type SendMessageRejectionCode =
  | 'SESSION_DELETING'
  | 'VOLUME_EXPIRED'
  | 'RUNTIME_STOPPING'
  | 'SESSION_BUSY'
  | 'SESSION_RECOVERY_REQUIRED';

export type SendMessageDecision = { ok: true } | { ok: false; code: SendMessageRejectionCode };

/** Acceptance gate for POST /v1/sessions/{id}/messages (Turn creation rules). */
export function evaluateSendMessage(session: SessionSnapshot): SendMessageDecision {
  if (session.deletingAt !== null) {
    return { ok: false, code: 'SESSION_DELETING' };
  }
  if (session.volumeState === 'error' || session.volumeState === 'deleted') {
    return { ok: false, code: 'VOLUME_EXPIRED' };
  }
  if (session.currentRuntime?.state === 'stopping') {
    return { ok: false, code: 'RUNTIME_STOPPING' };
  }
  if (activeTurnStatus(session.activeTurn) !== null) {
    return { ok: false, code: 'SESSION_BUSY' };
  }
  if (session.opencodeSessionState === 'recovery_required' || session.hasIncompleteReconciliation) {
    return { ok: false, code: 'SESSION_RECOVERY_REQUIRED' };
  }
  return { ok: true };
}

export const SCOPED_CLEANUP_STEPS = [
  'drain',
  'shutdown',
  'stop',
  'verify',
  'idle_delete',
  'blocked',
] as const;
export type ScopedCleanupStep = (typeof SCOPED_CLEANUP_STEPS)[number];

export interface ScopedSessionInput {
  deletingAt: string | null;
  volumeState: VolumeState | null;
  opencodeSessionState: OpencodeSessionState;
  hasRuntimeReservation: boolean;
  activeTurnStatus: TurnStatus | null;
  cleanupStep: ScopedCleanupStep | null;
  reconciliation: 'none' | 'recoverable_dirty' | 'blocked';
}

type ScopedSessionPhase = Exclude<SessionPhase, 'idle'>;

function classifyScopedSession(input: ScopedSessionInput): {
  phase: ScopedSessionPhase;
  decision: SendMessageDecision;
} {
  if (input.deletingAt !== null) {
    return { phase: 'deleting', decision: { ok: false, code: 'SESSION_DELETING' } };
  }
  if (
    input.volumeState === null ||
    input.volumeState === 'error' ||
    input.volumeState === 'deleted'
  ) {
    return { phase: 'error', decision: { ok: false, code: 'VOLUME_EXPIRED' } };
  }
  const recoveryRequired = {
    phase: 'error',
    decision: { ok: false, code: 'SESSION_RECOVERY_REQUIRED' },
  } as const;
  if (
    input.cleanupStep === 'blocked' ||
    input.opencodeSessionState === 'recovery_required' ||
    input.reconciliation === 'blocked'
  ) {
    return recoveryRequired;
  }
  if (input.cleanupStep !== null) {
    return { phase: 'stopping', decision: { ok: false, code: 'RUNTIME_STOPPING' } };
  }
  const busy = { ok: false, code: 'SESSION_BUSY' } as const;
  if (input.volumeState === 'provisioning') return { phase: 'provisioning', decision: busy };
  if (input.activeTurnStatus === 'pending') return { phase: 'starting', decision: busy };
  if (input.activeTurnStatus === 'running' || input.activeTurnStatus === 'aborting') {
    return { phase: 'busy', decision: busy };
  }
  if (
    input.volumeState === 'ready' &&
    input.activeTurnStatus === null &&
    !input.hasRuntimeReservation
  ) {
    return { phase: 'stopped', decision: { ok: true } };
  }
  return recoveryRequired;
}

export function deriveScopedPhase(input: ScopedSessionInput): ScopedSessionPhase {
  return classifyScopedSession(input).phase;
}

export function evaluateScopedSend(input: ScopedSessionInput): SendMessageDecision {
  return classifyScopedSession(input).decision;
}

export type StartRuntimeDecision =
  | {
      ok: true;
      action: 'noop' | 'start' | 'recover';
      requiresVolumeReady: boolean;
    }
  | {
      ok: false;
      code:
        'SESSION_DELETING' | 'VOLUME_EXPIRED' | 'SESSION_RECOVERY_REQUIRED' | 'RUNTIME_STOPPING';
    };

/** Pre-warm / dispatch runtime start gate. */
export function evaluateStartRuntime(session: SessionSnapshot): StartRuntimeDecision {
  if (session.deletingAt !== null) {
    return { ok: false, code: 'SESSION_DELETING' };
  }
  if (session.volumeState === 'error' || session.volumeState === 'deleted') {
    return { ok: false, code: 'VOLUME_EXPIRED' };
  }
  if (session.opencodeSessionState === 'recovery_required' || session.hasIncompleteReconciliation) {
    return { ok: false, code: 'SESSION_RECOVERY_REQUIRED' };
  }
  const runtimeState = session.currentRuntime?.state;
  if (runtimeState === 'stopping') {
    return { ok: false, code: 'RUNTIME_STOPPING' };
  }
  const requiresVolumeReady = session.volumeState !== 'ready';
  if (runtimeState === 'starting' || runtimeState === 'ready' || runtimeState === 'busy') {
    return { ok: true, action: 'noop', requiresVolumeReady };
  }
  if (runtimeState === 'error') {
    return { ok: true, action: 'recover', requiresVolumeReady };
  }
  return { ok: true, action: 'start', requiresVolumeReady };
}

export type StopRuntimeDecision =
  | { ok: true; action: 'stop'; reason: RuntimeStopReason }
  | { ok: true; action: 'already_stopping' }
  | { ok: true; action: 'already_stopped' }
  | { ok: false; code: 'SESSION_DELETING' | 'SESSION_BUSY' };

/** Manual Runtime stop gate; delete uses its own internal path. */
export function evaluateStopRuntime(session: SessionSnapshot): StopRuntimeDecision {
  if (session.deletingAt !== null) {
    return { ok: false, code: 'SESSION_DELETING' };
  }
  if (activeTurnStatus(session.activeTurn) !== null) {
    return { ok: false, code: 'SESSION_BUSY' };
  }
  const runtime = session.currentRuntime;
  if (runtime === null || runtime.state === 'stopped') {
    return { ok: true, action: 'already_stopped' };
  }
  if (runtime.state === 'stopping') {
    return { ok: true, action: 'already_stopping' };
  }
  if (runtime.state === 'busy') {
    return { ok: false, code: 'SESSION_BUSY' };
  }
  if (runtime.state === 'starting') {
    return { ok: true, action: 'stop', reason: 'cancel' };
  }
  if (runtime.state === 'error') {
    return { ok: true, action: 'stop', reason: 'recovery' };
  }
  return { ok: true, action: 'stop', reason: 'manual' };
}

export type UpdateSessionDecision = { ok: true } | { ok: false; code: 'SESSION_DELETING' };

export function evaluateUpdateSession(session: SessionSnapshot): UpdateSessionDecision {
  if (session.deletingAt !== null) {
    return { ok: false, code: 'SESSION_DELETING' };
  }
  return { ok: true };
}

export interface DeleteSessionDecision {
  ok: true;
  idempotent: boolean;
  /** Delete never advances generation; current agent must still accept abort/drain callbacks. */
  keepRuntimeGeneration: boolean;
  abortActiveTurn: boolean;
  activeTurnId: TurnId | null;
}

export function evaluateDeleteSession(session: SessionSnapshot): DeleteSessionDecision {
  const activeTurn = session.activeTurn;
  const active = activeTurn !== null && activeTurnStatus(activeTurn) !== null;
  return {
    ok: true,
    idempotent: session.deletingAt !== null,
    keepRuntimeGeneration: true,
    abortActiveTurn: active,
    activeTurnId: active && activeTurn ? activeTurn.id : null,
  };
}

export interface AbortTurnInput {
  requestedTurnId?: TurnId | null;
  at: string;
  origin?: 'api' | 'delete';
}

export type AbortTurnDecision =
  | {
      ok: true;
      turnId: TurnId;
      nextState: TurnMachineState;
      immediateTerminal: boolean;
      effects: readonly TurnEffect[];
    }
  | {
      ok: false;
      code: 'SESSION_DELETING' | 'NO_ACTIVE_TURN' | 'ILLEGAL_TRANSITION';
    };

export function evaluateAbortTurn(
  session: SessionSnapshot,
  input: AbortTurnInput,
): AbortTurnDecision {
  const origin = input.origin ?? 'api';
  if (origin === 'api' && session.deletingAt !== null) {
    return { ok: false, code: 'SESSION_DELETING' };
  }
  const active = session.activeTurn;
  if (!active || isTurnTerminal(active.status)) {
    return { ok: false, code: 'NO_ACTIVE_TURN' };
  }
  if (input.requestedTurnId != null && input.requestedTurnId !== active.id) {
    return { ok: false, code: 'NO_ACTIVE_TURN' };
  }
  const transition = transitionTurn(active, { type: 'abort_requested', at: input.at });
  if (!transition.ok) {
    if (transition.code === 'TURN_ALREADY_TERMINAL') {
      return { ok: false, code: 'NO_ACTIVE_TURN' };
    }
    return { ok: false, code: 'ILLEGAL_TRANSITION' };
  }
  return {
    ok: true,
    turnId: active.id,
    nextState: transition.state,
    immediateTerminal: isTurnTerminal(transition.state.status),
    effects: transition.effects,
  };
}

export interface RuntimeCallbackGateInput {
  deletingAt: string | null;
  currentRuntime: { id: RuntimeId; generation: number } | null;
  targetRuntimeId: RuntimeId;
  targetRuntimeGeneration: number;
}

export type RuntimeCallbackGateResult =
  | { ok: true; preserveDeleting: boolean }
  | {
      ok: false;
      code: 'RUNTIME_NOT_CURRENT' | 'STALE_RUNTIME_GENERATION' | 'RUNTIME_GENERATION_MISMATCH';
    };

/**
 * Fence callbacks to the current Runtime generation. During deleting the
 * current generation stays valid so abort/drain/heartbeat callbacks still work,
 * but deleting must not be overwritten (preserveDeleting = true).
 */
export function evaluateRuntimeCallbackGate(
  input: RuntimeCallbackGateInput,
): RuntimeCallbackGateResult {
  const current = input.currentRuntime;
  if (current === null || current.id !== input.targetRuntimeId) {
    return { ok: false, code: 'RUNTIME_NOT_CURRENT' };
  }
  if (input.targetRuntimeGeneration < current.generation) {
    return { ok: false, code: 'STALE_RUNTIME_GENERATION' };
  }
  if (input.targetRuntimeGeneration > current.generation) {
    return { ok: false, code: 'RUNTIME_GENERATION_MISMATCH' };
  }
  return { ok: true, preserveDeleting: input.deletingAt !== null };
}

export interface IdleStopInput {
  session: SessionSnapshot;
  idleElapsedMs: number;
  idleTimeoutMs: number;
}

export type IdleStopDecision =
  | { ok: true; action: 'stop'; reason: 'idle' }
  | {
      ok: true;
      action: 'ignore';
      reason: 'deleting' | 'recovery_required' | 'active_turn' | 'runtime_not_ready' | 'not_idle';
    };

export function evaluateIdleStop(input: IdleStopInput): IdleStopDecision {
  const { session } = input;
  if (session.deletingAt !== null) {
    return { ok: true, action: 'ignore', reason: 'deleting' };
  }
  if (session.opencodeSessionState === 'recovery_required') {
    return { ok: true, action: 'ignore', reason: 'recovery_required' };
  }
  if (activeTurnStatus(session.activeTurn) !== null) {
    return { ok: true, action: 'ignore', reason: 'active_turn' };
  }
  if (session.currentRuntime === null || session.currentRuntime.state !== 'ready') {
    return { ok: true, action: 'ignore', reason: 'runtime_not_ready' };
  }
  if (input.idleElapsedMs < input.idleTimeoutMs) {
    return { ok: true, action: 'ignore', reason: 'not_idle' };
  }
  return { ok: true, action: 'stop', reason: 'idle' };
}
