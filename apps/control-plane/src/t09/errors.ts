import {
  INTERNAL_PROBLEM_STATUS_BY_CODE,
  PROBLEM_STATUS_BY_CODE,
  type InternalProblemCode,
  type ProblemCode,
} from '@cloud-opencode/contracts';

export type T09ProblemCode = InternalProblemCode | ProblemCode;

export function problemStatusForCode(code: string, fallback = 500): number {
  if (code in INTERNAL_PROBLEM_STATUS_BY_CODE) {
    return INTERNAL_PROBLEM_STATUS_BY_CODE[code as InternalProblemCode];
  }
  if (code in PROBLEM_STATUS_BY_CODE) {
    return PROBLEM_STATUS_BY_CODE[code as ProblemCode];
  }
  return fallback;
}

export class InternalApiError extends Error {
  readonly code: T09ProblemCode;
  readonly status: number;
  readonly detail?: string;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    code: T09ProblemCode,
    options: { detail?: string; status?: number; headers?: Record<string, string> } = {},
  ) {
    super(options.detail ?? code);
    this.name = 'InternalApiError';
    this.code = code;
    this.status = options.status ?? problemStatusForCode(code);
    if (options.detail !== undefined) this.detail = options.detail;
    this.headers = options.headers ?? {};
  }
}

export function isInternalApiError(error: unknown): error is InternalApiError {
  return error instanceof InternalApiError;
}

export function internalProblemResponse(requestId: string, error: InternalApiError): Response {
  const body = {
    type: 'about:blank',
    title: error.code,
    status: error.status,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    code: error.code,
    requestId,
  };
  return new Response(JSON.stringify(body), {
    status: error.status,
    headers: {
      'content-type': 'application/problem+json; charset=utf-8',
      ...error.headers,
    },
  });
}
