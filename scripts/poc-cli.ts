import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { isOpencodeExecutionTerminalType } from '../packages/contracts/src/opencode.js';
import { ModelRefSchema } from '../packages/contracts/src/common.js';
import { ProblemCodeSchema, type ProblemCode } from '../packages/contracts/src/errors.js';
import {
  CreateSessionRequestSchema,
  RuntimeSchema,
  SendMessageRequestSchema,
  SessionSchema,
  SessionResponseSchema,
  TurnSchema,
  type CreateSessionRequest,
} from '../packages/contracts/src/public-api.js';
import { createDb, type DbHandle } from '../packages/db/src/client.js';
import { loadEnvFiles } from '../apps/control-plane/src/dev-server.js';
import { sandboxNameForSession } from '../apps/control-plane/src/services/runtime-service.js';
import { SESSION_ID_PATTERN } from '../packages/contracts/src/id-schemas.js';
import { runManageApiKeyCli } from './manage-api-key.js';
import { followTurn } from './poc-turn-stream.js';

/**
 * PoC operations CLI: wraps the repetitive manual steps from
 * docs/poc-guide.md (API key bootstrap, control-schema inspection, cleanup)
 * without printing secret values.
 *
 * Commands:
 *   health
 *   preflight
 *   start [--session <ses_...>] ...
 *   send --session <ses_...> --text <message>
 *   delete --session <ses_...>
 *   key <create|rotate|revoke|list> ...
 *   db <check|sessions|turns|runtimes|operations|outbox|events|keys> ...
 *   shell --session <ses_...> [--project <project>] [--scope <team>]
 *   cleanup --session <ses_...> [--revoke-key <keyId>]
 */

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

const DEFAULT_START_WAIT_MS = 180_000;
const DEFAULT_SEND_WAIT_MS = 1_800_000;
const MAX_OPERATION_WAIT_MS = 3_600_000;

const USAGE = `Usage: poc <command> [options]

Commands:
  health                             Check GET /v1/health on CONTROL_PLANE_URL (no API key needed)
  preflight                          Check PoC environment variables, Control Plane health, DB schema
  start [--session <ses_...>]        Create or find a PoC Session and wait for provisioning
    [--title <title>] [--repository-url <url>] [--repository-ref <ref>]
    [--wait-ms <n>]                  Startup timeout in milliseconds (default ${DEFAULT_START_WAIT_MS})
                                    Delete a newly created Session if startup fails
  ensure-state --session <ses_...>  Read the Session phase and active Turn without changing state
    [--wait-ms <n>]                  Time to wait for an ongoing transition (default 15000 ms)
  send --session <ses_...> --text <message>
    [--model <provider/model>]      Model for this Turn
    [--wait-ms <n>]                  Send a message and stream the assistant response
                                    (default ${DEFAULT_SEND_WAIT_MS} ms, max ${MAX_OPERATION_WAIT_MS} ms)
  delete --session <ses_...>        Request asynchronous Session deletion through the public API
  key <subcommand> [...]             API key operations (delegates to scripts/manage-api-key.ts)
                                     create --owner <id> --name <name> [--expires-at <iso>]
                                     rotate --key-id <id> [--expires-at <iso>] [--no-revoke-old]
                                     revoke --key-id <id>
                                     list --owner <id>
  db <view> [options]               Read-only control schema views (DIRECT_DATABASE_URL or DATABASE_URL)
    check --session <ses_...>        Session / volume / runtimes / turns / operations / outbox snapshot
    sessions [--owner <id>] [--limit <n>]
    turns --session <ses_...>
    runtimes --session <ses_...>
    operations [--session <ses_...>] [--state <state>]
    outbox [--limit <n>]
    events --turn <trn_...>
    keys --owner <id>
  shell --session <ses_...>          Open a shell in the running Vercel Sandbox at /vol
        [--project <project>] [--scope <team>]
  cleanup --session <ses_...>      DELETE a PoC Session via the API and report remaining rows
          [--purge-rows]            Also delete leftover DB rows (FK order) when the API
                                    cannot see the Session (other owner / already gone)
          [--revoke-key <keyId>] [--wait-ms <n>]
  help                              Show this help

Global options:
  --json                             Machine-readable output
  --allow-remote                     Permit calls against a non-loopback Control Plane URL

Environment (values are never printed):
  CONTROL_PLANE_URL, POC_API_KEY, DIRECT_DATABASE_URL / DATABASE_URL, API_KEY_PEPPER,
  RUNTIME_TOKEN_SECRET, CURSOR_SIGNING_SECRET, OPENCODE_GO_API_KEY, GITHUB_TOKEN,
  GITHUB_ALLOWED_REPOSITORIES, SUPABASE_URL, SUPABASE_SECRET_KEY,
  SANDBOX_REGION, OPENCODE_VERSION, OPENCODE_DEFAULT_MODEL, OPENCODE_ALLOWED_MODELS,
  POC_CLI_STATE_DIR (optional; pending send attempt state)

Exit codes: 0 ok, 1 check/operation failed, 2 usage error, 130 interrupted.`;

interface ParsedArgs {
  readonly positionals: string[];
  readonly values: Record<string, string>;
  readonly flags: Set<string>;
  readonly json: boolean;
}

const VALUE_FLAGS = new Set([
  '--session',
  '--turn',
  '--owner',
  '--limit',
  '--title',
  '--text',
  '--model',
  '--repository-url',
  '--repository-ref',
  '--state',
  '--key-id',
  '--wait-ms',
  '--project',
  '--scope',
]);
const BOOLEAN_FLAGS = new Set(['--json', '--allow-remote', '--purge-rows', '--help', '-h']);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--json') {
      json = true;
      flags.add(arg);
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (!VALUE_FLAGS.has(name)) throw new CliError(`Unknown option: ${name}`);
      const value = eq !== -1 ? arg.slice(eq + 1) : argv[++index];
      if (value === undefined) throw new CliError(`Missing value for ${name}`);
      values[name] = value;
      continue;
    }
    if (arg.startsWith('-')) throw new CliError(`Unknown option: ${arg}`);
    positionals.push(arg);
  }
  return { positionals, values, flags, json };
}

function requiredValue(args: ParsedArgs, name: string): string {
  const value = args.values[name]?.trim();
  if (!value) throw new CliError(`${name} is required`);
  return value;
}

function requiredSessionId(args: ParsedArgs): string {
  const sessionId = requiredValue(args, '--session');
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new CliError('--session must be a cloud-opencode session ID (ses_...)');
  }
  return sessionId;
}

function runSandboxShell(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stderr: (text: string) => void,
): Promise<number> {
  const sessionId = requiredSessionId(args);
  const project = args.values['--project']?.trim();
  const scope = args.values['--scope']?.trim();
  const command = [
    'connect',
    '--no-extend-timeout',
    '--workdir',
    '/vol',
    ...(project ? ['--project', project] : []),
    ...(scope ? ['--scope', scope] : []),
    sandboxNameForSession(sessionId),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('sandbox', command, { env, stdio: 'inherit' });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        stderr(
          'Sandbox CLI not found. Install it with npm install -g sandbox and run sandbox login.\n',
        );
        resolve(1);
      } else {
        reject(error);
      }
    });
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}

function optionalLimit(args: ParsedArgs, fallback: number, max: number): number {
  const raw = args.values['--limit'];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new CliError(`--limit must be an integer between 1 and ${max}`);
  }
  return value;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '::1' ||
      url.hostname === '0.0.0.0'
    );
  } catch {
    return false;
  }
}

function normalizeBaseUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError(`${name} must be a valid absolute http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError(`${name} must use http or https`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new CliError(`${name} must not contain credentials`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) output[key] = value.toISOString();
    else if (typeof value === 'bigint') output[key] = value.toString();
    else output[key] = value;
  }
  return output;
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function printTable(
  stdout: (text: string) => void,
  rows: readonly Record<string, unknown>[],
  columns?: readonly string[],
): void {
  if (rows.length === 0) {
    stdout('(no rows)\n');
    return;
  }
  const keys = columns ?? Object.keys(rows[0] ?? {});
  const widths = keys.map((key) =>
    Math.min(60, Math.max(key.length, ...rows.map((row) => cell(row[key]).length))),
  );
  const line = (values: readonly string[]): string =>
    values
      .map((value, index) => {
        const width = widths[index] ?? value.length;
        return value.length > width
          ? `${value.slice(0, Math.max(0, width - 1))}…`
          : value.padEnd(width);
      })
      .join('  ')
      .trimEnd();
  stdout(`${line(keys)}\n`);
  for (const row of rows) {
    stdout(`${line(keys.map((key) => cell(row[key])))}\n`);
  }
}

function emit(
  args: ParsedArgs,
  stdout: (text: string) => void,
  payload: Record<string, unknown>,
  text: () => void,
): void {
  if (args.json) {
    stdout(`${JSON.stringify(payload)}\n`);
    return;
  }
  text();
}

function databaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.DIRECT_DATABASE_URL?.trim() || env.DATABASE_URL?.trim();
  if (!url) throw new CliError('DIRECT_DATABASE_URL or DATABASE_URL is required');
  return url;
}

function openDb(env: NodeJS.ProcessEnv): DbHandle {
  return createDb({
    url: databaseUrl(env),
    max: 2,
    applicationName: 'cloud-opencode-poc-cli',
  });
}

async function withDb<T>(env: NodeJS.ProcessEnv, fn: (db: DbHandle) => Promise<T>): Promise<T> {
  const db = openDb(env);
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function runHealth(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
): Promise<number> {
  const rawBaseUrl = env.CONTROL_PLANE_URL?.trim() ?? '';
  if (rawBaseUrl.length === 0) throw new CliError('CONTROL_PLANE_URL is required');
  const baseUrl = normalizeBaseUrl(rawBaseUrl, 'CONTROL_PLANE_URL');
  if (!isLoopbackUrl(baseUrl) && !args.flags.has('--allow-remote')) {
    throw new CliError('CONTROL_PLANE_URL is non-loopback; pass --allow-remote');
  }
  try {
    const response = await fetch(`${baseUrl}/v1/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    let healthStatus: string | null = null;
    try {
      const body = (await response.json()) as { status?: unknown };
      healthStatus = typeof body.status === 'string' ? body.status : null;
    } catch {
      healthStatus = null;
    }
    const ok = response.status === 200 && healthStatus === 'ok';
    emit(args, stdout, { ok, httpStatus: response.status, status: healthStatus }, () => {
      stdout(
        `${ok ? 'ok' : 'failed'}: HTTP ${response.status}, status=${healthStatus ?? 'unknown'}\n`,
      );
    });
    return ok ? 0 : 1;
  } catch (error) {
    emit(args, stdout, { ok: false, error: error instanceof Error ? error.name : 'Error' }, () => {
      stdout('failed: unreachable\n');
    });
    return 1;
  }
}

async function runPreflight(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
): Promise<number> {
  const baseUrl = env.CONTROL_PLANE_URL?.trim() ?? '';
  const apiKey = env.POC_API_KEY?.trim() ?? '';
  const dbUrl = env.DIRECT_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  const rows: Array<Record<string, unknown>> = [];
  const push = (
    name: string,
    required: boolean,
    present: boolean,
    status: string,
    note: string | null = null,
  ): void => {
    rows.push({ name, required, present, status, note });
  };

  push('CONTROL_PLANE_URL', true, baseUrl.length > 0, baseUrl.length > 0 ? 'ok' : 'missing');
  push(
    'POC_API_KEY',
    true,
    apiKey.length > 0,
    apiKey.length === 0
      ? 'missing'
      : /^co_[A-Za-z0-9]{8,32}_[A-Za-z0-9_-]{32,}$/.test(apiKey)
        ? 'ok'
        : 'invalid format',
  );
  push(
    'DIRECT_DATABASE_URL / DATABASE_URL',
    true,
    dbUrl.length > 0,
    dbUrl.length > 0 ? 'ok' : 'missing',
  );
  for (const name of [
    'OPENCODE_GO_API_KEY',
    'GITHUB_TOKEN',
    'GITHUB_ALLOWED_REPOSITORIES',
    'API_KEY_PEPPER',
    'RUNTIME_TOKEN_SECRET',
    'CURSOR_SIGNING_SECRET',
    'SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SANDBOX_REGION',
    'OPENCODE_VERSION',
    'OPENCODE_DEFAULT_MODEL',
    'OPENCODE_ALLOWED_MODELS',
  ]) {
    const present = (env[name]?.trim().length ?? 0) > 0;
    push(name, false, present, present ? 'ok' : 'missing');
  }

  let connectivityOk = true;
  if (baseUrl.length > 0) {
    if (!isLoopbackUrl(baseUrl) && !args.flags.has('--allow-remote')) {
      push(
        'control-plane health',
        false,
        false,
        'skipped',
        'non-loopback URL; pass --allow-remote',
      );
    } else {
      try {
        const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/health`, {
          signal: AbortSignal.timeout(5_000),
        });
        const ok = response.status === 200;
        connectivityOk = connectivityOk && ok;
        push(
          'control-plane health',
          true,
          ok,
          ok ? `ok (${response.status})` : `failed (${response.status})`,
        );
      } catch {
        connectivityOk = false;
        push('control-plane health', true, false, 'unreachable');
      }
    }
  }
  if (dbUrl.length > 0) {
    try {
      const result = await withDb(
        env,
        async (db) => db.sql`select to_regclass('control.owners') is not null as schema_ready`,
      );
      const ready = Boolean(result[0]?.schema_ready);
      connectivityOk = connectivityOk && ready;
      push(
        'control schema',
        true,
        ready,
        ready
          ? 'ok'
          : 'missing (apply migrations: supabase db push --db-url "$DIRECT_DATABASE_URL")',
      );
    } catch {
      connectivityOk = false;
      push('database connection', true, false, 'unreachable');
    }
  }

  const requiredOk = rows
    .filter((row) => row.required === true)
    .every((row) => (typeof row.status === 'string' ? row.status.startsWith('ok') : false));
  emit(args, stdout, { ok: requiredOk && connectivityOk, rows }, () => {
    printTable(stdout, rows, ['name', 'required', 'present', 'status', 'note']);
  });
  return requiredOk && connectivityOk ? 0 : 1;
}

async function runDbView(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
): Promise<number> {
  const view = args.positionals[1];
  if (view === undefined)
    throw new CliError(
      'db view is required (check|sessions|turns|runtimes|operations|outbox|events|keys)',
    );
  const limit = optionalLimit(args, 20, 200);
  const sessionId = args.values['--session']?.trim() ?? null;

  return withDb(env, async (db) => {
    const sections: Array<{ name: string; rows: Array<Record<string, unknown>> }> = [];
    const run = async (
      name: string,
      query: PromiseLike<Array<Record<string, unknown>>>,
    ): Promise<void> => {
      const rows = (await query).map(normalizeRow);
      sections.push({ name, rows });
    };

    switch (view) {
      case 'check': {
        const id = sessionId;
        if (!id) throw new CliError('--session is required for db check');
        await run(
          'session',
          db.sql`
          select id, owner_id, title, opencode_session_state, active_turn_id,
                 current_runtime_id, deleting_at, last_activity_at, updated_at
          from control.managed_sessions where id = ${id}
        `,
        );
        await run(
          'volume',
          db.sql`
          select id, provider, provider_ref, region, state, last_error, updated_at
          from control.volumes where session_id = ${id}
        `,
        );
        await run(
          'runtimes',
          db.sql`
          select id, generation, state, agent_endpoint, heartbeat_at, idle_deadline,
                 lease_owner, lease_expires_at, last_error, ended_at, updated_at
          from control.runtimes where session_id = ${id} order by generation desc
        `,
        );
        await run(
          'turns',
          db.sql`
          select id, status, dispatch_state, failure_reason, last_seq, last_agent_seq,
                 runtime_generation, reconcile_deadline, started_at, ended_at, updated_at
          from control.turns where session_id = ${id} order by created_at desc limit 10
        `,
        );
        await run(
          'operations',
          db.sql`
          select id, type, turn_id, state, attempts, max_attempts, lease_owner,
                 lease_expires_at, last_error, available_at, updated_at
          from control.operations where session_id = ${id} order by created_at desc limit 20
        `,
        );
        await run(
          'outbox',
          db.sql`
          select oe.id, oe.operation_id, oe.topic, oe.published_at, oe.publish_attempts
          from control.outbox_events oe
          join control.operations op on op.id = oe.operation_id
          where op.session_id = ${id} and oe.published_at is null
          order by oe.created_at
        `,
        );
        break;
      }
      case 'sessions': {
        const owner = args.values['--owner']?.trim();
        await run(
          'sessions',
          owner
            ? db.sql`
                select id, owner_id, title, opencode_session_state, active_turn_id,
                       current_runtime_id, deleting_at, updated_at
                from control.managed_sessions where owner_id = ${owner}
                order by created_at desc limit ${limit}
              `
            : db.sql`
                select id, owner_id, title, opencode_session_state, active_turn_id,
                       current_runtime_id, deleting_at, updated_at
                from control.managed_sessions order by created_at desc limit ${limit}
              `,
        );
        break;
      }
      case 'turns': {
        if (!sessionId) throw new CliError('--session is required for db turns');
        await run(
          'turns',
          db.sql`
          select id, status, dispatch_state, failure_reason, last_seq, last_agent_seq,
                 runtime_generation, reconcile_deadline, started_at, ended_at, updated_at
          from control.turns where session_id = ${sessionId}
          order by created_at desc limit ${limit}
        `,
        );
        break;
      }
      case 'runtimes': {
        if (!sessionId) throw new CliError('--session is required for db runtimes');
        await run(
          'runtimes',
          db.sql`
          select id, generation, state, agent_endpoint, heartbeat_at, idle_deadline,
                 lease_owner, lease_expires_at, last_error, ended_at, updated_at
          from control.runtimes where session_id = ${sessionId}
          order by generation desc limit ${limit}
        `,
        );
        break;
      }
      case 'operations': {
        const state = args.values['--state']?.trim();
        if (sessionId && state) {
          await run(
            'operations',
            db.sql`
            select id, type, turn_id, state, attempts, max_attempts, lease_owner,
                   lease_expires_at, last_error, available_at, updated_at
            from control.operations where session_id = ${sessionId} and state = ${state}
            order by created_at desc limit ${limit}
          `,
          );
        } else if (sessionId) {
          await run(
            'operations',
            db.sql`
            select id, type, turn_id, state, attempts, max_attempts, lease_owner,
                   lease_expires_at, last_error, available_at, updated_at
            from control.operations where session_id = ${sessionId}
            order by created_at desc limit ${limit}
          `,
          );
        } else if (state) {
          await run(
            'operations',
            db.sql`
            select id, type, owner_id, session_id, turn_id, state, attempts, max_attempts,
                   lease_owner, lease_expires_at, last_error, available_at, updated_at
            from control.operations where state = ${state}
            order by created_at desc limit ${limit}
          `,
          );
        } else {
          await run(
            'operations',
            db.sql`
            select id, type, owner_id, session_id, turn_id, state, attempts, max_attempts,
                   lease_owner, lease_expires_at, last_error, available_at, updated_at
            from control.operations
            where state in ('queued', 'running', 'needs_attention')
            order by created_at desc limit ${limit}
          `,
          );
        }
        break;
      }
      case 'outbox': {
        await run(
          'outbox',
          db.sql`
          select oe.id, oe.operation_id, op.type, op.owner_id, op.session_id,
                 oe.topic, oe.published_at, oe.publish_attempts, oe.created_at
          from control.outbox_events oe
          join control.operations op on op.id = oe.operation_id
          where oe.published_at is null
          order by oe.created_at limit ${limit}
        `,
        );
        break;
      }
      case 'events': {
        const turnId = args.values['--turn']?.trim();
        if (!turnId) throw new CliError('--turn is required for db events');
        await run(
          'events',
          db.sql`
          select seq, agent_seq, type, expires_at, created_at
          from control.turn_events where turn_id = ${turnId} order by seq
        `,
        );
        break;
      }
      case 'keys': {
        const owner = args.values['--owner']?.trim();
        if (!owner) throw new CliError('--owner is required for db keys');
        await run(
          'keys',
          db.sql`
          select id, key_prefix, expires_at, revoked_at, last_used_at, created_at
          from control.api_keys where owner_id = ${owner}
          order by created_at limit ${limit}
        `,
        );
        break;
      }
      default:
        throw new CliError(`Unknown db view: ${view}`);
    }

    emit(args, stdout, { view, sections }, () => {
      for (const section of sections) {
        stdout(`## ${section.name}\n`);
        printTable(stdout, section.rows);
        stdout('\n');
      }
    });
    return 0;
  });
}

function controlPlaneFetch(args: ParsedArgs, env: NodeJS.ProcessEnv) {
  const apiKey = env.POC_API_KEY?.trim();
  const rawBaseUrl = env.CONTROL_PLANE_URL?.trim();
  if (!apiKey) throw new CliError('POC_API_KEY is required');
  if (!rawBaseUrl) throw new CliError('CONTROL_PLANE_URL is required');
  const baseUrl = normalizeBaseUrl(rawBaseUrl, 'CONTROL_PLANE_URL');
  if (!isLoopbackUrl(baseUrl) && !args.flags.has('--allow-remote')) {
    throw new CliError('CONTROL_PLANE_URL is non-loopback; pass --allow-remote');
  }
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${apiKey}`);
    return fetch(`${baseUrl}${path}`, { ...init, headers, redirect: 'error' });
  };
}

function sanitizeTerminalText(fragment: string): string {
  return [...stripVTControlCharacters(fragment)]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code === 9 || code === 10 || (code >= 32 && (code < 127 || code > 159));
    })
    .join('');
}

function readOperationWaitMs(args: ParsedArgs, defaultWaitMs = DEFAULT_START_WAIT_MS): number {
  const waitMs = Number(args.values['--wait-ms'] ?? defaultWaitMs);
  if (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > MAX_OPERATION_WAIT_MS) {
    throw new CliError(`--wait-ms must be an integer between 1 and ${MAX_OPERATION_WAIT_MS}`);
  }
  return waitMs;
}

function jsonPost(payload: object, idempotencyKey: string = randomUUID()): RequestInit {
  return {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify(payload),
  };
}

async function readApiJson(response: Response, operation: string): Promise<unknown> {
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const problem = typeof payload === 'object' && payload !== null ? payload : {};
    const code = ProblemCodeSchema.safeParse('code' in problem ? problem.code : null);
    const quotaExceeded =
      response.status === 429 &&
      code.data === 'RATE_LIMITED' &&
      'detail' in problem &&
      problem.detail === 'Owner concurrent Runtime quota exceeded';
    throw new ApiRequestError(operation, response.status, code.data, quotaExceeded);
  }
  return payload;
}

class ApiRequestError extends Error {
  constructor(
    operation: string,
    readonly status: number,
    code?: ProblemCode,
    quotaExceeded = false,
  ) {
    super(
      `${operation} returned HTTP ${status}${code ? ` (${code})` : ''}${
        quotaExceeded
          ? '. Owner concurrent Runtime quota exceeded. Stop an existing Runtime for this owner and try again.'
          : ''
      }`,
    );
  }
}

async function rollbackStart(
  api: ReturnType<typeof controlPlaneFetch>,
  sessionId: string,
): Promise<'accepted' | 'already gone'> {
  const deadline = performance.now() + 75_000;
  for (let attempt = 1; ; attempt++) {
    let retryDelayMs = 500 * attempt;
    try {
      const response = await api(`/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(Math.min(10_000, Math.ceil(deadline - performance.now()))),
      });
      if (response.status === 202 || response.status === 404) {
        await response.body?.cancel().catch(() => {});
        return response.status === 202 ? 'accepted' : 'already gone';
      }
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter !== null && /^\d+$/.test(retryAfter)) {
          retryDelayMs = Math.max(retryDelayMs, Number(retryAfter) * 1000);
        }
      }
      await readApiJson(response, 'Delete Session');
      throw new ApiRequestError('Delete Session', response.status);
    } catch (error) {
      const retryable =
        error instanceof ApiRequestError
          ? error.status === 429 || error.status >= 500
          : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
      if (!retryable || attempt >= 3 || performance.now() + retryDelayMs >= deadline) throw error;
      await delay(retryDelayMs);
    }
  }
}

async function runStart(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  const api = controlPlaneFetch(args, env);
  const waitMs = readOperationWaitMs(args);

  const title = args.values['--title']?.trim();
  const repositoryUrl = args.values['--repository-url']?.trim();
  const repositoryRef = args.values['--repository-ref']?.trim();
  const rawSessionId = args.values['--session'];
  const parsedSessionId = SessionSchema.shape.id.safeParse(rawSessionId?.trim());
  if (rawSessionId !== undefined && !parsedSessionId.success) {
    throw new CliError('--session must be a cloud-opencode session ID (ses_...)');
  }
  if (
    parsedSessionId.success &&
    (title !== undefined || repositoryUrl !== undefined || repositoryRef !== undefined)
  ) {
    throw new CliError('--title and repository options are only available for new Sessions');
  }
  if (repositoryRef !== undefined && !repositoryUrl) {
    throw new CliError('--repository-ref requires --repository-url');
  }
  const createBody = CreateSessionRequestSchema.safeParse({
    title: title || 'PoC Sandbox',
    ...(repositoryUrl === undefined
      ? {}
      : {
          source: {
            type: 'git',
            url: repositoryUrl,
            ...(repositoryRef === undefined ? {} : { ref: repositoryRef }),
          },
        }),
  });
  if (!createBody.success) {
    throw new CliError('Invalid Session options; check the title and GitHub repository URL/ref');
  }

  const deadline = performance.now() + waitMs;
  const remainingMs = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const timeoutMessage = `Startup timed out after ${waitMs} ms`;
  let sessionId = parsedSessionId.success ? parsedSessionId.data : undefined;
  const created = sessionId === undefined;
  const request = async (path: string, body?: CreateSessionRequest): Promise<unknown> => {
    const remaining = remainingMs();
    if (remaining === 0) throw new Error(timeoutMessage);
    const method = body === undefined ? 'GET' : 'POST';
    const response = await api(path, {
      method,
      ...(body === undefined ? {} : jsonPost(body)),
      signal: AbortSignal.timeout(Math.min(15_000, remaining)),
    }).catch(() => {
      throw new Error(remainingMs() === 0 ? timeoutMessage : `${method} ${path} failed to connect`);
    });
    if (created && path === '/v1/sessions' && response.status === 201) {
      const location = response.headers.get('location') ?? '';
      const id = SessionSchema.shape.id.safeParse(location.slice('/v1/sessions/'.length));
      if (location.startsWith('/v1/sessions/') && id.success) sessionId = id.data;
    }
    const payload = await readApiJson(response, `${method} ${path}`);
    if (remainingMs() === 0) throw new Error(timeoutMessage);
    return payload;
  };
  const pause = () =>
    new Promise<void>((resolve) => setTimeout(resolve, Math.min(500, remainingMs())));

  try {
    let session = SessionResponseSchema.safeParse(
      sessionId === undefined
        ? await request('/v1/sessions', createBody.data)
        : await request(`/v1/sessions/${sessionId}`),
    );
    if (!session.success || (sessionId !== undefined && session.data.id !== sessionId)) {
      throw new Error('Control Plane returned an invalid Session');
    }
    sessionId = session.data.id;
    if (created) stderr(`Session created: ${sessionId}\n`);
    const sessionPath = `/v1/sessions/${sessionId}`;

    // Let the Drive provision before enqueueing Runtime startup.
    while (session.data.phase === 'provisioning') {
      await pause();
      session = SessionResponseSchema.safeParse(await request(sessionPath));
      if (!session.success || session.data.id !== sessionId) {
        throw new Error('Control Plane returned an invalid Session');
      }
    }

    if (!('runtime' in session.data)) {
      const result = {
        sessionId,
        created,
        phase: session.data.phase,
        activeTurnId: session.data.activeTurnId,
      };
      emit(args, stdout, result, () => stdout(`Session ${sessionId}: ${result.phase}\n`));
      return 0;
    }

    const runtimePath = `${sessionPath}/runtime`;
    let runtime = RuntimeSchema.safeParse(await request(`${runtimePath}/start`, {}));
    if (!runtime.success) throw new Error('Control Plane returned an invalid Runtime');
    while (runtime.data.state === 'starting') {
      await pause();
      runtime = RuntimeSchema.safeParse(await request(runtimePath));
      if (!runtime.success) throw new Error('Control Plane returned an invalid Runtime');
    }

    const state = runtime.data.state;
    if ((state !== 'ready' && state !== 'busy') || runtime.data.sandboxSessionId === null) {
      throw new Error(`Runtime did not become ready (state=${state})`);
    }
    const result = { sessionId, created, runtime: runtime.data };
    emit(args, stdout, result, () => {
      stdout(`Session ${sessionId}: Runtime ${state} (${runtime.data.sandboxSessionId})\n`);
    });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    stderr(`${sessionId ? `Session ${sessionId}: ` : ''}${message}\n`);
    if (created && sessionId !== undefined) {
      try {
        const cleanup = await rollbackStart(api, sessionId);
        stderr(`Session ${sessionId}: automatic cleanup ${cleanup}\n`);
      } catch (cleanupError) {
        const reason = cleanupError instanceof Error ? cleanupError.message : 'unknown error';
        const remote = args.flags.has('--allow-remote') ? ' --allow-remote' : '';
        stderr(`Session ${sessionId}: automatic cleanup failed (${reason})\n`);
        stderr(`Retry with: pnpm poc delete${remote} --session ${sessionId}\n`);
      }
    }
    return 1;
  }
}

const SEND_ATTEMPT_TTL_MS = 48 * 60 * 60 * 1000;

interface SendAttemptRecord {
  readonly key: string;
  readonly requestHash: string;
  readonly createdAt: number;
}

function sendAttemptFilePath(env: NodeJS.ProcessEnv, sessionId: string): string {
  const override = env.POC_CLI_STATE_DIR?.trim();
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state');
  const base =
    override !== undefined && override.length > 0
      ? override
      : join(stateHome, 'cloud-opencode', 'poc-cli');
  return join(base, 'send-attempts', `${sessionId}.json`);
}

function sendRequestHash(body: object): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

async function loadSendAttemptKey(path: string, requestHash: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<SendAttemptRecord>;
    if (
      typeof parsed.key !== 'string' ||
      parsed.key.length < 8 ||
      parsed.key.length > 128 ||
      parsed.requestHash !== requestHash ||
      typeof parsed.createdAt !== 'number' ||
      Date.now() - parsed.createdAt > SEND_ATTEMPT_TTL_MS
    ) {
      return null;
    }
    return parsed.key;
  } catch {
    return null;
  }
}

async function saveSendAttempt(path: string, record: SendAttemptRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

async function clearSendAttempt(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Best-effort cleanup; a stale record can still be reused idempotently.
  }
}

async function requestTurnAbort(
  api: ReturnType<typeof controlPlaneFetch>,
  sessionPath: string,
  turnId: string | null,
  stderr: (text: string) => void,
): Promise<boolean> {
  try {
    const response = await api(`${sessionPath}/abort`, {
      ...jsonPost(turnId === null ? {} : { turnId }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await readApiJson(response, 'Abort Turn');
    const turn = TurnSchema.safeParse(payload);
    if (turn.success) {
      stderr(`Turn ${turn.data.id}: abort requested (${turn.data.status})\n`);
    } else {
      stderr(`Turn ${turnId ?? 'active'}: abort requested\n`);
    }
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    stderr(`Abort request failed: ${reason}\n`);
    return false;
  }
}

async function runSend(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
  interrupt?: AbortSignal,
): Promise<number> {
  const sessionId = requiredSessionId(args);
  const text = args.values['--text'];
  if (!text?.trim()) throw new CliError('--text is required');
  const model = args.values['--model']?.trim();
  if (model !== undefined && !ModelRefSchema.safeParse(model).success) {
    throw new CliError('--model must be in provider/model format');
  }
  const message = SendMessageRequestSchema.safeParse({ text, model });
  if (!message.success) throw new CliError('--text must be at most 32000 characters');
  const api = controlPlaneFetch(args, env);
  const waitMs = readOperationWaitMs(args, DEFAULT_SEND_WAIT_MS);
  const timeoutSignal = AbortSignal.timeout(waitMs);
  const signal = interrupt ? AbortSignal.any([timeoutSignal, interrupt]) : timeoutSignal;
  const sessionPath = `/v1/sessions/${sessionId}`;
  const attemptPath = sendAttemptFilePath(env, sessionId);
  const requestHash = sendRequestHash(message.data);
  const savedKey = await loadSendAttemptKey(attemptPath, requestHash);
  const idempotencyKey = savedKey ?? randomUUID();
  try {
    await saveSendAttempt(attemptPath, {
      key: idempotencyKey,
      requestHash,
      createdAt: Date.now(),
    });
  } catch {
    stderr('warning: could not save send attempt state; retries may create a duplicate Turn\n');
  }
  let turnId: string | null = null;
  let wroteText = false;
  let announcedFinalizing = false;
  let reasoningKey: string | null = null;
  let reasoningOpen = false;

  const closeReasoning = () => {
    if (!reasoningOpen) return;
    stdout('\n</thinking>\n');
    reasoningOpen = false;
    reasoningKey = null;
  };
  const openReasoning = (key: string) => {
    if (reasoningOpen && reasoningKey !== key) closeReasoning();
    if (reasoningOpen) return;
    stdout('<thinking>\n');
    reasoningOpen = true;
    reasoningKey = key;
  };
  const reasoningKeyOf = (data: Record<string, unknown>): string => {
    const id = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : '';
    const ordinal =
      typeof data.ordinal === 'number' && Number.isSafeInteger(data.ordinal) ? data.ordinal : 0;
    return `${id}:${ordinal}`;
  };

  try {
    const response = await api(`${sessionPath}/messages`, {
      ...jsonPost(message.data, idempotencyKey),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const turn = TurnSchema.safeParse(await readApiJson(response, 'Send message'));
    if (!turn.success || turn.data.sessionId !== sessionId) {
      throw new Error('Control Plane returned an invalid Turn');
    }
    turnId = turn.data.id;
    await clearSendAttempt(attemptPath);
    stderr(`Turn accepted: ${turnId}\n`);
    const eventsPath = `${sessionPath}/turns/${turnId}/events`;
    const { providerFailure, ...terminal } = await followTurn(
      async (after) => {
        const events = await api(eventsPath, {
          headers: {
            accept: 'text/event-stream',
            ...(after === null ? {} : { 'Last-Event-ID': String(after) }),
          },
          signal,
        });
        if (!events.ok) await readApiJson(events, 'Read Turn events');
        return events;
      },
      signal,
      (fragment) => {
        if (args.json) return;
        const printable = sanitizeTerminalText(fragment);
        stdout(printable);
        wroteText ||= printable.length > 0;
      },
      (event) => {
        if (args.json) return;
        if (event.event !== 'opencode.event') {
          if (
            event.event === 'turn.completed' ||
            event.event === 'turn.failed' ||
            event.event === 'turn.aborted'
          ) {
            closeReasoning();
          }
          return;
        }
        const envelope = event.data;
        const data = envelope.data;
        const type = envelope.type;
        if (type === 'session.reasoning.delta') {
          const delta = data.delta;
          if (typeof delta === 'string' && delta.length > 0) {
            openReasoning(reasoningKeyOf(data));
            const printable = sanitizeTerminalText(delta);
            if (printable.length > 0) stdout(printable);
          }
          return;
        }
        if (type === 'session.reasoning.ended') {
          const key = reasoningKeyOf(data);
          if (!reasoningOpen || reasoningKey !== key) {
            const text = data.text;
            if (typeof text === 'string' && text.length > 0) {
              openReasoning(key);
              const printable = sanitizeTerminalText(text);
              if (printable.length > 0) stdout(printable);
            }
          }
          closeReasoning();
          return;
        }
        if (type === 'session.reasoning.started') return;
        closeReasoning();
        if (!announcedFinalizing && isOpencodeExecutionTerminalType(type)) {
          announcedFinalizing = true;
          stderr(`Turn ${turnId}: finalizing (stopping Sandbox)\n`);
        }
      },
    );
    closeReasoning();
    emit(args, stdout, { sessionId, turnId, ...terminal }, () => {
      if (wroteText) stdout('\n');
    });
    const reason = terminal.reason === null ? '' : ` (${terminal.reason})`;
    stderr(`Turn ${turnId}: ${terminal.status}${reason}\n`);
    if (terminal.status === 'failed' && providerFailure) {
      const { status, kind, retryAfterMs } = providerFailure;
      const details = [
        {
          free_limit: 'Provider free usage limit reached',
          no_route: 'Model unavailable (provider.no-route)',
          request_failed: 'Provider request failed',
        }[kind],
      ];
      if (status !== null) details.push(`HTTP ${status}`);
      if (retryAfterMs !== null) details.push(`retry after ${Math.ceil(retryAfterMs / 1000)}s`);
      stderr(`${details.join(', ')}\n`);
    }
    return terminal.status === 'completed' ? 0 : 1;
  } catch (error) {
    closeReasoning();
    if (wroteText) stdout('\n');
    if (turnId === null && error instanceof ApiRequestError && error.status < 500) {
      await clearSendAttempt(attemptPath);
    }
    if (interrupt?.aborted) {
      stderr(
        `Interrupted; requesting abort for ${turnId ? `Turn ${turnId}` : `Session ${sessionId}`}\n`,
      );
      const aborted = await requestTurnAbort(api, sessionPath, turnId, stderr);
      if (turnId === null && aborted) await clearSendAttempt(attemptPath);
      return 130;
    }
    const failure = timeoutSignal.aborted
      ? `Timed out after ${waitMs} ms while waiting for the Turn`
      : error instanceof Error
        ? error.message
        : 'unknown error';
    stderr(`${turnId ? `Turn ${turnId}: ` : ''}${failure}\n`);
    return 1;
  }
}

async function runEnsureState(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  const sessionId = requiredSessionId(args);
  const api = controlPlaneFetch(args, env);
  const waitMs = readOperationWaitMs(args, 15_000);
  const signal = AbortSignal.timeout(waitMs);
  const path = `/v1/sessions/${sessionId}`;
  try {
    const response = await api(path, { method: 'GET', signal });
    const parsed = SessionResponseSchema.safeParse(
      await readApiJson(response, 'Read Session state'),
    );
    if (!parsed.success || parsed.data.id !== sessionId) {
      throw new Error('Control Plane returned an invalid Session');
    }
    const result = { sessionId, phase: parsed.data.phase, activeTurnId: parsed.data.activeTurnId };
    emit(args, stdout, result, () => stdout(`Session ${sessionId}: ${result.phase}\n`));
    return result.phase === 'error' ? 1 : 0;
  } catch (error) {
    const reason = signal.aborted
      ? `Runtime state check timed out after ${waitMs} ms`
      : error instanceof Error
        ? error.message
        : 'unknown error';
    stderr(`Session ${sessionId}: ${reason}\n`);
    return 1;
  }
}

async function runDelete(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  const sessionId = requiredSessionId(args);
  const api = controlPlaneFetch(args, env);
  try {
    const response = await api(`/v1/sessions/${sessionId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(15_000),
    });
    await readApiJson(response, 'Delete Session');
    if (response.status !== 202) {
      throw new Error(`Unexpected deletion response HTTP ${response.status}`);
    }
    emit(args, stdout, { sessionId, status: 'accepted' }, () => {
      stdout(`Session ${sessionId}: deletion accepted\n`);
    });
    return 0;
  } catch (error) {
    stderr(`Session ${sessionId}: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    return 1;
  }
}

interface SessionPoll {
  readonly outcome: 'gone' | 'tombstone' | 'unexpected';
  readonly lastStatus: number | null;
  readonly lastPhase: string | null;
}

async function pollSession(
  baseUrl: string,
  apiKey: string,
  sessionId: string,
  timeoutMs: number,
): Promise<SessionPoll> {
  const startedAt = Date.now();
  let lastStatus: number | null = null;
  let lastPhase: string | null = null;
  while (Date.now() - startedAt <= timeoutMs) {
    const response = await fetch(`${baseUrl}/v1/sessions/${sessionId}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    lastStatus = response.status;
    if (response.status === 404) return { outcome: 'gone', lastStatus, lastPhase };
    if (response.status !== 200) return { outcome: 'unexpected', lastStatus, lastPhase };
    const body = (await response.json()) as { phase?: unknown };
    lastPhase = typeof body.phase === 'string' ? body.phase : null;
    if (lastPhase === 'deleting') return { outcome: 'tombstone', lastStatus, lastPhase };
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
  }
  return { outcome: 'unexpected', lastStatus, lastPhase };
}

async function runCleanup(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
): Promise<number> {
  const sessionId = requiredValue(args, '--session');
  const purgeRows = args.flags.has('--purge-rows');
  const apiKey = env.POC_API_KEY?.trim() ?? null;
  const baseUrl = env.CONTROL_PLANE_URL?.trim().replace(/\/+$/, '') ?? null;
  if (!purgeRows) {
    if (!apiKey) throw new CliError('POC_API_KEY is required (or pass --purge-rows)');
    if (!baseUrl) throw new CliError('CONTROL_PLANE_URL is required (or pass --purge-rows)');
  }
  const waitMs = Number(args.values['--wait-ms'] ?? 30_000);
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_OPERATION_WAIT_MS) {
    throw new CliError(`--wait-ms must be an integer between 0 and ${MAX_OPERATION_WAIT_MS}`);
  }

  let deleteStatus: number | null = null;
  let poll: SessionPoll = { outcome: 'unexpected', lastStatus: null, lastPhase: null };
  if (apiKey !== null && baseUrl !== null) {
    if (!isLoopbackUrl(baseUrl) && !args.flags.has('--allow-remote')) {
      throw new CliError('CONTROL_PLANE_URL is non-loopback; pass --allow-remote');
    }
    try {
      const deletion = await fetch(`${baseUrl}/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
      deleteStatus = deletion.status;
      poll =
        deletion.status === 202
          ? await pollSession(baseUrl, apiKey, sessionId, waitMs)
          : {
              outcome: deletion.status === 404 ? 'gone' : 'unexpected',
              lastStatus: deletion.status,
              lastPhase: null,
            };
    } catch (error) {
      process.stderr.write(
        `warning: DELETE request failed (${error instanceof Error ? error.name : 'Error'}); continuing with DB checks\n`,
      );
    }
  }
  const accepted = deleteStatus === 202 || deleteStatus === 404;

  let remaining: Array<Record<string, unknown>> = [];
  let remainingChecked = false;
  if (env.DIRECT_DATABASE_URL?.trim() || env.DATABASE_URL?.trim()) {
    remainingChecked = true;
    remaining = await withDb(env, async (db) => {
      const rows = await db.sql`
        select
          (select count(*)::int from control.operations where session_id = ${sessionId}) as operations,
          (select count(*)::int from control.outbox_events oe
             join control.operations op on op.id = oe.operation_id
             where op.session_id = ${sessionId}) as outbox_events,
          (select count(*)::int from control.runtimes where session_id = ${sessionId}) as runtimes,
          (select count(*)::int from control.volumes where session_id = ${sessionId}) as volumes,
          (select count(*)::int from control.turns where session_id = ${sessionId}) as turns
      `;
      return rows.map(normalizeRow);
    });
  }

  // When the API cannot see the Session (different owner key or already gone)
  // but child rows remain, --purge-rows removes them in FK order.
  let purged: Record<string, number> | null = null;
  if (remainingChecked && args.flags.has('--purge-rows')) {
    const counts = remaining[0] ?? {};
    const rowNames = ['operations', 'outbox_events', 'runtimes', 'volumes', 'turns'];
    const hasRows = rowNames.some((name) => Number(counts[name] ?? 0) > 0);
    if (hasRows) {
      purged = await withDb(env, async (db) =>
        db.sql.begin(async (tx) => {
          const outboxEvents = await tx`
            delete from control.outbox_events
            where operation_id in (
              select id from control.operations where session_id = ${sessionId}
            )
            returning id
          `;
          const operations = await tx`
            delete from control.operations where session_id = ${sessionId} returning id
          `;
          const turnEvents = await tx`
            delete from control.turn_events where session_id = ${sessionId} returning turn_id
          `;
          const reconciliations = await tx`
            delete from control.turn_reconciliations where session_id = ${sessionId}
            returning turn_id
          `;
          await tx`
            update control.managed_sessions
            set current_runtime_id = null, active_turn_id = null
            where id = ${sessionId}
          `;
          const turns = await tx`
            delete from control.turns where session_id = ${sessionId} returning id
          `;
          const runtimes = await tx`
            delete from control.runtimes where session_id = ${sessionId} returning id
          `;
          const volumes = await tx`
            delete from control.volumes where session_id = ${sessionId} returning id
          `;
          const managedSessions = await tx`
            delete from control.managed_sessions where id = ${sessionId} returning id
          `;
          return {
            outboxEvents: outboxEvents.length,
            operations: operations.length,
            turnEvents: turnEvents.length,
            reconciliations: reconciliations.length,
            turns: turns.length,
            runtimes: runtimes.length,
            volumes: volumes.length,
            managedSessions: managedSessions.length,
          };
        }),
      );
    }
  }

  let revoked: Record<string, unknown> | null = null;
  const revokeKeyId = args.values['--key-id']?.trim();
  if (revokeKeyId) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runManageApiKeyCli({
      argv: ['revoke', '--key-id', revokeKeyId, '--json'],
      env,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    revoked = { keyId: revokeKeyId, exitCode: code, output: out.join('').trim() };
    if (code !== 0) {
      process.stderr.write(err.join(''));
    }
  }

  const ok =
    (accepted && (poll.outcome === 'gone' || poll.outcome === 'tombstone')) || purged !== null;
  const manualSteps = [
    'Vercel 管理画面で Sandbox / Snapshot / Drive の残存と課金を確認する',
    'GitHub の検証用 token を revoke し、テスト repo の権限を確認する',
    'OpenCode Go / Supabase / Vercel の利用量と請求を確認する',
  ];
  if (remainingChecked && purged === null) {
    const counts = remaining[0] ?? {};
    const hasRows = ['operations', 'outbox_events', 'runtimes', 'volumes', 'turns'].some(
      (name) => Number(counts[name] ?? 0) > 0,
    );
    if (hasRows) {
      manualSteps.unshift(
        '残存行があります（API キーの owner が異なる / Session が既に消えている場合）: ' +
          `pnpm poc cleanup --session ${sessionId} --purge-rows`,
      );
    }
  }
  emit(
    args,
    stdout,
    {
      ok,
      sessionId,
      deleteStatus,
      poll,
      remainingChecked,
      remaining,
      purged,
      revoked,
      manualSteps,
    },
    () => {
      stdout(`session: ${sessionId}\n`);
      stdout(`DELETE: HTTP ${deleteStatus ?? 'unreachable'}\n`);
      stdout(
        `state: ${poll.outcome} (HTTP ${poll.lastStatus ?? 'none'}${poll.lastPhase ? ` phase=${poll.lastPhase}` : ''})\n`,
      );
      if (remainingChecked) {
        stdout('\n## remaining rows\n');
        printTable(stdout, remaining);
      }
      if (purged !== null) {
        stdout(`\n## purged rows\n${JSON.stringify(purged)}\n`);
      }
      if (revoked !== null) {
        stdout(`\napi key revoked: ${String(revoked.keyId)} (exit ${String(revoked.exitCode)})\n`);
      }
      stdout('\n## manual steps\n');
      for (const step of manualSteps) stdout(`- ${step}\n`);
    },
  );
  return ok ? 0 : 1;
}

export interface PocCliOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Interrupt signal (SIGINT); send requests Turn abort when aborted. */
  readonly signal?: AbortSignal;
}

export async function runPocCli(options: PocCliOptions): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  // The shell uses the Sandbox CLI login without loading project secrets.
  if (options.env === undefined && options.argv[0] !== 'shell') {
    loadEnvFiles(process.cwd());
  }
  const env = options.env ?? process.env;
  try {
    // `key` delegates to manage-api-key, which has its own options
    // (--name, --expires-at, --no-revoke-old, ...), so delegate before the
    // PoC CLI parses its global argument set.
    if (options.argv[0] === 'key') {
      return await runManageApiKeyCli({ argv: options.argv.slice(1), env, stdout, stderr });
    }
    const args = parseArgs(options.argv);
    if (args.flags.has('--help') || args.flags.has('-h')) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    const command = args.positionals[0];
    if (command === undefined || command === 'help') {
      stdout(`${USAGE}\n`);
      return 0;
    }
    switch (command) {
      case 'health':
        return await runHealth(args, env, stdout);
      case 'preflight':
        return await runPreflight(args, env, stdout);
      case 'start':
        return await runStart(args, env, stdout, stderr);
      case 'ensure-state':
        return await runEnsureState(args, env, stdout, stderr);
      case 'send':
        return await runSend(args, env, stdout, stderr, options.signal);
      case 'delete':
        return await runDelete(args, env, stdout, stderr);
      case 'db':
        return await runDbView(args, env, stdout);
      case 'shell':
        return await runSandboxShell(args, env, stderr);
      case 'cleanup':
        return await runCleanup(args, env, stdout);
      default:
        throw new CliError(`Unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof CliError) {
      stderr(`${error.message}\n`);
      return 2;
    }
    stderr(`operation failed: ${error instanceof Error ? error.name : 'unknown'}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const interrupt = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (process.argv[2] !== 'send' || interrupted) {
      process.exit(130);
    }
    interrupted = true;
    interrupt.abort();
  };
  process.on('SIGINT', onSigint);
  const finish = (code: number) => {
    process.off('SIGINT', onSigint);
    process.exitCode = code;
  };
  runPocCli({ argv: process.argv.slice(2), signal: interrupt.signal }).then(
    (code) => finish(code),
    () => {
      process.stderr.write('operation failed\n');
      finish(1);
    },
  );
}
