export const VOLUME_STATES = ['provisioning', 'ready', 'error', 'deleting', 'deleted'] as const;
export type VolumeState = (typeof VOLUME_STATES)[number];

export type VolumeEvent =
  | { type: 'provisioned' }
  | { type: 'provision_failed' }
  | { type: 'retry_provision' }
  | { type: 'loss_detected' }
  | { type: 'start_delete' }
  | { type: 'delete_confirmed' };

export type VolumeTransitionResult =
  { ok: true; state: VolumeState } | { ok: false; code: 'ILLEGAL_TRANSITION'; state: VolumeState };

export function transitionVolume(state: VolumeState, event: VolumeEvent): VolumeTransitionResult {
  switch (state) {
    case 'provisioning':
      if (event.type === 'start_delete') return { ok: true, state: 'deleting' };
      if (event.type === 'provisioned') return { ok: true, state: 'ready' };
      if (event.type === 'provision_failed') return { ok: true, state: 'error' };
      break;
    case 'ready':
      if (event.type === 'start_delete') return { ok: true, state: 'deleting' };
      if (event.type === 'loss_detected') return { ok: true, state: 'error' };
      break;
    case 'error':
      if (event.type === 'retry_provision') return { ok: true, state: 'provisioning' };
      if (event.type === 'start_delete') return { ok: true, state: 'deleting' };
      break;
    case 'deleting':
      if (event.type === 'delete_confirmed') return { ok: true, state: 'deleted' };
      break;
    case 'deleted':
      break;
  }
  return { ok: false, code: 'ILLEGAL_TRANSITION', state };
}
