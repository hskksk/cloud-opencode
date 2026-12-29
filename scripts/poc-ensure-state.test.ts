import { afterEach, expect, it, vi } from 'vitest';
import { runPocCli } from './poc-cli.js';

const sessionId = 'ses_PocEnsureState';
const path = `/v1/sessions/${sessionId}`;

afterEach(() => vi.unstubAllGlobals());

it.each([
  { phase: 'stopped', exitCode: 0 },
  { phase: 'error', exitCode: 1 },
])('reports $phase without mutating the Runtime', async ({ phase, exitCode }) => {
  const body = {
    id: sessionId,
    phase,
    title: null,
    ownerId: 'own_a',
    opencodeSessionId: null,
    activeTurnId: null,
    agent: null,
    model: null,
    source: null,
    network: { domains: [] },
    metadata: {},
    volume: { id: 'vol_fixture', provider: 'vercel_drive', expiresAt: null, lastPersistedAt: null },
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    lastActivityAt: null,
  };
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal('fetch', fetchMock);
  const stdout = vi.fn<(line: string) => void>();

  expect(
    await runPocCli({
      argv: ['ensure-state', '--session', sessionId, '--json'],
      env: { CONTROL_PLANE_URL: 'http://localhost:3000', POC_API_KEY: 'test-key' },
      stdout,
    }),
  ).toBe(exitCode);
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    `http://localhost:3000${path}`,
    expect.objectContaining({ method: 'GET' }),
  );
  expect(JSON.parse(stdout.mock.calls[0]?.[0] ?? '')).toEqual({
    sessionId,
    phase,
    activeTurnId: null,
  });
});
