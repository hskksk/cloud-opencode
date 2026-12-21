export type RuntimeAgentErrorCode =
  | 'UNAUTHORIZED'
  | 'RUNTIME_UNAUTHORIZED'
  | 'INVALID_REQUEST'
  | 'TURN_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'RUNTIME_STOPPING'
  | 'SESSION_RECOVERY_REQUIRED'
  | 'RUNTIME_GENERATION_MISMATCH'
  | 'OPENCODE_SESSION_MISMATCH'
  | 'RUNTIME_NOT_READY'
  | 'INTERNAL_ERROR';

const STATUS_BY_CODE: Readonly<Record<RuntimeAgentErrorCode, number>> = {
  UNAUTHORIZED: 401,
  RUNTIME_UNAUTHORIZED: 401,
  INVALID_REQUEST: 400,
  TURN_NOT_FOUND: 404,
  SESSION_BUSY: 409,
  RUNTIME_STOPPING: 409,
  SESSION_RECOVERY_REQUIRED: 409,
  RUNTIME_GENERATION_MISMATCH: 409,
  OPENCODE_SESSION_MISMATCH: 409,
  RUNTIME_NOT_READY: 503,
  INTERNAL_ERROR: 500,
};

export class RuntimeAgentError extends Error {
  readonly code: RuntimeAgentErrorCode;
  readonly status: number;
  readonly detail: string | undefined;

  constructor(
    code: RuntimeAgentErrorCode,
    message?: string,
    options: { status?: number; detail?: string; cause?: unknown } = {},
  ) {
    super(message ?? code, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'RuntimeAgentError';
    this.code = code;
    this.status = options.status ?? STATUS_BY_CODE[code];
    this.detail = options.detail ?? message;
  }
}

export function isRuntimeAgentError(value: unknown): value is RuntimeAgentError {
  return value instanceof RuntimeAgentError;
}

export class CloneError extends Error {
  readonly code:
    | 'REPOSITORY_CLONE_FAILED'
    | 'VOLUME_NEEDS_ATTENTION'
    | 'VOLUME_META_INVALID'
    | 'VOLUME_META_SESSION_MISMATCH'
    | 'VOLUME_NOT_MOUNTED';

  constructor(code: CloneError['code'], message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CloneError';
    this.code = code;
  }
}
