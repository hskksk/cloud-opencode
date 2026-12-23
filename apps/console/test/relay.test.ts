import { describe, expect, it, vi } from 'vitest';
import { isAllowedGithubId, sessionReturnPath } from '../src/server/access';
import { controlPlaneRelay } from '../src/server/relay';

const origin = 'https://console.example';
const baseUrl = 'https://upstream.example/api';
const bearer = 'fixture-control-plane-token';
const csrf = 'fixture-csrf-token';

function relayWith(upstream: typeof fetch, loggedIn = true, expiresAt = Date.now() + 60_000) {
  return controlPlaneRelay({
    authorize: async () => (loggedIn ? { csrf, expiresAt } : null),
    origin: () => origin,
    upstream: () => ({ baseUrl, bearer }),
    fetch: upstream,
  });
}

describe('Console access', () => {
  it('requires immutable account IDs and restricts redirects to session URLs', () => {
    expect(isAllowedGithubId('42', '1, 42')).toBe(true);
    expect(isAllowedGithubId('octocat', 'octocat')).toBe(false);
    expect(isAllowedGithubId('42', '')).toBe(false);
    expect(sessionReturnPath('/sessions/ses_ABC?turn=trn_ABC')).toBe(
      '/sessions/ses_ABC?turn=trn_ABC',
    );
    for (const unsafe of ['//example.com', '/sessions/../login', '/sessions?next=//evil']) {
      expect(sessionReturnPath(unsafe)).toBe('/sessions');
    }
  });

  it('authenticates before resolving paths and rejects expired sessions', async () => {
    const upstream = vi.fn<typeof fetch>();
    const request = new Request(origin);
    expect((await relayWith(upstream, false)(request, ['health'])).status).toBe(401);
    expect((await relayWith(upstream, true, Date.now() - 1)(request, ['health'])).status).toBe(401);
    expect((await relayWith(upstream)(request, ['sessions', '..', 'health'])).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('uses a fixed upstream and forwards only operation-specific headers and queries', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
    const response = await relayWith(upstream)(
      new Request(`${origin}/api/control/sessions?phase=busy&url=https://elsewhere.example`, {
        headers: { authorization: 'Browser token', cookie: 'browser=private' },
      }),
      ['sessions'],
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const [target, options] = upstream.mock.calls[0]!;
    expect(String(target)).toBe(`${baseUrl}/v1/sessions?phase=busy`);
    expect(Object.fromEntries(new Headers(options?.headers))).toEqual({
      accept: 'application/json',
      authorization: `Bearer ${bearer}`,
    });
    expect(options?.redirect).toBe('manual');
    expect(await response.text()).not.toContain(bearer);
  });

  it('requires Origin and CSRF on writes and preserves valid idempotency keys', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { status: 409, title: 'Busy', code: 'SESSION_BUSY', requestId: 'req_42', detail: bearer },
          { status: 409 },
        ),
      );
    const relay = relayWith(upstream);
    function post(requestOrigin: string, token: string) {
      return new Request(origin, {
        method: 'POST',
        headers: {
          origin: requestOrigin,
          'x-console-csrf': token,
          'idempotency-key': 'fixture-1234',
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify({ text: 'hello' }),
      });
    }
    const path = ['sessions', 'ses_ABC', 'messages'];
    expect((await relay(post('https://cross-site.example', csrf), path)).status).toBe(403);
    expect((await relay(post(origin, 'wrong'), path)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const response = await relay(post(origin, csrf), path);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      status: 409,
      code: 'SESSION_BUSY',
      title: 'SESSION_BUSY',
      requestId: 'req_42',
    });
    const request = upstream.mock.calls[0]![1];
    expect(new Headers(request?.headers).get('idempotency-key')).toBe('fixture-1234');
    expect(new Headers(request?.headers).get('accept')).toBe('application/json');
  });

  it('relays owner preset writes with CSRF and a client-generated ID', async () => {
    const body = {
      name: 'Build',
      network: { domains: ['registry.npmjs.org'] },
      variables: { APP_ENV: 'test' },
      sandbox: { vcpus: 2 },
    };
    const id = 'e4ad2dd8-db42-4f65-a188-fa87fba78e9e';
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...body, id }));
    const relay = relayWith(upstream);
    const request = (token: string) =>
      new Request(origin, {
        method: 'PUT',
        headers: { origin, 'x-console-csrf': token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await relay(request('wrong'), ['environments', id])).status).toBe(403);
    expect((await relay(request(csrf), ['environments', '..'])).status).toBe(404);
    const response = await relay(request(csrf), ['environments', id]);
    expect(response.status).toBe(200);
    const [target, options] = upstream.mock.calls[0]!;
    expect(String(target)).toBe(`${baseUrl}/v1/environments/${id}`);
    expect(options?.method).toBe('PUT');
    expect(JSON.parse(String(options?.body))).toEqual(body);
    expect(new Headers(options?.headers).has('idempotency-key')).toBe(false);
    expect(await response.json()).toEqual({ ...body, id });
  });

  it('distinguishes an upstream authentication error and blocks credential-bearing redirects', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(bearer, { status: 401 }))
      .mockResolvedValueOnce(
        new Response(bearer, { status: 302, headers: { Location: 'https://unrelated.example' } }),
      );
    const relay = relayWith(upstream);
    const denied = await relay(new Request(origin), ['health']);
    expect(denied.status).toBe(502);
    expect((await denied.json()).code).toBe('CONTROL_PLANE_UNAUTHORIZED');
    const redirected = await relay(new Request(origin), ['health']);
    expect(redirected.headers.has('location')).toBe(false);
    expect(await redirected.text()).not.toContain(bearer);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('relays event chunks immediately and cancels the reader on client cancellation or expiry', async () => {
    const path = ['sessions', 'ses_ABC', 'turns', 'trn_ABC', 'events'];
    for (const cancelByAbort of [true, false]) {
      const cancel = vi.fn();
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 0\n'));
        },
        cancel,
      });
      const upstream = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(source, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
      const abort = new AbortController();
      const request = new Request(origin, {
        signal: abort.signal,
        headers: { 'Last-Event-ID': '0' },
      });
      const response = await relayWith(upstream)(request, path);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('id: 0\n');
      expect(new Headers(upstream.mock.calls[0]![1]?.headers).get('last-event-id')).toBe('0');
      if (cancelByAbort) abort.abort();
      else await reader.cancel();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });
});
