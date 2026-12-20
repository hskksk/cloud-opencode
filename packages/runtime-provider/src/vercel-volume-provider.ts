import { Drive } from '@vercel/drives';
import { ProviderError, readApiErrorCode, readHttpStatus, wrapProviderError } from './errors.js';
import type { CreateVolumeInput, VolumeProvider, VolumeRef, VolumeStatus } from './types.js';

const GIB_BYTES = 1024 * 1024 * 1024;

export interface VercelDriveHandle {
  readonly name: string;
  readonly region: string;
  readonly maxSize: number;
  readonly currentSessionId: string | undefined;
  readonly currentSandboxName: string | undefined;
  delete(opts?: { signal?: AbortSignal }): Promise<void>;
}

export interface VercelDriveSdk {
  get(params: { name: string }): Promise<VercelDriveHandle>;
  getOrCreate(params: {
    name: string;
    region?: string;
    maxSize?: number;
  }): Promise<VercelDriveHandle>;
}

const defaultDriveSdk: VercelDriveSdk = {
  get: async (params) => Drive.get({ name: params.name }),
  getOrCreate: async (params) => Drive.getOrCreate(params),
};

function isNotFound(error: unknown): boolean {
  return readHttpStatus(error) === 404;
}

export interface VercelVolumeProviderOptions {
  /** Injectable for unit tests; defaults to the real `@vercel/drives` Drive SDK. */
  sdk?: VercelDriveSdk;
}

export class VercelVolumeProvider implements VolumeProvider {
  private readonly sdk: VercelDriveSdk;

  constructor(options: VercelVolumeProviderOptions = {}) {
    this.sdk = options.sdk ?? defaultDriveSdk;
  }

  async create(input: CreateVolumeInput): Promise<VolumeRef> {
    if (input.name.trim().length === 0) {
      throw new ProviderError('INVALID_ARGUMENT', 'Drive name is required');
    }
    if (input.region.trim().length === 0) {
      throw new ProviderError('INVALID_ARGUMENT', 'Drive region is required');
    }
    let maxSize: number | undefined;
    if (input.maxSizeGiB !== undefined) {
      if (!Number.isInteger(input.maxSizeGiB) || input.maxSizeGiB <= 0) {
        throw new ProviderError('INVALID_ARGUMENT', 'maxSizeGiB must be a positive integer');
      }
      maxSize = input.maxSizeGiB * GIB_BYTES;
    }
    let drive: VercelDriveHandle;
    try {
      drive = await this.sdk.getOrCreate({
        name: input.name,
        region: input.region,
        ...(maxSize === undefined ? {} : { maxSize }),
      });
    } catch (error) {
      throw wrapProviderError(error, 'Failed to create Drive');
    }
    if (drive.name !== input.name || drive.region !== input.region) {
      throw new ProviderError(
        'VOLUME_CONFIGURATION_MISMATCH',
        'Existing Drive identity or region differs from the requested configuration',
      );
    }
    if (maxSize !== undefined && drive.maxSize !== maxSize) {
      throw new ProviderError(
        'VOLUME_CONFIGURATION_MISMATCH',
        'Existing Drive maxSize differs from the requested configuration',
      );
    }
    return { sessionId: input.sessionId, name: drive.name, region: drive.region };
  }

  async describe(ref: VolumeRef): Promise<VolumeStatus> {
    let drive: VercelDriveHandle;
    try {
      drive = await this.sdk.get({ name: ref.name });
    } catch (error) {
      if (isNotFound(error)) {
        return {
          exists: false,
          name: ref.name,
          region: null,
          maxSizeBytes: null,
          currentSessionId: null,
          currentSandboxName: null,
          attachedReadWrite: false,
        };
      }
      throw wrapProviderError(error, 'Failed to describe Drive');
    }
    const currentSessionId = drive.currentSessionId ?? null;
    const currentSandboxName = drive.currentSandboxName ?? null;
    return {
      exists: true,
      name: drive.name,
      region: drive.region,
      maxSizeBytes: drive.maxSize,
      currentSessionId,
      currentSandboxName,
      attachedReadWrite: currentSessionId !== null || currentSandboxName !== null,
    };
  }

  async delete(ref: VolumeRef): Promise<void> {
    let drive: VercelDriveHandle;
    try {
      drive = await this.sdk.get({ name: ref.name });
    } catch (error) {
      if (isNotFound(error)) return;
      throw wrapProviderError(error, 'Failed to look up Drive for deletion');
    }
    try {
      await drive.delete();
    } catch (error) {
      if (isNotFound(error)) return;
      const code = readApiErrorCode(error);
      throw wrapProviderError(
        error,
        code === null ? 'Failed to delete Drive' : `Failed to delete Drive (${code})`,
      );
    }
  }
}

export { GIB_BYTES };
