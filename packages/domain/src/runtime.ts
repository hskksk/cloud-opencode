import type { RuntimeState } from '@cloud-opencode/contracts';

export type RuntimeStopReason = 'idle' | 'manual' | 'delete' | 'cancel' | 'recovery';

export type RuntimeEvent =
  | { type: 'ready' }
  | { type: 'fail' }
  | { type: 'prompt_accepted' }
  | { type: 'turn_ended' }
  | { type: 'stop_requested'; reason: RuntimeStopReason }
  | { type: 'stop_confirmed' }
  | { type: 'stop_failed' }
  | { type: 'start_next_generation' };

export type RuntimeTransitionResult =
  | { ok: true; state: RuntimeState }
  | { ok: false; code: 'ILLEGAL_TRANSITION'; state: RuntimeState };

const STOP_REASONS_BY_STATE: Readonly<Record<RuntimeState, readonly RuntimeStopReason[]>> = {
  stopped: [],
  starting: ['cancel', 'delete'],
  ready: ['idle', 'manual', 'delete'],
  busy: ['delete'],
  stopping: [],
  error: ['recovery', 'delete'],
};

export function transitionRuntime(
  state: RuntimeState,
  event: RuntimeEvent,
): RuntimeTransitionResult {
  switch (event.type) {
    case 'ready':
      if (state === 'starting') return { ok: true, state: 'ready' };
      break;
    case 'fail':
      if (state === 'starting') return { ok: true, state: 'error' };
      break;
    case 'prompt_accepted':
      if (state === 'ready') return { ok: true, state: 'busy' };
      break;
    case 'turn_ended':
      if (state === 'busy') return { ok: true, state: 'ready' };
      break;
    case 'stop_requested':
      if (STOP_REASONS_BY_STATE[state].includes(event.reason)) {
        return { ok: true, state: 'stopping' };
      }
      break;
    case 'stop_confirmed':
      if (state === 'stopping') return { ok: true, state: 'stopped' };
      break;
    case 'stop_failed':
      if (state === 'stopping') return { ok: true, state: 'error' };
      break;
    case 'start_next_generation':
      if (state === 'stopped') return { ok: true, state: 'starting' };
      break;
  }
  return { ok: false, code: 'ILLEGAL_TRANSITION', state };
}
