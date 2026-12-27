import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { opencodeDatabasePath, verifyOpencodeDatabase } from '../src/opencode/database.js';
import { createHarness } from './support/harness.js';

const scopedTurn = {
  turnId: 'trn_sqlitefinal',
  deadlineAt: '2026-12-19T00:00:30.000Z',
};

it('checkpoints SQLite WAL and verifies the stopped database', async () => {
  const harness = await createHarness();
  try {
    const path = opencodeDatabasePath(harness.paths.driveRoot);
    await mkdir(dirname(path), { recursive: true });
    const sqlite = new DatabaseSync(path);
    try {
      sqlite.exec(
        'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE test (id); INSERT INTO test VALUES (1)',
      );
      expect((await readFile(`${path}-wal`)).byteLength).toBeGreaterThan(0);
      await verifyOpencodeDatabase(path);
      expect((await readFile(`${path}-wal`)).byteLength).toBe(0);
      expect(sqlite.prepare('SELECT id FROM test').get()?.id).toBe(1);
    } finally {
      sqlite.close();
    }
  } finally {
    await harness.dispose();
  }
});

it('rejects a corrupt dirty DB before starting serve', async () => {
  const harness = await createHarness({
    config: { scopedTurn: { ...scopedTurn, dbDirty: true, expectedCursor: null } },
  });
  try {
    const path = opencodeDatabasePath(harness.paths.driveRoot);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'corrupt database file');
    await expect(harness.service.start()).rejects.toMatchObject({
      code: 'SESSION_RECOVERY_REQUIRED',
    });
    expect(harness.order).not.toContain('opencode.start');
    expect(await readFile(path, 'utf8')).toBe('corrupt database file');
  } finally {
    await harness.dispose();
  }
});

it.each([true, false])('caches scoped shutdown proof with disk sync success %s', async (syncOk) => {
  const harness = await createHarness({
    config: { scopedTurn: { ...scopedTurn, dbDirty: false } },
  });
  try {
    await harness.service.start();
    if (!syncOk)
      vi.spyOn(harness.store, 'sync').mockRejectedValueOnce(
        Object.assign(new Error('No space left'), { code: 'ENOSPC' }),
      );
    const first = await harness.api('POST', '/internal/shutdown/finalize', {});
    const proof = await first.json();
    expect(proof).toEqual({
      ok: syncOk,
      turnId: scopedTurn.turnId,
      runtimeGeneration: 1,
      processExited: true,
      forced: false,
      dbChecked: true,
      spoolSynced: syncOk,
      lastAgentSeq: -1,
    });
    const replay = await harness.api('POST', '/internal/shutdown/finalize', {});
    expect(await replay.json()).toEqual(proof);
    expect(harness.process.stoppedCount).toBe(1);
  } finally {
    await harness.dispose();
  }
});
