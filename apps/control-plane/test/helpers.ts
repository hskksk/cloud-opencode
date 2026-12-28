import { createDb, type Db, type DbHandle } from '@cloud-opencode/db';
import { createFakeProviders, type FakeProviders } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../src/config.js';
import {
  createControlPlane,
  type AfterCommitScheduler,
  type ControlPlaneContainer,
} from '../src/container.js';
import { generateApiKey } from '../src/services/api-keys.js';
import type { ConversationHistoryReader } from '../src/services/history-service.js';
import type { RealtimeWakeService } from '../src/t09/realtime.js';
import type { OperationHandler } from '../src/workers/handlers/types.js';
import { FakeQueuePublisher } from '../src/queue/fake-queue.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
export const hasDatabase = TEST_DATABASE_URL.length > 0;

export function makeTestConfig(overrides: Partial<ControlPlaneConfig> = {}): ControlPlaneConfig {
  return {
    apiKeyPepper: 'test-api-key-pepper',
    cursorSecret: 'test-cursor-signing-secret',
    runtimeTokenSecret: 'test-runtime-token-secret',
    controlPlaneUrl: 'https://control-plane.test',
    queueTopic: 'control-operations',
    sandboxRegion: 'hnd1',
    sandboxMode: 'legacy',
    sandboxTimeoutMs: 60_000,
    agentPort: 8080,
    opencodeVersion: '2.6.7',
    opencodeGoApiKey: null,
    defaultModel: null,
    allowedModels: [],
    githubAllowedRepositories: { own_a: ['example/repo'] },
    maxConcurrentRuntimesPerOwner: 1,
    journalTtlHours: 24,
    idempotencyTtlHours: 48,
    idleTimeoutMs: 600_000,
    workerLeaseSeconds: 60,
    workerRetryDelayMs: 0,
    workerMaxAttempts: 3,
    workerId: null,
    ...overrides,
  };
}

export type TestAdminSql = DbHandle['sql'];

export interface TestTestDb {
  handle: DbHandle;
  db: Db;
  adminSql: TestAdminSql;
}

export function createTestDb(): TestTestDb {
  const handle = createDb({
    url: TEST_DATABASE_URL,
    max: 12,
    applicationName: 'cloud-opencode-control-plane-test',
  });
  const adminSql = handle.sql;
  return { handle, db: handle.db, adminSql };
}

export async function resetControlTables(adminSql: TestAdminSql): Promise<void> {
  await adminSql`
    truncate table
      control.message_cache,
      control.outbox_events,
      control.operations,
      control.turn_reconciliations,
      control.turn_events,
      control.turns,
      control.runtimes,
      control.volumes,
      control.managed_sessions,
      control.idempotency_keys,
      control.api_keys,
      control.owners
    restart identity cascade
  `;
}

export async function seedOwner(
  adminSql: TestAdminSql,
  ownerId: string,
  status: 'active' | 'disabled' = 'active',
): Promise<void> {
  await adminSql`
    insert into control.owners (id, name, status)
    values (${ownerId}, ${ownerId}, ${status})
    on conflict (id) do update set status = excluded.status
  `;
}

export async function seedApiKey(
  adminSql: TestAdminSql,
  input: {
    id: string;
    ownerId: string;
    keyPrefix: string;
    keyHash: string;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  },
): Promise<void> {
  const expiresAt = input.expiresAt ? input.expiresAt.toISOString() : null;
  const revokedAt = input.revokedAt ? input.revokedAt.toISOString() : null;
  await adminSql`
    insert into control.api_keys (id, owner_id, key_prefix, key_hash, expires_at, revoked_at)
    values (
      ${input.id},
      ${input.ownerId},
      ${input.keyPrefix},
      ${input.keyHash},
      ${expiresAt}::timestamptz,
      ${revokedAt}::timestamptz
    )
  `;
}

export interface TestSetupOptions {
  readonly configOverrides?: Partial<ControlPlaneConfig>;
  readonly afterCommit?: AfterCommitScheduler;
  readonly historyReader?: ConversationHistoryReader;
  readonly extraHandlers?: readonly OperationHandler[];
  readonly realtime?: RealtimeWakeService;
}

export interface TestHarness {
  readonly db: Db;
  readonly adminSql: TestAdminSql;
  readonly providers: FakeProviders;
  readonly queue: FakeQueuePublisher;
  readonly config: ControlPlaneConfig;
  readonly container: ControlPlaneContainer;
  readonly tokens: { own_a: string; own_b: string };
  readonly apiKeyIds: { own_a: string; own_b: string };
  close(): Promise<void>;
}

export async function createHarness(options: TestSetupOptions = {}): Promise<TestHarness> {
  const created = createTestDb();
  await resetControlTables(created.adminSql);
  await seedOwner(created.adminSql, 'own_a');
  await seedOwner(created.adminSql, 'own_b');
  const config = makeTestConfig(options.configOverrides);
  const keyA = generateApiKey(config.apiKeyPepper);
  const keyB = generateApiKey(config.apiKeyPepper);
  await seedApiKey(created.adminSql, {
    id: keyA.id,
    ownerId: 'own_a',
    keyPrefix: keyA.keyPrefix,
    keyHash: keyA.keyHash,
  });
  await seedApiKey(created.adminSql, {
    id: keyB.id,
    ownerId: 'own_b',
    keyPrefix: keyB.keyPrefix,
    keyHash: keyB.keyHash,
  });
  const providers = createFakeProviders();
  const queue = new FakeQueuePublisher();
  const container = createControlPlane({
    db: created.db,
    config,
    providers,
    queue,
    ...(options.afterCommit ? { afterCommit: options.afterCommit } : {}),
    ...(options.historyReader ? { historyReader: options.historyReader } : {}),
    ...(options.extraHandlers ? { extraHandlers: options.extraHandlers } : {}),
    ...(options.realtime ? { realtime: options.realtime } : {}),
    workerId: 'wrk_test_a',
  });
  return {
    db: created.db,
    adminSql: created.adminSql,
    providers,
    queue,
    config,
    container,
    tokens: { own_a: keyA.apiKey, own_b: keyB.apiKey },
    apiKeyIds: { own_a: keyA.id, own_b: keyB.id },
    close: async () => {
      await created.handle.close();
      await created.adminSql.end({ timeout: 5 });
    },
  };
}

export class QueueDrainer {
  private index = 0;
  private readonly harness: TestHarness;

  constructor(harness: TestHarness) {
    this.harness = harness;
  }

  async drain(): Promise<void> {
    while (this.index < this.harness.queue.accepted.length) {
      const message = this.harness.queue.accepted[this.index];
      this.index += 1;
      if (!message) continue;
      await this.harness.container.worker.handleMessage(message.payload);
    }
  }

  get processed(): number {
    return this.index;
  }
}

export function makeReader(
  messages: readonly unknown[],
  onCall?: (input: unknown) => void,
): ConversationHistoryReader {
  return {
    async listMessages(input) {
      onCall?.(input);
      return messages;
    },
  };
}

export async function adminSetVolumeReady(
  adminSql: TestAdminSql,
  sessionId: string,
): Promise<void> {
  await adminSql`
    update control.volumes
    set state = 'ready', provider_ref = coalesce(provider_ref, ${`co-vol-${sessionId}`})
    where session_id = ${sessionId}
  `;
}
