import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  RealtimeSubscribeInput,
  RealtimeWake,
  RealtimeWakeService,
  RealtimeWakeSubscription,
} from '../src/t09/realtime.js';

export class FakeRealtimeService implements RealtimeWakeService {
  readonly published: RealtimeWake[] = [];
  readonly subscribeCalls: RealtimeSubscribeInput[] = [];
  private readonly subscribers = new Map<string, Set<RealtimeSubscribeInput>>();
  failPublish = false;
  failNextSubscribe = false;

  async publishWake(wake: RealtimeWake): Promise<void> {
    if (this.failPublish) throw new Error('fake realtime publish failed');
    this.published.push({ ...wake });
    for (const subscriber of this.subscribers.get(wake.turnId) ?? []) {
      subscriber.onWake({ ...wake });
    }
  }

  async subscribe(input: RealtimeSubscribeInput): Promise<RealtimeWakeSubscription> {
    this.subscribeCalls.push(input);
    if (this.failNextSubscribe) {
      this.failNextSubscribe = false;
      throw new Error('fake realtime subscribe failed');
    }
    const set = this.subscribers.get(input.turnId) ?? new Set();
    set.add(input);
    this.subscribers.set(input.turnId, set);
    let closed = false;
    return {
      close: () => {
        if (closed) return;
        closed = true;
        set.delete(input);
      },
    };
  }

  dropAllSubscriptions(): void {
    for (const [turnId, set] of [...this.subscribers.entries()]) {
      const current = [...set];
      set.clear();
      if (set.size === 0) this.subscribers.delete(turnId);
      for (const subscriber of current) {
        subscriber.onDisconnect?.(new Error('fake realtime disconnected'));
      }
    }
  }

  subscriberCount(turnId?: string): number {
    if (turnId === undefined) {
      let count = 0;
      for (const set of this.subscribers.values()) count += set.size;
      return count;
    }
    return this.subscribers.get(turnId)?.size ?? 0;
  }
}

async function readNodeBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

export interface FakeAgentRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

export interface FakeRuntimeAgentOptions {
  readonly sessionId?: string;
  readonly runtimeId?: string;
  readonly runtimeGeneration?: number;
  readonly expectedToken?: string;
  readonly onTurnCommand?: (
    body: Record<string, unknown>,
    request: FakeAgentRequest,
  ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
}

/**
 * Minimal fake runtime-agent HTTP server implementing the endpoints the
 * Control Plane talks to during T09 tests.
 */
export type FakeInterruptMode =
  'interrupted' | 'unconfirmed' | 'confirmed_aborted' | 'already_terminal';

export class FakeRuntimeAgentServer {
  readonly requests: FakeAgentRequest[] = [];
  sessionId: string;
  runtimeId: string;
  runtimeGeneration: number;
  expectedToken: string;
  interruptMode: FakeInterruptMode = 'interrupted';
  interruptStatus = 200;
  shutdownPrepareStatus = 200;
  shutdownFinalizeStatus = 200;
  statusStatus = 200;
  shutdownPrepared = false;
  shutdownFinalized = false;
  statusResponse: Record<string, unknown> | null = null;
  spoolEvents: unknown[] = [];
  failStatus = false;
  onInterrupt:
    | ((
        body: Record<string, unknown>,
        request: FakeAgentRequest,
      ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown })
    | undefined;
  reconcileResponse: unknown = {
    status: 'complete',
    reconciledAgentSeq: null,
    execution: { outcome: 'none', eventId: null },
    opencodeEndCursor: { aggregateID: 'ses_oc', seq: 0 },
    watermark: '0',
    activeExecution: false,
    logSynced: true,
    recoveryRequired: false,
    reason: 'reconcile_command',
    error: null,
  };
  reconcileStatus = 200;
  messages: readonly unknown[] = [];
  messagesNextCursor: string | null = null;
  onTurnCommand: FakeRuntimeAgentOptions['onTurnCommand'];
  private server: Server | null = null;
  baseUrl = '';

  constructor(options: FakeRuntimeAgentOptions = {}) {
    this.sessionId = options.sessionId ?? '';
    this.runtimeId = options.runtimeId ?? '';
    this.runtimeGeneration = options.runtimeGeneration ?? 1;
    this.expectedToken = options.expectedToken ?? '';
    this.onTurnCommand = options.onTurnCommand;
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

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const rawBody = method === 'POST' ? await readNodeBody(request) : '';
    let body: unknown = undefined;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody) as unknown;
      } catch {
        body = undefined;
      }
    }
    const record: FakeAgentRequest = {
      method,
      path: url.pathname,
      headers: request.headers,
      body,
    };
    this.requests.push(record);

    const auth = request.headers.authorization;
    if (this.expectedToken.length > 0 && auth !== `Bearer ${this.expectedToken}`) {
      writeJson(response, 401, {
        type: 'about:blank',
        title: 'RUNTIME_UNAUTHORIZED',
        status: 401,
        code: 'RUNTIME_UNAUTHORIZED',
        requestId: 'fake_agent_req_1',
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/internal/turns') {
      if (this.onTurnCommand !== undefined) {
        const result = await this.onTurnCommand(body as Record<string, unknown>, record);
        writeJson(response, result.status, result.body);
        return;
      }
      const parsed = body as Record<string, unknown>;
      writeJson(response, 200, {
        ok: true,
        turnId: parsed.turnId,
        action: 'continue',
      });
      return;
    }

    const interruptMatch = /^\/internal\/turns\/([^/]+)\/interrupt$/.exec(url.pathname);
    if (method === 'POST' && interruptMatch) {
      if (this.onInterrupt !== undefined) {
        const result = await this.onInterrupt(body as Record<string, unknown>, record);
        writeJson(response, result.status, result.body);
        return;
      }
      if (this.interruptStatus !== 200) {
        writeJson(response, this.interruptStatus, {
          type: 'about:blank',
          title: 'RUNTIME_ERROR',
          status: this.interruptStatus,
          code: 'RUNTIME_ERROR',
          requestId: 'fake_agent_int_500',
        });
        return;
      }
      const turnId = decodeURIComponent(interruptMatch[1] ?? '');
      if (this.interruptMode === 'unconfirmed') {
        writeJson(response, 200, {
          ok: true,
          turnId,
          interrupted: false,
          unconfirmed: true,
        });
      } else if (this.interruptMode === 'confirmed_aborted') {
        writeJson(response, 200, {
          ok: true,
          turnId,
          interrupted: false,
          confirmedAborted: true,
          syntheticTerminal: true,
        });
      } else if (this.interruptMode === 'already_terminal') {
        writeJson(response, 200, {
          ok: true,
          turnId,
          interrupted: false,
          alreadyTerminal: true,
        });
      } else {
        writeJson(response, 200, { ok: true, turnId, interrupted: true });
      }
      return;
    }

    if (method === 'POST' && url.pathname === '/internal/shutdown/prepare') {
      if (this.shutdownPrepareStatus !== 200) {
        writeJson(response, this.shutdownPrepareStatus, {
          type: 'about:blank',
          title: 'RUNTIME_ERROR',
          status: this.shutdownPrepareStatus,
          code: 'RUNTIME_ERROR',
          requestId: 'fake_agent_prep_fail',
        });
        return;
      }
      this.shutdownPrepared = true;
      writeJson(response, 200, { ok: true, status: { phase: 'preparing' } });
      return;
    }

    if (method === 'POST' && url.pathname === '/internal/shutdown/finalize') {
      if (this.shutdownFinalizeStatus !== 200) {
        writeJson(response, this.shutdownFinalizeStatus, {
          type: 'about:blank',
          title: 'RUNTIME_ERROR',
          status: this.shutdownFinalizeStatus,
          code: 'RUNTIME_ERROR',
          requestId: 'fake_agent_final_fail',
        });
        return;
      }
      this.shutdownFinalized = true;
      writeJson(response, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/internal/status') {
      if (this.statusStatus !== 200 || this.failStatus) {
        writeJson(response, this.statusStatus === 200 ? 503 : this.statusStatus, {
          type: 'about:blank',
          title: 'RUNTIME_ERROR',
          status: this.statusStatus === 200 ? 503 : this.statusStatus,
          code: 'RUNTIME_ERROR',
          requestId: 'fake_agent_status_fail',
        });
        return;
      }
      writeJson(
        response,
        200,
        this.statusResponse ?? {
          status: this.shutdownFinalized ? 'stopped' : 'ready',
          phase: this.shutdownFinalized
            ? 'stopped'
            : this.shutdownPrepared
              ? 'preparing'
              : 'running',
          ready: !this.shutdownFinalized,
          opencodeReady: !this.shutdownFinalized,
          runtimeId: this.runtimeId,
          runtimeGeneration: this.runtimeGeneration,
          sessionId: this.sessionId,
          activeTurnId: null,
          recoveryRequired: false,
        },
      );
      return;
    }

    const spoolMatch = /^\/internal\/turns\/([^/]+)\/events$/.exec(url.pathname);
    if (method === 'GET' && spoolMatch) {
      const afterRaw = url.searchParams.get('afterAgentSeq');
      const after = afterRaw === null ? -1 : Number(afterRaw);
      const events = this.spoolEvents.filter((item) => {
        if (typeof item !== 'object' || item === null) return true;
        const seq = (item as Record<string, unknown>).agentSeq;
        return typeof seq !== 'number' || seq > after;
      });
      const lines = events.map((item) => JSON.stringify(item));
      response.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
      });
      response.end(lines.length === 0 ? '' : `${lines.join('\n')}\n`);
      return;
    }

    const reconcileMatch = /^\/internal\/turns\/([^/]+)\/reconcile$/.exec(url.pathname);
    if (method === 'POST' && reconcileMatch) {
      if (this.reconcileStatus !== 200) {
        writeJson(response, this.reconcileStatus, {
          type: 'about:blank',
          title: 'RUNTIME_ERROR',
          status: this.reconcileStatus,
          code: 'RUNTIME_ERROR',
          requestId: 'fake_agent_req_2',
        });
        return;
      }
      writeJson(response, 200, this.reconcileResponse);
      return;
    }

    const messagesMatch = /^\/internal\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'GET' && messagesMatch) {
      const cursor = url.searchParams.get('cursor');
      if (cursor === null || this.messagesNextCursor === null) {
        writeJson(response, 200, {
          items: this.messages,
          nextCursor: this.messagesNextCursor,
        });
      } else {
        writeJson(response, 200, { items: [], nextCursor: null });
      }
      return;
    }

    writeJson(response, 404, {
      type: 'about:blank',
      title: 'NOT_FOUND',
      status: 404,
      code: 'NOT_FOUND',
      requestId: 'fake_agent_req_404',
    });
  }
}

export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; description?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const intervalMs = options.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${options.description ?? 'condition'}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface ParsedSseEvent {
  readonly id: string | null;
  readonly event: string | null;
  readonly data: unknown;
  readonly raw: string;
}

export interface SseStreamReader {
  readUntil(
    predicate: (events: readonly ParsedSseEvent[], text: string) => boolean,
    timeoutMs?: number,
  ): Promise<{
    events: ParsedSseEvent[];
    text: string;
    done: boolean;
  }>;
  readAll(timeoutMs?: number): Promise<{ events: ParsedSseEvent[]; text: string }>;
  cancel(): Promise<void>;
}

export function parseSseText(text: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n').filter((line) => line.length > 0);
    if (
      !lines.some(
        (line) => line.startsWith('event:') || line.startsWith('data:') || line.startsWith('id:'),
      )
    ) {
      continue;
    }
    let id: string | null = null;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const rawData = dataLines.join('\n');
    let data: unknown = rawData;
    if (rawData.length > 0) {
      try {
        data = JSON.parse(rawData) as unknown;
      } catch {
        data = rawData;
      }
    }
    events.push({ id, event, data, raw: block });
  }
  return events;
}

export function createSseReader(response: Response): SseStreamReader {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let done = false;
  let pumping: Promise<void> | null = null;

  const pump = async (): Promise<void> => {
    if (done) return;
    if (pumping !== null) return pumping;
    pumping = (async () => {
      const result = await reader.read();
      if (result.done) {
        done = true;
        return;
      }
      text += decoder.decode(result.value, { stream: true });
    })().finally(() => {
      pumping = null;
    });
    return pumping;
  };

  const waitUntil = async (
    predicate: (events: readonly ParsedSseEvent[], text: string) => boolean,
    timeoutMs: number,
  ): Promise<{ events: ParsedSseEvent[]; text: string; done: boolean }> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const events = parseSseText(text);
      if (predicate(events, text)) return { events, text, done };
      if (done) return { events, text, done };
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE condition; text=${JSON.stringify(text)}`);
      }
      void pump();
      await Promise.race([
        pumping ?? Promise.resolve(),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 20))),
      ]);
    }
  };

  return {
    async readUntil(predicate, timeoutMs = 3_000) {
      return waitUntil(predicate, timeoutMs);
    },
    async readAll(timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      while (!done) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out reading SSE stream; text=${JSON.stringify(text)}`);
        }
        void pump();
        await Promise.race([
          pumping ?? Promise.resolve(),
          new Promise<void>((resolve) => setTimeout(resolve, 20)),
        ]);
      }
      return { events: parseSseText(text), text };
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  };
}
