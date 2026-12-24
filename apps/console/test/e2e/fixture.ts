import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import {
  serializeSseEvent,
  SessionSchema,
  RuntimeSchema,
  TurnSchema,
} from '@cloud-opencode/contracts';
import type { Runtime, Session, SseEvent, Turn } from '@cloud-opencode/contracts';

import { matchesSessionQuery, normalizeSessionQuery } from '../../src/features/proposed-api';

export const consoleUrl = 'http://127.0.0.1:3100';
export const fixtureUrl = 'http://127.0.0.1:3101';
export const mockConsoleUrl = 'http://127.0.0.1:3102';
export const fixtureSecret = 'console-test-only-signing-key-for-local-browser';
export const fixtureBearer = 'console-test-only-control-plane-token';

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function problem(response: ServerResponse, status: number, code: string) {
  json(response, { title: code, status, code, requestId: 'fixture_request' }, status);
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length
    ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
    : {};
}

const at = '2026-01-01T12:00:00.000Z';
const atMs = Date.parse(at);
const stopped: Runtime = RuntimeSchema.parse({
  state: 'stopped',
  generation: null,
  sandboxSessionId: null,
  startedAt: null,
  lastActivityAt: null,
  idleDeadline: null,
  opencodeVersion: null,
});
const ready: Runtime = {
  state: 'ready',
  generation: 1,
  sandboxSessionId: 'sandbox-test',
  startedAt: at,
  lastActivityAt: at,
  idleDeadline: at,
  opencodeVersion: '2.6.7',
};
const sessions = new Map<string, Session>();
const turns = new Map<string, Turn>();
const sends = new Map<string, string>();
const fixtureEnvironment = {
  id: 'e4ad2dd8-db42-4f65-a188-fa87fba78e9e',
  name: 'Node 開発',
  network: { domains: ['registry.npmjs.org'] },
  variables: { APP_ENV: 'test' },
  sandbox: { vcpus: 2 },
};
const fixtureRepository = {
  id: '9e56e9b5-c929-4113-b48b-d6aada39fb6f',
  name: 'Console 検証用',
  url: 'https://github.com/example/console',
  ref: 'main',
};
const metrics = {
  history: 0,
  storedHistory: 0,
  searches: 0,
  diffs: 0,
  sends: 0,
  turnCount: 0,
  aborts: 0,
  activeDisconnects: 0,
  stops: 0,
  cursors: [] as Array<string | null>,
};
let sequence = 0;

function eventList(turn: Turn): SseEvent[] {
  const complete = turn.status === 'completed';
  const output: SseEvent[] = [
    {
      event: 'turn.accepted',
      seq: 0,
      data: { turnId: turn.id, eventsUrl: turn.eventsUrl, acceptedAt: at },
    },
    {
      event: 'opencode.event',
      seq: 1,
      data: {
        id: 'first',
        created: atMs,
        type: 'session.text.delta',
        data: { assistantMessageID: `msg_${turn.id}_a`, ordinal: 0, delta: '日本語の' },
      },
    },
  ];
  if (complete)
    output.push(
      {
        event: 'opencode.event',
        seq: 2,
        data: {
          id: 'second',
          created: atMs,
          type: 'session.text.delta',
          data: { assistantMessageID: `msg_${turn.id}_a`, ordinal: 0, delta: '応答です。' },
        },
      },
      {
        event: 'opencode.event',
        seq: 3,
        data: {
          id: 'third',
          created: atMs,
          type: 'session.text.delta',
          data: {
            assistantMessageID: `msg_${turn.id}_b`,
            ordinal: 0,
            delta: [
              '二件目の応答。',
              '',
              '~~~ts',
              'const answer = 42;',
              '~~~',
              '',
              '![画像の説明](https://example.com/preview.png)',
              '',
              '<div data-fixture-html>raw-html</div>',
            ].join('\n'),
          },
        },
      },
      {
        event: 'opencode.event',
        seq: 4,
        data: {
          id: 'tool-started',
          created: atMs,
          type: 'session.tool.input.started',
          data: { assistantMessageID: `msg_${turn.id}_b`, id: 'tool-read', name: 'read' },
        },
      },
      {
        event: 'opencode.event',
        seq: 5,
        data: {
          id: 'tool-called',
          created: atMs,
          type: 'session.tool.called',
          data: {
            assistantMessageID: `msg_${turn.id}_b`,
            id: 'tool-read',
            input: { filePath: 'src/index.ts' },
          },
        },
      },
      {
        event: 'opencode.event',
        seq: 6,
        data: {
          id: 'tool-failed',
          created: atMs,
          type: 'session.tool.failed',
          data: {
            assistantMessageID: `msg_${turn.id}_b`,
            id: 'tool-read',
            error: { type: 'ToolError', message: 'ファイルが見つかりません。' },
          },
        },
      },
      { event: 'turn.completed', seq: 7, data: { status: 'completed', reason: null, lastSeq: 7 } },
    );
  return output;
}

function finish(sessionId: string, turnId: string) {
  const session = sessions.get(sessionId);
  const turn = turns.get(turnId);
  if (!session || !turn || session.activeTurnId !== turnId || turn.status === 'completed') return;
  turns.set(turnId, {
    ...turn,
    status: 'completed',
    lastSeq: 7,
    endedAt: at,
    opencodeAssistantMessageIds: [`msg_${turnId}_a`, `msg_${turnId}_b`],
  });
  sessions.set(sessionId, { ...session, activeTurnId: null, phase: 'idle', runtime: ready });
}

function serveEvents(request: IncomingMessage, response: ServerResponse, turn: Turn) {
  const cursor = request.headers['last-event-id'];
  const after = typeof cursor === 'string' ? Number(cursor) : -1;
  metrics.cursors.push(typeof cursor === 'string' ? cursor : null);
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (turn.inputText === '中断の競合' && turn.status !== 'completed') {
    for (const event of eventList(turn).filter((event) => event.seq! > after)) {
      response.write(serializeSseEvent(event));
    }
    const timer = setInterval(() => {
      const latest = turns.get(turn.id);
      if (latest?.status !== 'completed') return;
      clearInterval(timer);
      response.end(eventList(latest).slice(2).map(serializeSseEvent).join(''));
    }, 40);
    response.on('close', () => {
      clearInterval(timer);
      if (turns.get(turn.id)?.status !== 'completed') metrics.activeDisconnects++;
    });
    return;
  }
  if (turn.status !== 'completed' && after < 1) {
    const first = Buffer.from(eventList(turn).map(serializeSseEvent).join(''));
    const start = first.indexOf(Buffer.from('日')) + 1;
    response.write(first.subarray(0, start));
    setTimeout(() => response.end(first.subarray(start)), 25);
    return;
  }
  if (turn.status !== 'completed') finish(turn.sessionId, turn.id);
  const latest = turns.get(turn.id) ?? turn;
  response.end(
    eventList(latest)
      .filter((event) => event.seq! > after)
      .map(serializeSseEvent)
      .join(''),
  );
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? '/', fixtureUrl);
  if (url.pathname === '/metrics') return json(response, metrics);
  if (request.headers.authorization !== `Bearer ${fixtureBearer}`)
    return problem(response, 401, 'UNAUTHORIZED');
  if (url.pathname === '/v1/health') return json(response, { status: 'ok' });
  if (url.pathname === '/v1/catalog')
    return json(response, {
      models: [
        { id: 'opencode-go/example', label: 'Example', providerId: 'opencode-go' },
        { id: 'opencode-go/fast', label: 'Fast', providerId: 'opencode-go' },
      ],
      agents: [
        { id: 'build', label: 'Build' },
        { id: 'plan', label: 'Plan' },
      ],
      defaults: { model: 'opencode-go/example', agent: 'build' },
    });
  if (url.pathname === '/v1/environments') return json(response, { items: [fixtureEnvironment] });
  if (url.pathname === '/v1/repositories') return json(response, { items: [fixtureRepository] });
  const [, version, resource, id, operation, subId, detail] = url.pathname.split('/');
  if (version !== 'v1' || resource !== 'sessions')
    return problem(response, 404, 'SESSION_NOT_FOUND');
  const method = request.method;
  if (!id && method === 'GET') {
    const phase = url.searchParams.get('phase');
    const query = normalizeSessionQuery(url.searchParams.get('q') ?? '');
    if (query) metrics.searches++;
    return json(response, {
      items: [...sessions.values()].filter(
        (session) => (!phase || session.phase === phase) && matchesSessionQuery(session, query),
      ),
      nextCursor: null,
    });
  }
  if (!id && method === 'POST') {
    const input = await body(request);
    const environment =
      input.environmentId === fixtureEnvironment.id ? fixtureEnvironment : undefined;
    const repository = input.repositoryId === fixtureRepository.id ? fixtureRepository : undefined;
    const sessionId = `ses_BROWSER${++sequence}`;
    const session = SessionSchema.parse({
      id: sessionId,
      ownerId: 'browser',
      title: input.title ?? null,
      phase: 'stopped',
      agent: input.agent ?? null,
      model: input.model ?? null,
      network: environment?.network ?? input.network ?? { domains: [] },
      ...(environment && { environment: { id: environment.id, name: environment.name } }),
      ...(repository && { repository: { id: repository.id, name: repository.name } }),
      opencodeSessionId: null,
      activeTurnId: null,
      source: repository
        ? { type: 'git', url: repository.url, ref: repository.ref }
        : (input.source ?? null),
      volume: {
        id: 'vol_BROWSER',
        provider: 'vercel_drive',
        sizeGiB: 2,
        expiresAt: null,
        lastPersistedAt: null,
      },
      metadata: input.metadata ?? {},
      createdAt: at,
      updatedAt: at,
      lastActivityAt: null,
      runtime: stopped,
    });
    sessions.set(sessionId, session);
    return json(response, session, 201);
  }
  const session = sessions.get(id ?? '');
  if (!session) return problem(response, 404, 'SESSION_NOT_FOUND');
  if (!operation) {
    if (method === 'PATCH') {
      const input = await body(request);
      const updated = SessionSchema.parse({ ...session, ...input });
      sessions.set(session.id, updated);
      return json(response, updated);
    }
    if (method === 'DELETE') {
      const updated = { ...session, phase: 'deleting' } satisfies Session;
      sessions.set(session.id, updated);
      setTimeout(() => {
        sessions.delete(session.id);
      }, 350);
      return json(response, updated, 202);
    }
    return json(response, session);
  }
  if (operation === 'turns') {
    if (!subId)
      return json(response, {
        items: [...turns.values()].filter((turn) => turn.sessionId === session.id),
        nextCursor: null,
      });
    const turn = turns.get(subId);
    if (!turn || turn.sessionId !== session.id) return problem(response, 404, 'TURN_NOT_FOUND');
    if (detail === 'events') return serveEvents(request, response, turn);
    if (detail === 'diff') {
      metrics.diffs++;
      return json(response, {
        status: turn.status === 'completed' ? 'ready' : 'pending',
        files:
          turn.status === 'completed'
            ? [
                {
                  path: 'src/index.ts',
                  status: 'modified',
                  kind: 'text',
                  additions: 1,
                  deletions: 1,
                  patch: '@@ -1 +1 @@\n-old\n+relay fixture',
                },
              ]
            : [],
        truncated: false,
      });
    }
    return json(response, turn);
  }
  if (operation === 'messages' && method === 'POST') {
    metrics.sends++;
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string') return problem(response, 400, 'INVALID_REQUEST');
    const prior = sends.get(key);
    if (prior) return json(response, turns.get(prior), 202);
    if (session.activeTurnId) return problem(response, 409, 'SESSION_BUSY');
    const input = await body(request);
    if (input.text === '復旧要求') return problem(response, 409, 'SESSION_RECOVERY_REQUIRED');
    const turnId = `trn_BROWSER${++sequence}`;
    const turn = TurnSchema.parse({
      id: turnId,
      sessionId: id,
      inputText: input.text,
      status: 'running',
      lastSeq: 1,
      failureReason: null,
      opencodeAssistantMessageIds: [],
      opencodeUserMessageId: `msg_${turnId}_user`,
      eventsUrl: `/v1/sessions/${id}/turns/${turnId}/events`,
      createdAt: at,
      startedAt: at,
      endedAt: null,
    });
    metrics.turnCount++;
    sends.set(key, turnId);
    turns.set(turnId, turn);
    sessions.set(session.id, {
      ...session,
      phase: 'busy',
      activeTurnId: turn.id,
      opencodeSessionId: 'opencode-browser',
      runtime: { ...ready, state: 'busy' },
    });
    if (metrics.turnCount === 1) return problem(response, 500, 'INTERNAL_ERROR');
    return json(response, turn, 202);
  }
  if (operation === 'messages') {
    const stored = url.searchParams.get('runtime') === 'never';
    if (stored) metrics.storedHistory++;
    else metrics.history++;
    if (!session.opencodeSessionId)
      return json(response, {
        items: [],
        nextCursor: null,
        ...(stored && { availability: 'complete' }),
      });
    const first = [...turns.values()].find((turn) => turn.sessionId === session.id);
    const assistant = first?.opencodeAssistantMessageIds[0];
    const item = {
      id: assistant,
      type: 'assistant',
      time: { created: atMs },
      content: [{ type: 'text', text: stored ? '日本語の応答です。' : '保存済みの応答。' }],
    };
    if (!stored && session.runtime.state === 'stopped')
      sessions.set(session.id, { ...session, runtime: ready, phase: 'idle' });
    return json(response, {
      items: assistant ? [item] : [],
      nextCursor: !stored && assistant && !url.searchParams.has('cursor') ? 'next' : null,
      ...(stored && { availability: assistant ? 'partial' : 'complete' }),
    });
  }
  if (operation === 'runtime') {
    if (!subId) return json(response, session.runtime);
    if (session.activeTurnId) return problem(response, 409, 'SESSION_BUSY');
    if (subId === 'stop') metrics.stops++;
    const runtime = subId === 'start' ? ready : stopped;
    sessions.set(session.id, {
      ...session,
      runtime,
      phase: subId === 'start' ? 'idle' : 'stopped',
    });
    return json(response, runtime, 202);
  }
  if (operation === 'abort') {
    const input = await body(request);
    const turnId = session.activeTurnId;
    if (!turnId || input.turnId !== turnId) return problem(response, 409, 'NO_ACTIVE_TURN');
    const turn = turns.get(turnId)!;
    metrics.aborts++;
    const aborting = { ...turn, status: 'aborting' } satisfies Turn;
    turns.set(turnId, aborting);
    setTimeout(() => finish(session.id, turnId), 300);
    return json(response, aborting, 202);
  }
  return problem(response, 404, 'SESSION_NOT_FOUND');
}

export function runFixture() {
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else problem(response, 500, 'INTERNAL_ERROR');
    });
  });
  server.listen(3101, '127.0.0.1');
  const child = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3100'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        AUTH_URL: consoleUrl,
        AUTH_SECRET: fixtureSecret,
        AUTH_GITHUB_ID: 'fixture',
        AUTH_GITHUB_SECRET: 'fixture',
        CONSOLE_GITHUB_USER_IDS: '42',
        CONSOLE_E2E_USE_RELAY: '1',
        CONSOLE_CONTROL_PLANE_URL: fixtureUrl,
        CONSOLE_CONTROL_PLANE_API_KEY: fixtureBearer,
      },
    },
  );
  process.once('SIGTERM', () => {
    child.kill();
    server.closeAllConnections();
    server.close();
  });
  child.once('exit', (code) => {
    server.closeAllConnections();
    server.close();
    process.exitCode = code ?? 0;
  });
}

export function runMockConsole() {
  const child = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3102'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        AUTH_URL: undefined,
        AUTH_SECRET: undefined,
        AUTH_GITHUB_ID: undefined,
        AUTH_GITHUB_SECRET: undefined,
        CONSOLE_GITHUB_USER_IDS: undefined,
        CONSOLE_E2E_USE_RELAY: undefined,
        CONSOLE_CONTROL_PLANE_URL: undefined,
        CONSOLE_CONTROL_PLANE_API_KEY: undefined,
      },
    },
  );
  process.once('SIGTERM', () => child.kill());
  child.once('exit', (code) => {
    process.exitCode = code ?? 0;
  });
}
