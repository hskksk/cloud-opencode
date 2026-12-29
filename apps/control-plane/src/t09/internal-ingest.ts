import { timingSafeEqual } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  RUNTIME_ID_PATTERN,
  checkTerminalEventPlacement,
  classifyOpencodeExecutionTerminal,
  isOpencodeExecutionTerminalType,
  type EventBatchRequest,
  type EventBatchResponse,
  type PromptAcceptedRequest,
  type PromptAcceptedResponse,
  type RuntimeReadyRequest,
  type ScopedRecoveryRequest,
  type ScopedRecoveryResponse,
  type TurnTimeoutRequest,
} from '@cloud-opencode/contracts';
import {
  DbError,
  JournalWriter,
  acquireJournalLocks,
  completeScopedRecovery,
  requestFinish,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  lookupRuntimeForAuth,
  managedSessions,
  markPromptAcceptedInTransaction,
  turns,
  withAppOwnerScope,
  type Db,
  type ManagedSessionRow,
  type OutboxEventRow,
  type RuntimeRow,
} from '@cloud-opencode/db';
import type { ControlPlaneConfig } from '../config.js';
import { deriveRuntimeToken } from '../config.js';
import { silentLogger, type Logger } from '../util/errors.js';
import { InternalApiError } from './errors.js';
import type { RealtimeWakeService } from './realtime.js';
import { NoopRealtimeWakeService } from './realtime.js';
import type { InternalIngestService } from '../services/extensions.js';

export interface InternalIngestServiceOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly realtime?: RealtimeWakeService;
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  readonly logger?: Logger;
}

function constantTimeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function mapDbError(error: unknown): never {
  if (error instanceof InternalApiError) throw error;
  if (error instanceof DbError) {
    switch (error.code) {
      case 'AGENT_SEQ_GAP':
        throw new InternalApiError('AGENT_SEQ_GAP', { detail: error.message });
      case 'AGENT_EVENT_AFTER_TERMINAL':
        throw new InternalApiError('AGENT_EVENT_AFTER_TERMINAL', { detail: error.message });
      case 'OPENCODE_SESSION_MISMATCH':
        throw new InternalApiError('OPENCODE_SESSION_MISMATCH', { detail: error.message });
      case 'RUNTIME_GENERATION_MISMATCH':
        throw new InternalApiError('RUNTIME_GENERATION_MISMATCH', { detail: error.message });
      case 'RUNTIME_NOT_CURRENT':
        throw new InternalApiError('RUNTIME_NOT_CURRENT', { detail: error.message });
      case 'STALE_RUNTIME_GENERATION':
        throw new InternalApiError('STALE_RUNTIME_GENERATION', { detail: error.message });
      case 'TURN_NOT_FOUND':
        throw new InternalApiError('TURN_NOT_FOUND', { detail: error.message });
      case 'SESSION_RECOVERY_REQUIRED':
        throw new InternalApiError('SESSION_RECOVERY_REQUIRED', { detail: error.message });
      case 'SESSION_NOT_FOUND':
        throw new InternalApiError('SESSION_NOT_FOUND', { detail: error.message });
      default:
        throw new InternalApiError('INTERNAL_ERROR', { detail: error.code });
    }
  }
  throw error;
}

function hasOverflowSignal(body: EventBatchRequest): boolean {
  return body.events.some((event) => {
    const type = event.rawEvent.type.toLowerCase();
    if (type.includes('overflow')) return true;
    const data = event.rawEvent.data as Record<string, unknown>;
    return (
      data.overflow === true ||
      data.eventStreamOverflow === true ||
      data.volatileLossSuspected === true ||
      data.journalSyncFailed === true
    );
  });
}

function hasExecutionTerminal(body: EventBatchRequest): boolean {
  return body.events.some(
    (event) =>
      isOpencodeExecutionTerminalType(event.rawEvent.type) &&
      classifyOpencodeExecutionTerminal(event.rawEvent) !== null,
  );
}

export class InternalIngestServiceImpl implements InternalIngestService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly realtime: RealtimeWakeService;
  private readonly journalWriter: JournalWriter;
  private readonly publishOutbox: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  private readonly logger: Logger;

  constructor(options: InternalIngestServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.realtime = options.realtime ?? new NoopRealtimeWakeService();
    this.journalWriter = new JournalWriter(options.db, {
      journalTtlHours: options.config.journalTtlHours,
    });
    this.publishOutbox = options.publishOutbox ?? (async () => undefined);
    this.logger = options.logger ?? silentLogger;
  }

  private async authenticate(runtimeId: string, token: string): Promise<RuntimeRow> {
    if (!RUNTIME_ID_PATTERN.test(runtimeId) || token.length === 0) {
      throw new InternalApiError('RUNTIME_UNAUTHORIZED');
    }
    const runtime = await lookupRuntimeForAuth(this.db, runtimeId);
    if (!runtime) {
      throw new InternalApiError('RUNTIME_UNAUTHORIZED');
    }
    const expected = deriveRuntimeToken(
      this.config.runtimeTokenSecret,
      runtime.sessionId,
      runtime.generation,
    );
    if (!constantTimeEquals(token, expected)) {
      throw new InternalApiError('RUNTIME_UNAUTHORIZED');
    }
    return runtime;
  }

  private assertGeneration(runtime: RuntimeRow, sessionId: string, generation: number): void {
    if (sessionId !== runtime.sessionId) {
      throw new InternalApiError('RUNTIME_GENERATION_MISMATCH', {
        detail: 'sessionId does not match runtime',
      });
    }
    if (generation < runtime.generation) {
      throw new InternalApiError('STALE_RUNTIME_GENERATION');
    }
    if (generation > runtime.generation) {
      throw new InternalApiError('RUNTIME_GENERATION_MISMATCH');
    }
  }

  private async lockCurrentRuntime(
    tx: Parameters<Parameters<typeof withAppOwnerScope>[2]>[0],
    ownerId: string,
    runtime: RuntimeRow,
  ): Promise<{ session: ManagedSessionRow; runtime: RuntimeRow }> {
    const session = await lockSessionForUpdate(tx, ownerId, runtime.sessionId);
    if (session.currentRuntimeId !== runtime.id) {
      throw new InternalApiError('RUNTIME_NOT_CURRENT');
    }
    const lockedRuntime = await lockRuntimeForUpdate(tx, ownerId, runtime.id);
    if (!lockedRuntime || lockedRuntime.generation !== runtime.generation) {
      throw new InternalApiError('RUNTIME_NOT_CURRENT');
    }
    if (lockedRuntime.state === 'stopped') {
      throw new InternalApiError('RUNTIME_NOT_CURRENT');
    }
    return { session, runtime: lockedRuntime };
  }

  private async wake(turnId: string, lastSeq: number): Promise<void> {
    try {
      await this.realtime.publishWake({ turnId, lastSeq });
    } catch (error) {
      this.logger.warn?.('realtime_publish_failed', {
        turnId,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  private async publish(outbox: OutboxEventRow | null | undefined): Promise<void> {
    try {
      await this.publishOutbox(outbox);
    } catch (error) {
      this.logger.warn?.('internal_outbox_publish_failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  async ready(runtimeId: string, body: RuntimeReadyRequest, token: string): Promise<void> {
    const authenticated = await this.authenticate(runtimeId, token);
    this.assertGeneration(authenticated, body.sessionId, body.runtimeGeneration);
    try {
      await withAppOwnerScope(this.db, authenticated.ownerId, (tx) =>
        this.lockCurrentRuntime(tx, authenticated.ownerId, authenticated),
      );
    } catch (error) {
      mapDbError(error);
    }
  }

  async promptAccepted(
    runtimeId: string,
    turnId: string,
    body: PromptAcceptedRequest,
    token: string,
  ): Promise<PromptAcceptedResponse> {
    const authenticated = await this.authenticate(runtimeId, token);
    this.assertGeneration(authenticated, body.sessionId, body.runtimeGeneration);
    try {
      const outcome = await withAppOwnerScope(this.db, authenticated.ownerId, async (tx) => {
        const result = await markPromptAcceptedInTransaction(
          tx,
          {
            ownerId: authenticated.ownerId,
            sessionId: body.sessionId,
            turnId,
            runtimeId: authenticated.id,
            runtimeGeneration: body.runtimeGeneration,
            opencodeSessionId: body.opencodeSessionId,
            opencodeUserMessageId: body.opencodeUserMessageId,
          },
          { journalTtlHours: this.config.journalTtlHours },
        );
        let outbox: OutboxEventRow | null = null;
        if (result.action === 'interrupt') {
          const finish = await requestFinish(tx, {
            ownerId: authenticated.ownerId,
            sessionId: body.sessionId,
            turnId,
            runtimeId: authenticated.id,
            runtimeGeneration: body.runtimeGeneration,
            cause: 'abort',
          });
          outbox = finish?.finish.outbox ?? null;
        }
        return {
          action: result.action,
          eventSeq: result.event?.seq ?? null,
          outbox,
        };
      });
      await this.publish(outcome.outbox);
      if (outcome.eventSeq !== null) {
        await this.wake(turnId, outcome.eventSeq);
      }
      return { action: outcome.action };
    } catch (error) {
      mapDbError(error);
    }
  }

  async timeout(
    runtimeId: string,
    turnId: string,
    body: TurnTimeoutRequest,
    token: string,
  ): Promise<void> {
    const runtime = await this.authenticate(runtimeId, token);
    this.assertGeneration(runtime, body.sessionId, body.runtimeGeneration);
    try {
      const result = await withAppOwnerScope(this.db, runtime.ownerId, async (tx) => {
        const target = {
          ownerId: runtime.ownerId,
          sessionId: runtime.sessionId,
          turnId,
          runtimeId,
        };
        const { turn } = await acquireJournalLocks(tx, target);
        if (
          turn.executionMode !== 'scoped' ||
          turn.runtimeId !== runtimeId ||
          turn.runtimeGeneration !== body.runtimeGeneration
        )
          throw new DbError('RUNTIME_NOT_CURRENT');
        if (turn.resultStatus !== null || turn.endedAt !== null) return null;
        const [expired] = await tx
          .select({ id: turns.id })
          .from(turns)
          .where(and(eq(turns.id, turnId), sql`deadline_at <= clock_timestamp()`));
        if (!expired)
          throw new InternalApiError('INVALID_REQUEST', {
            status: 409,
            detail: 'Turn deadline has not elapsed',
          });
        return requestFinish(tx, {
          ...target,
          runtimeGeneration: body.runtimeGeneration,
          cause: 'timeout',
          candidate: { status: 'failed', failureReason: 'turn_timeout' },
        });
      });
      await this.publish(result?.finish.outbox);
    } catch (error) {
      mapDbError(error);
    }
  }

  async recoveryComplete(
    runtimeId: string,
    body: ScopedRecoveryRequest,
    token: string,
  ): Promise<ScopedRecoveryResponse> {
    const runtime = await this.authenticate(runtimeId, token);
    this.assertGeneration(runtime, body.sessionId, body.runtimeGeneration);
    try {
      const result = await withAppOwnerScope(this.db, runtime.ownerId, (tx) =>
        completeScopedRecovery(tx, runtime.ownerId, runtime.id, body),
      );
      await this.publish(result.finish?.finish.outbox);
      return result.response;
    } catch (error) {
      mapDbError(error);
    }
  }

  async eventsBatch(
    runtimeId: string,
    body: EventBatchRequest,
    token: string,
  ): Promise<EventBatchResponse> {
    const authenticated = await this.authenticate(runtimeId, token);
    this.assertGeneration(authenticated, body.sessionId, body.runtimeGeneration);
    try {
      const session = await withAppOwnerScope(this.db, authenticated.ownerId, async (tx) => {
        const rows = await tx
          .select()
          .from(managedSessions)
          .where(
            and(
              eq(managedSessions.id, authenticated.sessionId),
              eq(managedSessions.ownerId, authenticated.ownerId),
            ),
          );
        return rows[0] ?? null;
      });
      if (!session || session.currentRuntimeId !== authenticated.id) {
        throw new InternalApiError('RUNTIME_NOT_CURRENT');
      }
      if (
        body.terminalCursor !== undefined &&
        session.opencodeSessionId !== null &&
        body.terminalCursor.opencodeEndCursor.aggregateID !== session.opencodeSessionId
      ) {
        throw new InternalApiError('OPENCODE_SESSION_MISMATCH', {
          detail: 'terminal cursor aggregate does not match the OpenCode session',
        });
      }

      const placement = checkTerminalEventPlacement(body.events);
      if (!placement.ok) {
        throw new InternalApiError('AGENT_EVENT_AFTER_TERMINAL', {
          detail: 'Execution terminal event must be the last event in a batch',
        });
      }
      const overflowSuspected = hasOverflowSignal(body);
      const missingTerminalCursor = hasExecutionTerminal(body) && body.terminalCursor === undefined;
      if (overflowSuspected || missingTerminalCursor) {
        const result = await withAppOwnerScope(this.db, authenticated.ownerId, (tx) =>
          requestFinish(tx, {
            ownerId: authenticated.ownerId,
            sessionId: authenticated.sessionId,
            turnId: body.turnId,
            runtimeId: authenticated.id,
            runtimeGeneration: body.runtimeGeneration,
            cause: 'journal',
            candidate: { status: 'failed', failureReason: 'journal_sync_failed' },
          }),
        );
        await this.publish(result?.finish.outbox);
        throw new InternalApiError('INVALID_REQUEST', {
          status: 409,
          detail: overflowSuspected
            ? 'Agent event stream overflowed'
            : 'Execution terminal cursor is missing',
        });
      }

      const result = await this.journalWriter.appendAgentBatch({
        ownerId: authenticated.ownerId,
        sessionId: authenticated.sessionId,
        turnId: body.turnId,
        runtimeId: authenticated.id,
        runtimeGeneration: body.runtimeGeneration,
        firstAgentSeq: body.firstAgentSeq,
        lastAgentSeq: body.lastAgentSeq,
        events: body.events,
        terminalCursor: body.terminalCursor ?? null,
      });
      const response: EventBatchResponse = {
        ackAgentSeq: result.ignored
          ? Math.max(result.ackAgentSeq, body.lastAgentSeq)
          : result.ackAgentSeq,
        lastSeq: Math.max(0, result.lastSeq),
      };
      await this.publish(result.finish?.outbox);
      if (result.applied) {
        await this.wake(body.turnId, response.lastSeq);
      }
      return response;
    } catch (error) {
      mapDbError(error);
    }
  }
}
