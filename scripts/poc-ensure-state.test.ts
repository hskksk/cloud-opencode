import { afterEach, expect, it, vi } from 'vitest';
import { runPocCli } from './poc-cli.js';

const sessionId = 'ses_PocEnsureState';
const path = `/v1/sessions/${sessionId}/runtime/ensure-state`;

afterEach(() => vi.unstubAllGlobals());

it.each([
  { outcome: 'reconciled', reason: null, exitCode: 0 },
  { outcome: 'blocked', reason: 'sandbox_mismatch', exitCode: 1 },
])('reports an $outcome check through the public API', async ({ outcome, reason, exitCode }) => {
  const body = {
    outcome,
    reason,
    runtime: {
      state: 'stopped',
      generation: null,
      sandboxSessionId: null,
      startedAt: null,
      lastActivityAt: null,
      idleDeadline: null,
      opencodeVersion: null,
    },
    sandbox: { state: 'stopped', sessionId: 'sbx_test' },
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
    expect.objectContaining({ method: 'POST' }),
  );
  expect(JSON.parse(stdout.mock.calls[0]?.[0] ?? '')).toEqual({ sessionId, ...body });
});
