import { describe, expect, it } from 'vitest';
import { generateSessionId } from '@cloud-opencode/contracts';
import { FakeProviderState, FakeVolumeProvider } from '../src/fake.js';
import { ProviderError } from '../src/errors.js';
import {
  VercelVolumeProvider,
  type VercelDriveHandle,
  type VercelDriveSdk,
} from '../src/vercel-volume-provider.js';

function session() {
  return generateSessionId(new Date('2026-12-19T00:00:00Z'));
}

describe('FakeVolumeProvider', () => {
  it('creates idempotently without wiping existing Drive data', async () => {
    const state = new FakeProviderState();
    const volumes = new FakeVolumeProvider(state);
    const sessionId = session();
    const first = await volumes.create({
      sessionId,
      name: 'drive-1',
      region: 'hnd1',
      maxSizeGiB: 2,
    });
    expect(first).toEqual({ sessionId, name: 'drive-1', region: 'hnd1' });
    state.seedDriveFile('drive-1', '/vol/workspace/file.txt', 'keep');
    const second = await volumes.create({
      sessionId,
      name: 'drive-1',
      region: 'hnd1',
      maxSizeGiB: 2,
    });
    expect(second).toEqual(first);
    expect(state.readDriveFile('drive-1', '/vol/workspace/file.txt')).toBe('keep');
  });

  it('rejects mismatched region or max size for an existing Drive', async () => {
    const state = new FakeProviderState();
    const volumes = new FakeVolumeProvider(state);
    const sessionId = session();
    await volumes.create({ sessionId, name: 'drive-1', region: 'hnd1', maxSizeGiB: 2 });
    await expect(
      volumes.create({ sessionId, name: 'drive-1', region: 'iad1', maxSizeGiB: 2 }),
    ).rejects.toMatchObject({ code: 'VOLUME_CONFIGURATION_MISMATCH' });
    await expect(
      volumes.create({ sessionId, name: 'drive-1', region: 'hnd1', maxSizeGiB: 3 }),
    ).rejects.toMatchObject({ code: 'VOLUME_CONFIGURATION_MISMATCH' });
  });

  it('describes attachments and blocks delete while mounted read-write', async () => {
    const state = new FakeProviderState();
    const volumes = new FakeVolumeProvider(state);
    const sessionId = session();
    const ref = await volumes.create({ sessionId, name: 'drive-1', region: 'hnd1' });
    expect(await volumes.describe(ref)).toMatchObject({
      exists: true,
      region: 'hnd1',
      currentSandboxName: null,
      attachedReadWrite: false,
    });
    const drive = state.getDrive('drive-1');
    expect(drive).toBeDefined();
    if (!drive) throw new Error('missing drive');
    drive.currentSandboxName = 'sandbox-1';
    drive.currentSessionId = 'session-vm-1';
    expect(await volumes.describe(ref)).toMatchObject({
      currentSandboxName: 'sandbox-1',
      currentSessionId: 'session-vm-1',
      attachedReadWrite: true,
    });
    await expect(volumes.delete(ref)).rejects.toMatchObject({ code: 'VOLUME_IN_USE' });
    drive.currentSandboxName = null;
    drive.currentSessionId = null;
    await volumes.delete(ref);
    expect(await volumes.describe(ref)).toMatchObject({ exists: false });
    // Idempotent delete on a missing Drive succeeds.
    await expect(volumes.delete(ref)).resolves.toBeUndefined();
  });
});

function makeDriveSdk(options: {
  drive?: VercelDriveHandle;
  getError?: unknown;
  getOrCreate?: VercelDriveHandle;
  getOrCreateError?: unknown;
  deleteError?: unknown;
}): { sdk: VercelDriveSdk; calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    calls,
    sdk: {
      async get(params) {
        calls.push({ method: 'get', params });
        if (options.getError) throw options.getError;
        if (!options.drive) throw { response: { status: 404 } };
        return options.drive;
      },
      async getOrCreate(params) {
        calls.push({ method: 'getOrCreate', params });
        if (options.getOrCreateError) throw options.getOrCreateError;
        if (!options.getOrCreate) throw new Error('missing getOrCreate result');
        return options.getOrCreate;
      },
    },
  };
}

function driveHandle(overrides: Partial<VercelDriveHandle> = {}): VercelDriveHandle & {
  deleteCalls: number;
} {
  const handle = {
    name: 'drive-1',
    region: 'hnd1',
    maxSize: 2 * 1024 * 1024 * 1024,
    currentSessionId: undefined as string | undefined,
    currentSandboxName: undefined as string | undefined,
    deleteCalls: 0,
    async delete() {
      handle.deleteCalls += 1;
    },
    ...overrides,
  };
  return handle;
}

describe('VercelVolumeProvider', () => {
  it('maps create to Drive.getOrCreate with GiB bytes and validates returned config', async () => {
    const drive = driveHandle();
    const { sdk, calls } = makeDriveSdk({ getOrCreate: drive });
    const provider = new VercelVolumeProvider({ sdk });
    const sessionId = session();
    const ref = await provider.create({
      sessionId,
      name: 'drive-1',
      region: 'hnd1',
      maxSizeGiB: 2,
    });
    expect(ref).toEqual({ sessionId, name: 'drive-1', region: 'hnd1' });
    expect(calls).toEqual([
      { method: 'getOrCreate', params: { name: 'drive-1', region: 'hnd1', maxSize: 2147483648 } },
    ]);

    const bad = new VercelVolumeProvider({
      sdk: makeDriveSdk({
        getOrCreate: driveHandle({ region: 'iad1' }),
      }).sdk,
    });
    await expect(bad.create({ sessionId, name: 'drive-1', region: 'hnd1' })).rejects.toMatchObject({
      code: 'VOLUME_CONFIGURATION_MISMATCH',
    });
  });

  it('rejects invalid create arguments before touching the SDK', async () => {
    const { sdk, calls } = makeDriveSdk({});
    const provider = new VercelVolumeProvider({ sdk });
    const sessionId = session();
    await expect(provider.create({ sessionId, name: ' ', region: 'hnd1' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      provider.create({ sessionId, name: 'drive-1', region: 'hnd1', maxSizeGiB: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(0);
  });

  it('maps describe and treats 404 as missing', async () => {
    const sessionId = session();
    const ref = { sessionId, name: 'drive-1', region: 'hnd1' };
    const attached = new VercelVolumeProvider({
      sdk: makeDriveSdk({
        drive: driveHandle({ currentSandboxName: 'sandbox-1', currentSessionId: 'vm-1' }),
      }).sdk,
    });
    await expect(attached.describe(ref)).resolves.toEqual({
      exists: true,
      name: 'drive-1',
      region: 'hnd1',
      maxSizeBytes: 2147483648,
      currentSessionId: 'vm-1',
      currentSandboxName: 'sandbox-1',
      attachedReadWrite: true,
    });
    const missing = new VercelVolumeProvider({ sdk: makeDriveSdk({}).sdk });
    await expect(missing.describe(ref)).resolves.toMatchObject({
      exists: false,
      region: null,
      attachedReadWrite: false,
    });
  });

  it('deletes idempotently, treating get/delete 404 as success', async () => {
    const sessionId = session();
    const ref = { sessionId, name: 'drive-1', region: 'hnd1' };
    const drive = driveHandle();
    await new VercelVolumeProvider({ sdk: makeDriveSdk({ drive }).sdk }).delete(ref);
    expect(drive.deleteCalls).toBe(1);

    await expect(
      new VercelVolumeProvider({ sdk: makeDriveSdk({}).sdk }).delete(ref),
    ).resolves.toBeUndefined();

    const delete404 = driveHandle({
      async delete() {
        throw { response: { status: 404 } };
      },
    });
    await expect(
      new VercelVolumeProvider({ sdk: makeDriveSdk({ drive: delete404 }).sdk }).delete(ref),
    ).resolves.toBeUndefined();

    const failing = new VercelVolumeProvider({
      sdk: makeDriveSdk({
        drive: driveHandle({
          async delete() {
            throw { response: { status: 500 }, json: { error: { code: 'internal' } } };
          },
        }),
      }).sdk,
    });
    await expect(failing.delete(ref)).rejects.toBeInstanceOf(ProviderError);
  });
});
