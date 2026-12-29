import { z } from 'zod';
import {
  ScopedFinalizeResponseSchema,
  type ScopedFinalizeResponse,
} from '@cloud-opencode/contracts';
import type { RuntimeRow } from '@cloud-opencode/db';
import { deriveRuntimeToken, type ControlPlaneConfig } from '../config.js';

export class AgentHttpError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(code: string, status: number | null, retryable: boolean, message?: string) {
    super(message ?? code);
    this.name = 'AgentHttpError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const InterruptResponseSchema = z
  .object({
    ok: z.boolean().optional(),
    turnId: z.string().optional(),
    interrupted: z.boolean().optional(),
    alreadyTerminal: z.boolean().optional(),
    confirmedAborted: z.boolean().optional(),
    runtimeGeneration: z.number().int().positive().optional(),
    promptSent: z.literal(false).optional(),
    syntheticTerminal: z.boolean().optional(),
    unconfirmed: z.boolean().optional(),
  })
  .passthrough();

export type InterruptResponse = z.infer<typeof InterruptResponseSchema>;

type RuntimeAgentTarget = Pick<RuntimeRow, 'id' | 'sessionId' | 'generation'> & {
  agentEndpoint: string;
};

export interface RuntimeAgentClientOptions {
  readonly config: ControlPlaneConfig;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

export interface RuntimeAgentClaims {
  readonly sessionId: string;
  readonly runtimeGeneration: number;
  readonly operationId?: string;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Server-to-server HTTP client for runtime-agent internal endpoints. Runtime
 * tokens are derived per generation and only sent in the Authorization header.
 */
export class RuntimeAgentHttpClient {
  private readonly config: ControlPlaneConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: RuntimeAgentClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? options.config.agentCallbackTimeoutMs ?? 15_000;
  }

  private endpoint(runtime: RuntimeAgentTarget, path: string): string {
    if (!runtime.agentEndpoint) {
      throw new AgentHttpError('AGENT_ENDPOINT_UNAVAILABLE', null, false);
    }
    return `${runtime.agentEndpoint.replace(/\/+$/, '')}${path}`;
  }

  private tokenFor(runtime: RuntimeAgentTarget): string {
    return deriveRuntimeToken(
      this.config.runtimeTokenSecret,
      runtime.sessionId,
      runtime.generation,
    );
  }

  private claimsBody(runtime: RuntimeAgentTarget, operationId?: string | null): RuntimeAgentClaims {
    return {
      sessionId: runtime.sessionId,
      runtimeGeneration: runtime.generation,
      ...(operationId ? { operationId } : {}),
    };
  }

  private async request(
    runtime: RuntimeAgentTarget,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.endpoint(runtime, path), {
        method,
        headers: {
          authorization: `Bearer ${this.tokenFor(runtime)}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      return { response, text };
    } catch (error) {
      if (error instanceof AgentHttpError) throw error;
      throw new AgentHttpError(
        controller.signal.aborted ? 'AGENT_TIMEOUT' : 'AGENT_NETWORK_ERROR',
        null,
        true,
        error instanceof Error ? error.message : 'Runtime agent request failed',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private errorFromResponse(response: Response, text: string): AgentHttpError {
    let code = `AGENT_HTTP_${response.status}`;
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof (parsed as Record<string, unknown>).code === 'string'
        ) {
          code = String((parsed as Record<string, unknown>).code);
        }
      } catch {
        // Keep the HTTP status fallback code.
      }
    }
    return new AgentHttpError(code, response.status, isRetryableStatus(response.status));
  }

  async interrupt(
    runtime: RuntimeAgentTarget,
    turnId: string,
    operationId?: string | null,
  ): Promise<InterruptResponse> {
    const path = `/internal/turns/${encodeURIComponent(turnId)}/interrupt`;
    const { response, text } = await this.request(
      runtime,
      'POST',
      path,
      this.claimsBody(runtime, operationId) as unknown as Record<string, unknown>,
    );
    if (!response.ok) {
      throw this.errorFromResponse(response, text);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new AgentHttpError('AGENT_INVALID_RESPONSE', response.status, true);
    }
    const validated = InterruptResponseSchema.safeParse(parsed);
    if (!validated.success) {
      throw new AgentHttpError('AGENT_INVALID_RESPONSE', response.status, true);
    }
    return validated.data;
  }

  async prepareShutdown(
    runtime: RuntimeAgentTarget,
    operationId?: string | null,
  ): Promise<Record<string, unknown>> {
    const path = '/internal/shutdown/prepare';
    const { response, text } = await this.request(
      runtime,
      'POST',
      path,
      this.claimsBody(runtime, operationId) as unknown as Record<string, unknown>,
    );
    if (!response.ok) {
      throw this.errorFromResponse(response, text);
    }
    return this.parseObject(text, response.status);
  }

  async finalizeShutdown(
    runtime: RuntimeAgentTarget,
    operationId?: string | null,
  ): Promise<Record<string, unknown>> {
    const path = '/internal/shutdown/finalize';
    const { response, text } = await this.request(
      runtime,
      'POST',
      path,
      this.claimsBody(runtime, operationId) as unknown as Record<string, unknown>,
    );
    if (!response.ok) {
      throw this.errorFromResponse(response, text);
    }
    return this.parseObject(text, response.status);
  }

  async finalizeScopedShutdown(
    runtime: RuntimeAgentTarget,
    expectedTurnId: string,
    lastAgentSeq: number,
    operationId?: string | null,
  ): Promise<ScopedFinalizeResponse> {
    const body = await this.finalizeShutdown(runtime, operationId);
    const proof = ScopedFinalizeResponseSchema.safeParse(body);
    if (
      !proof.success ||
      proof.data.turnId !== expectedTurnId ||
      proof.data.runtimeGeneration !== runtime.generation ||
      proof.data.lastAgentSeq !== lastAgentSeq
    ) {
      throw new AgentHttpError('INVALID_FINALIZE_PROOF', 502, false);
    }
    return proof.data;
  }

  async status(runtime: RuntimeAgentTarget): Promise<Record<string, unknown>> {
    const { response, text } = await this.request(runtime, 'GET', '/internal/status');
    if (!response.ok) {
      throw this.errorFromResponse(response, text);
    }
    return this.parseObject(text, response.status);
  }

  async drainSpool(
    runtime: RuntimeAgentTarget,
    turnId: string,
    afterAgentSeq: number,
  ): Promise<unknown[]> {
    const path = `/internal/turns/${encodeURIComponent(turnId)}/events?afterAgentSeq=${afterAgentSeq}`;
    const { response, text } = await this.request(runtime, 'GET', path);
    if (!response.ok) {
      throw this.errorFromResponse(response, text);
    }
    const events: unknown[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        events.push(JSON.parse(trimmed) as unknown);
      } catch {
        throw new AgentHttpError('AGENT_INVALID_RESPONSE', response.status, true);
      }
    }
    return events;
  }

  private parseObject(text: string, status: number): Record<string, unknown> {
    if (text.trim().length === 0) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to invalid response error.
    }
    throw new AgentHttpError('AGENT_INVALID_RESPONSE', status, true);
  }
}
