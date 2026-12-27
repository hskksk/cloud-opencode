import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EventBatchRequestSchema,
  checkTerminalEventPlacement,
  type EventBatchRequest,
  type EventBatchResponse,
  type HeartbeatRequest,
  type IdleRequest,
  type PromptAcceptedAction,
  type PromptAcceptedRequest,
  type RuntimeReadyRequest,
  ScopedRecoveryRequestSchema,
  type ScopedRecoveryRequest,
  TurnTimeoutRequestSchema,
  type TurnTimeoutRequest,
} from '@cloud-opencode/contracts';

export interface FakeControlPlaneCall {
  readonly sequence: number;
  readonly type: string;
  readonly path: string;
  readonly body: unknown;
}

export interface EventBatchState {
  lastAgentSeq: number;
  lastSeq: number;
  eventIds: Set<string>;
}

export interface FakeControlPlaneOptions {
  readonly runtimeId: string;
  readonly runtimeToken: string;
}

type EventBatchOutcome = { kind: 'response'; status: number; body: unknown } | { kind: 'drop' };

export class FakeControlPlaneServer {
  readonly runtimeId: string;
  readonly runtimeToken: string;
  baseUrl = '';

  readonly calls: FakeControlPlaneCall[] = [];
  readonly timeline: string[] = [];
  readonly readyRequests: RuntimeReadyRequest[] = [];
  readonly heartbeats: HeartbeatRequest[] = [];
  readonly promptAcceptedRequests: Array<{ turnId: string; body: PromptAcceptedRequest }> = [];
  readonly eventBatchRequests: EventBatchRequest[] = [];
  readonly acceptedEventBatches: EventBatchRequest[] = [];
  readonly idleRequests: IdleRequest[] = [];
  readonly recoveryRequests: ScopedRecoveryRequest[] = [];
  readonly timeoutRequests: Array<{ turnId: string; body: TurnTimeoutRequest }> = [];

  promptAcceptedActions: PromptAcceptedAction[] = [];
  promptAcceptedHandler:
    | ((
        body: PromptAcceptedRequest,
        turnId: string,
      ) => PromptAcceptedAction | Promise<PromptAcceptedAction>)
    | null = null;
  promptAcceptedFailuresRemaining = 0;
  idleStopScheduled = true;
  dropNextEventBatches = 0;
  applyThenDropNextEventBatches = 0;
  eventBatchFailureQueue: Array<{ status: number; code: string }> = [];
  eventBatchHandler:
    | ((
        request: EventBatchRequest,
        attempt: number,
      ) => EventBatchOutcome | undefined | Promise<EventBatchOutcome | undefined>)
    | null = null;
  readonly turnStates = new Map<string, EventBatchState>();
  private eventBatchAttempts = 0;
  private server: Server | null = null;
  private sequence = 0;

  constructor(options: FakeControlPlaneOptions) {
    this.runtimeId = options.runtimeId;
    this.runtimeToken = options.runtimeToken;
  }

  async start(): Promise<void> {
    if (this.server !== null) return;
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private record(type: string, path: string, body: unknown): void {
    this.sequence += 1;
    this.timeline.push(type);
    this.calls.push({ sequence: this.sequence, type, path, body });
  }

  private writeJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.destroyed || response.writableEnded) return;
    const payload = JSON.stringify(body);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
    });
    response.end(payload);
  }

  private writeProblem(response: ServerResponse, status: number, code: string): void {
    this.writeJson(response, status, {
      type: 'about:blank',
      title: code,
      status,
      code,
      requestId: `cp_req_${this.sequence}`,
    });
  }

  private async readBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return undefined;
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw.length === 0 ? undefined : (JSON.parse(raw) as unknown);
  }

  private batchState(turnId: string): EventBatchState {
    const existing = this.turnStates.get(turnId);
    if (existing) return existing;
    const created: EventBatchState = { lastAgentSeq: -1, lastSeq: -1, eventIds: new Set() };
    this.turnStates.set(turnId, created);
    return created;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const body = method === 'POST' ? await this.readBody(request) : undefined;

      if (request.headers.authorization !== `Bearer ${this.runtimeToken}`) {
        this.writeProblem(response, 401, 'RUNTIME_UNAUTHORIZED');
        return;
      }
      if (method !== 'POST') {
        this.writeProblem(response, 404, 'NOT_FOUND');
        return;
      }
      const prefix = `/internal/v1/runtimes/${encodeURIComponent(this.runtimeId)}`;
      if (!url.pathname.startsWith(prefix)) {
        this.writeProblem(response, 404, 'NOT_FOUND');
        return;
      }
      const rest = url.pathname.slice(prefix.length);

      const timeout = /^\/turns\/([^/]+)\/timeout$/.exec(rest);
      if (timeout?.[1]) {
        const requestBody = TurnTimeoutRequestSchema.parse(body);
        this.timeoutRequests.push({ turnId: decodeURIComponent(timeout[1]), body: requestBody });
        this.record('timeout', url.pathname, requestBody);
        this.writeJson(response, 200, { ok: true });
        return;
      }

      if (rest === '/recovery-complete') {
        const recovery = ScopedRecoveryRequestSchema.parse(body);
        this.recoveryRequests.push(recovery);
        this.record('recovery-complete', url.pathname, recovery);
        this.writeJson(
          response,
          200,
          'errorCode' in recovery
            ? { ok: true, action: 'drain_only', confirmedCursor: null }
            : {
                ok: true,
                action: 'continue',
                confirmedCursor: recovery.endCursor ?? recovery.expectedCursor,
              },
        );
        return;
      }

      if (rest === '/ready') {
        const ready = body as RuntimeReadyRequest;
        this.readyRequests.push(ready);
        this.record('ready', url.pathname, ready);
        this.writeJson(response, 200, { ok: true });
        return;
      }
      if (rest === '/heartbeat') {
        const heartbeat = body as HeartbeatRequest;
        this.heartbeats.push(heartbeat);
        this.record('heartbeat', url.pathname, heartbeat);
        this.writeJson(response, 200, { ok: true });
        return;
      }
      if (rest === '/idle') {
        const idle = body as IdleRequest;
        this.idleRequests.push(idle);
        this.record('idle', url.pathname, idle);
        this.writeJson(response, 200, {
          ok: true,
          idleStopScheduled: this.idleStopScheduled,
        });
        return;
      }
      const promptMatch = /^\/turns\/([^/]+)\/prompt-accepted$/.exec(rest);
      if (promptMatch) {
        const turnId = decodeURIComponent(promptMatch[1]!);
        const promptBody = body as PromptAcceptedRequest;
        this.promptAcceptedRequests.push({ turnId, body: promptBody });
        this.record(`prompt-accepted:${turnId}`, url.pathname, promptBody);
        if (this.promptAcceptedFailuresRemaining > 0) {
          this.promptAcceptedFailuresRemaining -= 1;
          this.writeProblem(response, 500, 'INTERNAL_ERROR');
          return;
        }
        const action =
          this.promptAcceptedHandler !== null
            ? await this.promptAcceptedHandler(promptBody, turnId)
            : (this.promptAcceptedActions.shift() ?? 'continue');
        this.writeJson(response, 200, { action });
        return;
      }
      if (rest === '/events:batch') {
        this.eventBatchAttempts += 1;
        const parsed = EventBatchRequestSchema.parse(body);
        this.eventBatchRequests.push(parsed);
        this.record(
          `events:batch:${parsed.turnId}:${parsed.firstAgentSeq}-${parsed.lastAgentSeq}`,
          url.pathname,
          parsed,
        );
        if (this.dropNextEventBatches > 0) {
          this.dropNextEventBatches -= 1;
          response.destroy();
          return;
        }
        if (this.eventBatchHandler !== null) {
          const custom = await this.eventBatchHandler(parsed, this.eventBatchAttempts);
          if (custom !== undefined) {
            if (custom.kind === 'drop') {
              response.destroy();
            } else {
              this.writeJson(response, custom.status, custom.body);
            }
            return;
          }
        }
        if (this.eventBatchFailureQueue.length > 0) {
          const failure = this.eventBatchFailureQueue.shift()!;
          this.writeProblem(response, failure.status, failure.code);
          return;
        }
        const state = this.batchState(parsed.turnId);
        if (parsed.firstAgentSeq > state.lastAgentSeq + 1) {
          this.record('events:batch:gap', url.pathname, parsed);
          this.writeProblem(response, 409, 'AGENT_SEQ_GAP');
          return;
        }
        const placement = checkTerminalEventPlacement(parsed.events);
        if (!placement.ok) {
          this.record('events:batch:after-terminal', url.pathname, parsed);
          this.writeProblem(response, 409, 'AGENT_EVENT_AFTER_TERMINAL');
          return;
        }
        if (parsed.lastAgentSeq <= state.lastAgentSeq) {
          const duplicateResponse: EventBatchResponse = {
            ackAgentSeq: state.lastAgentSeq,
            lastSeq: state.lastSeq,
          };
          this.writeJson(response, 200, duplicateResponse);
          return;
        }
        if (parsed.firstAgentSeq <= state.lastAgentSeq) {
          this.writeProblem(response, 409, 'AGENT_SEQ_GAP');
          return;
        }
        for (const event of parsed.events) {
          if (event.agentSeq <= state.lastAgentSeq) continue;
          state.lastAgentSeq = event.agentSeq;
          state.lastSeq += 1;
          state.eventIds.add(event.eventId);
        }
        this.acceptedEventBatches.push(parsed);
        const result: EventBatchResponse = {
          ackAgentSeq: state.lastAgentSeq,
          lastSeq: state.lastSeq,
        };
        if (this.applyThenDropNextEventBatches > 0) {
          this.applyThenDropNextEventBatches -= 1;
          response.destroy();
          return;
        }
        this.writeJson(response, 200, result);
        return;
      }
      this.writeProblem(response, 404, 'NOT_FOUND');
    } catch {
      if (!response.headersSent && !response.destroyed) {
        this.writeProblem(response, 400, 'INVALID_REQUEST');
      } else if (!response.writableEnded) {
        response.destroy();
      }
    }
  }
}
