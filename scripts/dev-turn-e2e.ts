import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createDb, type DbHandle } from '../packages/db/src/client.js';
import { generateRuntimeId } from '../packages/contracts/src/ids.js';
import { OpenCodeV2Adapter } from '../packages/opencode-adapter/src/adapter.js';
import { MockOpenCodeServer } from '../packages/opencode-adapter/src/mock-server.js';
import { loadRuntimeAgentConfigFromEnv } from '../apps/runtime-agent/src/config.js';
import { ControlPlaneHttpClient } from '../apps/runtime-agent/src/cp/client.js';
import { NodeDriveStore } from '../apps/runtime-agent/src/drive.js';
import { writeDriveMeta } from '../apps/runtime-agent/src/meta.js';
import type { OpenCodeProcessController } from '../apps/runtime-agent/src/opencode/process.js';
import { createDrivePaths } from '../apps/runtime-agent/src/paths.js';
import { createInternalApp } from '../apps/runtime-agent/src/routes/internal.js';
import { RuntimeAgentService } from '../apps/runtime-agent/src/services/runtime-agent.js';
import { deriveRuntimeToken } from '../apps/control-plane/src/config.js';
import { generateApiKey } from '../apps/control-plane/src/services/api-keys.js';
import { startDevServer } from '../apps/control-plane/src/dev-server.js';

/**
 * Local Turn smoke test without Vercel or a real OpenCode CLI:
 *   Control Plane dev server (fake Sandbox/Drive/Queue, real Postgres)
 *     -> real runtime-agent service and HTTP routes
 *     -> MockOpenCodeServer (HTTP mock of `opencode serve`).
 *
 * Usage: DATABASE_URL=... pnpm exec tsx scripts/dev-turn-e2e.ts
 */

const TIMEOUT_MS = 60_000;

function fail(message: string): never {
  throw new Error(message);
}

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null>,
  timeoutMs = TIMEOUT_MS,
  intervalMs = 250,
): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() - startedAt > timeoutMs) fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function mockEvent(input: {
  id: string;
  type: string;
  sessionId: string;
  directory: string;
  durableSeq?: number;
  data?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    id: input.id,
    created: Date.now(),
    metadata: {},
    type: input.type,
    ...(input.durableSeq === undefined
      ? {}
      : {
          durable: {
            aggregateID: input.sessionId,
            seq: input.durableSeq,
            version: 1,
          },
        }),
    location: { directory: input.directory },
    data: { sessionID: input.sessionId, ...(input.data ?? {}) },
  };
}

async function main(): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    process.stderr.write('DATABASE_URL is required\n');
    return 1;
  }
  const pepper = `e2e-pepper-${randomUUID()}`;
  const runtimeTokenSecret = `e2e-runtime-secret-${randomUUID()}`;
  const ownerId = `own_e2e_${randomUUID().slice(0, 8)}`;
  const driveRoot = await mkdtemp(join(tmpdir(), 'cloud-opencode-e2e-'));

  const dev = await startDevServer({
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      API_KEY_PEPPER: pepper,
      RUNTIME_TOKEN_SECRET: runtimeTokenSecret,
      PORT: '0',
      HOST: '127.0.0.1',
      LOG_LEVEL: process.env.E2E_LOG_LEVEL ?? 'warn',
    },
    stdout: () => undefined,
  });
  const db: DbHandle = createDb({ url: databaseUrl, max: 4, applicationName: 'dev-turn-e2e' });
  const mock = new MockOpenCodeServer({ password: 'e2e-opencode-password' });
  let agentServer: ReturnType<typeof serve> | null = null;
  let agent: RuntimeAgentService | null = null;
  let sessionId: string | null = null;

  try {
    // --- control rows -------------------------------------------------------
    await db.sql`insert into control.owners (id, name, status) values (${ownerId}, 'E2E Owner', 'active')`;
    const generatedKey = generateApiKey(pepper);
    await db.sql`
      insert into control.api_keys (id, owner_id, key_prefix, key_hash)
      values (${generatedKey.id}, ${ownerId}, ${generatedKey.keyPrefix}, ${generatedKey.keyHash})
    `;
    const auth = { authorization: `Bearer ${generatedKey.apiKey}` };

    // --- Session through the public API -------------------------------------
    const createResponse = await fetch(`${dev.url}/v1/sessions`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ title: 'local turn e2e' }),
    });
    if (createResponse.status !== 201) {
      fail(`POST /v1/sessions -> ${createResponse.status}: ${await createResponse.text()}`);
    }
    const session = (await createResponse.json()) as { id: string };
    sessionId = session.id;
    process.stdout.write(`session created: ${sessionId}\n`);

    await waitFor('volume provisioning', async () => {
      const response = await fetch(`${dev.url}/v1/sessions/${sessionId}`, { headers: auth });
      if (response.status !== 200) return null;
      const body = (await response.json()) as { phase?: string };
      return body.phase !== undefined && body.phase !== 'provisioning' ? body.phase : null;
    });

    // --- runtime-agent wired to the mock OpenCode ---------------------------
    await mock.start();
    const runtimeId = generateRuntimeId();
    const generation = 1;
    const runtimeToken = deriveRuntimeToken(runtimeTokenSecret, sessionId, generation);
    const agentConfig = loadRuntimeAgentConfigFromEnv({
      ...process.env,
      RUNTIME_SESSION_ID: sessionId,
      RUNTIME_ID: runtimeId,
      RUNTIME_GENERATION: String(generation),
      RUNTIME_TOKEN: runtimeToken,
      CONTROL_PLANE_URL: dev.url,
      OPENCODE_PASSWORD: mock.password,
      OPENCODE_PORT: '4096',
      RUNTIME_AGENT_PORT: '8080',
      RUNTIME_DRIVE_ROOT: driveRoot,
      OPENCODE_VERSION: mock.version,
      HEARTBEAT_INTERVAL_MS: '2000',
    });
    const adapter = new OpenCodeV2Adapter({
      password: mock.password,
      baseUrl: mock.baseUrl,
      defaultDirectory: join(driveRoot, 'workspace'),
      expectedServerVersion: mock.version,
    });
    // The runtime bootstrap normally seeds meta.json into the Drive before the
    // agent starts; do the same for this local run.
    const driveStore = new NodeDriveStore();
    const drivePaths = createDrivePaths(driveRoot);
    await mkdir(drivePaths.workspacePath, { recursive: true });
    await mkdir(drivePaths.runtimeAgentDir, { recursive: true });
    await writeDriveMeta(driveStore, drivePaths, {
      schemaVersion: 1,
      sessionId,
      opencodeSessionId: null,
      source: null,
      cloneState: 'ready',
      updatedAt: new Date().toISOString(),
    });
    const opencodeProcess: OpenCodeProcessController = {
      start: () => undefined,
      stop: async () => undefined,
      isRunning: () => true,
      getPid: () => undefined,
      setUnexpectedExitListener: () => undefined,
    };
    const controlPlane = new ControlPlaneHttpClient({
      baseUrl: dev.url,
      runtimeId,
      runtimeToken,
      timeoutMs: 5_000,
    });
    agent = new RuntimeAgentService(agentConfig, {
      store: driveStore,
      adapter,
      opencodeProcess,
      controlPlane,
    });
    const agentApp = createInternalApp(agent, runtimeToken);
    agentServer = serve({
      fetch: (request) => agentApp.fetch(request),
      port: 0,
      hostname: '127.0.0.1',
    });
    const boundAgentServer = agentServer;
    if (boundAgentServer.address() === null) {
      await new Promise<void>((resolve) => boundAgentServer.once('listening', () => resolve()));
    }
    const agentPort = (boundAgentServer.address() as AddressInfo).port;

    // Seed the ready runtime the dispatcher reuses instead of a Vercel Sandbox.
    await db.sql`
      insert into control.runtimes (
        id, session_id, owner_id, generation, provider, sandbox_name, sandbox_session_id,
        state, agent_endpoint, agent_started_at, heartbeat_at, idle_deadline, opencode_version
      ) values (
        ${runtimeId}, ${sessionId}, ${ownerId}, ${generation}, 'vercel_sandbox',
        'local-agent', 'local-agent-session', 'ready', ${`http://127.0.0.1:${agentPort}`},
        now(), now(), now() + interval '10 minutes', ${mock.version}
      )
    `;
    await db.sql`
      update control.managed_sessions
      set current_runtime_id = ${runtimeId}, updated_at = now()
      where id = ${sessionId}
    `;
    await agent.start();
    process.stdout.write(`runtime-agent ready (agent port ${agentPort})\n`);

    // --- scripted OpenCode turn -------------------------------------------
    mock.beforePromptResponse = ({ sessionId: opencodeSessionId, userMessageId, server }) => {
      const directory = join(driveRoot, 'workspace');
      const events = [
        mockEvent({
          id: 'evt_e2e_enqueued',
          type: 'session.inbox.enqueued',
          sessionId: opencodeSessionId,
          directory,
          durableSeq: 1,
          data: {
            inboxID: userMessageId,
            item: { type: 'user', payload: { text: 'local e2e' }, delivery: 'steer' },
          },
        }),
        mockEvent({
          id: 'evt_e2e_delivered',
          type: 'session.inbox.delivered',
          sessionId: opencodeSessionId,
          directory,
          durableSeq: 2,
          data: { inboxID: userMessageId },
        }),
        mockEvent({
          id: 'evt_e2e_started',
          type: 'session.execution.started',
          sessionId: opencodeSessionId,
          directory,
          durableSeq: 3,
        }),
        mockEvent({
          id: 'evt_e2e_step',
          type: 'session.step.started',
          sessionId: opencodeSessionId,
          directory,
          durableSeq: 4,
          data: { assistantMessageID: 'msg_e2e_assistant', agent: 'build' },
        }),
        mockEvent({
          id: 'evt_e2e_delta',
          type: 'session.text.delta',
          sessionId: opencodeSessionId,
          directory,
          data: { assistantMessageID: 'msg_e2e_assistant', ordinal: 0, delta: 'OK' },
        }),
        mockEvent({
          id: 'evt_e2e_succeeded',
          type: 'session.execution.succeeded',
          sessionId: opencodeSessionId,
          directory,
          durableSeq: 5,
        }),
      ];
      // The durable log only contains events with a durable cursor; volatile
      // deltas are delivered on the live stream but never persisted.
      const durableEvents = events.filter((event) => event.durable !== undefined);
      server.seedDurableLog(opencodeSessionId, durableEvents, { watermark: 5 });
      for (const event of events) server.publishEvent(event);
    };

    const messageResponse = await fetch(`${dev.url}/v1/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ text: 'Hello from the local e2e' }),
    });
    if (messageResponse.status !== 202) {
      fail(`POST /messages -> ${messageResponse.status}: ${await messageResponse.text()}`);
    }
    const turn = (await messageResponse.json()) as { id: string };
    process.stdout.write(`turn accepted: ${turn.id}\n`);

    const finalTurn = await waitFor('turn terminal', async () => {
      const response = await fetch(`${dev.url}/v1/sessions/${sessionId}/turns/${turn.id}`, {
        headers: auth,
      });
      if (response.status !== 200) return null;
      const body = (await response.json()) as {
        status?: string;
        failureReason?: string | null;
        lastSeq?: number;
      };
      if (body.status === 'completed' || body.status === 'failed' || body.status === 'aborted') {
        return body;
      }
      return null;
    }).catch(async (error: unknown) => {
      const turnRow = await db.sql`
        select status, dispatch_state, failure_reason, last_seq, opencode_start_cursor,
               opencode_end_cursor, runtime_id
        from control.turns where id = ${turn.id}
      `;
      const operations = await db.sql`
        select id, type, state, attempts, last_error
        from control.operations where session_id = ${sessionId} order by created_at
      `;
      const mockPaths = mock.requests.map((request) => `${request.method} ${request.path}`);
      const turnState = await readFile(drivePaths.turnStatePath(turn.id), 'utf8').catch(
        () => '<missing>',
      );
      const turnEvents = await db.sql`
        select seq, type, payload from control.turn_events
        where turn_id = ${turn.id} order by seq
      `;
      process.stderr.write(
        `diagnostics:\n  turn=${JSON.stringify(turnRow[0] ?? null)}\n  operations=${JSON.stringify(operations)}\n  mockRequests=${JSON.stringify(mockPaths.slice(-20))}\n  agentStatus=${JSON.stringify(agent?.getStatus() ?? null)}\n  turnState=${turnState}\n  turnEvents=${JSON.stringify(turnEvents)}\n`,
      );
      throw error;
    });
    if (finalTurn.status !== 'completed') {
      fail(`turn ended as ${finalTurn.status} (${finalTurn.failureReason ?? 'no reason'})`);
    }
    process.stdout.write(`turn terminal: ${finalTurn.status} lastSeq=${finalTurn.lastSeq}\n`);

    // --- public journal continuity ----------------------------------------
    const eventsResponse = await fetch(
      `${dev.url}/v1/sessions/${sessionId}/turns/${turn.id}/events`,
      { headers: { ...auth, accept: 'text/event-stream' } },
    );
    if (eventsResponse.status !== 200) {
      fail(`GET events -> ${eventsResponse.status}`);
    }
    const raw = await eventsResponse.text();
    const seqs = raw
      .split('\n')
      .filter((line) => line.startsWith('id: '))
      .map((line) => Number(line.slice(4)));
    const expected = Array.from({ length: (finalTurn.lastSeq ?? 0) + 1 }, (_, index) => index);
    if (JSON.stringify(seqs) !== JSON.stringify(expected)) {
      fail(`journal seq mismatch: got [${seqs.join(',')}] expected [${expected.join(',')}]`);
    }
    process.stdout.write(`journal events: ${seqs.length} contiguous (0..${finalTurn.lastSeq})\n`);

    process.stdout.write('PASS local turn e2e\n');
    return 0;
  } finally {
    try {
      if (agent !== null) await agent.finalizeShutdown();
    } catch {
      // best-effort cleanup
    }
    if (agentServer !== null) {
      const server = agentServer;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await mock.close();
    try {
      if (sessionId !== null) {
        await db.sql`
          update control.managed_sessions
          set current_runtime_id = null, active_turn_id = null
          where owner_id = ${ownerId}
        `;
        await db.sql`delete from control.turn_events where owner_id = ${ownerId}`;
        await db.sql`delete from control.turn_reconciliations where owner_id = ${ownerId}`;
        await db.sql`delete from control.idempotency_keys where owner_id = ${ownerId}`;
        await db.sql`
          delete from control.outbox_events
          where operation_id in (select id from control.operations where owner_id = ${ownerId})
        `;
        await db.sql`delete from control.operations where owner_id = ${ownerId}`;
        await db.sql`delete from control.turns where owner_id = ${ownerId}`;
        await db.sql`delete from control.runtimes where owner_id = ${ownerId}`;
        await db.sql`delete from control.volumes where owner_id = ${ownerId}`;
        await db.sql`delete from control.managed_sessions where owner_id = ${ownerId}`;
        await db.sql`delete from control.api_keys where owner_id = ${ownerId}`;
        await db.sql`delete from control.owners where id = ${ownerId}`;
      }
    } catch (error) {
      process.stderr.write(
        `cleanup warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    await dev.close();
    await db.close();
    await rm(driveRoot, { recursive: true, force: true });
  }
}

const code = await main().catch((error: unknown) => {
  process.stderr.write(`FAIL ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
});
process.exitCode = code;
