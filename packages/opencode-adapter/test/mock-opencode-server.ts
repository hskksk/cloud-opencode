import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OPENCODE_BASIC_AUTH_USERNAME, FIXED_OPENCODE_VERSION } from '../src/auth.js';

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

export interface MockSessionRecord {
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

export interface MockMessagePage {
  readonly messages: readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class MockOpenCodeServer {
  readonly password: string;
  readonly version: string;
  readonly requests: RecordedRequest[] = [];
  readonly sessions = new Map<string, MockSessionRecord>();
  readonly messagesBySession = new Map<string, unknown[]>();
  readonly durableLogBySession = new Map<string, unknown[]>();
  readonly inboxBySession = new Map<string, unknown[]>();
  readonly promptItemsByKey = new Map<string, Record<string, unknown>>();

  interruptResponse: { interrupted: boolean } = { interrupted: true };
  agents: unknown[] = [
    { id: 'build', name: 'build', mode: 'primary', hidden: false, permissions: [] },
  ];
  models: unknown[] = [
    {
      id: 'glm-5',
      modelID: 'glm-5',
      providerID: 'opencode-go',
      name: 'GLM 5',
      enabled: true,
    },
  ];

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
    if (this.server !== null) {
      return;
    }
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
    if (server === null) {
      return;
    }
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
  }

  private nextTime(): number {
    this.clock += 1000;
    return this.clock;
  }

  private async readBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) {
      return undefined;
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length === 0) {
      return undefined;
    }
    const contentType = request.headers['content-type'] ?? '';
    if (String(contentType).includes('json')) {
      return JSON.parse(raw) as unknown;
    }
    return raw;
  }

  private authHeader(): string {
    const encoded = Buffer.from(
      `${OPENCODE_BASIC_AUTH_USERNAME}:${this.password}`,
      'utf8',
    ).toString('base64');
    return `Basic ${encoded}`;
  }

  private writeJson(response: ServerResponse, status: number, body: unknown): void {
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

      if (method === 'GET' && url.pathname === '/api/agent') {
        const directory = url.searchParams.get('location[directory]') ?? '/vol/workspace';
        this.writeJson(response, 200, { location: { directory }, data: this.agents });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/model') {
        const directory = url.searchParams.get('location[directory]') ?? '/vol/workspace';
        this.writeJson(response, 200, { location: { directory }, data: this.models });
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
        const session: MockSessionRecord = {
          id: body.id,
          projectID: typeof body.projectID === 'string' ? body.projectID : 'prj_mock_project',
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.agent === 'string' ? { agent: body.agent } : {}),
          ...(isRecord(body.model) ? { model: body.model as MockSessionRecord['model'] } : {}),
          location,
          ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
          ...(Array.isArray(body.permissions) ? { permissions: body.permissions } : {}),
          time: { created: now, updated: now },
          cost: 0,
          tokens: {},
        };
        this.sessions.set(session.id, session);
        this.writeJson(response, 200, { data: session });
        return;
      }

      const sessionMatch = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!);
        const rest = sessionMatch[2] ?? '';
        await this.handleSessionRoute(request, response, method, url, sessionId, rest, body);
        return;
      }

      const logMatch = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(url.pathname);
      if (logMatch) {
        const sessionId = decodeURIComponent(logMatch[1]!);
        if (method !== 'GET') {
          this.writeError(response, 404, 'UnknownError', 'Not found');
          return;
        }
        const items = this.durableLogBySession.get(sessionId);
        if (items === undefined) {
          this.writeError(response, 404, 'SessionNotFoundError', 'Session not found', {
            sessionID: sessionId,
          });
          return;
        }
        const afterParam = url.searchParams.get('after');
        const after = afterParam === null ? undefined : Number(afterParam);
        const follow = url.searchParams.get('follow') === 'true';
        this.openSse(response);
        for (const item of items) {
          if (
            after !== undefined &&
            isRecord(item) &&
            item.type !== 'log.synced' &&
            isRecord(item.durable) &&
            typeof item.durable.seq === 'number' &&
            item.durable.seq <= after
          ) {
            continue;
          }
          this.writeSseData(response, item);
        }
        if (!follow) {
          response.end();
        }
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
      } else {
        response.end();
      }
    }
  }

  private async handleSessionRoute(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    url: URL,
    sessionId: string,
    rest: string,
    body: unknown,
  ): Promise<void> {
    void request;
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
      session.model = body.model as MockSessionRecord['model'];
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
      const existing = this.promptItemsByKey.get(key);
      if (existing) {
        this.writeJson(response, 200, { data: existing });
        return;
      }
      const payload: Record<string, unknown> = { text: body.text };
      for (const field of ['files', 'agents', 'skills', 'metadata'] as const) {
        if (body[field] !== undefined) {
          payload[field] = body[field];
        }
      }
      const item: Record<string, unknown> = {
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
      this.writeJson(response, 200, this.interruptResponse);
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
      this.writeJson(response, 200, {
        data: slice,
        cursor: { next, previous },
      });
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
