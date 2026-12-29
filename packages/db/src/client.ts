import { sql, type SQL } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres, { type Sql } from 'postgres';
import { isRetryableTransactionError } from './errors.js';
import { schema } from './schema.js';

export type Db = PostgresJsDatabase<typeof schema> & { $client: Sql };

export type DbTransaction = Parameters<Parameters<Db['transaction']>[0]>[0];

export type DbExecutor = Db | DbTransaction;

export type ControlRole = 'app' | 'worker' | 'dispatcher' | 'cache_gc';

export const CONTROL_ROLE_NAMES: Readonly<Record<ControlRole, string>> = {
  app: 'control_plane_app',
  worker: 'control_plane_worker',
  dispatcher: 'control_plane_dispatcher',
  cache_gc: 'control_plane_cache_gc',
};

export interface CreateDbOptions {
  url?: string;
  connectionString?: string;
  /** Keep the pool small on serverless / transaction pooler connections. */
  max?: number;
  idleTimeoutSeconds?: number;
  connectTimeoutSeconds?: number;
  /**
   * Supabase Transaction Pooler is incompatible with session prepared
   * statements, so prepare is always false unless explicitly overridden.
   */
  prepare?: boolean;
  ssl?: postgres.Options<Record<string, postgres.PostgresType>>['ssl'];
  applicationName?: string;
  onnotice?: ((notice: postgres.Notice) => void) | false;
}

export interface DbHandle {
  db: Db;
  sql: Sql;
  close: () => Promise<void>;
}

const DEFAULT_MAX = 5;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 20;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;

export function createDb(options: CreateDbOptions): DbHandle {
  const url = options.url ?? options.connectionString;
  if (!url || url.trim() === '') {
    throw new Error('Database URL must not be empty');
  }
  const sqlClient = postgres(url, {
    max: options.max ?? DEFAULT_MAX,
    idle_timeout: options.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    connect_timeout: options.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_SECONDS,
    prepare: options.prepare ?? false,
    ssl: options.ssl,
    onnotice: options.onnotice ?? false,
    connection: {
      application_name: options.applicationName ?? 'cloud-opencode-control-plane',
    },
  });
  const db = drizzle({ client: sqlClient, schema }) as Db;
  return {
    db,
    sql: sqlClient,
    close: async () => {
      await sqlClient.end({ timeout: 5 });
    },
  };
}

export function createDbFromEnv(env: NodeJS.ProcessEnv = process.env): DbHandle {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to connect to the control database');
  }
  return createDb({ url });
}

async function setLocalGuc(tx: DbTransaction, name: string, value: string): Promise<void> {
  await tx.execute(sql`select set_config(${name}, ${value}, true)`);
}

export async function setLocalRole(tx: DbTransaction, role: ControlRole): Promise<void> {
  const roleName = CONTROL_ROLE_NAMES[role];
  await tx.execute(sql.raw(`set local role ${roleName}`));
}

/**
 * Sets all control GUCs for the current transaction. Transaction-local values
 * are wiped by commit/rollback, so pooled connections never leak scope.
 */
export async function setLocalScope(
  tx: DbTransaction,
  scope: {
    ownerId?: string | null;
    apiKeyPrefix?: string | null;
    runtimeId?: string | null;
    workerId?: string | null;
    publishOutboxId?: string | null;
  },
): Promise<void> {
  await tx.execute(sql`
    select
      set_config('control.owner_id', ${scope.ownerId ?? ''}, true),
      set_config('control.api_key_prefix', ${scope.apiKeyPrefix ?? ''}, true),
      set_config('control.runtime_id', ${scope.runtimeId ?? ''}, true),
      set_config('control.worker_id', ${scope.workerId ?? ''}, true),
      set_config('control.publish_outbox_id', ${scope.publishOutboxId ?? ''}, true)
  `);
}

export async function setLocalOwner(tx: DbTransaction, ownerId: string): Promise<void> {
  await setLocalGuc(tx, 'control.owner_id', ownerId);
}

export async function setLocalWorkerId(tx: DbTransaction, workerId: string): Promise<void> {
  await setLocalGuc(tx, 'control.worker_id', workerId);
}

export async function setLocalPublishOutboxId(tx: DbTransaction, outboxId: string): Promise<void> {
  await setLocalGuc(tx, 'control.publish_outbox_id', outboxId);
}

export interface TransactionOptions {
  maxRetries?: number;
  retryBackoffMs?: number;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BACKOFF_MS = 10;

export async function withRetriedTransaction<T>(
  db: Db,
  fn: (tx: DbTransaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const backoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  let attempt = 0;
  for (;;) {
    try {
      return await db.transaction(async (tx) => fn(tx));
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableTransactionError(error)) {
        throw error;
      }
      attempt += 1;
      await sleep(backoffMs * attempt + Math.floor(Math.random() * backoffMs));
    }
  }
}

export interface ScopeConfig {
  role: ControlRole;
  ownerId?: string | null;
  apiKeyPrefix?: string | null;
  runtimeId?: string | null;
  workerId?: string | null;
  publishOutboxId?: string | null;
  transaction?: TransactionOptions;
}

/**
 * Canonical transaction wrapper: SET LOCAL ROLE plus transaction-local GUCs,
 * with whole-transaction retry for 40001/40P01. Callbacks must contain only
 * DB work; external API calls belong outside the transaction.
 */
export async function withScope<T>(
  db: Db,
  config: ScopeConfig,
  fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  return withRetriedTransaction(
    db,
    async (tx) => {
      await setLocalRole(tx, config.role);
      await setLocalScope(tx, config);
      return fn(tx);
    },
    config.transaction,
  );
}

export async function withAppOwnerScope<T>(
  db: Db,
  ownerId: string,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'app', ownerId, transaction }, fn);
}

/**
 * Pre-auth API key lookup. Only the matching key_prefix row is visible while
 * control.owner_id is empty; the caller verifies HMAC/revocation/expiry.
 */
export async function withAppPreAuthApiKey<T>(
  db: Db,
  keyPrefix: string,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'app', apiKeyPrefix: keyPrefix, ownerId: '', transaction }, fn);
}

/**
 * Pre-auth Runtime callback lookup. Only the row for path runtimeId is
 * visible; the caller verifies the Runtime token and generation.
 */
export async function withAppRuntimeAuth<T>(
  db: Db,
  runtimeId: string,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'app', runtimeId, ownerId: '', transaction }, fn);
}

/**
 * Worker claim/recovery scope across owners. owner_id stays empty; only rows
 * matching control.worker_id policies are visible. Use withWorkerOwnerScope
 * after claiming to perform owner-scoped domain work.
 */
export async function withWorkerScope<T>(
  db: Db,
  workerId: string,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'worker', workerId, ownerId: '', transaction }, fn);
}

export async function withWorkerOwnerScope<T>(
  db: Db,
  workerId: string,
  ownerId: string,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'worker', workerId, ownerId, transaction }, fn);
}

export async function withDispatcherScope<T>(
  db: Db,
  fn: (tx: DbTransaction) => Promise<T>,
  transaction?: TransactionOptions,
): Promise<T> {
  return withScope(db, { role: 'dispatcher', ownerId: '', transaction }, fn);
}

export type { SQL };
export type { PgDatabase };
