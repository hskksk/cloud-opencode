import {
  EventBatchResponseSchema,
  IdleResponseSchema,
  PromptAcceptedResponseSchema,
  ScopedRecoveryResponseSchema,
  type ScopedRecoveryRequest,
  type ScopedRecoveryResponse,
  type EventBatchRequest,
  type EventBatchResponse,
  type HeartbeatRequest,
  type IdleRequest,
  type IdleResponse,
  type PromptAcceptedRequest,
  type PromptAcceptedResponse,
  type RuntimeReadyRequest,
  type TurnTimeoutRequest,
} from '@cloud-opencode/contracts';
import { isRecord } from '../util/async.js';

export interface ControlPlaneRequestOptions {
  readonly signal?: AbortSignal;
}

export interface ControlPlaneClient {
  ready(
    runtimeId: string,
    body: RuntimeReadyRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void>;
  recoveryComplete(
    runtimeId: string,
    body: ScopedRecoveryRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<ScopedRecoveryResponse>;
  timeout(
    runtimeId: string,
    turnId: string,
    body: TurnTimeoutRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void>;
  heartbeat(
    runtimeId: string,
    body: HeartbeatRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void>;
  promptAccepted(
    runtimeId: string,
    turnId: string,
    body: PromptAcceptedRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<PromptAcceptedResponse>;
  sendEvents(
    runtimeId: string,
    body: EventBatchRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<EventBatchResponse>;
  idle(
    runtimeId: string,
    body: IdleRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<IdleResponse>;
}

export class ControlPlaneHttpError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ControlPlaneHttpError';
    this.code = code;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
  }
}

export function isControlPlaneHttpError(value: unknown): value is ControlPlaneHttpError {
  return value instanceof ControlPlaneHttpError;
}

export interface ControlPlaneHttpClientOptions {
  readonly baseUrl: string;
  readonly runtimeId: string;
  readonly runtimeToken: string;
  readonly timeoutMs: number;
  readonly fetch?: typeof globalThis.fetch;
}

export class ControlPlaneHttpClient implements ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly runtimeId: string;
  private readonly runtimeToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ControlPlaneHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.runtimeId = options.runtimeId;
    this.runtimeToken = options.runtimeToken;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private runtimeUrl(suffix: string): string {
    return `${this.baseUrl}/internal/v1/runtimes/${encodeURIComponent(this.runtimeId)}${suffix}`;
  }

  private async request(
    url: string,
    body: unknown,
    options?: ControlPlaneRequestOptions,
  ): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = (): void => controller.abort();
    if (options?.signal?.aborted) {
      controller.abort();
    } else {
      options?.signal?.addEventListener('abort', onAbort, { once: true });
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.runtimeToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (options?.signal?.aborted) {
        throw new ControlPlaneHttpError('ABORTED', 'Control plane request aborted', {
          retryable: false,
          cause: error,
        });
      }
      if (timedOut) {
        throw new ControlPlaneHttpError('TIMEOUT', 'Control plane request timed out', {
          retryable: true,
          cause: error,
        });
      }
      throw new ControlPlaneHttpError('NETWORK_ERROR', 'Control plane request failed', {
        retryable: true,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      throw new ControlPlaneHttpError('NETWORK_ERROR', 'Failed to read control plane response', {
        status: response.status,
        retryable: true,
        cause: error,
      });
    }
    let parsedBody: unknown = undefined;
    if (rawText.length > 0) {
      try {
        parsedBody = JSON.parse(rawText) as unknown;
      } catch {
        parsedBody = undefined;
      }
    }

    if (!response.ok) {
      const code =
        isRecord(parsedBody) && typeof parsedBody.code === 'string'
          ? parsedBody.code
          : `HTTP_${response.status}`;
      const retryable =
        response.status === 408 || response.status === 429 || response.status >= 500;
      throw new ControlPlaneHttpError(
        code,
        `Control plane callback failed (${code}, status ${response.status})`,
        { status: response.status, retryable },
      );
    }
    return parsedBody;
  }

  async ready(
    _runtimeId: string,
    body: RuntimeReadyRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void> {
    await this.request(this.runtimeUrl('/ready'), body, options);
  }

  async recoveryComplete(
    _runtimeId: string,
    body: ScopedRecoveryRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<ScopedRecoveryResponse> {
    const parsed = await this.request(this.runtimeUrl('/recovery-complete'), body, options);
    const result = ScopedRecoveryResponseSchema.safeParse(parsed);
    if (!result.success) {
      throw new ControlPlaneHttpError('INVALID_RESPONSE', 'Invalid recovery response', {
        retryable: true,
      });
    }
    return result.data;
  }

  async timeout(
    _runtimeId: string,
    turnId: string,
    body: TurnTimeoutRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void> {
    await this.request(
      this.runtimeUrl(`/turns/${encodeURIComponent(turnId)}/timeout`),
      body,
      options,
    );
  }

  async heartbeat(
    _runtimeId: string,
    body: HeartbeatRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<void> {
    await this.request(this.runtimeUrl('/heartbeat'), body, options);
  }

  async promptAccepted(
    _runtimeId: string,
    turnId: string,
    body: PromptAcceptedRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<PromptAcceptedResponse> {
    const parsed = await this.request(
      this.runtimeUrl(`/turns/${encodeURIComponent(turnId)}/prompt-accepted`),
      body,
      options,
    );
    const result = PromptAcceptedResponseSchema.safeParse(parsed);
    if (!result.success) {
      throw new ControlPlaneHttpError('INVALID_RESPONSE', 'Invalid prompt-accepted response', {
        retryable: true,
      });
    }
    return result.data;
  }

  async sendEvents(
    _runtimeId: string,
    body: EventBatchRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<EventBatchResponse> {
    const parsed = await this.request(this.runtimeUrl('/events:batch'), body, options);
    const result = EventBatchResponseSchema.safeParse(parsed);
    if (!result.success) {
      throw new ControlPlaneHttpError('INVALID_RESPONSE', 'Invalid event batch response', {
        retryable: true,
      });
    }
    return result.data;
  }

  async idle(
    _runtimeId: string,
    body: IdleRequest,
    options?: ControlPlaneRequestOptions,
  ): Promise<IdleResponse> {
    const parsed = await this.request(this.runtimeUrl('/idle'), body, options);
    const result = IdleResponseSchema.safeParse(parsed);
    if (!result.success) {
      throw new ControlPlaneHttpError('INVALID_RESPONSE', 'Invalid idle response', {
        retryable: true,
      });
    }
    return result.data;
  }
}
