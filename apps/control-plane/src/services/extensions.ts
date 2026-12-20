import type {
  AbortRequest,
  EventBatchRequest,
  EventBatchResponse,
  HeartbeatRequest,
  IdleRequest,
  IdleResponse,
  PromptAcceptedRequest,
  PromptAcceptedResponse,
  RuntimeReadyRequest,
  Runtime,
  SendMessageRequest,
  Turn,
  TurnList,
} from '@cloud-opencode/contracts';
import type { MessageList } from '@cloud-opencode/contracts';

/**
 * Extension ports owned by T09/T10. T08 intentionally does not fabricate
 * responses for Turn execution, callbacks, SSE, stop/delete cleanup or Reaper.
 * T09/T10 implement these services and mount routes via
 * `createApp(container, { registerRoutes })`.
 */
export interface TurnApiService {
  sendMessage(input: {
    ownerId: string;
    sessionId: string;
    body: SendMessageRequest;
    idempotencyKey?: string;
    accept?: 'application/json' | 'text/event-stream';
  }): Promise<{ status: 202; turn: Turn } | { status: 200; stream: ReadableStream<Uint8Array> }>;
  getTurn(ownerId: string, sessionId: string, turnId: string): Promise<Turn>;
  listTurns(input: {
    ownerId: string;
    sessionId: string;
    limit: number;
    cursor?: string | null;
  }): Promise<TurnList>;
}

export interface TurnEventsRelayService {
  /**
   * Mounts GET /v1/sessions/:sessionId/turns/:turnId/events and handles
   * Last-Event-ID/after, journal expiry, stream.continue and keep-alive.
   */
  streamTurnEvents(input: {
    ownerId: string;
    sessionId: string;
    turnId: string;
    lastEventId?: string | null;
    after?: string | null;
    accept?: string | null;
  }): Promise<Response>;
}

export interface InternalIngestService {
  ready(runtimeId: string, body: RuntimeReadyRequest, token: string): Promise<void>;
  heartbeat(runtimeId: string, body: HeartbeatRequest, token: string): Promise<void>;
  promptAccepted(
    runtimeId: string,
    turnId: string,
    body: PromptAcceptedRequest,
    token: string,
  ): Promise<PromptAcceptedResponse>;
  eventsBatch(
    runtimeId: string,
    body: EventBatchRequest,
    token: string,
  ): Promise<EventBatchResponse>;
  idle(runtimeId: string, body: IdleRequest, token: string): Promise<IdleResponse>;
}

export interface RuntimeLifecycleService {
  stopRuntime(input: {
    ownerId: string;
    sessionId: string;
    idempotencyKey?: string;
  }): Promise<Runtime>;
  abortTurn(input: {
    ownerId: string;
    sessionId: string;
    body: AbortRequest;
    idempotencyKey?: string;
  }): Promise<Turn>;
}

export interface ReaperService {
  runOnce(input?: { limit?: number; workerId?: string }): Promise<unknown>;
}

export interface HistoryAndMessagesBoundary {
  readonly listMessages: (ownerId: string, sessionId: string) => Promise<MessageList>;
}
