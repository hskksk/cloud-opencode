export type OpenCodeAdapterErrorCode =
  | 'OPENCODE_INVALID_MODEL'
  | 'OPENCODE_INVALID_CONFIG'
  | 'OPENCODE_AGENT_NOT_ALLOWED'
  | 'OPENCODE_MODEL_NOT_ALLOWED'
  | 'OPENCODE_MODEL_UNAVAILABLE'
  | 'OPENCODE_SESSION_MISMATCH'
  | 'OPENCODE_VERSION_MISMATCH'
  | 'OPENCODE_MESSAGE_MALFORMED'
  | 'OPENCODE_DURABLE_LOG_INCOMPLETE'
  | 'OPENCODE_DURABLE_LOG_MALFORMED'
  | 'OPENCODE_UNAUTHORIZED'
  | 'OPENCODE_NOT_FOUND'
  | 'OPENCODE_CONFLICT'
  | 'OPENCODE_INVALID_REQUEST'
  | 'OPENCODE_API_ERROR'
  | 'OPENCODE_PROTOCOL_ERROR'
  | 'OPENCODE_TRANSPORT_ERROR'
  | 'OPENCODE_UNEXPECTED_STATUS';

export interface OpenCodeAdapterErrorOptions {
  readonly cause?: unknown;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  readonly retryable?: boolean;
}

export class OpenCodeAdapterError extends Error {
  readonly code: OpenCodeAdapterErrorCode;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(
    code: OpenCodeAdapterErrorCode,
    message: string,
    options: OpenCodeAdapterErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OpenCodeAdapterError';
    this.code = code;
    this.status = options.status;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

export function isOpenCodeAdapterError(error: unknown): error is OpenCodeAdapterError {
  return error instanceof OpenCodeAdapterError;
}
