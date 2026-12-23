import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { createDb, type DbHandle } from '../packages/db/src/client.js';
import { generateRuntimeId } from '../packages/contracts/src/ids.js';
import { OpenCodeV2Adapter } from '../packages/opencode-adapter/src/adapter.js';
import { MockOpenCodeServer } from '../packages/opencode-adapter/src/mock-server.js';
import { loadRuntimeAgentConfigFromEnv } from '../apps/runtime-agent/src/config.js';
import { ControlPlaneHttpClient } from '../apps/runtime-agent/src/cp/client.js';
import { NodeDriveStore } from '../apps/runtime-agent/src/drive.js';
import { buildOpencodeServeEnv } from '../apps/runtime-agent/src/main.js';
import { writeDriveMeta } from '../apps/runtime-agent/src/meta.js';
import {
  OpenCodeProcessManager,
  nodeProcessSpawner,
  type OpenCodeProcessController,
  type ProcessSpawner,
} from '../apps/runtime-agent/src/opencode/process.js';
import { createDrivePaths } from '../apps/runtime-agent/src/paths.js';
import { createInternalApp } from '../apps/runtime-agent/src/routes/internal.js';
import { RuntimeAgentService } from '../apps/runtime-agent/src/services/runtime-agent.js';
import { deriveRuntimeToken } from '../apps/control-plane/src/config.js';
import { generateApiKey } from '../apps/control-plane/src/services/api-keys.js';
import { loadEnvFiles, startDevServer } from '../apps/control-plane/src/dev-server.js';

/**
 * Local Turn smoke test without Vercel:
 *   Control Plane dev server (fake Sandbox/Drive/Queue, real Postgres)
 *     -> real runtime-agent service and HTTP routes
 *     -> MockOpenCodeServer (default) or the real local `opencode serve` CLI.
 *
 * Usage:
 *   DATABASE_URL=... pnpm exec tsx scripts/dev-turn-e2e.ts
 *   DATABASE_URL=... pnpm exec tsx scripts/dev-turn-e2e.ts --opencode real --model opencode-go/glm-5
 *
 * Real mode starts the local `opencode` CLI. When OPENCODE_GO_API_KEY is set it
 * is injected into the spawned OpenCode process (local emulation of the sandbox
 * egress firewall) with HOME/XDG and the OpenCode DB kept inside the temporary
 * Drive; otherwise the operator's CLI auth is reused. Real mode performs actual
 * inference and therefore consumes OpenCode Go / provider usage and may incur
 * cost. The key is never printed.
 */

const PINNED_OPENCODE_VERSION = '2.6.7';

interface RunOptions {
  readonly opencode: 'mock' | 'real';
  readonly model: string | null;
  readonly auth: 'auto' | 'cli' | 'key';
  readonly opencodeLog: string | null;
  readonly opencodeLogLevel: string | null;
  readonly printOpencodeLogs: boolean;
  readonly printOpencodeEvents: boolean;
  readonly waitMs: number;
  readonly prompt: string;
}

function parseArgs(argv: readonly string[]): RunOptions {
  let opencode: 'mock' | 'real' = 'mock';
  let model: string | null = null;
  let auth: 'auto' | 'cli' | 'key' = 'auto';
  let opencodeLog: string | null = null;
  let opencodeLogLevel: string | null = null;
  let printOpencodeLogs = false;
  let printOpencodeEvents = false;
  let waitMs = 120_000;
  let prompt = 'Reply with the single word OK.';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = (): string => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      return next;
    };
    if (arg === '--opencode') {
      const mode = value();
      if (mode !== 'mock' && mode !== 'real') throw new Error('--opencode must be mock or real');
      opencode = mode;
    } else if (arg === '--model') {
      model = value();
      if (!/^[^/\s]+\/[^/\s]+$/.test(model)) throw new Error('--model must be provider/model');
    } else if (arg === '--opencode-auth') {
      const mode = value();
      if (mode !== 'auto' && mode !== 'cli' && mode !== 'key') {
        throw new Error('--opencode-auth must be auto, cli or key');
      }
      auth = mode;
    } else if (arg === '--opencode-log') {
      opencodeLog = value();
    } else if (arg === '--opencode-log-level') {
      opencodeLogLevel = value();
    } else if (arg === '--opencode-print-logs') {
      printOpencodeLogs = true;
    } else if (arg === '--opencode-print-events') {
      printOpencodeEvents = true;
    } else if (arg === '--wait-ms') {
      waitMs = Number(value());
      if (!Number.isInteger(waitMs) || waitMs < 1_000) {
        throw new Error('--wait-ms must be an integer >= 1000');
      }
    } else if (arg === '--prompt') {
      prompt = value();
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: dev-turn-e2e [--opencode mock|real] [--model provider/model] [--opencode-auth auto|cli|key] [--opencode-log <file>] [--opencode-log-level <level>] [--opencode-print-logs] [--opencode-print-events] [--wait-ms <ms>] [--prompt <text>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    opencode,
    model,
    auth,
    opencodeLog,
    opencodeLogLevel,
    printOpencodeLogs,
    printOpencodeEvents,
    waitMs,
    prompt,
  };
}

function formatOpencodeEvent(event: { type: string; data?: unknown }): string {
  const parts: string[] = [];
  const record =
    typeof event.data === 'object' && event.data !== null
      ? (event.data as Record<string, unknown>)
      : null;
  if (record !== null) {
    for (const key of ['sessionID', 'inboxID', 'assistantMessageID', 'reason'] as const) {
      if (typeof record[key] === 'string') parts.push(`${key}=${String(record[key])}`);
    }
    if (typeof record.delta === 'string') {
      parts.push(`delta=${JSON.stringify(record.delta.slice(0, 120))}`);
    }
    if (record.error !== undefined) {
      parts.push(`error=${JSON.stringify(record.error).slice(0, 240)}`);
    }
  }
  return `opencode event: ${event.type}${parts.length === 0 ? '' : ` ${parts.join(' ')}`}\n`;
}

function fail(message: string): never {
  throw new Error(message);
}

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null>,
  timeoutMs: number,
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

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

async function detectOpencodeVersion(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('opencode', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.once('error', () => reject(new Error('opencode CLI not found on PATH')));
    child.once('exit', (code) => {
      const version = output.trim().replace(/^opencode\s+v?/, '');
      if (code !== 0 || version.length === 0) {
        reject(new Error(`opencode --version failed (exit ${String(code)})`));
        return;
      }
      resolve(version);
    });
  });
}

interface OpencodeCliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runOpencode(args: readonly string[], env: NodeJS.ProcessEnv): Promise<OpencodeCliResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('opencode', [...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', rejectRun);
    child.once('exit', (code) => resolveRun({ code, stdout, stderr }));
  });
}

/**
 * Copies the local auth store into the temporary Drive database:
 * `auth export` -> private temp file -> `auth import --standalone` (honors
 * OPENCODE_DB) -> delete the temp file. Credential values are never printed.
 */
async function importLocalAuthCredentials(env: Record<string, string>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-auth-'));
  const file = join(dir, 'auth-export.json');
  try {
    const exported = await runOpencode(['auth', 'export'], process.env);
    if (exported.code !== 0) {
      throw new Error(
        `opencode auth export failed (exit ${String(exported.code)}): ${exported.stderr.trim().slice(0, 200)}`,
      );
    }
    // The export contains secrets: private temp file only, removed in finally.
    await writeFile(file, exported.stdout, { mode: 0o600 });
    process.stdout.write(
      'importing local OpenCode credentials into the temporary Drive DB (values are never printed)\n',
    );
    const imported = await runOpencode(['auth', 'import', file, '--standalone'], {
      ...process.env,
      ...env,
    });
    if (imported.code !== 0) {
      throw new Error(
        `opencode auth import failed (exit ${String(imported.code)}): ${imported.stderr.trim().slice(0, 200)}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  // Same env source as the dev server: .env.local/.env from cwd or workspace root.
  loadEnvFiles(process.cwd());
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    process.stderr.write('DATABASE_URL is required\n');
    return 1;
  }
  const pepper = `e2e-pepper-${randomUUID()}`;
  const runtimeTokenSecret = `e2e-runtime-secret-${randomUUID()}`;
  const ownerId = `own_e2e_${randomUUID().slice(0, 8)}`;
  const driveRoot = await mkdtemp(join(tmpdir(), 'cloud-opencode-e2e-'));
  const opencodePassword = 'e2e-opencode-password';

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
  const mock =
    options.opencode === 'mock' ? new MockOpenCodeServer({ password: opencodePassword }) : null;
  let opencodeProcess: OpenCodeProcessController | null = null;
  let agentServer: ReturnType<typeof serve> | null = null;
  let agent: RuntimeAgentService | null = null;
  let sessionId: string | null = null;
  let closeSessionViaApi: (() => Promise<void>) | null = null;

  try {
    // --- control rows -------------------------------------------------------
    await db.sql`insert into control.owners (id, name, status) values (${ownerId}, 'E2E Owner', 'active')`;
    const generatedKey = generateApiKey(pepper);
    await db.sql`
      insert into control.api_keys (id, owner_id, key_prefix, key_hash)
      values (${generatedKey.id}, ${ownerId}, ${generatedKey.keyPrefix}, ${generatedKey.keyHash})
    `;
    const auth = { authorization: `Bearer ${generatedKey.apiKey}` };

    let sessionClosed = false;
    closeSessionViaApi = async (): Promise<void> => {
      if (sessionId === null || sessionClosed) return;
      process.stdout.write(`closing session: DELETE /v1/sessions/${sessionId}\n`);
      const deletion = await fetch(`${dev.url}/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: auth,
      });
      if (deletion.status !== 202 && deletion.status !== 404) {
        throw new Error(`DELETE /v1/sessions/${sessionId} -> ${deletion.status}`);
      }
      if (deletion.status === 202) {
        const phase = await waitFor(
          'session close (phase=deleting)',
          async () => {
            const response = await fetch(`${dev.url}/v1/sessions/${sessionId!}`, { headers: auth });
            if (response.status === 404) return 'gone';
            if (response.status !== 200) return null;
            const body = (await response.json()) as { phase?: string };
            return body.phase === 'deleting' || body.phase === 'deleted' ? body.phase : null;
          },
          Math.min(options.waitMs, 30_000),
        );
        process.stdout.write(`session closed: phase=${phase}\n`);
      } else {
        process.stdout.write('session closed: already absent (404)\n');
      }
      sessionClosed = true;
    };

    // --- Session through the public API -------------------------------------
    const createResponse = await fetch(`${dev.url}/v1/sessions`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        title: 'local turn e2e',
        ...(options.model === null ? {} : { model: options.model }),
      }),
    });
    if (createResponse.status !== 201) {
      fail(`POST /v1/sessions -> ${createResponse.status}: ${await createResponse.text()}`);
    }
    const session = (await createResponse.json()) as { id: string };
    sessionId = session.id;
    process.stdout.write(`session created: ${sessionId}\n`);

    await waitFor(
      'volume provisioning',
      async () => {
        const response = await fetch(`${dev.url}/v1/sessions/${sessionId}`, { headers: auth });
        if (response.status !== 200) return null;
        const body = (await response.json()) as { phase?: string };
        return body.phase !== undefined && body.phase !== 'provisioning' ? body.phase : null;
      },
      options.waitMs,
    );

    // --- runtime-agent wired to OpenCode ------------------------------------
    const runtimeId = generateRuntimeId();
    const generation = 1;
    const runtimeToken = deriveRuntimeToken(runtimeTokenSecret, sessionId, generation);
    const driveStore = new NodeDriveStore();
    const drivePaths = createDrivePaths(driveRoot);
    await mkdir(drivePaths.workspacePath, { recursive: true });
    await mkdir(drivePaths.runtimeAgentDir, { recursive: true });

    let adapter: OpenCodeV2Adapter;
    let opencodeVersion: string;
    let realOpencodePort: number | null = null;
    const agentEnv: NodeJS.ProcessEnv = {
      ...process.env,
      RUNTIME_SESSION_ID: sessionId,
      RUNTIME_ID: runtimeId,
      RUNTIME_GENERATION: String(generation),
      RUNTIME_TOKEN: runtimeToken,
      CONTROL_PLANE_URL: dev.url,
      OPENCODE_PASSWORD: opencodePassword,
      RUNTIME_AGENT_PORT: '8080',
      RUNTIME_DRIVE_ROOT: driveRoot,
      HEARTBEAT_INTERVAL_MS: '2000',
    };

    if (mock !== null) {
      await mock.start();
      opencodeVersion = mock.version;
      adapter = new OpenCodeV2Adapter({
        password: mock.password,
        baseUrl: mock.baseUrl,
        defaultDirectory: drivePaths.workspacePath,
        expectedServerVersion: mock.version,
      });
      opencodeProcess = {
        start: () => undefined,
        stop: async () => undefined,
        isRunning: () => true,
        getPid: () => undefined,
        setUnexpectedExitListener: () => undefined,
      };
      agentEnv.OPENCODE_PORT = '4096';
      agentEnv.OPENCODE_VERSION = mock.version;
    } else {
      const detected = await detectOpencodeVersion();
      opencodeVersion = detected;
      if (detected !== PINNED_OPENCODE_VERSION) {
        process.stderr.write(
          `warning: local opencode v${detected} differs from the pinned v${PINNED_OPENCODE_VERSION}; treating this as a local compatibility check only\n`,
        );
      }
      const opencodePort = await freePort();
      adapter = new OpenCodeV2Adapter({
        password: opencodePassword,
        baseUrl: `http://127.0.0.1:${opencodePort}`,
        defaultDirectory: drivePaths.workspacePath,
        expectedServerVersion: detected,
        ...(options.model === null ? {} : { allowedModels: [options.model] }),
      });
      realOpencodePort = opencodePort;
      agentEnv.OPENCODE_PORT = String(opencodePort);
      agentEnv.OPENCODE_VERSION = detected;
      if (options.model !== null) {
        agentEnv.OPENCODE_DEFAULT_MODEL = options.model;
        agentEnv.OPENCODE_ALLOWED_MODELS = options.model;
      }
    }

    const agentConfig = loadRuntimeAgentConfigFromEnv(agentEnv);
    if (realOpencodePort !== null) {
      // In the deployed Sandbox the real key never reaches OpenCode: Vercel's
      // egress firewall injects it per matching request. Locally there is no
      // firewall, so when OpenCode keys are available we inject them into the
      // spawned OpenCode process as a local-only emulation, keeping HOME/XDG
      // inside the temporary Drive. Without a key we fall back to the
      // operator's CLI auth (which differs from the sandbox design).
      const injectableKeys: Record<string, string> = {};
      // OpenCode reads OPENCODE_API_KEY for the `opencode` provider (v2 source:
      // packages/core/src/plugin/provider/opencode.ts). OPENCODE_GO_API_KEY is
      // not read by OpenCode; OpenCode Go is an integration credential stored
      // through `opencode auth login opencode-go`, so it cannot be injected here.
      for (const name of ['OPENCODE_API_KEY']) {
        const value = process.env[name]?.trim();
        if (value !== undefined && value.length > 0) injectableKeys[name] = value;
      }
      const injectedNames = Object.keys(injectableKeys);
      if (options.auth === 'key' && injectedNames.length === 0) {
        fail('--opencode-auth key requires OPENCODE_API_KEY or OPENCODE_GO_API_KEY');
      }
      const injectKey =
        options.auth === 'key' || (options.auth === 'auto' && injectedNames.length > 0);
      const baseOpencodeEnv = buildOpencodeServeEnv(agentConfig, drivePaths, process.env);
      const opencodeEnv: Record<string, string> = { ...baseOpencodeEnv };
      await mkdir(join(driveRoot, 'home', '.local', 'share', 'opencode'), { recursive: true });
      if (injectKey) {
        process.stdout.write(
          `injecting ${injectedNames.join(', ')} into the local OpenCode process ` +
            '(local emulation of the sandbox egress firewall; values are never printed)\n',
        );
      } else {
        process.stderr.write(
          'warning: using the local OpenCode CLI auth store (differs from the sandbox ' +
            'egress-firewall design); pass --opencode-auth key to inject env keys instead\n',
        );
      }
      const realHome = process.env.HOME ?? homedir();
      const logPath = options.opencodeLog === null ? null : resolve(options.opencodeLog);
      const wantsLogs = logPath !== null || options.printOpencodeLogs;
      const logLevel = options.opencodeLogLevel ?? (wantsLogs ? 'debug' : null);
      if (wantsLogs) {
        process.stdout.write(
          `OpenCode server logs: ${logPath === null ? '' : `tee ${logPath} `}` +
            `${options.printOpencodeLogs ? 'streamed to this terminal ' : ''}` +
            `(log level ${logLevel ?? 'default'}; output may contain prompts and provider details)\n`,
        );
      }
      const spawner: ProcessSpawner = {
        spawn: (command, args, spawnOptions) => {
          const env: Record<string, string> = {
            ...(injectKey ? { ...spawnOptions.env, ...injectableKeys } : spawnOptions.env),
            ...(wantsLogs
              ? {
                  OPENCODE_PRINT_LOGS: '1',
                  ...(logLevel === null ? {} : { OPENCODE_LOG_LEVEL: logLevel }),
                }
              : {}),
          };
          if (!wantsLogs) {
            return nodeProcessSpawner.spawn(command, [...args], { ...spawnOptions, env });
          }
          const stream = logPath === null ? null : createWriteStream(logPath, { flags: 'a' });
          const child = spawn(command, [...args], {
            cwd: spawnOptions.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          const forward = (source: NodeJS.ReadableStream, terminal: NodeJS.WriteStream): void => {
            source.on('data', (chunk: Buffer | string) => {
              stream?.write(chunk);
              if (options.printOpencodeLogs) terminal.write(chunk);
            });
          };
          forward(child.stdout, process.stdout);
          forward(child.stderr, process.stderr);
          child.once('exit', () => stream?.end());
          return {
            pid: child.pid,
            onExit: (listener) => child.once('exit', (code, signal) => listener(code, signal)),
            onError: (listener) => child.once('error', listener),
            kill: (signal) => child.kill(signal),
          };
        },
      };
      const serveEnv = injectKey
        ? opencodeEnv
        : {
            ...opencodeEnv,
            HOME: realHome,
            XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? join(realHome, '.local', 'share'),
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? join(realHome, '.config'),
            XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? join(realHome, '.local', 'state'),
            XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? join(realHome, '.cache'),
          };
      opencodeProcess = new OpenCodeProcessManager({
        password: opencodePassword,
        port: realOpencodePort,
        cwd: drivePaths.workspacePath,
        opencodeEnv: serveEnv,
        spawner,
        killTimeoutMs: 5_000,
      });
      if (!injectKey) {
        // cli auth: copy the local auth store into the temporary Drive DB so
        // the serve process sees the same credentials without touching the
        // real database.
        await importLocalAuthCredentials(serveEnv);
      }
    }
    if (opencodeProcess === null) {
      fail('OpenCode process controller was not configured');
    }

    // The runtime bootstrap normally seeds meta.json into the Drive before the
    // agent starts; do the same for this local run.
    await writeDriveMeta(driveStore, drivePaths, {
      schemaVersion: 1,
      sessionId,
      opencodeSessionId: null,
      source: null,
      cloneState: 'ready',
      updatedAt: new Date().toISOString(),
    });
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
      ...(options.printOpencodeEvents
        ? {
            onOpencodeEvent: (event) => {
              process.stdout.write(formatOpencodeEvent(event));
            },
          }
        : {}),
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
        now(), now(), now() + interval '10 minutes', ${opencodeVersion}
      )
    `;
    await db.sql`
      update control.managed_sessions
      set current_runtime_id = ${runtimeId}, updated_at = now()
      where id = ${sessionId}
    `;
    await agent.start();
    process.stdout.write(
      `runtime-agent ready (agent port ${agentPort}, opencode ${opencodeVersion})\n`,
    );

    // --- scripted mock turn ------------------------------------------------
    if (mock !== null) {
      mock.beforePromptResponse = ({ sessionId: opencodeSessionId, userMessageId, server }) => {
        const directory = drivePaths.workspacePath;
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
    }

    const messageResponse = await fetch(`${dev.url}/v1/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ text: options.prompt }),
    });
    if (messageResponse.status !== 202) {
      fail(`POST /messages -> ${messageResponse.status}: ${await messageResponse.text()}`);
    }
    const turn = (await messageResponse.json()) as { id: string };
    process.stdout.write(`turn accepted: ${turn.id}\n`);

    const finalTurn = await waitFor(
      'turn terminal',
      async () => {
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
      },
      options.waitMs,
    ).catch(async (error: unknown) => {
      const turnRow = await db.sql`
        select status, dispatch_state, failure_reason, last_seq, opencode_start_cursor,
               opencode_end_cursor, runtime_id
        from control.turns where id = ${turn.id}
      `;
      const operations = await db.sql`
        select id, type, state, attempts, last_error
        from control.operations where session_id = ${sessionId} order by created_at
      `;
      const opencodePaths =
        mock === null
          ? '(real opencode; see its log under the temporary Drive HOME)'
          : JSON.stringify(
              mock.requests.map((request) => `${request.method} ${request.path}`).slice(-20),
            );
      const turnState = await readFile(drivePaths.turnStatePath(turn.id), 'utf8').catch(
        () => '<missing>',
      );
      const turnEvents = await db.sql`
        select seq, type, payload from control.turn_events
        where turn_id = ${turn.id} order by seq
      `;
      process.stderr.write(
        `diagnostics:\n  turn=${JSON.stringify(turnRow[0] ?? null)}\n  operations=${JSON.stringify(operations)}\n  opencodeRequests=${opencodePaths}\n  agentStatus=${JSON.stringify(agent?.getStatus() ?? null)}\n  turnState=${turnState}\n  turnEvents=${JSON.stringify(turnEvents)}\n`,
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

    await closeSessionViaApi();

    process.stdout.write(
      options.opencode === 'mock'
        ? 'PASS local turn e2e (mock opencode)\n'
        : 'PASS local turn e2e (real opencode)\n',
    );
    return 0;
  } finally {
    try {
      if (closeSessionViaApi !== null) await closeSessionViaApi();
    } catch (error) {
      process.stderr.write(
        `session close warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    try {
      if (agent !== null) await agent.finalizeShutdown();
    } catch {
      // best-effort cleanup
    }
    if (agentServer !== null) {
      const server = agentServer;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (mock !== null) await mock.close();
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
