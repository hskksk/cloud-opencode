import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPocCli } from './poc-cli.js';

const sessionId = 'ses_PocStartTest';
const sessionPath = `/v1/sessions/${sessionId}`;
const stoppedRuntime = {
  state: 'stopped',
  generation: null,
  sandboxSessionId: null,
  startedAt: null,
  lastActivityAt: null,
  idleDeadline: null,
  opencodeVersion: null,
};
const session = {
  id: sessionId,
  ownerId: 'owner_test',
  title: 'PoC Sandbox',
  phase: 'stopped',
  opencodeSessionId: null,
  activeTurnId: null,
  agent: null,
  model: null,
  source: null,
  network: { domains: [] },
  volume: { id: 'vol_test', provider: 'vercel_drive', expiresAt: null, lastPersistedAt: null },
  runtime: stoppedRuntime,
  metadata: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  lastActivityAt: null,
};

function mockApi(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const response of responses) {
    fetchMock.mockResolvedValueOnce(response);
  }
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls: () =>
      fetchMock.mock.calls.map(([url, options]) => [options?.method ?? 'GET', String(url)]),
  };
}

function quotaResponse() {
  return Response.json(
    { code: 'RATE_LIMITED', detail: 'Owner concurrent Runtime quota exceeded' },
    { status: 429, headers: { 'retry-after': '60' } },
  );
}

async function start(...args: string[]) {
  const stdout = vi.fn();
  const stderr = vi.fn();
  const exitCode = await runPocCli({
    argv: ['start', ...args],
    env: { CONTROL_PLANE_URL: 'http://localhost:3000', POC_API_KEY: 'test-key' },
    stdout,
    stderr,
  });
  return { exitCode, stdout, stderr: stderr.mock.calls.flat().join('') };
}

afterEach(() => vi.unstubAllGlobals());

describe('poc start cleanup', () => {
  it('reports the owner quota and retries a rate-limited deletion of the new Session', async () => {
    const api = mockApi(
      Response.json(session, { status: 201 }),
      quotaResponse(),
      Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '0' } }),
      new Response(null, { status: 202 }),
    );
    const result = await start();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Owner concurrent Runtime quota exceeded');
    expect(result.stderr).toContain('automatic cleanup accepted');
    expect(api.calls()).toEqual([
      ['POST', 'http://localhost:3000/v1/sessions'],
      ['POST', `http://localhost:3000${sessionPath}/runtime/start`],
      ['DELETE', `http://localhost:3000${sessionPath}`],
      ['DELETE', `http://localhost:3000${sessionPath}`],
    ]);
  });

  it('preserves an existing Session when startup is rejected', async () => {
    const api = mockApi(Response.json(session), quotaResponse());
    expect((await start('--session', sessionId)).exitCode).toBe(1);
    expect(api.calls()).toEqual([
      ['GET', `http://localhost:3000${sessionPath}`],
      ['POST', `http://localhost:3000${sessionPath}/runtime/start`],
    ]);
  });

  it('uses a separate deadline for deletion after startup times out', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, options) => {
      if (options?.method === 'DELETE') return new Response(null, { status: 404 });
      return Response.json(
        { ...session, phase: 'provisioning' },
        { status: options?.method === 'POST' ? 201 : 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await start('--wait-ms', '150');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Startup timed out');
    expect(result.stderr).toContain('automatic cleanup already gone');
    expect(fetchMock).toHaveBeenLastCalledWith(
      `http://localhost:3000${sessionPath}`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('uses the create Location if the response body is invalid and reports cleanup failures', async () => {
    const api = mockApi(
      new Response('bad json', { status: 201, headers: { location: sessionPath } }),
      Response.json({ code: 'UNAUTHORIZED' }, { status: 401 }),
    );
    const result = await start();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Control Plane returned an invalid Session');
    expect(result.stderr).toContain(`pnpm poc delete --session ${sessionId}`);
    expect(api.calls().at(-1)).toEqual(['DELETE', `http://localhost:3000${sessionPath}`]);
  });
});
