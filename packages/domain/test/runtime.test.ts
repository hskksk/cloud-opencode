import { describe, expect, it } from 'vitest';
import { RUNTIME_STATES } from '@cloud-opencode/contracts';
import { transitionRuntime, type RuntimeEvent, type RuntimeStopReason } from '../src/index.js';

const stopReasons: RuntimeStopReason[] = ['idle', 'manual', 'delete', 'cancel', 'recovery'];

const events: Array<{ key: string; event: RuntimeEvent }> = [
  { key: 'ready', event: { type: 'ready' } },
  { key: 'fail', event: { type: 'fail' } },
  { key: 'prompt_accepted', event: { type: 'prompt_accepted' } },
  { key: 'turn_ended', event: { type: 'turn_ended' } },
  ...stopReasons.map((reason) => ({
    key: `stop:${reason}`,
    event: { type: 'stop_requested' as const, reason },
  })),
  { key: 'stop_confirmed', event: { type: 'stop_confirmed' } },
  { key: 'stop_failed', event: { type: 'stop_failed' } },
  { key: 'start_next_generation', event: { type: 'start_next_generation' } },
];

const allowed: Record<string, string> = {
  'starting:ready': 'ready',
  'starting:fail': 'error',
  'starting:stop:cancel': 'stopping',
  'starting:stop:delete': 'stopping',
  'ready:prompt_accepted': 'busy',
  'ready:stop:idle': 'stopping',
  'ready:stop:manual': 'stopping',
  'ready:stop:delete': 'stopping',
  'busy:turn_ended': 'ready',
  'busy:stop:delete': 'stopping',
  'error:stop:recovery': 'stopping',
  'error:stop:delete': 'stopping',
  'stopping:stop_confirmed': 'stopped',
  'stopping:stop_failed': 'error',
  'stopped:start_next_generation': 'starting',
};

describe('Runtime state machine', () => {
  it.each(
    RUNTIME_STATES.flatMap((state) => events.map(({ key, event }) => ({ state, key, event }))),
  )('covers $state + $key', ({ state, key, event }) => {
    const expected = allowed[`${state}:${key}`];
    const result = transitionRuntime(state, event);
    if (expected) {
      expect(result).toEqual({ ok: true, state: expected });
    } else {
      expect(result).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION', state });
    }
  });

  it('never allows manual stop while busy or idle stop from starting', () => {
    expect(transitionRuntime('busy', { type: 'stop_requested', reason: 'manual' }).ok).toBe(false);
    expect(transitionRuntime('busy', { type: 'stop_requested', reason: 'idle' }).ok).toBe(false);
    expect(transitionRuntime('starting', { type: 'stop_requested', reason: 'idle' }).ok).toBe(
      false,
    );
  });
});
