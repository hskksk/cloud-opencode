import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createDb, type DbHandle } from '../packages/db/src/client.js';
import { maskSecretsInString } from '../apps/control-plane/src/util/logging.js';

/**
 * Read-only operational alert script. Inspects the private `control` schema
 * through DIRECT_DATABASE_URL (direct / session connection, never the
 * Transaction Pooler) and prints a JSON report:
 *
 *   { checkedAt, ok, alerts: [{ code, severity, count, samples? }] }
 *
 * Exit codes: 0 = healthy, 2 = one or more alerts, 1 = execution error.
 * Samples contain IDs, states and timestamps only (no prompts, payloads,
 * secrets or raw error messages).
 */

export type AlertSeverity = 'critical' | 'warning';

export interface OpsAlert {
  readonly code: string;
  readonly severity: AlertSeverity;
  readonly count: number;
  readonly samples?: ReadonlyArray<Record<string, unknown>>;
}

export interface OpsAlertReport {
  readonly checkedAt: string;
  readonly ok: boolean;
  readonly alerts: readonly OpsAlert[];
}

export class OpsCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpsCliError';
  }
}

const USAGE = `Usage: ops-alerts [options]

Reads the control schema and prints a JSON alert report.
Exit codes: 0 = ok, 2 = alerts present, 1 = execution error.

Options:
  --stale-outbox-ms <ms>        Stale unpublished outbox / queued operation threshold
  --lease-grace-ms <ms>         Grace after an operation lease expires before alerting
  --stalled-resource-ms <ms>    Stalled deleting session / runtime / volume threshold
  --heartbeat-timeout-ms <ms>   Runtime heartbeat staleness threshold
  --turn-timeout-ms <ms>        Active Turn age threshold
  --reconcile-grace-ms <ms>     Grace after reconcile_deadline before alerting
  --recent-window-ms <ms>       Window for recent failed(journal_sync_failed) Turns
  --samples <n>                 Max sample rows per alert (default 5, 0 = none)
  --json                        Accepted for compatibility (output is always JSON)
  --help, -h                    Show this help

Environment:
  DIRECT_DATABASE_URL           Direct / session Postgres connection string (required)
  ALERT_STALE_OUTBOX_MS, ALERT_LEASE_GRACE_MS, ALERT_STALLED_RESOURCE_MS,
  ALERT_HEARTBEAT_TIMEOUT_MS, ALERT_TURN_TIMEOUT_MS, ALERT_RECONCILE_GRACE_MS,
  ALERT_RECENT_WINDOW_MS, ALERT_MAX_SAMPLES
  REAPER_STALE_QUEUE_MS, REAPER_STALLED_RESOURCE_MS, REAPER_HEARTBEAT_TIMEOUT_MS,
  TURN_TIMEOUT_MS (fallbacks matching config.ts defaults)`;

const VALUE_FLAGS = new Set([
  '--stale-outbox-ms',
  '--lease-grace-ms',
  '--stalled-resource-ms',
  '--heartbeat-timeout-ms',
  '--turn-timeout-ms',
  '--reconcile-grace-ms',
  '--recent-window-ms',
  '--samples',
]);

interface ParsedOpsArgs {
  readonly values: Record<string, string>;
  readonly help: boolean;
}

function parseOpsArgs(argv: readonly string[]): ParsedOpsArgs {
  const values: Record<string, string> = {};
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--json') continue;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (!VALUE_FLAGS.has(name)) {
        throw new OpsCliError(`Unknown option: ${name}`);
      }
      let value: string | undefined;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else {
        value = argv[index + 1];
        index += 1;
      }
      if (value === undefined) {
        throw new OpsCliError(`Missing value for ${name}`);
      }
      values[name] = value;
      continue;
    }
    throw new OpsCliError(`Unexpected argument: ${arg}`);
  }
  return { values, help };
}

function parseNonNegativeInt(raw: string, source: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new OpsCliError(`${source} must be a non-negative integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new OpsCliError(`${source} is too large`);
  }
  return value;
}

function resolveMs(
  parsed: ParsedOpsArgs,
  env: NodeJS.ProcessEnv,
  flag: string,
  envNames: readonly string[],
  fallback: number,
): number {
  const flagValue = parsed.values[flag];
  if (flagValue !== undefined) return parseNonNegativeInt(flagValue, flag);
  for (const name of envNames) {
    const raw = env[name];
    if (raw !== undefined && raw.trim().length > 0) {
      return parseNonNegativeInt(raw, name);
    }
  }
  return fallback;
}

function safeErrorLine(error: unknown): string {
  if (error instanceof OpsCliError) return error.message;
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : null;
    if (code !== null) return `operation failed (${code})`;
    if (typeof record.message === 'string' && record.message.length > 0) {
      return `operation failed: ${maskSecretsInString(record.message).slice(0, 200)}`;
    }
  }
  return 'operation failed';
}

function camelizeKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

function camelizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      result[camelizeKey(key)] = value.toISOString();
    } else {
      result[camelizeKey(key)] = value;
    }
  }
  return result;
}

async function makeAlert(
  code: string,
  severity: AlertSeverity,
  countQuery: PromiseLike<Array<{ count: number | string }>>,
  samplesQuery: PromiseLike<Array<Record<string, unknown>>>,
): Promise<OpsAlert | null> {
  const [countRows, sampleRows] = await Promise.all([countQuery, samplesQuery]);
  const count = Number(countRows[0]?.count ?? 0);
  if (count <= 0) return null;
  const samples = sampleRows.map(camelizeRow);
  return {
    code,
    severity,
    count,
    ...(samples.length > 0 ? { samples } : {}),
  };
}

export interface OpsAlertsOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Override "now" for deterministic tests. */
  readonly now?: Date;
  readonly connect?: (url: string) => DbHandle;
}

export interface OpsAlertThresholds {
  readonly staleOutboxMs: number;
  readonly leaseGraceMs: number;
  readonly stalledResourceMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly turnTimeoutMs: number;
  readonly reconcileGraceMs: number;
  readonly recentWindowMs: number;
  readonly sampleLimit: number;
}

export interface OpsAlertThresholdOverrides {
  readonly staleOutboxMs?: number;
  readonly leaseGraceMs?: number;
  readonly stalledResourceMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly reconcileGraceMs?: number;
  readonly recentWindowMs?: number;
  readonly sampleLimit?: number;
}

export const DEFAULT_ALERT_THRESHOLDS: OpsAlertThresholds = {
  staleOutboxMs: 300_000,
  leaseGraceMs: 0,
  stalledResourceMs: 300_000,
  heartbeatTimeoutMs: 300_000,
  turnTimeoutMs: 3_600_000,
  reconcileGraceMs: 0,
  recentWindowMs: 24 * 60 * 60 * 1000,
  sampleLimit: 5,
};

function resolveThresholds(parsed: ParsedOpsArgs, env: NodeJS.ProcessEnv): OpsAlertThresholds {
  return {
    staleOutboxMs: resolveMs(
      parsed,
      env,
      '--stale-outbox-ms',
      ['ALERT_STALE_OUTBOX_MS', 'REAPER_STALE_QUEUE_MS'],
      DEFAULT_ALERT_THRESHOLDS.staleOutboxMs,
    ),
    leaseGraceMs: resolveMs(
      parsed,
      env,
      '--lease-grace-ms',
      ['ALERT_LEASE_GRACE_MS'],
      DEFAULT_ALERT_THRESHOLDS.leaseGraceMs,
    ),
    stalledResourceMs: resolveMs(
      parsed,
      env,
      '--stalled-resource-ms',
      ['ALERT_STALLED_RESOURCE_MS', 'REAPER_STALLED_RESOURCE_MS'],
      DEFAULT_ALERT_THRESHOLDS.stalledResourceMs,
    ),
    heartbeatTimeoutMs: resolveMs(
      parsed,
      env,
      '--heartbeat-timeout-ms',
      ['ALERT_HEARTBEAT_TIMEOUT_MS', 'REAPER_HEARTBEAT_TIMEOUT_MS'],
      DEFAULT_ALERT_THRESHOLDS.heartbeatTimeoutMs,
    ),
    turnTimeoutMs: resolveMs(
      parsed,
      env,
      '--turn-timeout-ms',
      ['ALERT_TURN_TIMEOUT_MS', 'TURN_TIMEOUT_MS'],
      DEFAULT_ALERT_THRESHOLDS.turnTimeoutMs,
    ),
    reconcileGraceMs: resolveMs(
      parsed,
      env,
      '--reconcile-grace-ms',
      ['ALERT_RECONCILE_GRACE_MS'],
      DEFAULT_ALERT_THRESHOLDS.reconcileGraceMs,
    ),
    recentWindowMs: resolveMs(
      parsed,
      env,
      '--recent-window-ms',
      ['ALERT_RECENT_WINDOW_MS'],
      DEFAULT_ALERT_THRESHOLDS.recentWindowMs,
    ),
    sampleLimit: resolveMs(
      parsed,
      env,
      '--samples',
      ['ALERT_MAX_SAMPLES'],
      DEFAULT_ALERT_THRESHOLDS.sampleLimit,
    ),
  };
}

export async function collectOpsAlerts(
  sql: DbHandle['sql'],
  now: Date,
  thresholds: OpsAlertThresholds,
  scoped = false,
): Promise<OpsAlertReport> {
  const cutoff = (ms: number): string => new Date(now.getTime() - ms).toISOString();
  const staleOutboxCutoff = cutoff(thresholds.staleOutboxMs);
  const leaseCutoff = cutoff(thresholds.leaseGraceMs);
  const stalledCutoff = cutoff(thresholds.stalledResourceMs);
  const heartbeatCutoff = cutoff(thresholds.heartbeatTimeoutMs);
  const turnCutoff = cutoff(thresholds.turnTimeoutMs);
  const reconcileCutoff = cutoff(thresholds.reconcileGraceMs);
  const recentCutoff = cutoff(thresholds.recentWindowMs);
  const limit = thresholds.sampleLimit;

  const checks: Array<Promise<OpsAlert | null>> = [
    makeAlert(
      'OUTBOX_STALE_UNPUBLISHED',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.outbox_events oe
        join control.operations op on op.id = oe.operation_id
        where oe.published_at is null
          and op.available_at <= ${staleOutboxCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select oe.id as outbox_id, oe.operation_id, op.type as operation_type,
               op.owner_id, op.session_id, oe.publish_attempts
        from control.outbox_events oe
        join control.operations op on op.id = oe.operation_id
        where oe.published_at is null
          and op.available_at <= ${staleOutboxCutoff}::timestamptz
        order by oe.created_at, oe.id
        limit ${limit}
      `,
    ),
    makeAlert(
      'OPERATION_LEASE_EXPIRED',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.operations
        where state = 'running'
          and (lease_expires_at is null or lease_expires_at <= ${leaseCutoff}::timestamptz)
      `,
      sql<Array<Record<string, unknown>>>`
        select id, type, owner_id, session_id, turn_id, attempts, lease_expires_at, updated_at
        from control.operations
        where state = 'running'
          and (lease_expires_at is null or lease_expires_at <= ${leaseCutoff}::timestamptz)
        order by lease_expires_at nulls first, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'OPERATION_STALE_QUEUED',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.operations
        where state = 'queued' and available_at <= ${staleOutboxCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, type, owner_id, session_id, turn_id, attempts, available_at, updated_at
        from control.operations
        where state = 'queued' and available_at <= ${staleOutboxCutoff}::timestamptz
        order by available_at, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'OPERATION_NEEDS_ATTENTION',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.operations
        where state = 'needs_attention'
      `,
      sql<Array<Record<string, unknown>>>`
        select id, type, owner_id, session_id, turn_id, runtime_generation, attempts, updated_at
        from control.operations
        where state = 'needs_attention'
        order by updated_at, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'TURN_RECONCILE_OVERDUE',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.turns
        where status in ('pending', 'running', 'aborting')
          and reconcile_deadline is not null
          and reconcile_deadline <= ${reconcileCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, status, dispatch_state, runtime_generation,
               reconcile_deadline, updated_at
        from control.turns
        where status in ('pending', 'running', 'aborting')
          and reconcile_deadline is not null
          and reconcile_deadline <= ${reconcileCutoff}::timestamptz
        order by reconcile_deadline, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'TURN_STALE_ACTIVE',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.turns
        where status in ('pending', 'running', 'aborting')
          and coalesce(started_at, created_at) <= ${turnCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, status, dispatch_state, runtime_generation,
               created_at, started_at, updated_at
        from control.turns
        where status in ('pending', 'running', 'aborting')
          and coalesce(started_at, created_at) <= ${turnCutoff}::timestamptz
        order by coalesce(started_at, created_at), id
        limit ${limit}
      `,
    ),
    makeAlert(
      'DELETING_SESSION_STALLED',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.managed_sessions s
        left join control.volumes v
          on v.session_id = s.id and v.owner_id = s.owner_id
        where s.deleting_at is not null
          and s.deleting_at <= ${stalledCutoff}::timestamptz
          and coalesce(v.state, 'missing') <> 'deleted'
      `,
      sql<Array<Record<string, unknown>>>`
        select s.id, s.owner_id, s.deleting_at, s.current_runtime_id,
               coalesce(v.state, 'missing') as volume_state
        from control.managed_sessions s
        left join control.volumes v
          on v.session_id = s.id and v.owner_id = s.owner_id
        where s.deleting_at is not null
          and s.deleting_at <= ${stalledCutoff}::timestamptz
          and coalesce(v.state, 'missing') <> 'deleted'
        order by s.deleting_at, s.id
        limit ${limit}
      `,
    ),
    makeAlert(
      'SESSION_RECOVERY_REQUIRED',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.managed_sessions
        where opencode_session_state = 'recovery_required'
      `,
      sql<Array<Record<string, unknown>>>`
        select id, owner_id, current_runtime_id, deleting_at, updated_at
        from control.managed_sessions
        where opencode_session_state = 'recovery_required'
        order by updated_at, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'JOURNAL_SYNC_FAILED_RECENT',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.turns
        where status = 'failed'
          and failure_reason = 'journal_sync_failed'
          and ended_at is not null
          and ended_at >= ${recentCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, runtime_generation, ended_at
        from control.turns
        where status = 'failed'
          and failure_reason = 'journal_sync_failed'
          and ended_at is not null
          and ended_at >= ${recentCutoff}::timestamptz
        order by ended_at desc, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'RUNTIME_ERROR',
      'critical',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.runtimes
        where state = 'error'
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, generation, state, updated_at
        from control.runtimes
        where state = 'error'
        order by updated_at, id
        limit ${limit}
      `,
    ),
    makeAlert(
      'RUNTIME_HEARTBEAT_STALE',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.runtimes
        where state in ('starting', 'ready', 'busy', 'stopping')
          and coalesce(heartbeat_at, updated_at, created_at) <= ${heartbeatCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, generation, state, heartbeat_at, updated_at
        from control.runtimes
        where state in ('starting', 'ready', 'busy', 'stopping')
          and coalesce(heartbeat_at, updated_at, created_at) <= ${heartbeatCutoff}::timestamptz
        order by coalesce(heartbeat_at, updated_at, created_at), id
        limit ${limit}
      `,
    ),
    makeAlert(
      'RUNTIME_STOPPING_STALLED',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.runtimes
        where state = 'stopping'
          and coalesce(updated_at, created_at) <= ${stalledCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, generation, state, updated_at
        from control.runtimes
        where state = 'stopping'
          and coalesce(updated_at, created_at) <= ${stalledCutoff}::timestamptz
        order by coalesce(updated_at, created_at), id
        limit ${limit}
      `,
    ),
    makeAlert(
      'RUNTIME_ORPHAN',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.runtimes r
        join control.managed_sessions s
          on s.id = r.session_id and s.owner_id = r.owner_id
        where r.state <> 'stopped'
          and (s.current_runtime_id is null or s.current_runtime_id <> r.id)
      `,
      sql<Array<Record<string, unknown>>>`
        select r.id, r.session_id, r.owner_id, r.generation, r.state,
               s.current_runtime_id, r.updated_at
        from control.runtimes r
        join control.managed_sessions s
          on s.id = r.session_id and s.owner_id = r.owner_id
        where r.state <> 'stopped'
          and (s.current_runtime_id is null or s.current_runtime_id <> r.id)
        order by r.updated_at, r.id
        limit ${limit}
      `,
    ),
    makeAlert(
      'SESSION_STALE_RUNTIME_POINTER',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.managed_sessions s
        join control.runtimes r
          on r.id = s.current_runtime_id
          and r.session_id = s.id
          and r.owner_id = s.owner_id
        where s.current_runtime_id is not null
          and r.state = 'stopped'
      `,
      sql<Array<Record<string, unknown>>>`
        select s.id, s.owner_id, s.current_runtime_id, r.state as runtime_state,
               r.ended_at, s.updated_at
        from control.managed_sessions s
        join control.runtimes r
          on r.id = s.current_runtime_id
          and r.session_id = s.id
          and r.owner_id = s.owner_id
        where s.current_runtime_id is not null
          and r.state = 'stopped'
        order by s.updated_at, s.id
        limit ${limit}
      `,
    ),
    makeAlert(
      'VOLUME_STALLED',
      'warning',
      sql<Array<{ count: number }>>`
        select count(*)::int as count
        from control.volumes
        where state in ('provisioning', 'deleting')
          and updated_at <= ${stalledCutoff}::timestamptz
      `,
      sql<Array<Record<string, unknown>>>`
        select id, session_id, owner_id, state, provider, updated_at
        from control.volumes
        where state in ('provisioning', 'deleting')
          and updated_at <= ${stalledCutoff}::timestamptz
        order by updated_at, id
        limit ${limit}
      `,
    ),
  ];

  if (scoped) {
    const rows = await sql<
      Array<{
        overdue: number;
        blocked: number;
        dirty: number;
        stale_reaper: number;
      }>
    >`
      select
        (select count(*)::int from control.turns where execution_mode = 'scoped'
           and deadline_at <= ${now.toISOString()}::timestamptz and status in ('pending', 'running', 'aborting')) as overdue,
        (select count(*)::int from control.managed_sessions where cleanup_step = 'blocked') as blocked,
        (select count(*)::int from control.managed_sessions where db_dirty
           and updated_at <= ${stalledCutoff}::timestamptz) as dirty,
        (select count(*)::int from control.reaper_scan where last_success_at is null
           or last_success_at <= ${staleOutboxCutoff}::timestamptz) as stale_reaper
    `;
    const result = rows[0];
    if (result) {
      const alerts = [
        { code: 'SCOPED_TURN_OVERDUE', count: result.overdue, severity: 'critical' },
        { code: 'SCOPED_CLEANUP_BLOCKED', count: result.blocked, severity: 'critical' },
        { code: 'SCOPED_DIRTY_STALLED', count: result.dirty, severity: 'warning' },
        { code: 'SCOPED_REAPER_STALLED', count: result.stale_reaper, severity: 'critical' },
      ] as const;
      for (const alert of alerts) if (alert.count > 0) checks.push(Promise.resolve(alert));
    }
  }

  const resolved = await Promise.all(checks);
  const alerts = resolved.filter((alert): alert is OpsAlert => alert !== null);
  return {
    checkedAt: now.toISOString(),
    ok: alerts.length === 0,
    alerts,
  };
}

export async function runOpsAlerts(options: OpsAlertsOptions): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  const env = options.env ?? process.env;
  let handle: DbHandle | null = null;
  try {
    const parsed = parseOpsArgs(options.argv);
    if (parsed.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    const thresholds = resolveThresholds(parsed, env);
    const url = env.DIRECT_DATABASE_URL?.trim();
    if (!url) {
      throw new OpsCliError('DIRECT_DATABASE_URL is required');
    }
    const now = options.now ?? new Date();
    handle = options.connect
      ? options.connect(url)
      : createDb({ url, max: 2, applicationName: 'cloud-opencode-ops-alerts' });
    const report = await collectOpsAlerts(
      handle.sql,
      now,
      thresholds,
      env.SANDBOX_MODE === 'scoped',
    );
    stdout(`${JSON.stringify(report)}\n`);
    return report.ok ? 0 : 2;
  } catch (error) {
    stderr(`${safeErrorLine(error)}\n`);
    return 1;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors; exit code already reflects the report result.
      }
    }
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  runOpsAlerts({ argv: process.argv.slice(2) }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('operation failed\n');
      process.exitCode = 1;
    },
  );
}
