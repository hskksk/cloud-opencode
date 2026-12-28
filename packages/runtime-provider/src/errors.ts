export type ProviderErrorCode =
  | 'INVALID_ARGUMENT'
  | 'VOLUME_NOT_FOUND'
  | 'VOLUME_IN_USE'
  | 'VOLUME_CONFIGURATION_MISMATCH'
  | 'VOLUME_REGION_MISMATCH'
  | 'VOLUME_NEEDS_ATTENTION'
  | 'VOLUME_META_INVALID'
  | 'VOLUME_META_UNSUPPORTED'
  | 'VOLUME_META_SESSION_MISMATCH'
  | 'VOLUME_SOURCE_MISMATCH'
  | 'OPENCODE_SESSION_MISMATCH'
  | 'VOLUME_NOT_MOUNTED'
  | 'SANDBOX_NOT_FOUND'
  | 'SANDBOX_ALREADY_EXISTS'
  | 'SANDBOX_REGION_MISMATCH'
  | 'SANDBOX_OWNERSHIP_MISMATCH'
  | 'SANDBOX_MOUNT_MISMATCH'
  | 'SANDBOX_UNMANAGED'
  | 'STALE_RUNTIME_GENERATION'
  | 'RUNTIME_GENERATION_CONFLICT'
  | 'RUNTIME_ID_MISMATCH'
  | 'RUNTIME_STOP_NOT_CONFIRMED'
  | 'RUNTIME_NOT_FOUND'
  | 'RUNTIME_NOT_RUNNING'
  | 'RUNTIME_STOPPING'
  | 'RUNTIME_LIFETIME_EXCEEDED'
  | 'RUNTIME_NOT_READY'
  | 'RUNTIME_DELETE_PENDING'
  | 'RUNTIME_ALREADY_DELETED'
  | 'AGENT_START_FAILED'
  | 'AGENT_ENDPOINT_UNAVAILABLE'
  | 'SNAPSHOT_LIST_FAILED'
  | 'SANDBOX_SNAPSHOT_MISSING'
  | 'SANDBOX_RESUME_NOT_REQUESTED'
  | 'PROVIDER_API_ERROR'
  | 'UNSUPPORTED';

export interface ProviderErrorOptions {
  cause?: unknown;
  /** HTTP status from the underlying provider API, when available. */
  status?: number;
  retryable?: boolean;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(code: ProviderErrorCode, message: string, options: ProviderErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return (
    error instanceof ProviderError ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      'name' in error &&
      (error as { name?: unknown }).name === 'ProviderError')
  );
}

/** Read an HTTP status from SDK APIError-like objects without depending on instanceof. */
export function readHttpStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as {
    response?: { status?: unknown };
    status?: unknown;
    statusCode?: unknown;
  };
  if (typeof record.response?.status === 'number') return record.response.status;
  if (typeof record.status === 'number') return record.status;
  if (typeof record.statusCode === 'number') return record.statusCode;
  return null;
}

/** Read the provider error code (`json.error.code`) from APIError-like objects. */
export function readApiErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as {
    json?: { error?: { code?: unknown }; code?: unknown };
    code?: unknown;
  };
  if (typeof record.json?.error?.code === 'string') return record.json.error.code;
  if (typeof record.json?.code === 'string') return record.json.code;
  if (typeof record.code === 'string') return record.code;
  return null;
}

export function wrapProviderError(
  error: unknown,
  fallbackMessage: string,
  options: { retryable?: boolean } = {},
): ProviderError {
  if (isProviderError(error)) return error;
  const status = readHttpStatus(error);
  const code = readApiErrorCode(error);
  const detail = code ?? (status === null ? null : `status ${status}`);
  return new ProviderError(
    'PROVIDER_API_ERROR',
    detail === null ? fallbackMessage : `${fallbackMessage} (${detail})`,
    {
      cause: error,
      status: status ?? undefined,
      retryable: options.retryable ?? (status !== null && status >= 500),
    },
  );
}
