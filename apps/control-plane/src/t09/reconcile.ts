import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DurableCursorSchema, type FailureReason } from '@cloud-opencode/contracts';
import {
  ReconciliationRepository,
  managedSessions,
  runtimes,
  turns,
  withAppOwnerScope,
  type Db,
  type ManagedSessionRow,
  type RuntimeRow,
  type TurnReconciliationRow,
  type TurnRow,
} from '@cloud-opencode/db';
import type { ControlPlaneConfig } from '../config.js';
import { deriveRuntimeToken } from '../config.js';
import { silentLogger, safeErrorSummary, type Logger } from '../util/errors.js';
import type { RealtimeWakeService } from './realtime.js';
import { NoopRealtimeWakeService } from './realtime.js';

const AgentReconcileResponseSchema = z.object({
  turnId: z.string().optional(),
  status: z.enum(['complete', 'error']),
  reconciledAgentSeq: z.number().int().min(0).nullable().optional(),
  execution: z
    .object({
      outcome: z.enum(['succeeded', 'failed', 'interrupted', 'none']),
      eventId: z.string().min(1).nullable(),
    })
    .optional(),
  opencodeEndCursor: DurableCursorSchema.nullable().optional(),
  watermark: z.string().nullable().optional(),
  activeExecution: z.boolean().optional(),
  logSynced: z.boolean().optional(),
  recoveryRequired: z.boolean().optional(),
  reason: z.string().nullable().optional(),
  error: z
    .object({ code: z.string().min(1), message: z.string() })
    .nullable()
    .optional(),
});

export interface ReconcileTurnInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: string;
  readonly failureReason?: FailureReason;
  readonly details?: Record<string, unknown>;
  readonly terminalTurn?: boolean;
}

export interface ReconcileTurnResult {
  readonly turnId: string;
  readonly reconciliationState: 'complete' | 'error';
  readonly turnStatus: string;
  readonly lastSeq: number;
  readonly cursorConfirmed: boolean;
  readonly recoveryRequired: boolean;
  readonly reconciledAgentSeq: number | null;
  readonly opencodeEndCursor: { aggregateID: string; seq: number } | null;
  readonly watermark: string | null;
  readonly activeExecution: boolean;
  readonly logSynced: boolean;
  readonly executionOutcome: 'succeeded' | 'failed' | 'interrupted' | 'none';
  readonly executionEventId: string | null;
  readonly errorCode: string | null;
}

export interface TurnReconciliationCoordinatorOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly realtime?: RealtimeWakeService;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

interface ReconcileContext {
  session: ManagedSessionRow;
  turn: TurnRow;
  runtime: RuntimeRow | null;
}

/**
 * Control Plane side of quarantine reconciliation. Used when volatile event
 * loss is suspected (overflow markers, missing terminal durable cursor) or by
 * lifecycle workers. It asks the runtime-agent to drain the durable log and
 * records the result in turn_reconciliations without polluting the public
 * journal with drain events.
 */
export class TurnReconciliationCoordinator {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly realtime: RealtimeWakeService;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly logger: Logger;
  private readonly repository: ReconciliationRepository;

  constructor(options: TurnReconciliationCoordinatorOptions) {
    this.db = options.db;
    this.config = options.config;
    this.realtime = options.realtime ?? new NoopRealtimeWakeService();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs =
      options.timeoutMs ??
      options.config.agentCallbackTimeoutMs ??
      Math.min(15_000, options.config.promptReconcileTimeoutMs ?? 300_000);
    this.logger = options.logger ?? silentLogger;
    this.repository = new ReconciliationRepository(options.db, {
      journalTtlHours: options.config.journalTtlHours,
    });
  }

  private async loadContext(input: ReconcileTurnInput): Promise<ReconcileContext | null> {
    return withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        );
      const session = sessionRows[0];
      if (!session) return null;
      const turnRows = await tx
        .select()
        .from(turns)
        .where(
          and(
            eq(turns.id, input.turnId),
            eq(turns.ownerId, input.ownerId),
            eq(turns.sessionId, input.sessionId),
          ),
        );
      const turn = turnRows[0];
      if (!turn) return null;
      const runtimeId = session.currentRuntimeId ?? turn.runtimeId;
      const runtimeRows = runtimeId
        ? await tx
            .select()
            .from(runtimes)
            .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, input.ownerId)))
        : [];
      return { session, turn, runtime: runtimeRows[0] ?? null };
    });
  }

  private async requestAgentReconcile(
    context: ReconcileContext,
    input: ReconcileTurnInput,
  ): Promise<{
    ok: boolean;
    body: z.infer<typeof AgentReconcileResponseSchema> | null;
    errorCode: string | null;
  }> {
    const runtime = context.runtime;
    if (!runtime || runtime.agentEndpoint === null) {
      return { ok: false, body: null, errorCode: 'RUNTIME_NOT_CURRENT' };
    }
    const token = deriveRuntimeToken(
      this.config.runtimeTokenSecret,
      context.session.id,
      runtime.generation,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        `${runtime.agentEndpoint.replace(/\/+$/, '')}/internal/turns/${encodeURIComponent(input.turnId)}/reconcile`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            sessionId: input.sessionId,
            runtimeGeneration: runtime.generation,
            interruptActiveExecution: true,
            reason: input.reason,
          }),
          signal: controller.signal,
        },
      );
      const text = await response.text();
      let parsed: unknown = undefined;
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = undefined;
        }
      }
      if (!response.ok) {
        const code =
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof (parsed as Record<string, unknown>).code === 'string'
            ? String((parsed as Record<string, unknown>).code)
            : `AGENT_RECONCILE_HTTP_${response.status}`;
        return { ok: false, body: null, errorCode: code };
      }
      const validated = AgentReconcileResponseSchema.safeParse(parsed);
      if (!validated.success) {
        return { ok: false, body: null, errorCode: 'AGENT_RECONCILE_INVALID_RESPONSE' };
      }
      return { ok: true, body: validated.data, errorCode: null };
    } catch {
      return {
        ok: false,
        body: null,
        errorCode: controller.signal.aborted ? 'AGENT_RECONCILE_TIMEOUT' : 'AGENT_RECONCILE_FAILED',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private toResult(input: {
    turnId: string;
    reconciliation: TurnReconciliationRow;
    turn: TurnRow;
    cursorConfirmed: boolean;
    recoveryRequired: boolean;
    reconciledAgentSeq: number | null;
    endCursor: { aggregateID: string; seq: number } | null;
    watermark: string | null;
    activeExecution: boolean;
    logSynced: boolean;
    executionOutcome: 'succeeded' | 'failed' | 'interrupted' | 'none';
    executionEventId: string | null;
    errorCode: string | null;
  }): ReconcileTurnResult {
    return {
      turnId: input.turnId,
      reconciliationState: input.reconciliation.state as 'complete' | 'error',
      turnStatus: input.turn.status,
      lastSeq: Math.max(0, input.turn.lastSeq),
      cursorConfirmed: input.cursorConfirmed,
      recoveryRequired: input.recoveryRequired,
      reconciledAgentSeq: input.reconciledAgentSeq,
      opencodeEndCursor: input.endCursor,
      watermark: input.watermark,
      activeExecution: input.activeExecution,
      logSynced: input.logSynced,
      executionOutcome: input.executionOutcome,
      executionEventId: input.executionEventId,
      errorCode: input.errorCode,
    };
  }

  async reconcileTurn(input: ReconcileTurnInput): Promise<ReconcileTurnResult> {
    const context = await this.loadContext(input);
    if (!context) {
      throw new Error('Turn not found for reconciliation');
    }

    const existing = await this.repository.get(input.ownerId, input.turnId);
    if (existing && (existing.state === 'complete' || existing.state === 'error')) {
      const details = existing.details ?? {};
      return this.toResult({
        turnId: input.turnId,
        reconciliation: existing,
        turn: context.turn,
        cursorConfirmed: existing.state === 'complete',
        recoveryRequired: existing.state === 'error',
        reconciledAgentSeq: existing.reconciledAgentSeq ?? null,
        endCursor: existing.endCursor ?? null,
        watermark: typeof details.watermark === 'string' ? details.watermark : null,
        activeExecution: details.activeExecution === true,
        logSynced: details.logSynced === true,
        executionOutcome:
          details.executionOutcome === 'succeeded' ||
          details.executionOutcome === 'failed' ||
          details.executionOutcome === 'interrupted'
            ? details.executionOutcome
            : 'none',
        executionEventId:
          typeof details.executionEventId === 'string' ? details.executionEventId : null,
        errorCode: typeof details.errorCode === 'string' ? details.errorCode : null,
      });
    }

    await this.repository.begin({
      ownerId: input.ownerId,
      turnId: input.turnId,
      sessionId: input.sessionId,
      reason: input.reason,
      details: input.details ?? null,
      reconcileDeadline: new Date(Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000)),
    });

    const agent = await this.requestAgentReconcile(context, input);
    const body = agent.body;
    const rawEndCursor =
      body?.opencodeEndCursor !== null && body?.opencodeEndCursor !== undefined
        ? body.opencodeEndCursor
        : null;
    const expectedOpencodeSessionId = context.session.opencodeSessionId;
    const cursorAggregateMatches =
      rawEndCursor === null ||
      expectedOpencodeSessionId === null ||
      rawEndCursor.aggregateID === expectedOpencodeSessionId;
    const cursorConfirmed =
      agent.ok &&
      body !== null &&
      body.status === 'complete' &&
      body.logSynced === true &&
      body.activeExecution !== true &&
      rawEndCursor !== null &&
      cursorAggregateMatches;
    const endCursor = cursorAggregateMatches ? rawEndCursor : null;
    const execution = body?.execution ?? { outcome: 'none' as const, eventId: null };
    const errorCode = agent.ok
      ? cursorAggregateMatches
        ? (body?.error?.code ?? null)
        : 'OPENCODE_SESSION_MISMATCH'
      : (agent.errorCode ?? 'AGENT_RECONCILE_FAILED');
    const failureReason = input.failureReason ?? 'journal_sync_failed';
    const details: Record<string, unknown> = {
      ...(input.details ?? {}),
      agentStatus: body?.status ?? 'unavailable',
      reconciledAgentSeq: body?.reconciledAgentSeq ?? null,
      watermark: body?.watermark ?? null,
      activeExecution: body?.activeExecution ?? false,
      logSynced: body?.logSynced ?? false,
      executionOutcome: execution.outcome,
      executionEventId: execution.eventId,
      errorCode,
    };

    let completed;
    try {
      completed = await this.repository.complete({
        ownerId: input.ownerId,
        turnId: input.turnId,
        cursorConfirmed,
        endCursor,
        reconciledAgentSeq: body?.reconciledAgentSeq ?? null,
        details,
        terminalTurn:
          input.terminalTurn === false
            ? null
            : {
                status: 'failed',
                failureReason,
                failureDetail: {
                  code: failureReason,
                  reason: input.reason,
                  ...(errorCode === null ? {} : { reconcileError: errorCode }),
                  ...(body?.execution === undefined ? {} : { execution: body.execution }),
                },
              },
      });
    } catch (error) {
      const existingAfter = await this.repository.get(input.ownerId, input.turnId);
      if (
        existingAfter &&
        (existingAfter.state === 'complete' || existingAfter.state === 'error')
      ) {
        const latestTurn = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
          const rows = await tx
            .select()
            .from(turns)
            .where(and(eq(turns.id, input.turnId), eq(turns.ownerId, input.ownerId)));
          return rows[0] ?? context.turn;
        });
        return this.toResult({
          turnId: input.turnId,
          reconciliation: existingAfter,
          turn: latestTurn,
          cursorConfirmed: existingAfter.state === 'complete',
          recoveryRequired: existingAfter.state === 'error',
          reconciledAgentSeq: existingAfter.reconciledAgentSeq ?? null,
          endCursor: existingAfter.endCursor ?? null,
          watermark: body?.watermark ?? null,
          activeExecution: body?.activeExecution ?? false,
          logSynced: body?.logSynced ?? false,
          executionOutcome: execution.outcome,
          executionEventId: execution.eventId,
          errorCode: errorCode ?? safeErrorSummary(error),
        });
      }
      throw error;
    }

    const lastSeq = Math.max(0, completed.turn.lastSeq);
    try {
      await this.realtime.publishWake({ turnId: input.turnId, lastSeq });
    } catch (error) {
      this.logger.warn?.('reconcile_realtime_publish_failed', {
        turnId: input.turnId,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }

    return this.toResult({
      turnId: input.turnId,
      reconciliation: completed.reconciliation,
      turn: completed.turn,
      cursorConfirmed,
      recoveryRequired: !cursorConfirmed,
      reconciledAgentSeq: body?.reconciledAgentSeq ?? null,
      endCursor,
      watermark: body?.watermark ?? null,
      activeExecution: body?.activeExecution ?? false,
      logSynced: body?.logSynced ?? false,
      executionOutcome: execution.outcome,
      executionEventId: execution.eventId,
      errorCode,
    });
  }
}
