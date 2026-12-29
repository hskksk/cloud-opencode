import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';

export interface DriveStore {
  readFile(path: string): Promise<string | null>;
  writeFileAtomic(path: string, content: string): Promise<void>;
  appendLineDurable(path: string, line: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  mkdir(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  exists(path: string): Promise<boolean>;
  sync(path: string, allowMissing?: boolean): Promise<void>;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

export async function syncPath(path: string, allowMissing = false): Promise<void> {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!allowMissing || !isNotFound(error)) throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  // Legacy writers keep their previous behavior. Scoped finalize retries these
  // fsyncs and reports an unconfirmed flush if any of them fails.
  await syncPath(path).catch(() => undefined);
}

/**
 * Drive-backed store rooted at /vol (or an injected temp root in tests).
 * Writes use temp file + rename, and appendLineDurable fsyncs the file before returning.
 */
export class NodeDriveStore implements DriveStore {
  sync(path: string, allowMissing = false): Promise<void> {
    return syncPath(path, allowMissing);
  }

  async readFile(path: string): Promise<string | null> {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async writeFileAtomic(path: string, content: string): Promise<void> {
    const dir = dirname(path);
    await mkdir(dir, { recursive: true });
    const tempPath = `${path}.tmp-${randomUUID()}`;
    try {
      await writeFile(tempPath, content, 'utf8');
      const handle = await open(tempPath, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, path);
      await syncDirectory(dir);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async appendLineDurable(path: string, line: string): Promise<void> {
    const dir = dirname(path);
    await mkdir(dir, { recursive: true });
    const handle = await open(path, 'a');
    try {
      await handle.write(`${line}\n`, undefined, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(dir);
  }

  async rename(from: string, to: string): Promise<void> {
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
  }

  async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    await rm(path, {
      recursive: options?.recursive ?? false,
      force: options?.force ?? false,
    });
  }

  async mkdir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
  }

  async readdir(path: string): Promise<string[]> {
    try {
      return await readdir(path);
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      await access(path, constants.F_OK);
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  async isDirectory(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isDirectory();
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }
}
