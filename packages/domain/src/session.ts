import type { SessionPhase, TurnStatus } from '@cloud-opencode/contracts';
import type { OpencodeSessionState } from './recovery.js';
import type { VolumeState } from './volume.js';

export type SendMessageRejectionCode =
  | 'SESSION_DELETING'
  | 'VOLUME_EXPIRED'
  | 'RUNTIME_STOPPING'
  | 'SESSION_BUSY'
  | 'SESSION_RECOVERY_REQUIRED';

export type SendMessageDecision = { ok: true } | { ok: false; code: SendMessageRejectionCode };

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
