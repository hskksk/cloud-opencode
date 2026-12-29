import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncPath } from '../drive.js';

export function opencodeDatabasePath(driveRoot: string): string {
  return join(driveRoot, 'home', '.local', 'share', 'opencode', 'opencode.db');
}

/** Call only while the OpenCode process is stopped. Never create a replacement database. */
export async function verifyOpencodeDatabase(path: string, allowMissing = false): Promise<void> {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size === 0)
      throw new Error('OpenCode database is empty or invalid');
  } catch (error) {
    if (allowMissing && error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  }

  const database = new DatabaseSync(path);
  try {
    const mode = database.prepare('PRAGMA journal_mode').get()?.journal_mode;
    if (mode === 'wal') {
      const checkpoint = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0) {
        throw new Error('OpenCode WAL checkpoint did not complete');
      }
    }
    const rows = database.prepare('PRAGMA quick_check').all();
    if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
      throw new Error('OpenCode database quick_check failed');
    }
  } finally {
    database.close();
  }
  await syncPath(path);
  await syncPath(dirname(path));
}
