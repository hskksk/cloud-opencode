import {
  parseDriveMeta,
  serializeDriveMeta,
  type DriveMeta,
} from '@cloud-opencode/runtime-provider';
import type { DriveStore } from './drive.js';
import { CloneError } from './errors.js';
import type { DrivePaths } from './paths.js';

export type { DriveMeta };

export async function readDriveMeta(store: DriveStore, paths: DrivePaths): Promise<DriveMeta> {
  const raw = await store.readFile(paths.metaPath);
  if (raw === null) {
    throw new CloneError('VOLUME_NOT_MOUNTED', 'meta.json is missing from the Drive');
  }
  try {
    return parseDriveMeta(raw);
  } catch (error) {
    throw new CloneError('VOLUME_META_INVALID', 'meta.json is invalid', { cause: error });
  }
}

export async function writeDriveMeta(
  store: DriveStore,
  paths: DrivePaths,
  meta: DriveMeta,
): Promise<void> {
  await store.writeFileAtomic(paths.metaPath, serializeDriveMeta(meta));
}
