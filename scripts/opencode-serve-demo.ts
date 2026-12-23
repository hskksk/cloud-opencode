import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeV2Adapter } from '../packages/opencode-adapter/src/adapter.js';

/**
 * Minimal OpenCode V2 walkthrough for local observation:
 *   1. start `opencode serve` on a loopback port
 *   2. connect with the adapter (HTTP basic auth)
 *   3. create a session
 *   4. subscribe to GET /api/event (SSE)
 *   5. send one prompt and print events until execution terminates
 *
 * The OpenCode database is isolated in a temporary directory; HOME/XDG are
 * left untouched so the local CLI auth and config are used.
 *
 * Usage:
 *   pnpm exec tsx scripts/opencode-serve-demo.ts [--no-prompt] [--model provider/model] [--prompt text]
 *
 * Real execution performs inference and consumes provider usage/quota.
 */

const password = 'demo-opencode-password';
const TERMINAL_EVENTS = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
]);

interface Options {
  readonly noPrompt: boolean;
  readonly model: string | null;
  readonly prompt: string;
  readonly createWithModel: boolean;
  readonly agent: string | null;
  readonly permissions: boolean;
  readonly permissionRules: ReadonlyArray<{ action: string; resource: string; effect: string }>;
  readonly modelEnv: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  let noPrompt = false;
  let model: string | null = null;
  let prompt = 'Reply with the single word OK.';
  let createWithModel = false;
  let agent: string | null = null;
  let permissions = false;
  const permissionRules: Array<{ action: string; resource: string; effect: string }> = [];
  let modelEnv = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--no-prompt') noPrompt = true;
    else if (arg === '--model') model = argv[++index] ?? null;
    else if (arg === '--prompt') prompt = argv[++index] ?? prompt;
    else if (arg === '--create-with-model') createWithModel = true;
    else if (arg === '--agent') agent = argv[++index] ?? null;
    else if (arg === '--permissions') permissions = true;
    else if (arg === '--permission') {
      const raw = argv[++index] ?? '';
      const [action, resource, effect] = raw.split(':') as [string, string, string];
      if (!action || !resource || !effect) {
        throw new Error('--permission must be action:resource:effect');
      }
      permissionRules.push({ action, resource, effect });
    } else if (arg === '--model-env') modelEnv = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: opencode-serve-demo [--no-prompt] [--model provider/model] [--prompt text]\n' +
          '  bisect options (mimic runtime-agent):\n' +
          '  --create-with-model   pass the model to session create instead of switchModel\n' +
          '  --agent <name>        create the session with an agent\n' +
          '  --permissions         create the session with the runtime-agent permission rules\n' +
          '  --permission a:r:e    add one permission rule (action:resource:effect), repeatable\n' +
          '  --model-env           set OPENCODE_DEFAULT_MODEL / OPENCODE_ALLOWED_MODELS for serve\n',
      );
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return {
    noPrompt,
    model,
    prompt,
    createWithModel,
    agent,
    permissions,
    permissionRules,
    modelEnv,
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function shortData(event: { type: string; data?: unknown }): string {
  if (typeof event.data !== 'object' || event.data === null) return '';
  const record = event.data as Record<string, unknown>;
  if (event.type === 'session.text.delta' && typeof record.delta === 'string') {
    return ` delta=${JSON.stringify(record.delta)}`;
  }
  const parts: string[] = [];
  for (const key of ['sessionID', 'inboxID', 'assistantMessageID', 'reason'] as const) {
    if (typeof record[key] === 'string') parts.push(`${key}=${record[key] as string}`);
  }
  if (record.error !== undefined) {
    const error = typeof record.error === 'string' ? record.error : JSON.stringify(record.error);
    parts.push(`error=${error.slice(0, 240)}`);
  }
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const port = await freePort();
  const workRoot = await mkdtemp(join(tmpdir(), 'opencode-serve-demo-'));
  const workspace = join(workRoot, 'workspace');
  await mkdir(workspace, { recursive: true });

  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    env: {
      ...process.env,
      HOME: process.env.HOME ?? homedir(),
      OPENCODE_DB: join(workRoot, 'opencode.db'),
      OPENCODE_PASSWORD: password,
      ...(options.modelEnv && options.model !== null
        ? {
            OPENCODE_DEFAULT_MODEL: options.model,
            OPENCODE_ALLOWED_MODELS: options.model,
          }
        : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    // Own process group so shutdown can stop MCP server children too.
    detached: true,
  });
  let shuttingDown = false;
  child.stderr.on('data', (chunk: Buffer) => {
    if (shuttingDown) return;
    const text = chunk.toString('utf8').trim();
    if (text.length > 0) process.stderr.write(`[serve] ${text.slice(0, 200)}\n`);
  });

  const adapter = new OpenCodeV2Adapter({
    password,
    baseUrl: `http://127.0.0.1:${port}`,
    defaultDirectory: workspace,
    // The local CLI may differ from the pinned version; this demo just shows it.
    expectedServerVersion: null,
  });

  try {
    let info: { version: string } | null = null;
    for (let attempt = 0; attempt < 60 && info === null; attempt += 1) {
      try {
        info = await adapter.getServerInfo();
      } catch {
        await sleep(250);
      }
    }
    if (info === null) throw new Error('opencode serve did not become ready');
    process.stdout.write(`connected: opencode v${info.version} at http://127.0.0.1:${port}\n`);

    const sessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const modelRef =
      options.model === null
        ? null
        : (() => {
            const [providerID, id] = options.model.split('/') as [string, string];
            return { providerID, id };
          })();
    const session = await adapter.createSession({
      id: sessionId,
      title: 'opencode serve demo',
      directory: workspace,
      ...(options.agent === null ? {} : { agent: options.agent }),
      ...(options.createWithModel && modelRef !== null ? { model: modelRef } : {}),
      ...(options.permissionRules.length > 0
        ? {
            permissions: options.permissionRules.map((rule) => ({
              action: rule.action,
              resource: rule.resource,
              effect: rule.effect as 'allow' | 'deny' | 'ask',
            })),
          }
        : options.permissions
          ? {
              permissions: [
                { action: '*', resource: '*', effect: 'allow' as const },
                { action: 'question', resource: '*', effect: 'deny' as const },
              ],
            }
          : {}),
    });
    process.stdout.write(
      `session: ${session.id} (${session.location.directory})` +
        `${options.agent === null ? '' : ` agent=${options.agent}`}` +
        `${options.createWithModel && modelRef !== null ? ` model=${options.model}` : ''}` +
        `${options.permissions || options.permissionRules.length > 0 ? ' permissions=custom' : ''}\n`,
    );
    if (modelRef !== null && !options.createWithModel) {
      await adapter.switchModel({ sessionId, model: modelRef });
      process.stdout.write(`model switched: ${options.model}\n`);
    }

    const controller = new AbortController();
    let terminalEvent: string | null = null;
    const eventLoop = (async () => {
      for await (const event of adapter.subscribeEvents({ signal: controller.signal })) {
        const marker = event.type === 'server.connected' ? '(connected)' : '';
        process.stdout.write(`event ${event.type}${marker}${shortData(event)}\n`);
        if (TERMINAL_EVENTS.has(event.type)) {
          terminalEvent = event.type;
          return;
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        process.stderr.write(
          `event stream error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    });

    // Give the subscription a moment to receive server.connected.
    await sleep(500);
    if (options.noPrompt) {
      process.stdout.write('--no-prompt: connected and subscribed; not sending a prompt\n');
      controller.abort();
      await eventLoop;
      return 0;
    }

    const turnId = `trn_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const userMessageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    process.stdout.write(`prompt (turn ${turnId}): ${options.prompt}\n`);
    await adapter.prompt({
      sessionId,
      userMessageId,
      turnId,
      text: options.prompt,
    });

    const timeout = sleep(120_000).then(() => 'timeout' as const);
    const outcome = await Promise.race([
      (async () => {
        while (terminalEvent === null) await sleep(200);
        return terminalEvent as string;
      })(),
      timeout,
    ]);
    controller.abort();
    await eventLoop;
    process.stdout.write(`terminal: ${outcome}\n`);
    return terminalEvent === 'session.execution.succeeded' ? 0 : 1;
  } finally {
    shuttingDown = true;
    // Kill the whole process group: `opencode serve` waits for MCP children
    // (railway, context7, ...) on SIGTERM and they would keep the stderr pipe
    // (and this process) alive.
    const pid = child.pid;
    const killGroup = (signal: NodeJS.Signals): void => {
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already exited
        }
      }
    };
    killGroup('SIGTERM');
    await sleep(500);
    killGroup('SIGKILL');
    child.stderr?.destroy();
  }
}

const code = await main().catch((error: unknown) => {
  process.stderr.write(`FAIL ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
});
process.exitCode = code;
