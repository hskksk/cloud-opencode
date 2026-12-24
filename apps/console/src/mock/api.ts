import {
  AbortRequestSchema,
  CreateSessionRequestSchema,
  SendMessageRequestSchema,
  SessionQuerySchema,
  TURN_TERMINAL_STATUSES,
  UpdateSessionRequestSchema,
} from '@cloud-opencode/contracts/public-api';
import type { Message, Session, SseEvent } from '@cloud-opencode/contracts/public-api';
import { matchesSessionQuery, normalizeSessionQuery } from '../features/proposed-api';
import type { StoredHistory, TurnDiff } from '../features/proposed-api';
import {
  completeTurn,
  initialDemoData,
  mockRuntime,
  mockSession,
  mockTurn,
  stoppedRuntime,
  storageKey,
} from './data';
import type { DemoData, DemoTurn } from './data';
import { presetMock } from './session-presets';
import { demoCatalog, demoFiles } from './proposed-api';

let current: DemoData | undefined;

function data() {
  if (current) return current;
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) {
      const stored = JSON.parse(saved) as DemoData;
      stored.environments ??= [];
      stored.repositories ??= [];
      return (current = stored);
    }
  } catch {
    // A tab with unavailable storage still has in-memory demo data.
  }
  return (current = initialDemoData());
}

function save() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(data()));
  } catch {
    // Keep the in-memory state for the rest of this page.
  }
}

function settleTurns() {
  const { sessions, turns } = data();
  let changed = false;
  for (const entry of turns) {
    if (TURN_TERMINAL_STATUSES.has(entry.turn.status) || entry.completeAt > Date.now()) continue;
    const finished = completeTurn(entry.turn, entry.turn.status === 'aborting');
    entry.turn = finished;
    const session = sessions.find((item) => item.activeTurnId === entry.turn.id);
    if (session) {
      session.activeTurnId = null;
      session.phase = 'idle';
      session.runtime = mockRuntime(session, 'ready');
      session.updatedAt = finished.endedAt;
      session.lastActivityAt = finished.endedAt;
    }
    changed = true;
  }
  if (changed) save();
}

function problem(status: number, code: string) {
  return Response.json({ code }, { status });
}

function page<T>(
  items: T[],
  query: URLSearchParams,
  scope: string[],
  availability?: StoredHistory['availability'],
) {
  const prefix = JSON.stringify(scope) + ':';
  const token = query.get('cursor');
  if (token !== null && !token.startsWith(prefix)) return problem(400, 'INVALID_CURSOR');
  const cursor = token === null ? 0 : Number(token.slice(prefix.length));
  const limit = Number(query.get('limit') ?? '25');
  if (!Number.isSafeInteger(cursor) || cursor < 0) return problem(400, 'INVALID_CURSOR');
  if (!Number.isSafeInteger(limit) || limit < 1) return problem(400, 'INVALID_REQUEST');
  const end = cursor + limit;
  return Response.json({
    items: items.slice(cursor, end),
    nextCursor: end < items.length ? prefix + end : null,
    ...(availability && { availability }),
  });
}

function allowedSelection({ model, agent }: { model?: string; agent?: string }) {
  return (
    (!model || demoCatalog.models.some((item) => item.id === model)) &&
    (!agent || demoCatalog.agents.some((item) => item.id === agent))
  );
}

function history(entries: DemoTurn[]) {
  return entries.flatMap(({ turn, reply }): Message[] => {
    const time = { created: Date.parse(turn.createdAt) };
    const assistantId = turn.opencodeAssistantMessageIds[0];
    const messages: Message[] = [
      {
        id: turn.opencodeUserMessageId,
        type: 'user',
        content: [{ type: 'text', text: turn.inputText }],
        time,
      },
    ];
    if (assistantId) {
      messages.push({
        id: assistantId,
        type: 'assistant',
        content: [{ type: 'text', text: reply }],
        time,
      });
    }
    return messages;
  });
}

function journal({ turn, reply }: DemoTurn): SseEvent[] {
  const events: SseEvent[] = [
    {
      seq: 0,
      event: 'turn.accepted',
      data: { turnId: turn.id, acceptedAt: turn.createdAt, eventsUrl: turn.eventsUrl },
    },
    {
      seq: 1,
      event: 'turn.started',
      data: {
        opencodeSessionId: turn.sessionId,
        opencodeUserMessageId: turn.opencodeUserMessageId,
      },
    },
  ];
  if (turn.status === 'completed') {
    events.push(
      {
        seq: 2,
        event: 'opencode.event',
        data: {
          id: `evt_${turn.id}`,
          created: Date.parse(turn.createdAt),
          type: 'session.text.ended',
          data: {
            assistantMessageID: turn.opencodeAssistantMessageIds[0],
            ordinal: 0,
            text: reply,
          },
        },
      },
      { seq: 3, event: 'turn.completed', data: { status: 'completed', reason: null, lastSeq: 3 } },
    );
  }
  if (turn.status === 'aborted') {
    events.push({
      seq: 2,
      event: 'turn.aborted',
      data: { status: 'aborted', reason: null, lastSeq: 2 },
    });
  }
  return events;
}

function eventStream(entry: DemoTurn, after: number, signal?: AbortSignal | null) {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function send() {
        settleTurns();
        for (const event of journal(entry)) {
          if (event.seq === null || event.seq <= after) continue;
          after = event.seq;
          controller.enqueue(
            encoder.encode(
              `id: ${event.seq}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`,
            ),
          );
        }
      }
      function cancel() {
        cleanup();
        controller.close();
      }
      cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      };
      if (signal?.aborted) return cancel();
      send();
      if (TURN_TERMINAL_STATUSES.has(entry.turn.status)) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(
        () => {
          send();
          cancel();
        },
        Math.max(0, entry.completeAt - Date.now()),
      );
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function requestBody(body: RequestInit['body']): unknown {
  try {
    return typeof body === 'string' ? JSON.parse(body) : undefined;
  } catch {
    return undefined;
  }
}

export function requestMock(path: string, init: RequestInit = {}) {
  init.signal?.throwIfAborted();
  settleTurns();
  const state = data();
  const method = init.method ?? 'GET';
  const url = new URL(path, 'https://console-demo.invalid/');
  const [, resource, id, operation, subId, detail] = url.pathname.split('/');
  const headers = new Headers(init.headers);
  const key = headers.get('Idempotency-Key') ?? undefined;
  const query = url.searchParams;

  if (method === 'GET' && url.pathname === '/health') return Response.json({ status: 'ok' });
  if (method === 'GET' && url.pathname === '/catalog') return Response.json(demoCatalog);
  if (!operation && resource === 'environments') {
    return presetMock('environments', state.environments, method, id, requestBody(init.body), save);
  }
  if (!operation && resource === 'repositories') {
    return presetMock('repositories', state.repositories, method, id, requestBody(init.body), save);
  }
  if (resource !== 'sessions') return problem(404, 'CONSOLE_ROUTE_NOT_FOUND');
  if (!id && method === 'GET') {
    const phase = query.get('phase') ?? '';
    const parsedQuery = SessionQuerySchema.safeParse(query.get('q') ?? '');
    if (!parsedQuery.success) return problem(400, 'INVALID_REQUEST');
    const search = normalizeSessionQuery(parsedQuery.data);
    return page(
      state.sessions.filter(
        (session) => (!phase || session.phase === phase) && matchesSessionQuery(session, search),
      ),
      query,
      ['sessions', phase, search],
    );
  }
  if (!id && method === 'POST') {
    const input = CreateSessionRequestSchema.safeParse(requestBody(init.body));
    if (!input.success) return problem(400, 'INVALID_REQUEST');
    const prior = key && state.creations.find((entry) => entry.key === key);
    if (prior) {
      const session = state.sessions.find((item) => item.id === prior.sessionId);
      return session ? Response.json(session, { status: 201 }) : problem(404, 'SESSION_NOT_FOUND');
    }
    if (!allowedSelection(input.data)) return problem(400, 'INVALID_REQUEST');
    const { environmentId, repositoryId } = input.data;
    const environment = state.environments.find((item) => item.id === environmentId);
    const repository = state.repositories.find((item) => item.id === repositoryId);
    if ((environmentId && !environment) || (repositoryId && !repository)) {
      return problem(404, 'PRESET_NOT_FOUND');
    }
    const session = mockSession({
      ...input.data,
      ...(environment && { network: environment.network }),
      ...(repository && {
        source: {
          type: 'git',
          url: repository.url,
          ...(repository.ref && { ref: repository.ref }),
        },
      }),
    });
    if (environment) session.environment = { id: environment.id, name: environment.name };
    if (repository) session.repository = { id: repository.id, name: repository.name };
    state.sessions.unshift(session);
    if (key) state.creations.push({ key, sessionId: session.id });
    save();
    return Response.json(session, { status: 201 });
  }

  const session = state.sessions.find((item) => item.id === id);
  if (!session) return problem(404, 'SESSION_NOT_FOUND');
  const turns = state.turns.filter((entry) => entry.turn.sessionId === id);
  if (!operation) {
    if (method === 'GET') return Response.json(session);
    if (method === 'PATCH') {
      const input = UpdateSessionRequestSchema.safeParse(requestBody(init.body));
      if (!input.success) return problem(400, 'INVALID_REQUEST');
      Object.assign(session, input.data, { updatedAt: new Date().toISOString() });
      save();
      return Response.json(session);
    }
    if (method === 'DELETE') {
      if (session.activeTurnId) return problem(409, 'SESSION_BUSY');
      state.sessions = state.sessions.filter((item) => item.id !== id);
      state.turns = state.turns.filter((entry) => entry.turn.sessionId !== id);
      save();
      return Response.json({ ...session, phase: 'deleting' } satisfies Session, { status: 202 });
    }
  }
  if (operation === 'turns' && method === 'GET') {
    if (!subId)
      return page(
        [...turns].reverse().map((entry) => entry.turn),
        query,
        ['turns', session.id],
      );
    const entry = turns.find((item) => item.turn.id === subId);
    if (!entry) return problem(404, 'TURN_NOT_FOUND');
    if (!detail) return Response.json(entry.turn);
    if (detail === 'diff') {
      const terminal = TURN_TERMINAL_STATUSES.has(entry.turn.status);
      return Response.json({
        status: terminal ? 'ready' : 'pending',
        files: entry.turn.id === 'trn_DEMOSAMPLE' ? demoFiles : [],
        truncated: false,
      } satisfies TurnDiff);
    }
    if (detail === 'events') {
      const cursor = headers.get('Last-Event-ID') ?? query.get('after');
      const after = cursor === null ? -1 : Number(cursor);
      if (!Number.isSafeInteger(after) || after < -1 || after > entry.turn.lastSeq)
        return problem(400, 'INVALID_CURSOR');
      return eventStream(entry, after, init.signal);
    }
  }
  if (operation === 'messages') {
    if (method === 'GET') {
      const stored = query.get('runtime') === 'never';
      if (!stored && session.opencodeSessionId && session.runtime.state === 'stopped') {
        session.runtime = mockRuntime(session, 'ready');
        session.phase = 'idle';
        save();
      }
      const terminalTurns = turns.filter((entry) => TURN_TERMINAL_STATUSES.has(entry.turn.status));
      const messages = history(
        stored ? terminalTurns.filter((entry) => !entry.archiveMissing) : turns,
      );
      const availability = terminalTurns.some((entry) => entry.archiveMissing)
        ? messages.length
          ? 'partial'
          : 'unavailable'
        : 'complete';
      const order = query.get('order') ?? 'asc';
      const ordered =
        order === 'desc'
          ? messages.sort((a, b) => b.time.created - a.time.created || b.id.localeCompare(a.id))
          : messages;
      return page(
        ordered,
        query,
        ['messages', session.id, order, stored ? 'never' : 'runtime'],
        stored ? availability : undefined,
      );
    }
    if (method === 'POST') {
      const input = SendMessageRequestSchema.safeParse(requestBody(init.body));
      if (!input.success) return problem(400, 'INVALID_REQUEST');
      const prior = key && turns.find((entry) => entry.key === key);
      if (prior) return Response.json(prior.turn, { status: 202 });
      if (!allowedSelection(input.data)) return problem(400, 'INVALID_REQUEST');
      if (session.activeTurnId) return problem(409, 'SESSION_BUSY');
      const turn = mockTurn(session, input.data.text);
      state.turns.push({
        turn,
        reply: 'デモの応答です。指示を受け付け、会話履歴に保存しました。',
        completeAt: Date.now() + 1800,
        key,
      });
      session.opencodeSessionId = session.id;
      session.activeTurnId = turn.id;
      session.phase = 'busy';
      session.runtime = mockRuntime(session, 'busy');
      session.updatedAt = turn.createdAt;
      save();
      return Response.json(turn, { status: 202 });
    }
  }
  if (operation === 'abort' && method === 'POST') {
    const input = AbortRequestSchema.safeParse(requestBody(init.body));
    if (!input.success) return problem(400, 'INVALID_REQUEST');
    const active = turns.find((entry) => entry.turn.id === session.activeTurnId);
    if (!active || (input.data.turnId && active.turn.id !== input.data.turnId))
      return problem(409, 'NO_ACTIVE_TURN');
    active.turn = { ...active.turn, status: 'aborting' };
    save();
    return Response.json(active.turn, { status: 202 });
  }
  if (operation === 'runtime') {
    if (method === 'GET' && !subId) return Response.json(session.runtime);
    if (method === 'POST' && (subId === 'start' || subId === 'stop')) {
      if (session.activeTurnId) return problem(409, 'SESSION_BUSY');
      session.runtime = subId === 'start' ? mockRuntime(session, 'ready') : stoppedRuntime;
      session.phase = subId === 'start' ? 'idle' : 'stopped';
      save();
      return Response.json(session.runtime, { status: 202 });
    }
  }
  return problem(404, 'CONSOLE_ROUTE_NOT_FOUND');
}
