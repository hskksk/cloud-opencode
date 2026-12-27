import type { ControlPlaneConfig } from '../config.js';
import { deriveRuntimeToken } from '../config.js';
import { ApiProblemError } from '../errors.js';
import type {
  ConversationHistoryReader,
  ConversationHistoryReaderInput,
} from '../services/history-service.js';

export interface RuntimeAgentConversationHistoryReaderOptions {
  readonly config: ControlPlaneConfig;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  /** Override for tests or a runtime-agent route layout change. */
  readonly pathForSession?: (opencodeSessionId: string) => string;
}

interface HistoryPage {
  readonly items: readonly unknown[];
  readonly nextCursor: string | null;
}

function defaultPathForSession(opencodeSessionId: string): string {
  return `/internal/sessions/${encodeURIComponent(opencodeSessionId)}/messages`;
}

function parsePage(body: unknown): HistoryPage {
  if (Array.isArray(body)) {
    return { items: body, nextCursor: null };
  }
  if (typeof body !== 'object' || body === null) {
    throw new Error('invalid_history_response');
  }
  const record = body as Record<string, unknown>;
  const rawItems = Array.isArray(record.items)
    ? record.items
    : Array.isArray(record.messages)
      ? record.messages
      : Array.isArray(record.data)
        ? record.data
        : null;
  if (rawItems === null) {
    throw new Error('invalid_history_response');
  }
  const nextCursor =
    typeof record.nextCursor === 'string' && record.nextCursor.length > 0
      ? record.nextCursor
      : null;
  return { items: rawItems, nextCursor };
}

/**
 * HTTP reader for runtime-agent's OpenCode message listing endpoint.
 * Runtime credentials are derived per generation and sent only in the server
 * to server Authorization header; they never appear in browser responses.
 */
export class RuntimeAgentConversationHistoryReader implements ConversationHistoryReader {
  private readonly config: ControlPlaneConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly pathForSession: (opencodeSessionId: string) => string;

  constructor(options: RuntimeAgentConversationHistoryReaderOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? options.config.agentCallbackTimeoutMs ?? 15_000;
    this.pathForSession = options.pathForSession ?? defaultPathForSession;
  }

  async listMessages(input: ConversationHistoryReaderInput): Promise<readonly unknown[]> {
    if (!input.agentEndpoint) {
      throw new ApiProblemError('RUNTIME_START_FAILED', {
        detail: 'Runtime agent endpoint is unavailable for history read',
      });
    }
    const token = deriveRuntimeToken(
      this.config.runtimeTokenSecret,
      input.sessionId,
      input.runtimeGeneration,
    );
    const base = `${input.agentEndpoint.replace(/\/+$/, '')}${this.pathForSession(input.opencodeSessionId)}`;
    const collected: unknown[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    const deadline = Date.now() + (input.timeoutMs ?? this.timeoutMs * 100);
    for (let page = 0; page < 100; page += 1) {
      if (Date.now() >= deadline) throw new ApiProblemError('HISTORY_UNAVAILABLE');
      const url = new URL(base);
      url.searchParams.set('limit', '200');
      url.searchParams.set('order', 'asc');
      if (cursor !== null) url.searchParams.set('cursor', cursor);
      const signal = AbortSignal.timeout(
        Math.max(1, Math.min(this.timeoutMs, deadline - Date.now())),
      );
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          signal,
        });
      } catch {
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: 'Conversation history reader request failed',
        });
      }
      if (!response.ok) {
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: `Conversation history reader failed with status ${response.status}`,
        });
      }
      let parsed: unknown;
      try {
        parsed = (await response.json()) as unknown;
      } catch {
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: 'Conversation history reader returned invalid JSON',
        });
      }
      let historyPage: HistoryPage;
      try {
        historyPage = parsePage(parsed);
      } catch {
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: 'Conversation history reader returned an invalid page',
        });
      }
      collected.push(...historyPage.items);
      if (historyPage.nextCursor === null) return collected;
      if (seen.has(historyPage.nextCursor)) {
        if (input.strict) throw new ApiProblemError('HISTORY_UNAVAILABLE');
        break;
      }
      seen.add(historyPage.nextCursor);
      cursor = historyPage.nextCursor;
    }
    if (input.strict) throw new ApiProblemError('HISTORY_UNAVAILABLE');
    return collected;
  }
}
