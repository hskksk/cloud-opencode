import { describe, expect, it } from 'vitest';
import { RuntimeLifecycle } from '../src/lifecycle.js';
import { makeFixtures, ManualClock } from './helpers.js';

function makeLifecycleFixture() {
  const clock = new ManualClock();
  const f = makeFixtures(clock);
  const lifecycle = new RuntimeLifecycle(f.runtimes, f.volumes, {
    clock,
    deletePollIntervalMs: 1_000,
    deleteTimeoutMs: 5_000,
  });
  return { ...f, lifecycle, clock };
}

describe('RuntimeLifecycle', () => {
  it('serializes generations and requires stop confirmation before resume', async () => {
    const f = makeLifecycleFixture();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const ref2 = f.runtimeRef(2);
    const first = await f.lifecycle.ensureRunning(f.ensureInput(ref1));
    const duplicate = await f.lifecycle.ensureRunning(f.ensureInput(ref1));
    expect(duplicate.disposition).toBe('already_running');
    expect(duplicate.sandboxSessionId).toBe(first.sandboxSessionId);
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'running',
      stopConfirmed: false,
    });

    await f.lifecycle.stop(ref1);
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'stopped',
      stopConfirmed: true,
    });
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref1))).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref2))).resolves.toMatchObject({
      generation: 2,
      disposition: 'recreated',
    });

    // Newer generation fences old-generation commands.
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref1))).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.lifecycle.extendTimeout(ref1, 1_000)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.lifecycle.stop(ref1)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.lifecycle.delete(ref1)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    expect(f.state.getSandbox(f.sandboxName)?.tags.generation).toBe('2');
  });

  it('blocks a new generation while stop is unconfirmed and allows retry', async () => {
    const f = makeLifecycleFixture();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const ref2 = f.runtimeRef(2);
    await f.lifecycle.ensureRunning(f.ensureInput(ref1));

    f.state.stopBehavior = 'remain_running';
    await expect(f.lifecycle.stop(ref1)).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'stopping',
      stopConfirmed: false,
    });
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref1))).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    expect(f.state.getSandbox(f.sandboxName)?.tags.generation).toBe('1');
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBe(f.sandboxName);

    f.state.stopBehavior = 'stop';
    await f.lifecycle.stop(ref1);
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'stopped',
      stopConfirmed: true,
    });
    await expect(f.lifecycle.ensureRunning(f.ensureInput(ref2))).resolves.toMatchObject({
      generation: 2,
    });
  });

  it('waits for asynchronous Sandbox/snapshot deletion before deleting the Drive', async () => {
    const f = makeLifecycleFixture();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.lifecycle.ensureRunning(f.ensureInput(ref));

    // Drive cannot be deleted before the Sandbox itself is gone.
    await expect(
      f.lifecycle.deleteVolumeAfterRuntimeDeleted(ref, f.volumeRef),
    ).rejects.toMatchObject({ code: 'RUNTIME_DELETE_PENDING' });
    expect((await f.volumes.describe(f.volumeRef)).exists).toBe(true);

    f.state.addSnapshot(f.sandboxName);
    await f.lifecycle.delete(ref);
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'deleting',
      deletionConfirmed: false,
    });
    expect(await f.lifecycle.confirmDeleted(ref)).toBe(false);
    expect(await f.runtimes.confirmDeleted(ref)).toBe(false);

    // Drive deletion is refused while orphan snapshots are still pending.
    await expect(
      f.lifecycle.deleteVolumeAfterRuntimeDeleted(ref, f.volumeRef),
    ).rejects.toMatchObject({ code: 'RUNTIME_DELETE_PENDING' });
    expect((await f.volumes.describe(f.volumeRef)).exists).toBe(true);

    // Duplicate delete is idempotent while waiting.
    await expect(f.lifecycle.delete(ref)).resolves.toBeUndefined();
    expect(f.lifecycle.getTrackedState(f.sandboxName)?.state).toBe('deleting');

    f.clock.onSleep = (count) => {
      if (count >= 2) f.state.completePendingSnapshotDeletions(f.sandboxName);
    };
    await f.lifecycle.waitForDeleted(ref, { timeoutMs: 5_000, pollIntervalMs: 1_000 });
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'deleted',
      deletionConfirmed: true,
    });
    expect(f.clock.sleepCount).toBeGreaterThanOrEqual(2);

    await f.lifecycle.deleteVolumeAfterRuntimeDeleted(ref, f.volumeRef);
    expect((await f.volumes.describe(f.volumeRef)).exists).toBe(false);
    // Idempotent once both Runtime and Volume are absent.
    await expect(
      f.lifecycle.deleteVolumeAfterRuntimeDeleted(ref, f.volumeRef),
    ).resolves.toBeUndefined();
    await expect(f.lifecycle.delete(ref)).resolves.toBeUndefined();
    await expect(f.lifecycle.ensureRunning(f.ensureInput(f.runtimeRef(2)))).rejects.toMatchObject({
      code: 'RUNTIME_ALREADY_DELETED',
    });
  });

  it('returns RUNTIME_DELETE_PENDING on wait timeout and propagates list failures', async () => {
    const f = makeLifecycleFixture();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.lifecycle.ensureRunning(f.ensureInput(ref));
    f.state.addSnapshot(f.sandboxName);
    await f.lifecycle.delete(ref);

    await expect(
      f.lifecycle.waitForDeleted(ref, { timeoutMs: 0, pollIntervalMs: 1_000 }),
    ).rejects.toMatchObject({ code: 'RUNTIME_DELETE_PENDING' });
    expect(f.lifecycle.getTrackedState(f.sandboxName)?.state).toBe('deleting');

    f.state.snapshotListFailure = new Error('snapshot list unavailable');
    await expect(
      f.lifecycle.waitForDeleted(ref, { timeoutMs: 5_000, pollIntervalMs: 100 }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_LIST_FAILED' });
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'deleting',
      deletionConfirmed: false,
    });
    f.state.snapshotListFailure = null;
    f.state.completePendingSnapshotDeletions(f.sandboxName);
    await expect(
      f.lifecycle.waitForDeleted(ref, { timeoutMs: 0, pollIntervalMs: 100 }),
    ).resolves.toBeUndefined();
  });

  it('rejects actions for a deleting Runtime and allows status-independent generation tracking', async () => {
    const f = makeLifecycleFixture();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.lifecycle.ensureRunning(f.ensureInput(ref));
    f.state.autoCompleteSnapshotDeletion = true;
    await f.lifecycle.delete(ref);
    expect(f.lifecycle.getTrackedState(f.sandboxName)?.state).toBe('deleting');
    await expect(f.lifecycle.ensureRunning(f.ensureInput(f.runtimeRef(2)))).rejects.toMatchObject({
      code: 'RUNTIME_DELETE_PENDING',
    });
    expect(await f.lifecycle.confirmDeleted(ref)).toBe(true);
    expect(f.lifecycle.getTrackedState(f.sandboxName)).toMatchObject({
      state: 'deleted',
      deletionConfirmed: true,
    });
  });
});
