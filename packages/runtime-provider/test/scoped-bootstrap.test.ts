import { expect, it } from 'vitest';
import { makeFixtures } from './helpers.js';

it('recovers lost create and bootstrap responses by observing the same scoped Sandbox', async () => {
  const f = makeFixtures();
  await f.withVolume();
  const runtime = f.runtimeRef(1);
  const ref = { ...runtime, sandboxName: `co-sbx-${runtime.runtimeId.slice(4).toLowerCase()}` };
  const input = f.ensureInput(ref);

  f.state.failNextCreateResponse = true;
  await expect(f.runtimes.createOnce(input)).rejects.toMatchObject({ code: 'PROVIDER_API_ERROR' });
  const observed = await f.runtimes.describe(ref);
  expect(observed).toMatchObject({ runtimeId: ref.runtimeId, runtimeGeneration: 1 });
  if (!observed.sandboxSessionId) throw new Error('Missing Sandbox session');
  const confirmed = {
    ...ref,
    ownership: { sandboxSessionId: observed.sandboxSessionId, driveName: f.volumeName },
  };

  const record = f.state.getSandbox(ref.sandboxName);
  if (!record) throw new Error('Missing Sandbox');
  record.agentRunning = true;
  await expect(f.runtimes.probeExisting(confirmed, input.bootstrap.runtimeToken)).resolves.toBe(
    false,
  );
  record.agentRunning = false;

  f.state.failNextBootstrapResponse = true;
  await expect(f.runtimes.bootstrapExisting({ ...input, ref: confirmed })).rejects.toMatchObject({
    code: 'PROVIDER_API_ERROR',
  });
  await expect(f.runtimes.probeExisting(confirmed, input.bootstrap.runtimeToken)).resolves.toBe(
    true,
  );
  expect(record.agentStarts).toHaveLength(1);

  await f.runtimes.stop(confirmed);
  await expect(f.runtimes.createOnce(input)).rejects.toMatchObject({
    code: 'SANDBOX_ALREADY_EXISTS',
  });
  await expect(f.runtimes.bootstrapExisting({ ...input, ref: confirmed })).rejects.toMatchObject({
    code: 'RUNTIME_NOT_RUNNING',
  });
  expect(
    f.state.calls.filter((call) => call.method === 'create' && call.provider === 'runtime'),
  ).toHaveLength(1);
  expect(record.deleteCount).toBe(0);
});
