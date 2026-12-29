import { describe, expect, it } from 'vitest';
import {
  VOLUME_STATES,
  transitionVolume,
  type VolumeEvent,
  type VolumeState,
} from '../src/index.js';

const events: VolumeEvent[] = [
  { type: 'provisioned' },
  { type: 'provision_failed' },
  { type: 'retry_provision' },
  { type: 'loss_detected' },
  { type: 'start_delete' },
  { type: 'delete_confirmed' },
];

const allowed: Record<string, VolumeState> = {
  'provisioning:provisioned': 'ready',
  'provisioning:provision_failed': 'error',
  'provisioning:start_delete': 'deleting',
  'error:retry_provision': 'provisioning',
  'error:start_delete': 'deleting',
  'ready:loss_detected': 'error',
  'ready:start_delete': 'deleting',
  'deleting:delete_confirmed': 'deleted',
};

describe('Volume state machine', () => {
  it.each(
    VOLUME_STATES.flatMap((state) =>
      events.map((event) => ({ state, event, key: `${state}:${event.type}` })),
    ),
  )('covers $state + $event.type', ({ state, event, key }) => {
    const expected = allowed[key];
    const result = transitionVolume(state, event);
    if (expected) {
      expect(result).toEqual({ ok: true, state: expected });
    } else {
      expect(result).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION', state });
    }
  });

  it('keeps deleted terminal and forbids automatic expiry state', () => {
    for (const event of events) {
      expect(transitionVolume('deleted', event).ok).toBe(false);
    }
    expect(VOLUME_STATES).toEqual(['provisioning', 'ready', 'error', 'deleting', 'deleted']);
  });
});
