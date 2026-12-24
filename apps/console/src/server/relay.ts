import { timingSafeEqual } from 'node:crypto';
import { ProblemSchema } from '@cloud-opencode/contracts/errors';
import { findRoute } from './routes';

type RelayDependencies = {
  authorize: () => Promise<{ csrf: string; expiresAt: number } | null>;
  origin: () => string;
  upstream: () => { baseUrl: string; bearer: string };
  fetch?: typeof fetch;
};

const noStore = { 'Cache-Control': 'private, no-store, no-transform' };
const maxRequestChars = 1024 * 1024;

function failure(status: number, code: string) {
  return Response.json(
    { status, code, title: code, requestId: crypto.randomUUID() },
    { status, headers: { ...noStore, 'Content-Type': 'application/problem+json' } },
  );
}

function sameToken(expected: string, actual: string | null) {
  if (actual === null) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function upstreamUrl(baseUrl: string, path: string[]) {
  const url = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid Control Plane URL');
  }
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/${path.join('/')}`;
  return url;
}

function streamingBody(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  let closed = false;
  function close() {
    closed = true;
    signal.removeEventListener('abort', onAbort);
  }
  function onAbort() {
    close();
    void reader.cancel().catch(() => {});
  }
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        controller.close();
        return;
      }
      try {
        const result = await reader.read();
        if (result.done || closed) {
          close();
          controller.close();
        } else {
          controller.enqueue(result.value);
        }
      } catch {
        close();
        controller.error(new Error('Control Plane event stream disconnected'));
      }
    },
    async cancel() {
      close();
      await reader.cancel().catch(() => {});
    },
  });
}

export function controlPlaneRelay(deps: RelayDependencies) {
  return async function relay(request: Request, path: string[]) {
    const requestId = crypto.randomUUID();
    try {
      const session = await deps.authorize();
      if (!session || session.expiresAt <= Date.now())
        return failure(401, 'CONSOLE_SIGN_IN_REQUIRED');
      const route = findRoute(request.method, path);
      if (!route) return failure(404, 'CONSOLE_ROUTE_NOT_FOUND');
      if (
        request.method !== 'GET' &&
        (request.headers.get('origin') !== deps.origin() ||
          !sameToken(session.csrf, request.headers.get('x-console-csrf')))
      ) {
        return failure(403, 'CONSOLE_CSRF_REJECTED');
      }

      const { baseUrl, bearer } = deps.upstream();
      if (!bearer) throw new Error('Missing Control Plane credentials');
      const target = upstreamUrl(baseUrl, path);
      const input = new URL(request.url);
      for (const name of route.query ?? []) {
        const values = input.searchParams.getAll(name);
        if (values.length > 1) return failure(400, 'INVALID_REQUEST');
        if (values[0] !== undefined) target.searchParams.set(name, values[0]);
      }
      const headers = new Headers({
        Authorization: `Bearer ${bearer}`,
        Accept: route.stream ? 'text/event-stream' : 'application/json',
      });
      const cursor = request.headers.get('last-event-id');
      if (route.stream && cursor !== null) {
        if (target.searchParams.has('after')) return failure(400, 'INVALID_CURSOR');
        headers.set('Last-Event-ID', cursor);
      }
      if (request.method === 'POST') {
        const key = request.headers.get('idempotency-key');
        if (!key || !/^[!-~]{8,128}$/.test(key)) return failure(400, 'INVALID_REQUEST');
        headers.set('Idempotency-Key', key);
      }

      let body: string | undefined;
      if (route.body) {
        if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
          return failure(415, 'INVALID_REQUEST');
        }
        let value: unknown;
        try {
          const text = await request.text();
          if (text.length > maxRequestChars) return failure(413, 'INVALID_REQUEST');
          value = JSON.parse(text);
        } catch {
          return failure(400, 'INVALID_REQUEST');
        }
        const parsed = route.body.safeParse(value);
        if (!parsed.success) return failure(400, 'INVALID_REQUEST');
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(parsed.data);
      }

      const remaining = session.expiresAt - Date.now();
      if (remaining <= 0) return failure(401, 'CONSOLE_SIGN_IN_REQUIRED');
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(Math.min(remaining, route.stream ? 55_000 : 50_000)),
      ]);
      const response = await (deps.fetch ?? fetch)(target, {
        method: request.method,
        headers,
        body,
        cache: 'no-store',
        redirect: 'manual',
        signal,
      });

      if (response.status === 401) {
        await response.body?.cancel();
        return failure(502, 'CONTROL_PLANE_UNAUTHORIZED');
      }
      if (response.status >= 400) {
        const parsed = ProblemSchema.safeParse(await response.json().catch(() => null));
        const status = response.status;
        if (!parsed.success || parsed.data.status !== status) {
          return failure(
            status === 429 ? 429 : 502,
            status === 429 ? 'RATE_LIMITED' : 'CONTROL_PLANE_UNAVAILABLE',
          );
        }
        const outgoing = new Headers({ ...noStore, 'Content-Type': 'application/problem+json' });
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter && /^\d{1,9}$/.test(retryAfter)) outgoing.set('Retry-After', retryAfter);
        const safeId =
          /^[A-Za-z0-9_-]{1,128}$/.test(parsed.data.requestId) &&
          !parsed.data.requestId.includes(bearer)
            ? parsed.data.requestId
            : requestId;
        return Response.json(
          { status, code: parsed.data.code, title: parsed.data.code, requestId: safeId },
          { status, headers: outgoing },
        );
      }
      if (response.status !== route.status) {
        await response.body?.cancel();
        return failure(502, 'CONTROL_PLANE_UNAVAILABLE');
      }
      if (route.stream) {
        if (
          !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
          !response.body
        ) {
          await response.body?.cancel();
          return failure(502, 'CONTROL_PLANE_UNAVAILABLE');
        }
        return new Response(streamingBody(response.body, signal), {
          headers: {
            ...noStore,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'X-Accel-Buffering': 'no',
          },
        });
      }
      const schema =
        target.searchParams.get('runtime') === 'never' && route.storedResponse
          ? route.storedResponse
          : route.response;
      const parsed = schema?.safeParse(await response.json().catch(() => null));
      if (!parsed?.success) return failure(502, 'CONTROL_PLANE_UNAVAILABLE');
      const json = JSON.stringify(parsed.data);
      if (json.includes(JSON.stringify(bearer).slice(1, -1))) {
        return failure(502, 'CONTROL_PLANE_UNAVAILABLE');
      }
      return new Response(json, {
        status: response.status,
        headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch {
      console.error('[console relay]', requestId);
      return failure(502, 'CONTROL_PLANE_UNAVAILABLE');
    }
  };
}
