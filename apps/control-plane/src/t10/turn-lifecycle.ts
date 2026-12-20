import { and, eq, sql } from 'drizzle-orm';
import type { FailureReason, TurnStatus } from '@cloud-opencode/contracts';
import {
  JournalWriter,
  acquireJournalLocks,
  turns,
  withAppOwnerScope,
  type Db,
  type TurnRow,
} from '@cloud-opencode/db';
import type { ControlPlaneConfig } from '../config.js';
import { silentLogger, type Logger } from '../util/errors.js';
import type { RealtimeWakeService } from '../t09/realtime.js';
import { NoopRealtimeWakeService } from '../t09/realtime.js';
import { TurnReconciliationCoordinator, type ReconcileTurnResult } from '../t09/reconcile.js';

export interface TurnLifecycleOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly realtime?: RealtimeWakeService;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

export interface ReconcileAndTerminalizeInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: string;
  /**
   * `failure` is a Control-Plane initiated failure (quarantine drain then
   * stop runtime before terminalizing). `abort` is a user/delete abort whose
   * terminal outcome follows the observed execution result.
   */
  readonly terminateAs: 'abort' | 'failure';
  readonly failureReason?: FailureReason;
  readonly executionFailureReason?: FailureReason;
  readonly details?: Record<string, unknown>;
  /**
   * Runs after quarantine drain (or observation) and before the terminal
   * journal commit. Used to stop the old Runtime before releasing the Turn.
   */
  readonly beforeTerminal?: (result: ReconcileTurnResult) => Promise<void>;
  readonly onUnconfirmed?: (result: ReconcileTurnResult) => Promise<void>;
}

export interface ReconcileAndTerminalizeResult {
  readonly turnId: string;
  readonly status: TurnStatus;
  readonly lastSeq: number;
  readonly cursorConfirmed: boolean;
  readonly recoveryRequired: boolean;
  readonly reconciliationState: 'complete' | 'error';
  readonly executionOutcome: 'succeeded' | 'failed' | 'interrupted' | 'none';
  readonly opencodeEndCursor: { aggregateID: string; seq: number } | null;
  readonly applied: boolean;
  readonly ignored: boolean;
  readonly turn: TurnRow;
}

function isActive(status: string): boolean {
  return status === 'pending' || status === 'running' || status === 'aborting';
}

export class TurnLifecycleService {
  readonly coordinator: TurnReconciliationCoordinator;
  private readonly db: Db;
  private readonly realtime: RealtimeWakeService;
  private readonly logger: Logger;
  private readonly journalWriter: JournalWriter;

  constructor(options: TurnLifecycleOptions) {
    this.db = options.db;
    this.realtime = options.realtime ?? new NoopRealtimeWakeService();
    this.logger = options.logger ?? silentLogger;
    this.coordinator = new TurnReconciliationCoordinator({
      db: options.db,
      config: options.config,
      realtime: this.realtime,
      logger: this.logger,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    this.journalWriter = new JournalWriter(options.db, {
      journalTtlHours: options.config.journalTtlHours,
    });
  }

  private async wake(turnId: string, lastSeq: number): Promise<void> {
    try {
      await this.realtime.publishWake({ turnId, lastSeq });
    } catch (error) {
      this.logger.warn?.('turn_lifecycle_wake_failed', {
        turnId,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  async ensureReconcileDeadline(input: {
    ownerId: string;
    sessionId: string;
    turnId: string;
    deadline: Date;
    runtimeId?: string | null;
  }): Promise<TurnRow | null> {
    return withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const locks = await acquireJournalLocks(tx, {
        ownerId: input.ownerId,
        turnId: input.turnId,
        sessionId: input.sessionId,
        runtimeId: input.runtimeId ?? null,
      });
      if (!isActive(locks.turn.status)) return locks.turn;
      const rows = await tx
        .update(turns)
        .set({
          reconcileDeadline: sql`coalesce(${turns.reconcileDeadline}, ${input.deadline.toISOString()}::timestamptz)`,
          updatedAt: new Date(),
        })
        .where(and(eq(turns.id, input.turnId), eq(turns.ownerId, input.ownerId)))
        .returning();
      return rows[0] ?? locks.turn;
    });
  }

  /**
   * Run quarantine reconciliation through the runtime-agent (or accept an
   * existing terminal reconciliation), optionally stop the old Runtime, then
   * settle the Turn terminal event with the shared terminal CAS.
   */
  async reconcileAndTerminalize(
    input: ReconcileAndTerminalizeInput,
  ): Promise<ReconcileAndTerminalizeResult> {
    const reconciled = await this.coordinator.reconcileTurn({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      reason: input.reason,
      ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
      ...(input.details === undefined ? {} : { details: input.details }),
      terminalTurn: false,
    });

    const unconfirmed = reconciled.reconciliationState !== 'complete';
    const cursorConfirmed = reconciled.reconciliationState === 'complete';
    if (unconfirmed) {
      await input.onUnconfirmed?.(reconciled);
    }
    if (input.terminateAs === 'failure' || unconfirmed) {
      await input.beforeTerminal?.(reconciled);
    }

    let status: TurnStatus;
    let failureReason: FailureReason | null = null;
    let failureDetail: Record<string, unknown> | null = null;
    const detailCode =
      typeof input.details?.code === 'string' && input.details.code.length > 0
        ? input.details.code
        : null;
    if (unconfirmed) {
      failureReason = input.failureReason ?? 'internal_error';
      status = 'failed';
      failureDetail = {
        ...(input.details ?? {}),
        code: detailCode ?? failureReason,
        reason: input.reason,
        recoveryRequired: true,
        ...(reconciled.errorCode === null ? {} : { reconcileError: reconciled.errorCode }),
      };
    } else if (input.terminateAs === 'failure') {
      failureReason = input.failureReason ?? 'journal_sync_failed';
      status = 'failed';
      failureDetail = {
        ...(input.details ?? {}),
        code: detailCode ?? failureReason,
        reason: input.reason,
        ...(reconciled.errorCode === null ? {} : { reconcileError: reconciled.errorCode }),
      };
    } else if (reconciled.executionOutcome === 'succeeded') {
      status = 'completed';
    } else if (reconciled.executionOutcome === 'failed') {
      status = 'failed';
      failureReason = input.executionFailureReason ?? 'internal_error';
      failureDetail = {
        ...(input.details ?? {}),
        code: failureReason,
        reason: input.reason,
        executionEventId: reconciled.executionEventId,
      };
    } else {
      status = 'aborted';
    }

    const terminal = await this.journalWriter.appendTerminal({
      ownerId: input.ownerId,
      turnId: input.turnId,
      sessionId: input.sessionId,
      status,
      ...(failureReason === null ? {} : { failureReason }),
      ...(failureDetail === null ? {} : { failureDetail }),
      endedAt: new Date(),
      ...(cursorConfirmed && reconciled.opencodeEndCursor !== null
        ? { opencodeEndCursor: reconciled.opencodeEndCursor }
        : {}),
    });
    if (terminal.applied) {
      await this.wake(input.turnId, terminal.lastSeq);
    }
    return {
      turnId: input.turnId,
      status: terminal.turn.status as TurnStatus,
      lastSeq: terminal.lastSeq,
      cursorConfirmed,
      recoveryRequired: !cursorConfirmed,
      reconciliationState: reconciled.reconciliationState,
      executionOutcome: reconciled.executionOutcome,
      opencodeEndCursor: reconciled.opencodeEndCursor,
      applied: terminal.applied,
      ignored: terminal.ignored,
      turn: terminal.turn,
    };
  }
}
