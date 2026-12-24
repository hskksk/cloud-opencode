import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FIXED_OPENCODE_VERSION, OPENCODE_BASIC_AUTH_USERNAME } from './auth.js';

export interface RecordedOpenCodeRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

interface SessionRecord {
  id: string;
  projectID: string;
  title?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  location: { directory: string };
  metadata?: Record<string, unknown>;
  permissions?: readonly unknown[];
  time: { created: number; updated: number };
  cost: number;
  tokens: Record<string, unknown>;
}

interface DurableLogEntry {
  events: Record<string, unknown>[];
  watermark: number;
}

export interface PromptHookContext {
  readonly sessionId: string;
  readonly userMessageId: string;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly server: MockOpenCodeServer;
}

export type BeforePromptResponseHook = (context: PromptHookContext) => Promise<void> | void;

export type InterruptHandler = (context: {
  readonly sessionId: string;
  readonly server: MockOpenCodeServer;
}) => Promise<{ interrupted: boolean }> | { interrupted: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDurableSeq(event: unknown): number | null {
  if (!isRecord(event) || !isRecord(event.durable)) return null;
  return typeof event.durable.seq === 'number' ? event.durable.seq : null;
}

export class MockOpenCodeServer {
  readonly password: string;
  readonly version: string;
  readonly requests: RecordedOpenCodeRequest[] = [];
  readonly sessions = new Map<string, SessionRecord>();
  readonly messagesBySession = new Map<string, unknown[]>();
  readonly diffBySession = new Map<string, unknown[]>();
  readonly inboxBySession = new Map<string, unknown[]>();
  readonly promptItemsByKey = new Map<string, Record<string, unknown>>();
  private readonly durableLogBySession = new Map<string, DurableLogEntry>();

  interruptResponse: { interrupted: boolean } = { interrupted: true };
  interruptHandler: InterruptHandler | null = null;
  beforePromptResponse: BeforePromptResponseHook | null = null;
  beforeInterruptResponse: ((context: { sessionId: string }) => Promise<void> | void) | null = null;

  baseUrl = '';
  private server: Server | null = null;
  private readonly eventStreams = new Set<ServerResponse>();
  private readonly openStreams = new Set<ServerResponse>();
  private clock = 1766000000000;
  private idCounter = 0;

  constructor(options: { readonly password?: string; readonly version?: string } = {}) {
    this.password = options.password ?? 'mock-opencode-password';
    this.version = options.version ?? FIXED_OPENCODE_VERSION;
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
    for (const stream of [...this.openStreams]) {
      try {
        stream.end();
        stream.destroy();
      } catch {
        // ignore cleanup errors
      }
    }
    this.openStreams.clear();
    this.eventStreams.clear();
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  publishEvent(event: unknown): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of this.eventStreams) {
      stream.write(frame);
    }
    if (isRecord(event) && isRecord(event.durable)) {
      const aggregateID = event.durable.aggregateID;
      const seq = event.durable.seq;
      if (
        typeof aggregateID === 'string' &&
        typeof seq === 'number' &&
        Number.isInteger(seq) &&
        seq >= 0
      ) {
        const entry = this.durableLogBySession.get(aggregateID);
        if (entry !== undefined) {
          const duplicate = entry.events.some(
            (existing) => isRecord(existing) && existing.id === event.id,
          );
          if (!duplicate) {
            entry.events.push(event as Record<string, unknown>);
          }
          entry.watermark = Math.max(entry.watermark, seq);
        }
      }
    }
  }

  seedDurableLog(
    sessionId: string,
    events: readonly Record<string, unknown>[],
    options: { watermark?: number } = {},
  ): void {
    let maxSeq = options.watermark ?? 0;
    for (const event of events) {
      const seq = readDurableSeq(event);
      if (seq !== null) {
        maxSeq = Math.max(maxSeq, seq);
      }
    }
    this.durableLogBySession.set(sessionId, {
      events: [...events],
      watermark: maxSeq,
    });
  }

  appendDurableEvent(sessionId: string, event: Record<string, unknown>): void {
    const entry = this.durableLogBySession.get(sessionId);
    if (entry === undefined) {
      this.seedDurableLog(sessionId, [event]);
      return;
    }
    const duplicate = entry.events.some(
      (existing) => isRecord(existing) && existing.id === event.id,
    );
    if (!duplicate) {
      entry.events.push(event);
    }
    const seq = readDurableSeq(event);
    if (seq !== null) {
      entry.watermark = Math.max(entry.watermark, seq);
    }
  }

  setEventStreamsCount(): number {
    return this.eventStreams.size;
  }

  removeSessionForTest(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.durableLogBySession.delete(sessionId);
    this.inboxBySession.delete(sessionId);
  }

  private nextTime(): number {
    this.clock += 1000;
    return this.clock;
  }

  private authHeader(): string {
    const encoded = Buffer.from(
      `${OPENCODE_BASIC_AUTH_USERNAME}:${this.password}`,
      'utf8',
    ).toString('base64');
    return `Basic ${encoded}`;
  }

  private async readBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return undefined;
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length === 0) return undefined;
    const contentType = request.headers['content-type'] ?? '';
    if (String(contentType).includes('json')) {
      return JSON.parse(raw) as unknown;
    }
    return raw;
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

  private writeError(
    response: ServerResponse,
    status: number,
    tag: string,
    message: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.writeJson(response, status, { _tag: tag, message, ...extra });
  }

  private openSse(response: ServerResponse): void {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    response.flushHeaders();
    this.openStreams.add(response);
    response.on('close', () => {
      this.openStreams.delete(response);
      this.eventStreams.delete(response);
    });
  }

  private writeSseData(response: ServerResponse, data: unknown): void {
    if (response.destroyed || response.writableEnded) return;
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const body = method === 'GET' || method === 'HEAD' ? undefined : await this.readBody(request);
      this.requests.push({
        method,
        path: url.pathname,
        search: url.search,
        headers: request.headers,
        body,
      });

      if (request.headers.authorization !== this.authHeader()) {
        this.writeError(response, 401, 'UnauthorizedError', 'Unauthorized');
        return;
      }

      if (method === 'GET' && url.pathname === '/api/info') {
        this.writeJson(response, 200, {
          version: this.version,
          pid: process.pid,
          urls: [this.baseUrl],
          paths: { tmp: '/tmp' },
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/event') {
        this.openSse(response);
        this.eventStreams.add(response);
        this.writeSseData(response, {
          id: `evt_server_connected_${++this.idCounter}`,
          type: 'server.connected',
          data: { stream: 'mock-stream' },
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/agent') {
        const directory = url.searchParams.get('location[directory]') ?? '/vol/workspace';
        this.writeJson(response, 200, {
          location: { directory },
          data: [{ id: 'build', name: 'build', mode: 'primary', hidden: false, permissions: [] }],
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/model') {
        const directory = url.searchParams.get('location[directory]') ?? '/vol/workspace';
        this.writeJson(response, 200, {
          location: { directory },
          data: [
            {
              id: 'glm-5',
              modelID: 'glm-5',
              providerID: 'opencode-go',
              name: 'GLM 5',
              enabled: true,
            },
          ],
        });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/session') {
        if (!isRecord(body) || typeof body.id !== 'string' || body.id.length === 0) {
          this.writeError(response, 400, 'InvalidRequestError', 'Session id is required');
          return;
        }
        const existing = this.sessions.get(body.id);
        if (existing) {
          this.writeJson(response, 200, { data: existing });
          return;
        }
        const location =
          isRecord(body.location) && typeof body.location.directory === 'string'
            ? { directory: body.location.directory }
            : { directory: '/vol/workspace' };
        const now = this.nextTime();
        const session: SessionRecord = {
          id: body.id,
          projectID: 'prj_mock_project',
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.agent === 'string' ? { agent: body.agent } : {}),
          ...(isRecord(body.model) ? { model: body.model as SessionRecord['model'] } : {}),
          location,
          ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
          ...(Array.isArray(body.permissions) ? { permissions: body.permissions } : {}),
          time: { created: now, updated: now },
          cost: 0,
          tokens: {},
        };
        this.sessions.set(session.id, session);
        if (!this.durableLogBySession.has(session.id)) {
          this.durableLogBySession.set(session.id, { events: [], watermark: 0 });
        }
        this.writeJson(response, 200, { data: session });
        return;
      }

      const sessionMatch = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!);
        const rest = sessionMatch[2] ?? '';
        await this.handleSessionRoute(response, method, url, sessionId, rest, body, request);
        return;
      }

      const logMatch = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(url.pathname);
      if (logMatch) {
        const sessionId = decodeURIComponent(logMatch[1]!);
        if (method !== 'GET') {
          this.writeError(response, 404, 'UnknownError', 'Not found');
          return;
        }
        const entry = this.durableLogBySession.get(sessionId);
        if (entry === undefined) {
          this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
            sessionID: sessionId,
          });
          return;
        }
        const afterParam = url.searchParams.get('after');
        const after = afterParam === null ? undefined : Number(afterParam);
        this.openSse(response);
        for (const item of entry.events) {
          const seq = readDurableSeq(item);
          if (after !== undefined && seq !== null && seq <= after) {
            continue;
          }
          this.writeSseData(response, item);
        }
        this.writeSseData(response, {
          type: 'log.synced',
          aggregateID: sessionId,
          seq: entry.watermark,
        });
        response.end();
        return;
      }

      this.writeError(response, 404, 'UnknownError', `Unhandled route ${method} ${url.pathname}`);
    } catch (error) {
      if (!response.headersSent) {
        this.writeError(
          response,
          500,
          'UnknownError',
          error instanceof Error ? error.message : 'Mock server error',
        );
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  }

  private async handleSessionRoute(
    response: ServerResponse,
    method: string,
    url: URL,
    sessionId: string,
    rest: string,
    body: unknown,
    request: IncomingMessage,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);

    if (rest === '' && method === 'GET') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      this.writeJson(response, 200, { data: session });
      return;
    }

    if (rest === 'agent' && method === 'POST') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      if (!isRecord(body) || typeof body.agent !== 'string') {
        this.writeError(response, 400, 'InvalidRequestError', 'Agent is required');
        return;
      }
      session.agent = body.agent;
      session.time.updated = this.nextTime();
      response.writeHead(204);
      response.end();
      return;
    }

    if (rest === 'model' && method === 'POST') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      if (!isRecord(body) || !isRecord(body.model)) {
        this.writeError(response, 400, 'InvalidRequestError', 'Model is required');
        return;
      }
      session.model = body.model as SessionRecord['model'];
      session.time.updated = this.nextTime();
      response.writeHead(204);
      response.end();
      return;
    }

    if (rest === 'prompt' && method === 'POST') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      if (!isRecord(body) || typeof body.text !== 'string') {
        this.writeError(response, 400, 'InvalidRequestError', 'Prompt text is required');
        return;
      }
      const id =
        typeof body.id === 'string' && body.id.length > 0
          ? body.id
          : `msg_mock_${++this.idCounter}`;
      const key = `${sessionId}:${id}`;
      let item = this.promptItemsByKey.get(key);
      if (item === undefined) {
        const payload: Record<string, unknown> = { text: body.text };
        for (const field of ['files', 'agents', 'skills', 'metadata'] as const) {
          if (body[field] !== undefined) payload[field] = body[field];
        }
        item = {
          id,
          sessionID: sessionId,
          time: { created: this.nextTime() },
          type: 'user',
          payload,
          delivery: typeof body.delivery === 'string' ? body.delivery : 'steer',
        };
        this.promptItemsByKey.set(key, item);
        const inbox = this.inboxBySession.get(sessionId) ?? [];
        inbox.push(item);
        this.inboxBySession.set(sessionId, inbox);
      }

      const abort = new AbortController();
      const markAborted = (): void => {
        if (!response.writableEnded) abort.abort();
      };
      request.once('aborted', markAborted);
      response.once('close', markAborted);
      try {
        if (this.beforePromptResponse !== null) {
          await this.beforePromptResponse({
            sessionId,
            userMessageId: id,
            body,
            signal: abort.signal,
            server: this,
          });
        }
      } catch {
        if (!abort.signal.aborted) {
          this.writeError(response, 500, 'UnknownError', 'Prompt hook failed');
        }
        return;
      }
      if (abort.signal.aborted) {
        return;
      }
      request.removeListener('aborted', markAborted);
      response.removeListener('close', markAborted);
      this.writeJson(response, 200, { data: item });
      return;
    }

    if (rest === 'interrupt' && method === 'POST') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      if (this.beforeInterruptResponse !== null) {
        await this.beforeInterruptResponse({ sessionId });
      }
      const result =
        this.interruptHandler !== null
          ? await this.interruptHandler({ sessionId, server: this })
          : this.interruptResponse;
      this.writeJson(response, 200, result);
      return;
    }

    if (rest === 'diff' && method === 'GET' && this.diffBySession.has(sessionId)) {
      this.writeJson(response, 200, { data: this.diffBySession.get(sessionId) });
      return;
    }

    if (rest === 'message' && method === 'GET') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      const all = this.messagesBySession.get(sessionId) ?? [];
      const ordered = url.searchParams.get('order') === 'desc' ? [...all].reverse() : all;
      const limitParam = url.searchParams.get('limit');
      const limit = limitParam === null ? 50 : Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1) {
        this.writeError(response, 400, 'InvalidRequestError', 'Invalid limit');
        return;
      }
      const cursor = url.searchParams.get('cursor');
      let start = 0;
      if (cursor !== null) {
        const match = /^offset:(\d+)$/.exec(cursor);
        if (!match) {
          this.writeError(response, 400, 'InvalidCursorError', 'Invalid cursor');
          return;
        }
        start = Number(match[1]);
      }
      const slice = ordered.slice(start, start + limit);
      const next = start + limit < ordered.length ? `offset:${start + limit}` : null;
      const previous = start > 0 ? `offset:${Math.max(0, start - limit)}` : null;
      this.writeJson(response, 200, { data: slice, cursor: { next, previous } });
      return;
    }

    if (rest === 'inbox' && method === 'GET') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      this.writeJson(response, 200, { data: this.inboxBySession.get(sessionId) ?? [] });
      return;
    }

    const inboxItemMatch = /^inbox\/([^/]+)$/.exec(rest);
    if (inboxItemMatch && method === 'DELETE') {
      if (!session) {
        this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
          sessionID: sessionId,
        });
        return;
      }
      const inboxId = decodeURIComponent(inboxItemMatch[1]!);
      const inbox = this.inboxBySession.get(sessionId) ?? [];
      this.inboxBySession.set(
        sessionId,
        inbox.filter((item) => !(isRecord(item) && item.id === inboxId)),
      );
      response.writeHead(204);
      response.end();
      return;
    }

    this.writeError(
      response,
      404,
      'UnknownError',
      `Unhandled session route ${method} /api/session/${sessionId}/${rest}`,
    );
  }
}
