import { describe, expect, it } from 'vitest';
import { DRIVE_META_PATH, DRIVE_WORKSPACE_PATH, parseDriveMeta } from '../src/bootstrap.js';
import { getMeta, makeFixtures, setMeta } from './helpers.js';

describe('FakeRuntimeProvider lifecycle', () => {
  it('checks scoped identity and both Drive attachment fields immediately before mutation', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    const handle = await f.runtimes.ensureRunning(f.ensureInput(ref));
    const target = {
      ...ref,
      ownership: { sandboxSessionId: handle.sandboxSessionId, driveName: f.volumeName },
    };
    const record = f.state.getSandbox(f.sandboxName);
    const drive = f.state.getDrive(f.volumeName);
    if (!record || !drive) throw new Error('missing fake resources');

    await expect(f.runtimes.stop(f.runtimeRef(2))).rejects.toMatchObject({
      code: 'RUNTIME_GENERATION_CONFLICT',
    });
    await expect(f.runtimes.delete(f.runtimeRef(2))).rejects.toMatchObject({
      code: 'RUNTIME_GENERATION_CONFLICT',
    });
    await expect(
      f.runtimes.stop({
        ...target,
        ownership: { ...target.ownership, sandboxSessionId: 'wrong-session' },
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_OWNERSHIP_MISMATCH' });
    delete record.tags.managedBy;
    await expect(f.runtimes.delete(target)).rejects.toMatchObject({
      code: 'SANDBOX_OWNERSHIP_MISMATCH',
    });
    record.tags.managedBy = 'cloud-opencode';
    drive.currentSandboxName = null;
    await expect(f.runtimes.stop(target)).rejects.toMatchObject({ code: 'VOLUME_IN_USE' });
    expect(record.stopCount).toBe(0);
    expect(record.deleteCount).toBe(0);

    drive.currentSandboxName = f.sandboxName;
    await f.runtimes.stop(target);
    record.stopReason = 'timeout';
    await expect(f.runtimes.describe(target)).resolves.toMatchObject({
      sessionId: ref.sessionId,
      managedBy: 'cloud-opencode',
      stopReason: 'timeout',
    });
    await f.runtimes.delete(target);
    expect(record.stopCount).toBe(1);
    expect(record.deleteCount).toBe(1);
  });

  it('creates with Drive /vol mount, bootstrap, and passes secrets only to agent env', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    const handle = await f.runtimes.ensureRunning(f.ensureInput(ref));

    expect(handle).toMatchObject({
      sessionId: f.sessionId,
      runtimeId: ref.runtimeId,
      generation: 1,
      sandboxName: f.sandboxName,
      disposition: 'created',
      volumeKind: 'fresh',
      region: f.region,
    });
    const record = f.state.getSandbox(f.sandboxName);
    expect(record).toBeDefined();
    if (!record) throw new Error('missing sandbox');
    expect(record.mounts['/vol']).toEqual({ drive: f.volumeName, mode: 'read-write' });
    expect(handle.sandboxSessionId).toBe(record.sessionId);
    expect(handle.endpoint).toContain(record.sessionId);
    expect(record.agentStarts).toHaveLength(1);
    const started = record.agentStarts[0];
    expect(started?.env).toMatchObject({
      RUNTIME_SESSION_ID: f.sessionId,
      RUNTIME_ID: ref.runtimeId,
      RUNTIME_GENERATION: '1',
      RUNTIME_TOKEN: 'runtime-secret-token-value',
      CONTROL_PLANE_URL: 'https://control-plane.example.test',
      OPENCODE_VERSION: '2.6.7',
      OPENCODE_DEFAULT_MODEL: 'opencode-go/test-model',
      OPENCODE_ALLOWED_MODELS: 'opencode-go/test-model',
      OPENCODE_DB: '/vol/home/.local/share/opencode/opencode.db',
      OPENCODE_PASSWORD: expect.any(String),
    });
    expect(started?.env.OPENCODE_PASSWORD).not.toBe('runtime-secret-token-value');
    expect(JSON.stringify(handle)).not.toContain('runtime-secret-token-value');
    expect(JSON.stringify(handle)).not.toContain(started?.env.OPENCODE_PASSWORD ?? 'missing');
    expect(record.tags).toMatchObject({
      managedBy: 'cloud-opencode',
      sessionId: f.sessionId,
      runtimeId: ref.runtimeId,
      generation: '1',
    });
    expect(f.state.getDrive(f.volumeName)).toMatchObject({
      currentSandboxName: f.sandboxName,
      currentSessionId: record.sessionId,
    });
    const status = await f.runtimes.describe(ref);
    expect(status).toMatchObject({
      exists: true,
      state: 'running',
      sessionStatus: 'running',
      endpoint: handle.endpoint,
      runtimeGeneration: 1,
      runtimeId: ref.runtimeId,
      activeReadWriteMounts: ['/vol'],
      region: f.region,
    });
  });

  it('handles duplicate ensureRunning idempotently without restarting the agent', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    const input = f.ensureInput(ref);
    const first = await f.runtimes.ensureRunning(input);
    const second = await f.runtimes.ensureRunning(input);
    expect(second.disposition).toBe('already_running');
    expect(second.sandboxSessionId).toBe(first.sandboxSessionId);
    expect(second.endpoint).toBe(first.endpoint);
    expect(second.volumeKind).toBeNull();
    const record = f.state.getSandbox(f.sandboxName);
    expect(record?.agentStarts).toHaveLength(1);
    expect(record?.createCount).toBe(1);
  });

  it('stops, detaches the Drive, and starts a new Sandbox with a new generation and endpoint', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const handle1 = await f.runtimes.ensureRunning(f.ensureInput(ref1));
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/file.txt`, 'persisted');

    await f.runtimes.stop(ref1);
    expect(f.state.getSandbox(f.sandboxName)?.status).toBe('stopped');
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBeNull();
    const stoppedStatus = await f.runtimes.describe(ref1);
    expect(stoppedStatus).toMatchObject({
      exists: true,
      state: 'stopped',
      sessionStatus: 'stopped',
      endpoint: null,
      activeReadWriteMounts: [],
    });
    expect(stoppedStatus.expiresAt).toBeNull();
    // Idempotent stop on an already stopped sandbox.
    await expect(f.runtimes.stop(ref1)).resolves.toBeUndefined();

    const ref2 = f.runtimeRef(2);
    const handle2 = await f.runtimes.ensureRunning(f.ensureInput(ref2));
    expect(handle2.disposition).toBe('recreated');
    expect(handle2.volumeKind).toBe('recovery');
    expect(handle2.generation).toBe(2);
    expect(handle2.runtimeId).toBe(ref2.runtimeId);
    expect(handle2.sandboxSessionId).not.toBe(handle1.sandboxSessionId);
    expect(handle2.endpoint).not.toBe(handle1.endpoint);
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBe(f.sandboxName);
    expect(f.state.readDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/file.txt`)).toBe(
      'persisted',
    );
    const record = f.state.getSandbox(f.sandboxName);
    expect(record?.agentStarts).toHaveLength(1);
    expect(record?.agentStarts[0]?.env.RUNTIME_GENERATION).toBe('2');
    expect(record?.tags.generation).toBe('2');
    expect(record?.agentRunning).toBe(true);
    expect(record?.opencodeReady).toBe(true);
  });

  it('extends timeout and fences stale generations', async () => {
    const f = makeFixtures();
    await f.withVolume();
    f.state.maxRuntimeLifetimeMs = 30 * 60 * 1000;
    const ref1 = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref1, { timeoutMs: 10 * 60 * 1000 }));
    const record = f.state.getSandbox(f.sandboxName);
    if (!record) throw new Error('missing sandbox');
    const initialExpiry = record.expiresAt;
    await f.runtimes.extendTimeout(ref1, 15 * 60 * 1000);
    expect(record.expiresAt).toBe((initialExpiry ?? 0) + 15 * 60 * 1000);
    await expect(f.runtimes.extendTimeout(ref1, 10 * 60 * 1000)).rejects.toMatchObject({
      code: 'RUNTIME_LIFETIME_EXCEEDED',
    });
    await expect(f.runtimes.extendTimeout(ref1, 0)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await f.runtimes.stop(ref1);
    await expect(f.runtimes.extendTimeout(ref1, 1000)).rejects.toMatchObject({
      code: 'RUNTIME_NOT_RUNNING',
    });
    const ref2 = f.runtimeRef(2);
    await f.runtimes.ensureRunning(f.ensureInput(ref2));

    await expect(f.runtimes.ensureRunning(f.ensureInput(ref1))).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.runtimes.extendTimeout(ref1, 1000)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.runtimes.stop(ref1)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    await expect(f.runtimes.delete(ref1)).rejects.toMatchObject({
      code: 'STALE_RUNTIME_GENERATION',
    });
    expect(f.state.getSandbox(f.sandboxName)?.status).toBe('running');
    expect(f.state.getSandbox(f.sandboxName)?.tags.generation).toBe('2');
  });

  it('refuses a new generation until the previous stop is confirmed', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const ref2 = f.runtimeRef(2);
    await f.runtimes.ensureRunning(f.ensureInput(ref1));
    const originalRecord = f.state.getSandbox(f.sandboxName);
    if (!originalRecord) throw new Error('missing sandbox');
    const originalSession = originalRecord.sessionId;

    f.state.stopBehavior = 'remain_running';
    await expect(f.runtimes.stop(ref1)).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    expect(originalRecord.status).toBe('running');
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBe(f.sandboxName);

    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    expect(f.state.getSandbox(f.sandboxName)?.sessionId).toBe(originalSession);
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBe(f.sandboxName);

    f.state.stopBehavior = 'remain_stopping';
    await expect(f.runtimes.stop(ref1)).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    expect(originalRecord.status).toBe('stopping');
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });

    f.state.stopBehavior = 'stop';
    await f.runtimes.stop(ref1);
    expect(f.state.getSandbox(f.sandboxName)?.status).toBe('stopped');
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBeNull();
    const handle2 = await f.runtimes.ensureRunning(f.ensureInput(ref2));
    expect(handle2.generation).toBe(2);
    expect(handle2.disposition).toBe('recreated');
  });

  it('keeps a stop error as unconfirmed and allows a retry', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const ref2 = f.runtimeRef(2);
    await f.runtimes.ensureRunning(f.ensureInput(ref1));
    f.state.stopBehavior = 'throw';
    await expect(f.runtimes.stop(ref1)).rejects.toMatchObject({
      code: 'PROVIDER_API_ERROR',
    });
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'RUNTIME_STOP_NOT_CONFIRMED',
    });
    f.state.stopBehavior = 'stop';
    await f.runtimes.stop(ref1);
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).resolves.toMatchObject({
      generation: 2,
    });
  });

  it('recreates the same-named Sandbox from Drive after stopping', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    const source = { type: 'git' as const, url: 'https://github.com/owner/repo.git', ref: 'main' };
    const handle1 = await f.runtimes.ensureRunning(
      f.ensureInput(ref1, {
        source,
        expectedOpencodeSessionId: 'ses_opencode_1',
      }),
    );
    const meta = getMeta(f.state, f.volumeName);
    expect(meta.cloneState).toBe('cloning');
    setMeta(f.state, f.volumeName, { ...meta, cloneState: 'ready' });
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/app.ts`, 'export {};');
    await f.runtimes.stop(ref1);
    const oldSession = handle1.sandboxSessionId;

    const ref2 = f.runtimeRef(2);
    const handle2 = await f.runtimes.ensureRunning(
      f.ensureInput(ref2, {
        source,
        expectedOpencodeSessionId: 'ses_opencode_1',
      }),
    );
    expect(handle2).toMatchObject({
      disposition: 'recreated',
      volumeKind: 'recovery',
      generation: 2,
      runtimeId: ref2.runtimeId,
    });
    expect(handle2.sandboxName).toBe(f.sandboxName);
    expect(handle2.sandboxSessionId).not.toBe(oldSession);
    expect(handle2.endpoint).not.toBe(handle1.endpoint);
    const rebuilt = f.state.getSandbox(f.sandboxName);
    expect(rebuilt?.createCount).toBe(1);
    expect(rebuilt?.agentStarts).toHaveLength(1);
    expect(rebuilt?.agentStarts[0]?.generation).toBe(2);
    expect(f.state.readDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/app.ts`)).toBe(
      'export {};',
    );
    expect(
      parseDriveMeta(f.state.readDriveFile(f.volumeName, DRIVE_META_PATH) ?? ''),
    ).toMatchObject({ opencodeSessionId: 'ses_opencode_1', cloneState: 'ready' });
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBe(f.sandboxName);
  });

  it('distinguishes an empty new Volume from recovery of an existing Volume', async () => {
    const f = makeFixtures();
    await f.withVolume();
    // Pre-existing Drive contents without a Sandbox: recovery path.
    setMeta(f.state, f.volumeName, {
      schemaVersion: 1,
      sessionId: f.sessionId,
      opencodeSessionId: 'ses_opencode_existing',
      source: null,
      cloneState: 'ready',
      updatedAt: '2026-12-18T00:00:00.000Z',
    });
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/x.txt`, 'x');
    const ref1 = f.runtimeRef(1);
    const handle = await f.runtimes.ensureRunning(
      f.ensureInput(ref1, { expectedOpencodeSessionId: 'ses_opencode_existing' }),
    );
    expect(handle.disposition).toBe('created');
    expect(handle.volumeKind).toBe('recovery');
    expect(getMeta(f.state, f.volumeName).opencodeSessionId).toBe('ses_opencode_existing');
  });

  it('stops partial Sandboxes when bootstrap or readiness fails and allows a retry', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    f.state.readiness.opencodeReady = false;
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref, { bootstrap: f.bootstrap({ readinessTimeoutMs: 0 }) }),
      ),
    ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
    const record = f.state.getSandbox(f.sandboxName);
    expect(record?.status).toBe('stopped');
    expect(record?.agentRunning).toBe(false);
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBeNull();

    f.state.readiness.opencodeReady = true;
    const retried = await f.runtimes.ensureRunning(f.ensureInput(ref));
    expect(retried.disposition).toBe('recreated');
    expect(retried.generation).toBe(1);
    expect(f.state.getSandbox(f.sandboxName)?.opencodeReady).toBe(true);

    f.state.agentStartFailure = new Error('agent spawn failed');
    await f.runtimes.stop(ref);
    const ref2 = f.runtimeRef(2);
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'AGENT_START_FAILED',
    });
    expect(f.state.getSandbox(f.sandboxName)?.status).toBe('stopped');
    f.state.agentStartFailure = null;
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).resolves.toMatchObject({
      generation: 2,
    });
  });

  it('rejects ensureRunning when Drive is missing or mounted by another Sandbox', async () => {
    const f = makeFixtures();
    const ref = f.runtimeRef(1);
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref))).rejects.toMatchObject({
      code: 'VOLUME_NOT_FOUND',
    });
    await f.withVolume();
    const drive = f.state.getDrive(f.volumeName);
    if (!drive) throw new Error('missing drive');
    drive.currentSandboxName = 'other-sandbox';
    drive.currentSessionId = 'other-session';
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref))).rejects.toMatchObject({
      code: 'VOLUME_IN_USE',
    });
    drive.currentSandboxName = null;
    drive.currentSessionId = null;
    const wrongRegion = f.runtimeRef(1);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(
          { ...wrongRegion, region: 'iad1' },
          { volume: { ...f.volumeRef, region: 'hnd1' } },
        ),
      ),
    ).rejects.toMatchObject({ code: 'VOLUME_REGION_MISMATCH' });
  });

  it('deletes Sandbox with orphan snapshots and waits for async snapshot confirmation', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref));
    await f.runtimes.stop(ref);
    expect(f.state.snapshots.get(f.sandboxName)).toBeUndefined();
    f.state.addSnapshot(f.sandboxName); // Legacy snapshot from before the image migration.

    await f.runtimes.delete(ref);
    expect(f.state.getSandbox(f.sandboxName)).toBeUndefined();
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBeNull();
    // Sandbox is gone but orphan snapshot deletion is asynchronous.
    expect(await f.runtimes.confirmDeleted(ref)).toBe(false);
    expect((await f.runtimes.describe(ref)).exists).toBe(false);
    const pending = f.state.snapshots.get(f.sandboxName) ?? [];
    expect(pending.some((snapshot) => snapshot.pendingDeletion)).toBe(true);

    // Duplicate delete is idempotent and must not pretend deletion completed.
    await f.runtimes.delete(ref);
    expect(await f.runtimes.confirmDeleted(ref)).toBe(false);

    f.state.completePendingSnapshotDeletions(f.sandboxName);
    expect(await f.runtimes.confirmDeleted(ref)).toBe(true);
    // Idempotent duplicate delete after confirmation.
    await expect(f.runtimes.delete(ref)).resolves.toBeUndefined();
    expect(await f.runtimes.confirmDeleted(ref)).toBe(true);
  });

  it('does not treat a snapshot list failure as absence', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref));
    await f.runtimes.delete(ref);
    expect(f.state.getSandbox(f.sandboxName)).toBeUndefined();

    f.state.snapshotListFailure = new Error('list backend unavailable');
    await expect(f.runtimes.confirmDeleted(ref)).rejects.toMatchObject({
      code: 'SNAPSHOT_LIST_FAILED',
    });
    f.state.snapshotListFailure = null;
    f.state.completePendingSnapshotDeletions(f.sandboxName);
    expect(await f.runtimes.confirmDeleted(ref)).toBe(true);
  });

  it('confirms delete immediately only after sandbox and snapshots are absent', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref));
    expect(await f.runtimes.confirmDeleted(ref)).toBe(false);
    f.state.autoCompleteSnapshotDeletion = true;
    await f.runtimes.delete(ref);
    expect(await f.runtimes.confirmDeleted(ref)).toBe(true);
  });

  it('rejects invalid bootstrap input before touching Drive or Sandbox', async () => {
    const f = makeFixtures();
    const ref = f.runtimeRef(1);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref, { bootstrap: f.bootstrap({ runtimeToken: ' ' }) }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(f.state.calls).toHaveLength(0);
    await expect(
      f.runtimes.ensureRunning(f.ensureInput(ref, { timeoutMs: 0 })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
