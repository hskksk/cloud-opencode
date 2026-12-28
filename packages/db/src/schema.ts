import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { DurableCursor, Message, ScopedRecoverySuccess } from '@cloud-opencode/contracts';

/**
 * Private Control Plane schema. It is never exposed through the Supabase Data
 * API; every application query runs under one of the control_plane_* roles.
 */
export const controlSchema = pgSchema('control');

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

const createdAt = () => timestamptz('created_at').notNull().defaultNow();
const updatedAt = () => timestamptz('updated_at').notNull().defaultNow();

function emptyJsonbObject() {
  return sql`'{}'::jsonb`;
}

function emptyTextArray() {
  return sql`'{}'::text[]`;
}

export const owners = controlSchema.table('owners', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  status: text('status').notNull().default('active'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const apiKeys = controlSchema.table(
  'api_keys',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull(),
    expiresAt: timestamptz('expires_at'),
    revokedAt: timestamptz('revoked_at'),
    lastUsedAt: timestamptz('last_used_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('api_keys_key_prefix_key').on(table.keyPrefix),
    uniqueIndex('api_keys_key_hash_key').on(table.keyHash),
    index('api_keys_owner_id_idx').on(table.ownerId),
  ],
);

export const managedSessions = controlSchema.table(
  'managed_sessions',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    title: text('title'),
    repositoryUrl: text('repository_url'),
    repositoryRef: text('repository_ref'),
    networkAllowedDomains: text('network_allowed_domains')
      .array()
      .notNull()
      .default(emptyTextArray()),
    agent: text('agent'),
    modelProvider: text('model_provider'),
    modelId: text('model_id'),
    modelVariant: text('model_variant'),
    opencodeSessionId: text('opencode_session_id'),
    opencodeSessionState: text('opencode_session_state').notNull().default('uninitialized'),
    opencodeDurableCursor: jsonb('opencode_durable_cursor').$type<DurableCursor>(),
    activeTurnId: text('active_turn_id'),
    currentRuntimeId: text('current_runtime_id'),
    nextGeneration: integer('next_generation').notNull().default(1),
    cleanupStep: text('cleanup_step'),
    cleanupSince: timestamptz('cleanup_since'),
    cleanupError: text('cleanup_error'),
    dbDirty: boolean('db_dirty').notNull().default(false),
    recoverTurnId: text('recover_turn_id'),
    nextProbeAt: timestamptz('next_probe_at'),
    historyGeneration: integer('history_generation'),
    historyExpiresAt: timestamptz('history_expires_at'),
    version: integer('version').notNull().default(0),
    metadata: jsonb('metadata')
      .$type<Record<string, string>>()
      .notNull()
      .default(emptyJsonbObject()),
    lastActivityAt: timestamptz('last_activity_at'),
    deletingAt: timestamptz('deleting_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('managed_sessions_owner_created_id_idx').on(table.ownerId, table.createdAt, table.id),
    index('managed_sessions_active_turn_id_idx')
      .on(table.activeTurnId)
      .where(sql`active_turn_id is not null`),
    index('managed_sessions_current_runtime_id_idx')
      .on(table.currentRuntimeId)
      .where(sql`current_runtime_id is not null`),
    index('managed_sessions_next_probe_idx')
      .on(table.nextProbeAt, table.id)
      .where(sql`next_probe_at is not null`),
    index('managed_sessions_deleting_at_idx')
      .on(table.deletingAt)
      .where(sql`deleting_at is not null`),
  ],
);

export const volumes = controlSchema.table(
  'volumes',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    provisionOperationId: text('provision_operation_id'),
    provisionRequestedAt: timestamptz('provision_requested_at'),
    provisionResult: text('provision_result'),
    region: text('region').notNull().default('hnd1'),
    maxSizeGib: integer('max_size_gib'),
    state: text('state').notNull().default('provisioning'),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('volumes_session_id_key').on(table.sessionId),
    uniqueIndex('volumes_provider_ref_key').on(table.provider, table.providerRef),
    index('volumes_state_idx')
      .on(table.state)
      .where(sql`state in ('provisioning', 'error', 'deleting')`),
  ],
);

export const runtimes = controlSchema.table(
  'runtimes',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    generation: integer('generation').notNull(),
    provider: text('provider').notNull(),
    sandboxName: text('sandbox_name'),
    sandboxSessionId: text('sandbox_session_id'),
    sandboxNeedsRecreate: boolean('sandbox_needs_recreate').notNull().default(false),
    sandboxDeleteRequestedAt: timestamptz('sandbox_delete_requested_at'),
    state: text('state').notNull().default('starting'),
    agentEndpoint: text('agent_endpoint'),
    agentStartedAt: timestamptz('agent_started_at'),
    heartbeatAt: timestamptz('heartbeat_at'),
    idleDeadline: timestamptz('idle_deadline'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamptz('lease_expires_at'),
    opencodeVersion: text('opencode_version'),
    lastError: text('last_error'),
    endedAt: timestamptz('ended_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('runtimes_id_session_id_key').on(table.id, table.sessionId),
    uniqueIndex('runtimes_id_session_generation_key').on(
      table.id,
      table.sessionId,
      table.generation,
    ),
    uniqueIndex('runtimes_session_generation_key').on(table.sessionId, table.generation),
    uniqueIndex('runtimes_one_live_per_session_idx')
      .on(table.sessionId)
      .where(sql`state <> 'stopped'`),
    index('runtimes_provider_sandbox_name_idx').on(table.provider, table.sandboxName),
    index('runtimes_active_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`lease_owner is not null`),
  ],
);

export const turns = controlSchema.table(
  'turns',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    runtimeId: text('runtime_id'),
    runtimeGeneration: integer('runtime_generation'),
    status: text('status').notNull().default('pending'),
    dispatchState: text('dispatch_state').notNull().default('queued'),
    executionMode: text('execution_mode').notNull().default('legacy'),
    deadlineAt: timestamptz('deadline_at'),
    createRequestedAt: timestamptz('create_requested_at'),
    resumeFromSandboxSessionId: text('resume_from_sandbox_session_id'),
    bootstrapRequestedAt: timestamptz('bootstrap_requested_at'),
    finishCause: text('finish_cause'),
    resultStatus: text('result_status'),
    resultReason: text('result_reason'),
    resultCursor: jsonb('result_cursor').$type<DurableCursor>(),
    recoveryReceipt: jsonb('recovery_receipt').$type<ScopedRecoverySuccess>(),
    interruptRequestedAt: timestamptz('interrupt_requested_at'),
    promptNotSentAt: timestamptz('prompt_not_sent_at'),
    flushConfirmedAt: timestamptz('flush_confirmed_at'),
    stopRequestedAt: timestamptz('stop_requested_at'),
    stopAckAt: timestamptz('stop_ack_at'),
    inputText: text('input_text').notNull(),
    agent: text('agent'),
    modelProvider: text('model_provider'),
    modelId: text('model_id'),
    modelVariant: text('model_variant'),
    opencodeUserMessageId: text('opencode_user_message_id').notNull(),
    opencodeAssistantMessageIds: text('opencode_assistant_message_ids')
      .array()
      .notNull()
      .default(emptyTextArray()),
    opencodeStartCursor: jsonb('opencode_start_cursor').$type<DurableCursor>(),
    opencodeEndCursor: jsonb('opencode_end_cursor').$type<DurableCursor>(),
    lastAgentSeq: integer('last_agent_seq').notNull().default(-1),
    lastSeq: integer('last_seq').notNull().default(-1),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamptz('lease_expires_at'),
    reconcileDeadline: timestamptz('reconcile_deadline'),
    failureReason: text('failure_reason'),
    failureDetail: jsonb('failure_detail').$type<Record<string, unknown>>(),
    startedAt: timestamptz('started_at'),
    endedAt: timestamptz('ended_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('turns_id_session_id_key').on(table.id, table.sessionId),
    uniqueIndex('turns_scoped_runtime_idx')
      .on(table.runtimeId)
      .where(sql`execution_mode = 'scoped' and runtime_id is not null`),
    uniqueIndex('turns_one_active_per_session_idx')
      .on(table.sessionId)
      .where(sql`status in ('pending', 'running', 'aborting')`),
    index('turns_session_created_id_idx').on(table.sessionId, table.createdAt, table.id),
    index('turns_active_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`lease_owner is not null and status in ('pending', 'running', 'aborting')`),
    index('turns_reconcile_deadline_idx')
      .on(table.reconcileDeadline)
      .where(sql`reconcile_deadline is not null and status in ('pending', 'running', 'aborting')`),
  ],
);

export const turnEvents = controlSchema.table(
  'turn_events',
  {
    turnId: text('turn_id').notNull(),
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    seq: integer('seq').notNull(),
    eventId: text('event_id').notNull(),
    agentSeq: integer('agent_seq'),
    type: text('type').notNull(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(emptyJsonbObject()),
    createdAt: createdAt(),
    expiresAt: timestamptz('expires_at'),
  },
  (table) => [
    primaryKey({
      name: 'turn_events_pkey',
      columns: [table.turnId, table.seq],
    }),
    uniqueIndex('turn_events_event_id_key').on(table.eventId),
    uniqueIndex('turn_events_turn_agent_seq_key').on(table.turnId, table.agentSeq),
    index('turn_events_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at is not null`),
  ],
);

export const turnReconciliations = controlSchema.table(
  'turn_reconciliations',
  {
    turnId: text('turn_id').primaryKey(),
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    reason: text('reason').notNull(),
    state: text('state').notNull().default('pending'),
    startCursor: jsonb('start_cursor').$type<DurableCursor>(),
    endCursor: jsonb('end_cursor').$type<DurableCursor>(),
    reconciledAgentSeq: integer('reconciled_agent_seq'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index('turn_reconciliations_state_updated_idx').on(table.state, table.updatedAt)],
);

export const idempotencyKeys = controlSchema.table(
  'idempotency_keys',
  {
    ownerId: text('owner_id').notNull(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    state: text('state').notNull().default('in_progress'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body').$type<Record<string, unknown>>(),
    lockedUntil: timestamptz('locked_until'),
    expiresAt: timestamptz('expires_at')
      .notNull()
      .default(sql`now() + interval '48 hours'`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: 'idempotency_keys_pkey',
      columns: [table.ownerId, table.method, table.path, table.key],
    }),
    index('idempotency_keys_expires_at_idx').on(table.expiresAt),
  ],
);

export const operations = controlSchema.table(
  'operations',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    ownerId: text('owner_id').notNull(),
    sessionId: text('session_id'),
    turnId: text('turn_id'),
    runtimeGeneration: integer('runtime_generation'),
    state: text('state').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    failureCount: integer('failure_count').notNull().default(0),
    dedupeKey: text('dedupe_key'),
    maxAttempts: integer('max_attempts').notNull().default(5),
    availableAt: timestamptz('available_at').notNull().defaultNow(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamptz('lease_expires_at'),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('operations_active_dedupe_idx')
      .on(table.ownerId, table.dedupeKey)
      .where(sql`dedupe_key is not null and state in ('queued', 'running')`),
    index('operations_type_target_idx').on(table.type, table.sessionId, table.turnId),
    index('operations_claimable_idx')
      .on(table.availableAt, table.id)
      .where(sql`state = 'queued'`),
    index('operations_running_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`state = 'running'`),
    index('operations_session_id_idx')
      .on(table.sessionId)
      .where(sql`session_id is not null`),
  ],
);

export const outboxEvents = controlSchema.table(
  'outbox_events',
  {
    id: text('id').primaryKey(),
    operationId: text('operation_id').notNull(),
    topic: text('topic').notNull(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(emptyJsonbObject()),
    publishedAt: timestamptz('published_at'),
    deliveryGeneration: integer('delivery_generation').notNull().default(0),
    publishAttempts: integer('publish_attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('outbox_events_operation_id_key').on(table.operationId),
    index('outbox_events_unpublished_created_idx')
      .on(table.createdAt)
      .where(sql`published_at is null`),
  ],
);

export const messageCache = controlSchema.table(
  'message_cache',
  {
    sessionId: text('session_id').notNull(),
    ownerId: text('owner_id').notNull(),
    generation: integer('generation').notNull(),
    messageId: text('message_id').notNull(),
    createdMs: bigint('created_ms', { mode: 'number' }).notNull(),
    body: jsonb('body').$type<Message>().notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.generation, table.messageId] }),
    index('message_cache_page_idx').on(
      table.sessionId,
      table.generation,
      table.createdMs,
      table.messageId,
    ),
    index('message_cache_expiry_idx').on(table.expiresAt),
  ],
);

export const reaperScan = controlSchema.table('reaper_scan', {
  id: integer('id').primaryKey(),
  providerCursor: text('provider_cursor'),
  updatedAt: updatedAt(),
  lastSuccessAt: timestamptz('last_success_at'),
});

export const schema = {
  owners,
  apiKeys,
  managedSessions,
  messageCache,
  reaperScan,
  volumes,
  runtimes,
  turns,
  turnEvents,
  turnReconciliations,
  idempotencyKeys,
  operations,
  outboxEvents,
};

export const schemaTables = [
  owners,
  apiKeys,
  managedSessions,
  messageCache,
  reaperScan,
  volumes,
  runtimes,
  turns,
  turnEvents,
  turnReconciliations,
  idempotencyKeys,
  operations,
  outboxEvents,
] as const;

export type OwnerRow = typeof owners.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type ManagedSessionRow = typeof managedSessions.$inferSelect;
export type VolumeRow = typeof volumes.$inferSelect;
export type RuntimeRow = typeof runtimes.$inferSelect;
export type TurnRow = typeof turns.$inferSelect;
export type TurnEventRow = typeof turnEvents.$inferSelect;
export type TurnReconciliationRow = typeof turnReconciliations.$inferSelect;
export type IdempotencyKeyRow = typeof idempotencyKeys.$inferSelect;
export type OperationRow = typeof operations.$inferSelect;
export type OutboxEventRow = typeof outboxEvents.$inferSelect;
