import { describe, expect, it } from 'vitest';
import {
  DRIVE_LAYOUT_DIRS,
  DRIVE_META_PATH,
  DRIVE_WORKSPACE_PATH,
  parseDriveMeta,
  serializeDriveMeta,
} from '../src/bootstrap.js';
import { getMeta, makeFixtures, setMeta } from './helpers.js';

describe('bootstrap helpers', () => {
  it('initializes a fresh Drive layout and meta.json', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    const handle = await f.runtimes.ensureRunning(f.ensureInput(ref));
    expect(handle.volumeKind).toBe('fresh');
    const meta = getMeta(f.state, f.volumeName);
    expect(meta).toMatchObject({
      schemaVersion: 1,
      sessionId: f.sessionId,
      opencodeSessionId: null,
      source: null,
      cloneState: 'ready',
    });
    for (const dir of DRIVE_LAYOUT_DIRS) {
      expect(f.state.getDrive(f.volumeName)?.dirs.has(dir)).toBe(true);
    }
    expect(f.state.getDrive(f.volumeName)?.dirs.has(DRIVE_WORKSPACE_PATH)).toBe(true);
  });

  it('initializes a fresh Vercel Drive that only contains lost+found', async () => {
    const f = makeFixtures();
    await f.withVolume();
    f.state.seedDriveFile(f.volumeName, '/vol/lost+found', '');
    const handle = await f.runtimes.ensureRunning(f.ensureInput(f.runtimeRef(1)));
    expect(handle.volumeKind).toBe('fresh');
    expect(getMeta(f.state, f.volumeName)).toMatchObject({
      sessionId: f.sessionId,
      cloneState: 'ready',
    });
    expect(f.state.getDrive(f.volumeName)?.files.has('/vol/lost+found')).toBe(true);
  });

  it('starts clone state without creating workspace when a Git source is present', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    const handle = await f.runtimes.ensureRunning(
      f.ensureInput(ref, {
        source: { type: 'git', url: 'https://github.com/owner/repo.git', ref: 'main' },
        expectedOpencodeSessionId: 'ses_opencode_allocated',
      }),
    );
    expect(handle.volumeKind).toBe('fresh');
    const meta = getMeta(f.state, f.volumeName);
    expect(meta).toMatchObject({
      sessionId: f.sessionId,
      opencodeSessionId: 'ses_opencode_allocated',
      source: { type: 'git', url: 'https://github.com/owner/repo.git', ref: 'main' },
      cloneState: 'cloning',
    });
    expect(f.state.getDrive(f.volumeName)?.dirs.has(DRIVE_WORKSPACE_PATH)).toBe(false);
  });

  it('recovers an existing Drive at the same path and preserves data', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref1 = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref1));
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/README.md`, 'keep me');
    setMeta(f.state, f.volumeName, {
      ...getMeta(f.state, f.volumeName),
      cloneState: 'ready',
    });
    await f.runtimes.stop(ref1);

    const ref2 = f.runtimeRef(2);
    const handle = await f.runtimes.ensureRunning(f.ensureInput(ref2));
    expect(handle.volumeKind).toBe('recovery');
    expect(f.state.readDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/README.md`)).toBe(
      'keep me',
    );
    expect(getMeta(f.state, f.volumeName).sessionId).toBe(f.sessionId);
  });

  it('refuses workspace data without meta.json and does not delete it', async () => {
    const f = makeFixtures();
    await f.withVolume();
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/important.txt`, 'do not delete');
    const ref = f.runtimeRef(1);
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref))).rejects.toMatchObject({
      code: 'VOLUME_NEEDS_ATTENTION',
    });
    expect(f.state.readDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/important.txt`)).toBe(
      'do not delete',
    );
    const record = f.state.getSandbox(f.sandboxName);
    expect(record?.status).toBe('stopped');
    expect(f.state.getDrive(f.volumeName)?.currentSandboxName).toBeNull();
  });

  it('rejects meta.json session mismatch and OpenCode session mismatch', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(f.ensureInput(ref));
    await f.runtimes.stop(ref);
    const original = getMeta(f.state, f.volumeName);
    setMeta(f.state, f.volumeName, { ...original, sessionId: 'ses_other_session' });
    const ref2 = f.runtimeRef(2);
    await expect(f.runtimes.ensureRunning(f.ensureInput(ref2))).rejects.toMatchObject({
      code: 'VOLUME_META_SESSION_MISMATCH',
    });

    setMeta(f.state, f.volumeName, { ...original, opencodeSessionId: 'ses_opencode_old' });
    const ref3 = f.runtimeRef(3);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref3, { expectedOpencodeSessionId: 'ses_opencode_new' }),
      ),
    ).rejects.toMatchObject({ code: 'OPENCODE_SESSION_MISMATCH' });
  });

  it('rejects workspace that exists while meta still says cloning', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(
      f.ensureInput(ref, { source: { type: 'git', url: 'https://github.com/owner/repo.git' } }),
    );
    await f.runtimes.stop(ref);
    f.state.seedDriveFile(f.volumeName, `${DRIVE_WORKSPACE_PATH}/file.txt`, 'partial');
    const ref2 = f.runtimeRef(2);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref2, {
          source: { type: 'git', url: 'https://github.com/owner/repo.git' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'VOLUME_NEEDS_ATTENTION' });
  });

  it('rejects source mismatch and malformed meta', async () => {
    const f = makeFixtures();
    await f.withVolume();
    const ref = f.runtimeRef(1);
    await f.runtimes.ensureRunning(
      f.ensureInput(ref, { source: { type: 'git', url: 'https://github.com/owner/repo.git' } }),
    );
    await f.runtimes.stop(ref);
    const ref2 = f.runtimeRef(2);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref2, {
          source: { type: 'git', url: 'https://github.com/owner/other.git' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'VOLUME_SOURCE_MISMATCH' });

    f.state.seedDriveFile(f.volumeName, DRIVE_META_PATH, '{not-json');
    const ref3 = f.runtimeRef(3);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref3, { source: { type: 'git', url: 'https://github.com/owner/repo.git' } }),
      ),
    ).rejects.toMatchObject({ code: 'VOLUME_META_INVALID' });

    f.state.seedDriveFile(
      f.volumeName,
      DRIVE_META_PATH,
      JSON.stringify({ schemaVersion: 99, sessionId: f.sessionId }),
    );
    const ref4 = f.runtimeRef(4);
    await expect(
      f.runtimes.ensureRunning(
        f.ensureInput(ref4, { source: { type: 'git', url: 'https://github.com/owner/repo.git' } }),
      ),
    ).rejects.toMatchObject({ code: 'VOLUME_META_UNSUPPORTED' });
  });

  it('round-trips meta and retains the Drive bootstrap root layout', () => {
    const meta = {
      schemaVersion: 1 as const,
      sessionId: 'ses_test',
      opencodeSessionId: null,
      source: null,
      cloneState: 'ready' as const,
    };
    expect(parseDriveMeta(serializeDriveMeta(meta))).toEqual(meta);
    expect(DRIVE_LAYOUT_DIRS).toContain(DRIVE_META_PATH.replace('/meta.json', ''));
    expect(DRIVE_LAYOUT_DIRS.every((dir) => dir.startsWith('/vol/'))).toBe(true);
  });
});
