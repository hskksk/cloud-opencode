import {
  DurableCursorSchema,
  EventBatchRequestSchema,
  HeartbeatRequestSchema,
  IdleRequestSchema,
  MessageListSchema,
  OpencodeSessionIdSchema,
  PromptAcceptedRequestSchema,
  RuntimeReadyRequestSchema,
  EventIdSchema,
  TurnIdSchema,
  isOpencodeExecutionTerminalType,
  type EventBatchRequest,
  type MessageList,
  type EventBatchResponse,
  type OpencodeEventEnvelope,
  type PromptAcceptedAction,
  type PromptAcceptedResponse,
  type ScopedFinalizeResponse,
  type ScopedRecoveryRequest,
  type ScopedTurnBootstrap,
} from '@cloud-opencode/contracts';
import {
  OpenCodeAdapterError,
  isOpenCodeAdapterError,
  parseModelRef,
  type OpenCodeDurableLogResult,
  type OpenCodeModelInput,
  type OpenCodePermissionRule,
  type OpenCodeTurnTerminal,
  type OpenCodeV2Adapter,
  type OpenCodeV2Event,
  type TurnEventCorrelator,
} from '@cloud-opencode/opencode-adapter';
import {
  type InterruptResponse,
  type ReconcileRequestBody,
  type RuntimeClaims,
  type TurnCommandRequest,
  type TurnCommandResponse,
} from '../api-schemas.js';
import type { RuntimeAgentConfig } from '../config.js';
import type { AgentCursor, AgentTerminalCursor } from '../cursor.js';
import type { DriveStore } from '../drive.js';
import { RuntimeAgentError, isRuntimeAgentError } from '../errors.js';
import { opencodeDatabasePath, verifyOpencodeDatabase } from '../opencode/database.js';
import {
  NodeGitCommandRunner,
  ensureWorkspaceFromMeta,
  type GitCommandRunner,
} from '../git-clone.js';
import {
  latestDurableCursorOfEvents,
  appendSpoolEvent,
  lastAgentSeqOf,
  normalizeOpencodeEvent,
  parseSpoolContent,
  readAckFile,
  readSpoolEvents,
  readTurnState,
  toAgentEvent,
  writeAckFile,
  writeTurnState,
  type SpoolEvent,
} from '../journal/spool.js';
import {
  readSessionState,
  writeSessionState,
  type SessionState,
} from '../journal/session-state.js';
import type { DriveMeta } from '../meta.js';
import { readDriveMeta, writeDriveMeta } from '../meta.js';
import {
  type ReconciliationRecord,
  type TurnState,
  type TurnStateStatus,
  TurnStateSchema,
} from '../journal/turn-state.js';
import type { OpenCodeProcessController } from '../opencode/process.js';
import { waitForOpencodeReady } from '../opencode/process.js';
import { OpenCodeEventSubscription } from '../opencode/event-subscription.js';
import { createDrivePaths, type DrivePaths } from '../paths.js';
import {
  ControlPlaneHttpError,
  isControlPlaneHttpError,
  type ControlPlaneClient,
} from '../cp/client.js';
import { AsyncMutex, delay, delayAbortable, isRecord } from '../util/async.js';

export const DEFAULT_OPENCODE_SESSION_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'deny' },
];

export type AgentPhase = 'starting' | 'running' | 'preparing' | 'finalizing' | 'stopped';

export interface RuntimeAgentDeps {
  readonly store: DriveStore;
  readonly adapter: OpenCodeV2Adapter;
  readonly opencodeProcess: OpenCodeProcessController;
  readonly controlPlane: ControlPlaneClient;
  readonly now?: () => Date;
  readonly gitRunner?: GitCommandRunner;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly sessionPermissions?: readonly OpenCodePermissionRule[];
  readonly onFinalize?: () => void | Promise<void>;
  /** Optional observer for raw OpenCode events (debugging / local tooling). */
  readonly onOpencodeEvent?: (event: OpenCodeV2Event) => void;
}

export interface AgentStatus {
  readonly status: string;
  readonly phase: AgentPhase;
  readonly ready: boolean;
  readonly opencodeReady: boolean;
  readonly opencode: {
    readonly ready: boolean;
    readonly version?: string;
    readonly pid?: number;
  };
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly runtimeGeneration: number;
  readonly turnId?: string;
  readonly activeTurnId: string | null;
  readonly activeTurn: {
    readonly turnId: string;
    readonly status: TurnStateStatus;
    readonly promptAccepted: boolean;
    readonly lastAgentSeq: number;
    readonly ackAgentSeq: number;
    readonly pendingEvents: number;
  } | null;
  readonly spool: {
    readonly lastAgentSeq: number;
    readonly pendingEvents: number;
  };
  readonly ack: { readonly agentSeq: number } | null;
  readonly shutdown: {
    readonly state: AgentPhase;
    readonly preparing: boolean;
    readonly finalizing: boolean;
  };
  readonly recoveryRequired: boolean;
  readonly cloneState: DriveMeta['cloneState'] | null;
  readonly opencodeFailure: string | null;
}

export interface ReconcileResponse {
  readonly turnId: string;
  readonly status: 'complete' | 'error';
  readonly reconciledAgentSeq: number | null;
  readonly execution: ReconciliationRecord['execution'];
  readonly opencodeEndCursor: AgentCursor | null;
  readonly watermark: string | null;
  readonly activeExecution: boolean;
  readonly logSynced: boolean;
  readonly recoveryRequired: boolean;
  readonly reason: string | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

interface TurnContext {
  readonly state: TurnState;
  readonly spool: SpoolEvent[];
  readonly acceptedEventIds: Set<string>;
  ackAgentSeq: number;
  correlator: TurnEventCorrelator;
  readonly mutex: AsyncMutex;
  acceptingEvents: boolean;
  quarantineMode: boolean;
  promptInFlight: boolean;
  promptAbort: AbortController | null;
  promptSettled: Promise<void> | null;
  resolvePromptSettled: (() => void) | null;
  promptAbortTask: Promise<void> | null;
  senderTimer: ReturnType<typeof setTimeout> | null;
  senderRunning: boolean;
  senderRequested: boolean;
  readonly senderAbort: AbortController;
  terminalSyncPromise: Promise<void> | null;
  quarantineDrainPromise: Promise<ReconciliationRecord> | null;
  awaitingAcceptedPromise: Promise<PromptAcceptedResolution> | null;
  activeSendAbort: AbortController | null;
}

interface PromptAcceptedResolution {
  readonly action: PromptAcceptedAction | null;
  readonly quarantinedBeforeCommit: boolean;
  readonly interrupted?: boolean;
  readonly reconciliation?: ReconcileResponse;
}

interface DurableLogAnalysis {
  readonly durable: OpenCodeDurableLogResult;
  readonly correlator: TurnEventCorrelator;
  readonly terminal: OpenCodeTurnTerminal | null;
  readonly syntheticTerminal: { outcome: 'interrupted'; eventId: string } | null;
  readonly execution: ReconciliationRecord['execution'];
  readonly activeExecution: boolean;
  readonly reconciledAgentSeq: number | null;
}

interface EmissionResult {
  readonly accepted: boolean;
  readonly terminalNew: boolean;
  readonly pendingEvents: number;
  readonly pendingBytes: number;
}

const UNRESOLVED_STATUSES = new Set<TurnStateStatus>([
  'intent',
  'prompting',
  'awaiting_accepted',
  'accepted',
  'terminal_pending',
  'terminal_synced',
  'quarantine_pending',
  'quarantine_error',
]);

function isUnresolvedStatus(status: TurnStateStatus): boolean {
  return UNRESOLVED_STATUSES.has(status);
}

function isQuarantineStatus(status: TurnStateStatus): boolean {
  return (
    status === 'quarantine_pending' ||
    status === 'quarantine_complete' ||
    status === 'quarantine_error'
  );
}

function isAcceptedStatus(status: TurnStateStatus): boolean {
  return status === 'accepted' || status === 'terminal_pending' || status === 'terminal_synced';
}

function isIngestStatus(status: TurnStateStatus): boolean {
  return (
    status === 'prompting' ||
    status === 'awaiting_accepted' ||
    status === 'accepted' ||
    status === 'terminal_pending' ||
    status === 'terminal_synced'
  );
}

function hasActiveExecutionInEvents(events: readonly { readonly type?: unknown }[]): boolean {
  let active = false;
  for (const event of events) {
    const type = event.type;
    if (typeof type !== 'string') continue;
    if (type === 'session.execution.started') {
      active = true;
    } else if (isOpencodeExecutionTerminalType(type)) {
      active = false;
    }
  }
  return active;
}

function plainCursor(cursor: { aggregateID: string; seq: number }): AgentCursor {
  return { aggregateID: cursor.aggregateID, seq: cursor.seq };
}

function safeFailureCode(error: unknown): { code: string; message: string } {
  if (isOpenCodeAdapterError(error)) {
    return { code: error.code, message: 'OpenCode operation failed' };
  }
  if (isControlPlaneHttpError(error)) {
    return { code: error.code, message: 'Control plane callback failed' };
  }
  if (isRuntimeAgentError(error)) {
    return { code: error.code, message: error.detail ?? error.message };
  }
  return { code: 'INTERNAL_ERROR', message: 'Runtime agent operation failed' };
}

export class RuntimeAgentService {
  readonly config: RuntimeAgentConfig;
  readonly deps: RuntimeAgentDeps;
  readonly paths: DrivePaths;

  private readonly now: () => Date;
  private readonly gitRunner: GitCommandRunner;
  private readonly sessionPermissions: readonly OpenCodePermissionRule[];
  private readonly startedAt: Date;
  private readonly turnStartMutex = new AsyncMutex();
  private readonly sessionMutex = new AsyncMutex();
  private readonly bootstrapGate: Promise<void>;
  private resolveBootstrapGate: () => void = () => undefined;

  private phase: AgentPhase = 'starting';
  private prepareRequested = false;
  private scopedDeadlineMs = Infinity;
  private scopedMonotonicDeadlineMs = Infinity;
  private scopedDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private scopedCancelled = false;
  private scopedInterrupt: Promise<InterruptResponse> | null = null;
  private meta: DriveMeta | null = null;
  private sessionState!: SessionState;
  private lastActivityAt!: Date;
  private opencodeReady = false;
  private opencodeVersion: string | null = null;
  private opencodeFailure: string | null = null;
  private activeTurnId: string | null = null;
  private bootstrapped = false;
  private subscription: OpenCodeEventSubscription | null = null;
  private contexts = new Map<string, TurnContext>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private readySent = false;
  private readyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readyRetryCount = 0;
  private idleNotified = false;
  private lastHeartbeatAt: Date | null = null;
  private finalizePromise: Promise<ScopedFinalizeResponse | { ok: true }> | null = null;

  constructor(config: RuntimeAgentConfig, deps: RuntimeAgentDeps) {
    this.config = config;
    this.deps = deps;
    this.paths = createDrivePaths(config.driveRoot);
    this.now = deps.now ?? (() => new Date());
    this.gitRunner = deps.gitRunner ?? new NodeGitCommandRunner();
    this.sessionPermissions = deps.sessionPermissions ?? DEFAULT_OPENCODE_SESSION_PERMISSIONS;
    this.startedAt = this.now();
    if (config.scopedTurn) {
      this.scopedDeadlineMs = Date.parse(config.scopedTurn.deadlineAt);
      this.scopedMonotonicDeadlineMs =
        performance.now() + Math.max(0, this.scopedDeadlineMs - this.startedAt.getTime());
    }
    this.bootstrapGate = new Promise<void>((resolve) => {
      this.resolveBootstrapGate = resolve;
    });
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private isStoppingPhase(): boolean {
    return this.phase === 'preparing' || this.phase === 'finalizing' || this.phase === 'stopped';
  }

  private async updateSessionStateLocked(mutator: (state: SessionState) => void): Promise<void> {
    await this.sessionMutex.run(async () => {
      mutator(this.sessionState);
      this.sessionState.updatedAt = this.nowIso();
      await writeSessionState(this.deps.store, this.paths, this.sessionState);
    });
  }

  private createCorrelator(
    state: Pick<
      TurnState,
      'turnId' | 'opencodeSessionId' | 'opencodeUserMessageId' | 'startCursor'
    >,
  ): TurnEventCorrelator {
    return this.deps.adapter.createTurnCorrelator({
      sessionId: state.opencodeSessionId,
      turnId: state.turnId,
      opencodeUserMessageId: state.opencodeUserMessageId,
      startCursor: state.startCursor,
    });
  }

  private createContext(
    state: TurnState,
    spool: SpoolEvent[],
    ackAgentSeq: number,
    correlator: TurnEventCorrelator,
    acceptedEventIds: Set<string>,
  ): TurnContext {
    return {
      state,
      spool,
      acceptedEventIds,
      ackAgentSeq,
      correlator,
      mutex: new AsyncMutex(),
      acceptingEvents: false,
      quarantineMode: false,
      promptInFlight: false,
      promptAbort: null,
      promptSettled: null,
      resolvePromptSettled: null,
      promptAbortTask: null,
      senderTimer: null,
      senderRunning: false,
      senderRequested: false,
      senderAbort: new AbortController(),
      terminalSyncPromise: null,
      quarantineDrainPromise: null,
      awaitingAcceptedPromise: null,
      activeSendAbort: null,
    };
  }

  private async loadTurnContext(turnId: string): Promise<TurnContext> {
    const existing = this.contexts.get(turnId);
    if (existing !== undefined) {
      return existing;
    }
    const state = await readTurnState(this.deps.store, this.paths, turnId);
    if (state === null) {
      throw new RuntimeAgentError('TURN_NOT_FOUND', 'Turn not found');
    }
    const spool = await readSpoolEvents(this.deps.store, this.paths, turnId);
    const ack = await readAckFile(this.deps.store, this.paths, turnId);
    const correlator = this.createCorrelator(state);
    const acceptedEventIds = new Set<string>();
    for (const record of spool) {
      acceptedEventIds.add(record.eventId);
      if (state.syntheticTerminal && record.eventId === state.terminal?.eventId) {
        continue;
      }
      try {
        correlator.ingest(record.rawEvent as unknown as OpenCodeV2Event);
      } catch {
        // Historical malformed spool lines stay on disk for diagnostics.
      }
    }
    if (state.promptAccepted) {
      correlator.markPromptAccepted();
    }
    const ctx = this.createContext(
      state,
      spool,
      ack?.ackAgentSeq ?? -1,
      correlator,
      acceptedEventIds,
    );
    const quarantined = isQuarantineStatus(state.status) || state.status === 'failed_before_prompt';
    ctx.quarantineMode = quarantined || state.status === 'quarantine_complete';
    ctx.acceptingEvents = !quarantined && isIngestStatus(state.status);
    this.contexts.set(turnId, ctx);
    return ctx;
  }

  // ---------------------------------------------------------------------------
  // Startup / recovery / shutdown
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    this.phase = 'starting';
    this.sessionState = await readSessionState(
      this.deps.store,
      this.paths,
      this.config.sessionId,
      this.nowIso(),
    );
    const parsedLastActivity = new Date(this.sessionState.lastActivityAt);
    this.lastActivityAt = Number.isNaN(parsedLastActivity.getTime())
      ? this.now()
      : parsedLastActivity;

    this.meta = await ensureWorkspaceFromMeta({
      store: this.deps.store,
      paths: this.paths,
      expectedSessionId: this.config.sessionId,
      operationId: this.config.operationId ?? this.config.runtimeId,
      git: this.gitRunner,
      ...(this.deps.baseEnv === undefined ? {} : { baseEnv: this.deps.baseEnv }),
      now: this.now,
    });
    if (
      this.meta.opencodeSessionId !== null &&
      this.sessionState.opencodeSessionId !== null &&
      this.meta.opencodeSessionId !== this.sessionState.opencodeSessionId
    ) {
      throw new RuntimeAgentError(
        'OPENCODE_SESSION_MISMATCH',
        'meta.json OpenCode session ID differs from session state',
      );
    }

    const scopedTurn = this.config.scopedTurn;
    if (scopedTurn?.dbDirty) {
      try {
        await verifyOpencodeDatabase(
          opencodeDatabasePath(this.paths.driveRoot),
          scopedTurn.expectedCursor === null &&
            !scopedTurn.recoveryTarget &&
            this.meta.opencodeSessionId === null &&
            this.sessionState.opencodeSessionId === null,
        );
      } catch (error) {
        await this.reportScopedRecoveryFailure(scopedTurn, 'db_corrupt');
        throw new RuntimeAgentError('SESSION_RECOVERY_REQUIRED', 'OpenCode database check failed', {
          cause: error,
        });
      }
    }

    this.deps.opencodeProcess.setUnexpectedExitListener((info) => {
      this.handleOpencodeExit(info);
    });
    this.deps.opencodeProcess.start();
    const info = await waitForOpencodeReady(this.deps.adapter, {
      timeoutMs: this.config.readyTimeoutMs,
      pollIntervalMs: this.config.readyPollIntervalMs,
      isProcessRunning: () => this.deps.opencodeProcess.isRunning(),
    });
    this.opencodeVersion = info.version;
    this.opencodeReady = false;

    this.subscription = new OpenCodeEventSubscription({
      subscribe: (signal) => this.deps.adapter.subscribeEvents({ signal }),
      onEvent: (event) => this.handleLiveEvent(event),
      onConnected: () => this.handleSubscriptionConnected(),
      onDisconnected: () => this.handleSubscriptionDisconnected(),
      reconnectDelayMs: this.config.eventReconnectDelayMs,
    });
    this.subscription.start();
    await this.subscription.waitForConnected(this.config.readyTimeoutMs);

    if (scopedTurn?.dbDirty) await this.recoverScopedDrive(scopedTurn);
    await this.recoverFromDrive();

    this.bootstrapped = true;
    this.resolveBootstrapGate();
    this.opencodeReady = true;
    this.phase = this.prepareRequested ? 'preparing' : 'running';
    this.scheduleScopedDeadline();
    await this.updateSessionStateLocked((state) => {
      state.lastActivityAt = this.lastActivityAt.toISOString();
    });

    const startupMs = Math.max(0, Math.trunc(this.now().getTime() - this.startedAt.getTime()));
    try {
      await this.emitReadyOnce(startupMs);
    } catch {
      this.scheduleReadyRetry(startupMs);
    }
    this.startHeartbeatTimer();
    await this.resumeActiveContextAfterRecovery();
  }

  private handleSubscriptionConnected(): Promise<void> | void {
    if (!this.bootstrapped) {
      return;
    }
    return this.resyncActiveTurnAfterReconnect();
  }

  private handleSubscriptionDisconnected(): void {
    // The stream is volatile; the reconnect handler resyncs from the durable log.
  }

  private handleOpencodeExit(info: { reason: string }): void {
    this.opencodeReady = false;
    this.opencodeFailure = info.reason;
    const activeCtx = this.activeTurnId === null ? undefined : this.contexts.get(this.activeTurnId);
    if (activeCtx === undefined) {
      return;
    }
    if (activeCtx.promptInFlight) {
      activeCtx.promptAbort?.abort();
    }
    if (
      activeCtx.state.promptAccepted &&
      !activeCtx.quarantineMode &&
      (activeCtx.state.terminal === null || activeCtx.state.terminalCursor === null)
    ) {
      void this.markQuarantine(activeCtx, 'opencode_process_exited').catch(() => undefined);
    }
  }

  private scopedRecoveryIdentity(scoped: ScopedTurnBootstrap) {
    return {
      sessionId: this.config.sessionId,
      runtimeGeneration: this.config.runtimeGeneration,
      turnId: scoped.turnId,
      recoverTurnId: scoped.recoveryTarget?.turnId ?? null,
    };
  }

  private async sendScopedRecovery(body: ScopedRecoveryRequest) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.deps.controlPlane.recoveryComplete(this.config.runtimeId, body);
      } catch (error) {
        if (
          attempt >= this.config.callbackMaxAttempts ||
          (isControlPlaneHttpError(error) && !error.retryable)
        )
          throw error;
        await delay(this.config.callbackRetryDelayMs);
      }
    }
  }

  private async reportScopedRecoveryFailure(
    scoped: ScopedTurnBootstrap,
    errorCode: 'db_corrupt' | 'session_mismatch' | 'cursor_unconfirmed',
  ): Promise<void> {
    await this.updateSessionStateLocked((session) => {
      session.recoveryRequired = true;
    });
    try {
      await this.sendScopedRecovery({ ...this.scopedRecoveryIdentity(scoped), errorCode });
    } catch {
      // The CP still has the dirty flag and the startup deadline if the callback was unreachable.
    }
  }

  private observedScopedCursor(
    log: OpenCodeDurableLogResult,
    opencodeSessionId: string,
  ): AgentCursor {
    const item = log.items.find((item) => item.type === 'log.synced');
    const cursor = DurableCursorSchema.safeParse(item);
    if (!cursor.success || cursor.data.aggregateID !== opencodeSessionId) {
      throw new RuntimeAgentError(
        'SESSION_RECOVERY_REQUIRED',
        'OpenCode log lacks an explicit synchronized cursor',
      );
    }
    return plainCursor(cursor.data);
  }

  private async recoverScopedDrive(scoped: ScopedTurnBootstrap): Promise<void> {
    const expectedCursor = scoped.expectedCursor ?? null;
    const target = scoped.recoveryTarget;
    const opencodeSessionId = scoped.opencodeSessionId ?? this.meta?.opencodeSessionId;
    try {
      if (
        !opencodeSessionId ||
        (this.meta?.opencodeSessionId && this.meta.opencodeSessionId !== opencodeSessionId)
      ) {
        throw new RuntimeAgentError(
          'OPENCODE_SESSION_MISMATCH',
          'Scoped recovery session does not match Drive metadata',
        );
      }
      if (this.meta?.opencodeSessionId === null && !expectedCursor && !target) {
        await this.deps.adapter.ensureSession({
          id: opencodeSessionId,
          directory: this.paths.workspacePath,
          permissions: this.sessionPermissions,
        });
      } else {
        await this.deps.adapter.verifySession({
          sessionId: opencodeSessionId,
          directory: this.paths.workspacePath,
        });
      }

      let endCursor: AgentCursor | null = null;
      let reconciledAgentSeq: number | null = null;
      if (target) {
        const state = await readTurnState(this.deps.store, this.paths, target.turnId);
        const rawSpool = await this.deps.store.readFile(this.paths.eventsPath(target.turnId));
        const spool =
          rawSpool === null
            ? []
            : parseSpoolContent(rawSpool.endsWith('\n') ? rawSpool : rawSpool + '\n');
        const ack = await readAckFile(this.deps.store, this.paths, target.turnId);
        if (
          target.turnId === scoped.turnId ||
          !state ||
          state.sessionId !== this.config.sessionId ||
          state.runtimeGeneration !== target.runtimeGeneration ||
          state.opencodeSessionId !== opencodeSessionId ||
          state.opencodeUserMessageId !== target.opencodeUserMessageId ||
          state.startCursor?.aggregateID !== target.startCursor?.aggregateID ||
          state.startCursor?.seq !== target.startCursor?.seq ||
          spool.some(
            (event, index) => event.turnId !== target.turnId || event.agentSeq !== index,
          ) ||
          lastAgentSeqOf(spool) < target.lastAcknowledgedAgentSeq ||
          (ack !== null &&
            (ack.turnId !== target.turnId || ack.ackAgentSeq > target.lastAcknowledgedAgentSeq))
        ) {
          throw new RuntimeAgentError(
            'SESSION_RECOVERY_REQUIRED',
            'Old Turn recovery state is inconsistent',
          );
        }
        const ctx = await this.loadTurnContext(target.turnId);
        const record = await this.runQuarantineDrain(ctx, {
          reason: 'scoped_startup_recovery',
          interruptActiveExecution: true,
        });
        if (
          record.status !== 'complete' ||
          !record.opencodeEndCursor ||
          (record.execution.outcome === 'none' && state.sendStarted !== false)
        ) {
          throw new RuntimeAgentError(
            'SESSION_RECOVERY_REQUIRED',
            'Old Turn execution remains unconfirmed',
          );
        }
        endCursor = record.opencodeEndCursor;
        reconciledAgentSeq = record.reconciledAgentSeq ?? -1;
      }

      const log = await this.deps.adapter.readDurableLog({
        sessionId: opencodeSessionId,
        ...(expectedCursor ? { after: expectedCursor } : {}),
      });
      const observedCursor = this.observedScopedCursor(log, opencodeSessionId);
      if (
        (expectedCursor &&
          (expectedCursor.aggregateID !== observedCursor.aggregateID ||
            observedCursor.seq < expectedCursor.seq)) ||
        (endCursor &&
          (endCursor.aggregateID !== observedCursor.aggregateID ||
            endCursor.seq > observedCursor.seq ||
            (expectedCursor && endCursor.seq < expectedCursor.seq))) ||
        hasActiveExecutionInEvents(log.events)
      ) {
        throw new RuntimeAgentError(
          'SESSION_RECOVERY_REQUIRED',
          'OpenCode did not confirm the saved cursor',
        );
      }

      const response = await this.sendScopedRecovery({
        ...this.scopedRecoveryIdentity(scoped),
        expectedCursor,
        observedCursor,
        oldGeneration: target?.runtimeGeneration ?? null,
        reconciledAgentSeq,
        endCursor,
      });
      if (response.action !== 'continue') {
        throw new RuntimeAgentError('RUNTIME_STOPPING', 'Control Plane requested recovery drain');
      }
      if (this.meta?.opencodeSessionId === null) {
        this.meta = { ...this.meta, opencodeSessionId, updatedAt: this.nowIso() };
        await writeDriveMeta(this.deps.store, this.paths, this.meta);
      }
      await this.updateSessionStateLocked((session) => {
        session.opencodeSessionId = opencodeSessionId;
        session.durableCursor = response.confirmedCursor
          ? plainCursor(response.confirmedCursor)
          : null;
        session.recoveryRequired = false;
      });
    } catch (error) {
      if (isRuntimeAgentError(error) && error.code === 'RUNTIME_STOPPING') throw error;
      const sessionMismatch =
        (isRuntimeAgentError(error) || isOpenCodeAdapterError(error)) &&
        error.code === 'OPENCODE_SESSION_MISMATCH';
      await this.reportScopedRecoveryFailure(
        scoped,
        sessionMismatch ? 'session_mismatch' : 'cursor_unconfirmed',
      );
      throw new RuntimeAgentError('SESSION_RECOVERY_REQUIRED', 'Scoped Drive recovery failed', {
        cause: error,
      });
    }
  }

  private async recoverFromDrive(): Promise<void> {
    const entries = await this.deps.store.readdir(this.paths.turnsDir);
    const unresolved: TurnState[] = [];
    for (const entry of entries) {
      if (!TurnIdSchema.safeParse(entry).success) {
        continue;
      }
      let state: TurnState | null;
      try {
        state = await readTurnState(this.deps.store, this.paths, entry);
      } catch {
        continue;
      }
      if (state !== null && isUnresolvedStatus(state.status)) {
        if (
          this.config.scopedTurn &&
          (state.turnId !== this.config.scopedTurn.turnId ||
            state.runtimeGeneration !== this.config.runtimeGeneration)
        ) {
          await this.updateSessionStateLocked((session) => {
            session.recoveryRequired = true;
          });
          continue;
        }
        unresolved.push(state);
      }
    }
    unresolved.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    if (unresolved.length === 0) {
      return;
    }
    const chosen = unresolved[unresolved.length - 1];
    if (chosen === undefined) {
      return;
    }
    if (unresolved.length > 1) {
      for (const older of unresolved.slice(0, -1)) {
        const olderCtx = await this.loadTurnContext(older.turnId);
        await this.markQuarantine(olderCtx, 'multiple_unresolved_turns');
        await this.markQuarantineError(olderCtx, 'MULTIPLE_UNRESOLVED_TURNS');
      }
    }

    const ctx = await this.loadTurnContext(chosen.turnId);
    this.activeTurnId = chosen.turnId;

    if (ctx.state.status === 'intent' || ctx.state.status === 'prompting') {
      await this.markQuarantine(ctx, 'prompt_result_unknown');
      await this.updateSessionStateLocked((state) => {
        state.lastActivityAt = this.nowIso();
      });
      return;
    }

    if (ctx.state.status === 'quarantine_error') {
      await this.updateSessionStateLocked((state) => {
        state.recoveryRequired = true;
      });
      return;
    }

    if (ctx.state.status === 'awaiting_accepted') {
      ctx.acceptingEvents = false;
      try {
        const resolution = await this.resolvePromptAcceptedAndApply(ctx);
        if (resolution.action === null) {
          await this.markQuarantine(ctx, 'prompt_accepted_unavailable');
          return;
        }
      } catch {
        await this.markQuarantine(ctx, 'prompt_accepted_unavailable');
        return;
      }
    }

    if (ctx.state.promptAccepted && !ctx.quarantineMode && isAcceptedStatus(ctx.state.status)) {
      ctx.acceptingEvents = true;
      const resync = await this.resyncDurableForTurn(ctx);
      if (resync.ok && ctx.state.terminal !== null && ctx.state.terminalCursor === null) {
        await this.ensureTerminalSync(ctx);
      }
    } else if (isQuarantineStatus(ctx.state.status)) {
      ctx.quarantineMode = true;
      ctx.acceptingEvents = false;
    }
  }

  private async resumeActiveContextAfterRecovery(): Promise<void> {
    if (this.activeTurnId === null) {
      return;
    }
    const ctx = this.contexts.get(this.activeTurnId);
    if (ctx === undefined) {
      return;
    }
    if (ctx.state.promptAccepted && !ctx.quarantineMode && isAcceptedStatus(ctx.state.status)) {
      if (ctx.state.terminal !== null && ctx.state.terminalCursor === null) {
        await this.ensureTerminalSync(ctx);
      }
      this.kickSenderNow(ctx);
    }
  }

  private async markQuarantine(ctx: TurnContext, reason: string): Promise<void> {
    await ctx.mutex.run(async () => {
      if (ctx.state.status === 'quarantine_complete' || ctx.state.status === 'terminal_acked') {
        return;
      }
      if (!ctx.quarantineMode) {
        ctx.quarantineMode = true;
        ctx.acceptingEvents = false;
        this.clearSenderTimer(ctx);
        ctx.senderAbort.abort();
      }
      ctx.state.status = 'quarantine_pending';
      ctx.state.promptAccepted = false;
      ctx.state.quarantineReason = reason;
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
  }

  private async markQuarantineError(ctx: TurnContext, code: string): Promise<void> {
    await ctx.mutex.run(async () => {
      ctx.quarantineMode = true;
      ctx.acceptingEvents = false;
      ctx.state.status = 'quarantine_error';
      ctx.state.promptAccepted = false;
      ctx.state.failureDetail = code;
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
    await this.updateSessionStateLocked((state) => {
      state.recoveryRequired = true;
    });
  }

  private abortPromptAfterGrace(ctx: TurnContext): Promise<void> {
    if (!ctx.promptInFlight) {
      return Promise.resolve();
    }
    if (ctx.promptAbortTask !== null) {
      return ctx.promptAbortTask;
    }
    const task = (async () => {
      const settled = ctx.promptSettled;
      if (ctx.promptInFlight) {
        if (this.config.shutdownPromptGraceMs > 0) {
          await delay(this.config.shutdownPromptGraceMs);
        }
        if (ctx.promptInFlight) {
          ctx.promptAbort?.abort();
        }
      }
      if (settled !== null) {
        await Promise.race([settled, delay(1_000)]);
      }
    })().finally(() => {
      ctx.promptAbortTask = null;
    });
    ctx.promptAbortTask = task;
    return task;
  }

  async prepareShutdown(): Promise<AgentStatus> {
    await this.turnStartMutex.run(() => {
      this.prepareRequested = true;
      if (this.phase === 'running' || this.phase === 'starting') this.phase = 'preparing';
    });
    if (this.phase === 'finalizing' || this.phase === 'stopped') return this.getStatus();
    const activeCtx = this.activeTurnId === null ? null : this.contexts.get(this.activeTurnId);
    if (activeCtx !== null && activeCtx !== undefined) {
      if (
        activeCtx.state.promptAccepted &&
        !activeCtx.quarantineMode &&
        isAcceptedStatus(activeCtx.state.status)
      ) {
        this.kickSenderNow(activeCtx);
        if (activeCtx.state.terminal !== null && activeCtx.state.terminalCursor === null) {
          void this.ensureTerminalSync(activeCtx).then(() => {
            if (activeCtx.state.terminalCursor !== null && !activeCtx.quarantineMode) {
              this.kickSenderNow(activeCtx);
            }
          });
        }
      } else if (
        activeCtx.state.status !== 'quarantine_complete' &&
        activeCtx.state.status !== 'terminal_acked'
      ) {
        await this.markQuarantine(activeCtx, 'shutdown_prepare');
        void this.abortPromptAfterGrace(activeCtx);
      }
    }
    return this.getStatus();
  }

  async finalizeShutdown(): Promise<ScopedFinalizeResponse | { ok: true }> {
    if (this.finalizePromise !== null) {
      return this.finalizePromise;
    }
    this.finalizePromise = (async () => {
      await this.turnStartMutex.run(() => {
        this.prepareRequested = true;
        this.phase = 'finalizing';
      });
      this.clearScopedDeadline();
      this.clearHeartbeatTimer();
      if (this.readyRetryTimer !== null) {
        clearTimeout(this.readyRetryTimer);
        this.readyRetryTimer = null;
      }
      const scoped = this.config.scopedTurn;
      const scopedContext = scoped ? this.contexts.get(scoped.turnId) : undefined;
      const senderUnsettled = Boolean(
        scopedContext &&
        (scopedContext.senderRunning ||
          scopedContext.promptInFlight ||
          scopedContext.terminalSyncPromise ||
          scopedContext.quarantineDrainPromise ||
          scopedContext.awaitingAcceptedPromise),
      );
      const bootstrapped = this.bootstrapped;
      for (const ctx of this.contexts.values()) {
        this.clearSenderTimer(ctx);
        ctx.senderAbort.abort();
        ctx.promptAbort?.abort();
      }
      await Promise.allSettled(
        [...this.contexts.values()].map((ctx) => ctx.mutex.run(() => undefined)),
      );
      // Order is part of the shutdown contract: subscription -> OpenCode -> agent.
      if (this.subscription !== null) {
        await this.subscription.stop();
      }
      const stopped = await this.deps.opencodeProcess.stop();
      const proof = scoped
        ? await this.buildScopedFinalizeProof(
            scoped.turnId,
            scopedContext,
            bootstrapped && !senderUnsettled,
            stopped,
          )
        : { ok: true as const };
      this.opencodeReady = false;
      this.phase = 'stopped';
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        this.resolveBootstrapGate();
      }
      await this.deps.onFinalize?.();
      return proof;
    })();
    return this.finalizePromise;
  }

  private async buildScopedFinalizeProof(
    turnId: ScopedFinalizeResponse['turnId'],
    ctx: TurnContext | undefined,
    senderSettled: boolean,
    stopped: { processExited: boolean; forced: boolean },
  ): Promise<ScopedFinalizeResponse> {
    const lastAgentSeq = ctx ? lastAgentSeqOf(ctx.spool) : -1;
    let dbChecked = false;
    if (stopped.processExited) {
      try {
        await verifyOpencodeDatabase(
          opencodeDatabasePath(this.paths.driveRoot),
          !ctx?.state.sendStarted && this.meta?.opencodeSessionId === null,
        );
        dbChecked = true;
      } catch {
        // A failed database check cannot produce affirmative flush evidence.
      }
    }
    let spoolSynced = false;
    if (senderSettled && (ctx?.ackAgentSeq ?? -1) === lastAgentSeq) {
      try {
        await this.deps.store.sync(this.paths.eventsPath(turnId), lastAgentSeq === -1);
        await this.deps.store.sync(this.paths.ackPath(turnId), lastAgentSeq === -1);
        await this.deps.store.sync(this.paths.turnStatePath(turnId), ctx === undefined);
        await this.deps.store.sync(this.paths.turnDir(turnId), ctx === undefined);
        for (const path of [
          this.paths.metaPath,
          this.paths.sessionStatePath,
          this.paths.ackDir,
          this.paths.turnsDir,
          this.paths.runtimeAgentDir,
        ]) {
          await this.deps.store.sync(path);
        }
        spoolSynced = true;
      } catch {
        // A failed file or directory sync makes the proof incomplete.
      }
    }
    return {
      ok: stopped.processExited && !stopped.forced && dbChecked && spoolSynced,
      turnId,
      runtimeGeneration: this.config.runtimeGeneration,
      ...stopped,
      dbChecked,
      spoolSynced,
      lastAgentSeq,
    };
  }

  // ---------------------------------------------------------------------------
  // Internal API operations
  // ---------------------------------------------------------------------------

  getStatus(): AgentStatus {
    const activeCtx = this.activeTurnId === null ? undefined : this.contexts.get(this.activeTurnId);
    const activeStatus =
      activeCtx !== undefined && isUnresolvedStatus(activeCtx.state.status)
        ? activeCtx.state.status
        : null;
    const lastAgentSeq = activeCtx === undefined ? -1 : lastAgentSeqOf(activeCtx.spool);
    const pendingEvents =
      activeCtx === undefined
        ? 0
        : activeCtx.spool.filter((event) => event.agentSeq > activeCtx.ackAgentSeq).length;
    return {
      status: this.phase === 'running' ? 'ready' : this.phase,
      phase: this.phase,
      ready: this.opencodeReady && this.phase === 'running',
      opencodeReady: this.opencodeReady,
      opencode: {
        ready: this.opencodeReady,
        ...(this.opencodeVersion === null ? {} : { version: this.opencodeVersion }),
        ...(this.deps.opencodeProcess.getPid() === undefined
          ? {}
          : { pid: this.deps.opencodeProcess.getPid() }),
      },
      sessionId: this.config.sessionId,
      runtimeId: this.config.runtimeId,
      runtimeGeneration: this.config.runtimeGeneration,
      ...(this.config.scopedTurn ? { turnId: this.config.scopedTurn.turnId } : {}),
      activeTurnId: activeStatus === null ? null : this.activeTurnId,
      activeTurn:
        activeCtx === undefined || activeStatus === null
          ? null
          : {
              turnId: activeCtx.state.turnId,
              status: activeStatus,
              promptAccepted: activeCtx.state.promptAccepted,
              lastAgentSeq,
              ackAgentSeq: activeCtx.ackAgentSeq,
              pendingEvents,
            },
      spool: {
        lastAgentSeq: lastAgentSeq < 0 ? 0 : lastAgentSeq,
        pendingEvents,
      },
      ack: activeCtx === undefined ? null : { agentSeq: activeCtx.ackAgentSeq },
      shutdown: {
        state: this.phase,
        preparing:
          this.phase === 'preparing' || (this.prepareRequested && this.phase !== 'stopped'),
        finalizing: this.phase === 'finalizing',
      },
      recoveryRequired: this.sessionState?.recoveryRequired ?? false,
      cloneState: this.meta?.cloneState ?? null,
      opencodeFailure: this.opencodeFailure,
    };
  }

  assertRuntimeClaims(claims: RuntimeClaims): void {
    this.validateClaims(claims);
  }

  private validateClaims(claims: RuntimeClaims | TurnCommandRequest | ReconcileRequestBody): void {
    if (claims.sessionId !== undefined && claims.sessionId !== this.config.sessionId) {
      throw new RuntimeAgentError(
        'RUNTIME_GENERATION_MISMATCH',
        'sessionId does not match this runtime',
      );
    }
    if (
      claims.runtimeGeneration !== undefined &&
      claims.runtimeGeneration !== this.config.runtimeGeneration
    ) {
      throw new RuntimeAgentError(
        'RUNTIME_GENERATION_MISMATCH',
        'runtimeGeneration does not match this runtime',
      );
    }
  }

  private scopedRemainingMs(): number {
    return Math.min(
      this.scopedDeadlineMs - this.now().getTime(),
      this.scopedMonotonicDeadlineMs - performance.now(),
    );
  }

  private clearScopedDeadline(): void {
    if (this.scopedDeadlineTimer) clearTimeout(this.scopedDeadlineTimer);
    this.scopedDeadlineTimer = null;
  }

  private scheduleScopedDeadline(retryMs?: number): void {
    this.clearScopedDeadline();
    if (!this.config.scopedTurn || this.phase === 'finalizing' || this.phase === 'stopped') return;
    const delayMs = retryMs ?? this.scopedRemainingMs();
    this.scopedDeadlineTimer = setTimeout(
      () => {
        this.scopedDeadlineTimer = null;
        if (this.scopedRemainingMs() > 0) {
          this.scheduleScopedDeadline();
          return;
        }
        void this.expireScopedTurn().catch(() => this.scheduleScopedDeadline(1_000));
      },
      Math.max(0, Math.min(Math.ceil(delayMs), 2_147_483_647)),
    );
    this.scopedDeadlineTimer.unref?.();
  }

  private async expireScopedTurn(): Promise<void> {
    const scoped = this.config.scopedTurn;
    if (!scoped) return;
    const result = await this.interruptTurn(scoped.turnId);
    if (result.alreadyTerminal) return;
    await this.deps.controlPlane.timeout(this.config.runtimeId, scoped.turnId, {
      sessionId: this.config.sessionId,
      runtimeGeneration: this.config.runtimeGeneration,
    });
  }

  private checkScopedCommand(turnId: string): void {
    const scoped = this.config.scopedTurn;
    if (scoped && turnId !== scoped.turnId) {
      throw new RuntimeAgentError('TURN_NOT_FOUND', 'Turn is not reserved for this Runtime');
    }
  }

  private assertScopedCanSend(): void {
    if (!this.config.scopedTurn) return;
    if (
      this.scopedCancelled ||
      this.scopedRemainingMs() <= 0 ||
      this.prepareRequested ||
      this.phase !== 'running'
    ) {
      throw new RuntimeAgentError('RUNTIME_STOPPING', 'Scoped Turn is cancelled or expired');
    }
  }

  private async reserveTurn(
    request: TurnCommandRequest,
  ): Promise<{ ctx: TurnContext } | { duplicate: TurnCommandResponse }> {
    return this.turnStartMutex.run(async () => {
      this.validateClaims(request);
      this.checkScopedCommand(request.turnId);
      if (this.config.scopedTurn && request.deadlineAt) {
        const deadline = Date.parse(request.deadlineAt);
        if (deadline < this.scopedDeadlineMs) {
          this.scopedDeadlineMs = deadline;
          this.scopedMonotonicDeadlineMs = Math.min(
            this.scopedMonotonicDeadlineMs,
            performance.now() + Math.max(0, deadline - this.now().getTime()),
          );
          this.scheduleScopedDeadline();
        }
      }
      if (this.phase !== 'running' || this.prepareRequested) {
        throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
      }
      if (this.sessionState.recoveryRequired) {
        throw new RuntimeAgentError(
          'SESSION_RECOVERY_REQUIRED',
          'Session requires reconciliation before new prompts',
        );
      }
      const existingCtx = this.contexts.get(request.turnId);
      const existingState =
        existingCtx?.state ?? (await readTurnState(this.deps.store, this.paths, request.turnId));
      if (existingState !== null) {
        return {
          duplicate: {
            ok: true,
            turnId: request.turnId,
            action: existingState.promptAcceptedAction,
            duplicate: true,
          },
        };
      }
      this.assertScopedCanSend();
      if (this.activeTurnId !== null) {
        throw new RuntimeAgentError('SESSION_BUSY', 'A Turn is already active');
      }
      if (this.meta !== null) {
        if (
          this.meta.opencodeSessionId !== null &&
          this.meta.opencodeSessionId !== request.opencodeSessionId
        ) {
          throw new RuntimeAgentError(
            'OPENCODE_SESSION_MISMATCH',
            'Requested OpenCode session ID differs from meta.json',
          );
        }
      }
      const iso = this.nowIso();
      const initialStartCursor = request.startCursor ?? this.sessionState.durableCursor ?? null;
      const state: TurnState = TurnStateSchema.parse({
        schemaVersion: 1,
        turnId: request.turnId,
        sessionId: this.config.sessionId,
        runtimeGeneration: this.config.runtimeGeneration,
        ...(request.operationId === undefined ? {} : { operationId: request.operationId }),
        opencodeSessionId: request.opencodeSessionId,
        opencodeUserMessageId: request.opencodeUserMessageId,
        startCursor: initialStartCursor,
        status: 'intent',
        ...(this.config.scopedTurn ? { sendStarted: false, cancelRequested: false } : {}),
        inboxResponded: false,
        promptAccepted: false,
        promptAcceptedAction: null,
        terminal: null,
        terminalCursor: null,
        assistantMessageIds: [],
        syntheticTerminal: false,
        quarantineReason: null,
        failureDetail: null,
        reconciliation: null,
        createdAt: iso,
        updatedAt: iso,
      });
      const ctx = this.createContext(
        state,
        [],
        -1,
        this.createCorrelator(state),
        new Set<string>(),
      );
      // Drive intent write happens before any OpenCode API call.
      await writeTurnState(this.deps.store, this.paths, state);
      await this.deps.store.mkdir(this.paths.turnDir(request.turnId));
      this.contexts.set(request.turnId, ctx);
      this.activeTurnId = request.turnId;
      this.lastActivityAt = this.now();
      this.idleNotified = false;
      await this.updateSessionStateLocked((session) => {
        session.lastActivityAt = this.lastActivityAt.toISOString();
        session.lastTurnId = request.turnId;
      });
      return { ctx };
    });
  }

  async startTurn(request: TurnCommandRequest): Promise<TurnCommandResponse> {
    const reserved = await this.reserveTurn(request);
    if ('duplicate' in reserved) {
      return reserved.duplicate;
    }
    const ctx = reserved.ctx;
    try {
      await this.prepareOpenCodeSessionAndCursor(ctx, request);
    } catch (error) {
      await this.failBeforePrompt(ctx, safeFailureCode(error).code);
      if (isRuntimeAgentError(error)) {
        throw error;
      }
      if (isOpenCodeAdapterError(error)) {
        if (error.code === 'OPENCODE_SESSION_MISMATCH') {
          throw new RuntimeAgentError(
            'OPENCODE_SESSION_MISMATCH',
            'OpenCode session does not match the expected session or location',
            { detail: error.code },
          );
        }
        throw new RuntimeAgentError('INTERNAL_ERROR', 'OpenCode setup failed before prompt', {
          detail: `opencode_${error.code}`,
        });
      }
      throw new RuntimeAgentError('INTERNAL_ERROR', 'OpenCode setup failed before prompt', {
        detail: 'opencode_setup_failed',
      });
    }

    // Prompt call. The intent/start cursor/state above is already durable on the Drive.
    await this.waitForModelCatalog(request.model, request.opencodeSessionId);
    let started: { prompt: Promise<unknown> };
    try {
      started = await this.turnStartMutex.run(async () => {
        this.assertScopedCanSend();
        await ctx.mutex.run(async () => {
          ctx.state.status = 'prompting';
          ctx.state.updatedAt = this.nowIso();
          if (this.config.scopedTurn) ctx.state.sendStarted = true;
          await writeTurnState(this.deps.store, this.paths, ctx.state);
        });
        try {
          this.assertScopedCanSend();
        } catch (error) {
          ctx.state.sendStarted = false;
          throw error;
        }
        ctx.promptSettled = new Promise<void>((resolve) => {
          ctx.resolvePromptSettled = resolve;
        });
        ctx.promptAbort = new AbortController();
        ctx.promptInFlight = true;
        ctx.acceptingEvents = true;
        const prompt = this.deps.adapter.prompt(
          {
            sessionId: request.opencodeSessionId,
            userMessageId: request.opencodeUserMessageId,
            turnId: request.turnId,
            text: request.inputText,
          },
          { signal: ctx.promptAbort.signal },
        );
        // Keep the adapter call inside the mutex and wait for its response outside it.
        void prompt.catch(() => {});
        return { prompt };
      });
    } catch (error) {
      await this.failBeforePrompt(ctx, safeFailureCode(error).code);
      throw error;
    }

    let promptError: unknown = null;
    try {
      await started.prompt;
    } catch (error) {
      promptError = error;
    } finally {
      ctx.promptInFlight = false;
      this.clearSenderTimer(ctx);
      const resolve = ctx.resolvePromptSettled;
      ctx.resolvePromptSettled = null;
      resolve?.();
      ctx.promptSettled = null;
    }

    if (promptError !== null) {
      if (
        ctx.quarantineMode ||
        this.phase === 'preparing' ||
        this.phase === 'finalizing' ||
        this.phase === 'stopped'
      ) {
        await this.markQuarantine(ctx, 'shutdown_prepare');
        throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
      }
      await this.markQuarantine(ctx, 'prompt_result_unknown');
      await ctx.mutex.run(async () => {
        ctx.state.failureDetail = 'prompt_result_unknown';
        ctx.state.updatedAt = this.nowIso();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
      });
      throw new RuntimeAgentError('INTERNAL_ERROR', 'Prompt dispatch result is unknown', {
        status: 502,
        detail: 'prompt_dispatch_unknown',
      });
    }

    let stoppedAfterPrompt = false;
    await ctx.mutex.run(async () => {
      ctx.state.inboxResponded = true;
      ctx.state.updatedAt = this.nowIso();
      if (ctx.quarantineMode || this.phase !== 'running') {
        stoppedAfterPrompt = true;
      } else {
        ctx.state.status = 'awaiting_accepted';
      }
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
    this.lastActivityAt = this.now();
    this.idleNotified = false;
    await this.updateSessionStateLocked((session) => {
      session.lastActivityAt = this.lastActivityAt.toISOString();
    });
    if (stoppedAfterPrompt) {
      await this.markQuarantine(ctx, 'shutdown_prepare');
      throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
    }

    const resolution = await this.resolvePromptAcceptedAndApply(ctx);
    if (resolution.quarantinedBeforeCommit) {
      throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
    }
    if (resolution.action === 'drain_only') {
      return {
        ok: true,
        turnId: ctx.state.turnId,
        action: 'drain_only',
        ...(resolution.reconciliation === undefined
          ? {}
          : { reconciliation: resolution.reconciliation }),
      };
    }
    await this.afterPromptAcceptedFlow(ctx);
    return {
      ok: true,
      turnId: ctx.state.turnId,
      action: resolution.action,
      ...(resolution.interrupted === undefined ? {} : { interrupted: resolution.interrupted }),
    };
  }

  private async failBeforePrompt(ctx: TurnContext, code: string): Promise<void> {
    await ctx.mutex.run(async () => {
      ctx.acceptingEvents = false;
      ctx.state.status = 'failed_before_prompt';
      ctx.state.failureDetail = code;
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
    if (this.activeTurnId === ctx.state.turnId) {
      this.activeTurnId = null;
    }
  }

  private async prepareOpenCodeSessionAndCursor(
    ctx: TurnContext,
    request: TurnCommandRequest,
  ): Promise<void> {
    if (this.meta === null) {
      throw new RuntimeAgentError('INTERNAL_ERROR', 'Drive metadata is not loaded');
    }
    if (
      this.meta.opencodeSessionId !== null &&
      this.meta.opencodeSessionId !== request.opencodeSessionId
    ) {
      throw new RuntimeAgentError(
        'OPENCODE_SESSION_MISMATCH',
        'Requested OpenCode session ID differs from meta.json',
      );
    }
    const model = request.model as OpenCodeModelInput | undefined;
    const ensureInput = {
      id: request.opencodeSessionId,
      directory: this.paths.workspacePath,
      permissions: this.sessionPermissions,
      ...(request.agent === undefined ? {} : { agent: request.agent }),
    };
    const ensured = await this.deps.adapter.ensureSession(ensureInput);
    if (request.agent !== undefined && !ensured.created) {
      await this.deps.adapter.switchAgent({
        sessionId: request.opencodeSessionId,
        agent: request.agent,
      });
    }
    // Applying the model after creation (not in session.create) keeps the
    // provider/model route usable; passing a model at create time made
    // OpenCode report the model as unavailable on the next prompt.
    const modelToApply = model ?? (ensured.created ? this.config.opencodeDefaultModel : undefined);
    if (modelToApply !== undefined) {
      await this.deps.adapter.switchModel({
        sessionId: request.opencodeSessionId,
        model: modelToApply,
      });
    }
    const metaUpdated =
      this.meta.opencodeSessionId === null
        ? { ...this.meta, opencodeSessionId: request.opencodeSessionId, updatedAt: this.nowIso() }
        : this.meta;
    if (metaUpdated !== this.meta) {
      await writeDriveMeta(this.deps.store, this.paths, metaUpdated);
      this.meta = metaUpdated;
    }
    if (this.sessionState.opencodeSessionId !== request.opencodeSessionId) {
      await this.updateSessionStateLocked((session) => {
        session.opencodeSessionId = request.opencodeSessionId;
      });
    }

    const priorCursor =
      request.startCursor !== undefined
        ? request.startCursor
        : (this.sessionState.durableCursor ?? null);
    const log = await this.deps.adapter.readDurableLog({
      sessionId: request.opencodeSessionId,
      ...(priorCursor === null ? {} : { after: priorCursor }),
    });
    if (hasActiveExecutionInEvents(log.events)) {
      throw new RuntimeAgentError('SESSION_BUSY', 'OpenCode still has an active execution');
    }
    const startCursor: AgentCursor = {
      aggregateID: (request.startCursor ?? log.cursor).aggregateID,
      seq: (request.startCursor ?? log.cursor).seq,
    };
    await ctx.mutex.run(async () => {
      ctx.state.startCursor = startCursor;
      ctx.state.status = 'prompting';
      ctx.state.updatedAt = this.nowIso();
      ctx.correlator = this.createCorrelator(ctx.state);
      // Replay any spooled events is unnecessary here: intent spool is empty before prompt.
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
  }

  /**
   * OpenCode populates its provider/model catalog asynchronously from plugin
   * activation. `GET /api/model` only waits for activation through a latch that
   * is open until the plugin supervisor takes its startup hold, so an early
   * request can see an empty catalog (opencode v2: packages/core/src/plugin.ts,
   * packages/server/src/location.ts awaitPlugins). Poll the catalog and nudge
   * activation with a lightweight plugin-dependent session read in between.
   * The wait is bounded; a timeout proceeds because the prompt result remains
   * the source of truth.
   */
  private async waitForModelCatalog(
    target: OpenCodeModelInput | undefined,
    opencodeSessionId: string,
  ): Promise<void> {
    const raw = target ?? this.config.opencodeDefaultModel;
    if (raw === undefined || this.config.modelCatalogWaitMs <= 0) return;
    const model = parseModelRef(raw);
    const deadline = Date.now() + this.config.modelCatalogWaitMs;
    for (;;) {
      try {
        const models = await this.deps.adapter.listModels();
        if (
          models.some(
            (item) =>
              item.providerID === model.providerID &&
              (item.id === model.id || item.modelID === model.id),
          )
        ) {
          return;
        }
      } catch {
        // The catalog endpoint may not be ready yet.
      }
      try {
        // Lightest plugin-dependent request available; the result is unused.
        await this.deps.adapter.getSession(opencodeSessionId);
      } catch {
        // A missing session is handled later by the prompt path.
      }
      if (Date.now() >= deadline) return;
      await delay(250);
    }
  }

  private async callPromptAcceptedWithRetry(ctx: TurnContext): Promise<PromptAcceptedResponse> {
    const body = PromptAcceptedRequestSchema.parse({
      sessionId: this.config.sessionId,
      runtimeGeneration: this.config.runtimeGeneration,
      ...(ctx.state.operationId === undefined && this.config.operationId === undefined
        ? {}
        : { operationId: ctx.state.operationId ?? this.config.operationId }),
      opencodeSessionId: ctx.state.opencodeSessionId,
      opencodeUserMessageId: ctx.state.opencodeUserMessageId,
    });
    let attempt = 0;
    for (;;) {
      if (ctx.quarantineMode || this.isStoppingPhase()) {
        throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
      }
      attempt += 1;
      try {
        const response = await this.deps.controlPlane.promptAccepted(
          this.config.runtimeId,
          ctx.state.turnId,
          body,
        );
        return response;
      } catch (error) {
        if (ctx.quarantineMode || this.isStoppingPhase()) {
          throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
        }
        const retryable =
          isControlPlaneHttpError(error) &&
          error.retryable &&
          error.code !== 'ABORTED' &&
          attempt < this.config.callbackMaxAttempts;
        if (!retryable) {
          await this.markQuarantine(ctx, 'prompt_accepted_failed');
          await ctx.mutex.run(async () => {
            ctx.state.failureDetail = safeFailureCode(error).code;
            ctx.state.updatedAt = this.nowIso();
            await writeTurnState(this.deps.store, this.paths, ctx.state);
          });
          throw new RuntimeAgentError('INTERNAL_ERROR', 'Prompt accepted callback failed', {
            status: 502,
            detail: 'prompt_accepted_unknown',
          });
        }
        const waitMs = Math.min(
          2_000,
          this.config.callbackRetryDelayMs * 2 ** Math.min(attempt - 1, 6),
        );
        const ok = await delayAbortable(waitMs, ctx.senderAbort.signal);
        if (!ok) {
          throw new RuntimeAgentError('RUNTIME_STOPPING', 'Runtime is stopping');
        }
      }
    }
  }

  private async resolvePromptAcceptedAndApply(ctx: TurnContext): Promise<PromptAcceptedResolution> {
    if (ctx.awaitingAcceptedPromise !== null) {
      return ctx.awaitingAcceptedPromise;
    }
    const task = this.doResolvePromptAccepted(ctx).finally(() => {
      ctx.awaitingAcceptedPromise = null;
    });
    ctx.awaitingAcceptedPromise = task;
    return task;
  }

  private async doResolvePromptAccepted(ctx: TurnContext): Promise<PromptAcceptedResolution> {
    let response: PromptAcceptedResponse;
    try {
      response = await this.callPromptAcceptedWithRetry(ctx);
    } catch (error) {
      if (isRuntimeAgentError(error) && error.code === 'RUNTIME_STOPPING') {
        await this.markQuarantine(ctx, 'shutdown_prepare');
      }
      throw error;
    }

    const outcome = await ctx.mutex.run(
      async (): Promise<'committed' | 'quarantined' | 'drain_only'> => {
        if (ctx.quarantineMode || this.isStoppingPhase()) {
          return 'quarantined';
        }
        ctx.state.promptAcceptedAction = response.action;
        ctx.state.updatedAt = this.nowIso();
        if (response.action === 'drain_only') {
          ctx.state.promptAccepted = false;
          ctx.state.status = 'quarantine_pending';
          ctx.state.quarantineReason = 'prompt_accepted_drain_only';
          ctx.state.failureDetail = ctx.state.failureDetail ?? 'prompt_accepted_drain_only';
          ctx.quarantineMode = true;
          ctx.acceptingEvents = false;
          this.clearSenderTimer(ctx);
          ctx.senderAbort.abort();
          await writeTurnState(this.deps.store, this.paths, ctx.state);
          return 'drain_only';
        }
        ctx.state.promptAccepted = true;
        ctx.state.status = ctx.state.terminal !== null ? 'terminal_pending' : 'accepted';
        ctx.acceptingEvents = true;
        ctx.correlator.markPromptAccepted();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
        return 'committed';
      },
    );

    if (outcome === 'quarantined') {
      await this.markQuarantine(ctx, 'shutdown_prepare');
      return { action: null, quarantinedBeforeCommit: true };
    }
    if (outcome === 'drain_only') {
      const record = await this.runQuarantineDrain(ctx, {
        reason: 'prompt_accepted_drain_only',
        interruptActiveExecution: true,
      });
      return {
        action: 'drain_only',
        quarantinedBeforeCommit: false,
        reconciliation: this.toReconcileResponse(ctx.state.turnId, record),
      };
    }
    if (response.action === 'interrupt') {
      const interrupt = this.config.scopedTurn
        ? await this.interruptTurn(ctx.state.turnId)
        : await this.handleInterruptAction(ctx);
      return {
        action: 'interrupt',
        quarantinedBeforeCommit: false,
        interrupted: interrupt.interrupted,
      };
    }
    return { action: 'continue', quarantinedBeforeCommit: false };
  }

  private async afterPromptAcceptedFlow(ctx: TurnContext): Promise<void> {
    await ctx.mutex.run(async () => {
      if (!ctx.quarantineMode && ctx.state.promptAccepted) {
        ctx.acceptingEvents = true;
        if (ctx.state.status === 'awaiting_accepted' || ctx.state.status === 'prompting') {
          ctx.state.status = ctx.state.terminal !== null ? 'terminal_pending' : 'accepted';
        }
        if (ctx.state.terminal !== null && ctx.state.promptAccepted) {
          ctx.state.status = 'terminal_pending';
        }
        ctx.state.updatedAt = this.nowIso();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
      }
    });
    if (
      ctx.state.terminal !== null &&
      ctx.state.promptAccepted &&
      !ctx.quarantineMode &&
      ctx.state.terminalCursor === null
    ) {
      await this.ensureTerminalSync(ctx);
    }
    if (ctx.state.promptAccepted && !ctx.quarantineMode) {
      this.kickSenderNow(ctx);
    }
  }

  async interruptTurn(turnId: string, claims: RuntimeClaims = {}): Promise<InterruptResponse> {
    this.validateClaims(claims);
    if (!TurnIdSchema.safeParse(turnId).success) {
      throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid turn ID');
    }
    this.checkScopedCommand(turnId);
    if (!this.config.scopedTurn) return this.interruptContext(await this.loadTurnContext(turnId));

    const scoped = await this.turnStartMutex.run(async () => {
      const existing = this.contexts.get(turnId);
      const state = existing?.state ?? (await readTurnState(this.deps.store, this.paths, turnId));
      this.scopedCancelled = true;
      if (state === null || state.sendStarted === false) {
        if (state !== null) {
          const ctx = existing ?? (await this.loadTurnContext(turnId));
          await ctx.mutex.run(async () => {
            ctx.state.cancelRequested = true;
            ctx.state.updatedAt = this.nowIso();
            await writeTurnState(this.deps.store, this.paths, ctx.state);
          });
        }
        return {
          response: {
            ok: true,
            turnId: TurnIdSchema.parse(turnId),
            interrupted: false,
            runtimeGeneration: this.config.runtimeGeneration,
            promptSent: false,
          } as const,
        };
      }
      const ctx = existing ?? (await this.loadTurnContext(turnId));
      if (ctx.state.terminal !== null) {
        return {
          response: {
            ok: true,
            turnId: ctx.state.turnId,
            interrupted: false,
            alreadyTerminal: true,
          } as const,
        };
      }
      await ctx.mutex.run(async () => {
        if (ctx.state.cancelRequested) return;
        ctx.state.cancelRequested = true;
        ctx.state.updatedAt = this.nowIso();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
      });
      if (!this.scopedInterrupt) {
        this.scopedInterrupt = this.interruptContext(ctx).then(
          (response) => {
            if (response.unconfirmed) this.scopedInterrupt = null;
            return response;
          },
          (error: unknown) => {
            this.scopedInterrupt = null;
            throw error;
          },
        );
        void this.scopedInterrupt.catch(() => {});
      }
      return { pending: this.scopedInterrupt };
    });
    return scoped.pending ?? scoped.response;
  }

  private async interruptContext(ctx: TurnContext): Promise<InterruptResponse> {
    const result = await this.handleInterruptAction(ctx);
    if (ctx.state.terminal !== null && ctx.state.promptAccepted && !ctx.quarantineMode) {
      if (ctx.state.terminalCursor === null) {
        await this.ensureTerminalSync(ctx);
      }
      if (ctx.state.promptAccepted && !ctx.quarantineMode) {
        this.kickSenderNow(ctx);
      }
    }
    return {
      ok: true,
      turnId: ctx.state.turnId,
      interrupted: result.interrupted,
      ...(result.alreadyTerminal === undefined ? {} : { alreadyTerminal: result.alreadyTerminal }),
      ...(result.confirmedAborted === undefined
        ? {}
        : { confirmedAborted: result.confirmedAborted }),
      ...(result.syntheticTerminal === undefined
        ? {}
        : { syntheticTerminal: result.syntheticTerminal }),
      ...(result.unconfirmed === undefined ? {} : { unconfirmed: result.unconfirmed }),
    };
  }

  private async handleInterruptAction(ctx: TurnContext): Promise<{
    interrupted: boolean;
    alreadyTerminal?: boolean;
    confirmedAborted?: boolean;
    syntheticTerminal?: boolean;
    unconfirmed?: boolean;
  }> {
    const already = await ctx.mutex.run(async () => {
      if (
        ctx.state.terminal !== null ||
        ctx.state.status === 'terminal_acked' ||
        ctx.state.status === 'quarantine_complete'
      ) {
        return true;
      }
      return false;
    });
    if (already) {
      return { interrupted: false, alreadyTerminal: true };
    }
    try {
      const adapterResponse = await this.deps.adapter.interrupt({
        sessionId: ctx.state.opencodeSessionId,
      });
      if (adapterResponse.interrupted) {
        return { interrupted: true };
      }
    } catch {
      return { interrupted: false, unconfirmed: true };
    }
    return this.confirmAbortAfterFalseInterrupt(ctx);
  }

  private async confirmAbortAfterFalseInterrupt(ctx: TurnContext): Promise<{
    interrupted: boolean;
    alreadyTerminal?: boolean;
    confirmedAborted?: boolean;
    syntheticTerminal?: boolean;
    unconfirmed?: boolean;
  }> {
    const resync = await this.resyncDurableForTurn(ctx);
    if (!resync.ok) {
      return { interrupted: false, unconfirmed: true };
    }
    const terminalNow = await ctx.mutex.run(async () => {
      if (ctx.state.terminal !== null) {
        return true;
      }
      return false;
    });
    if (terminalNow) {
      return { interrupted: false, alreadyTerminal: true };
    }
    const promptAccepted = await ctx.mutex.run(async () => ctx.state.promptAccepted);
    if (!promptAccepted) {
      return { interrupted: false, unconfirmed: true };
    }
    const cancel = await this.cancelPendingInbox(ctx);
    if (!cancel.ok) {
      return { interrupted: false, unconfirmed: true };
    }
    if (!cancel.cancelled) {
      return { interrupted: false, unconfirmed: true };
    }
    const resyncAfterCancel = await this.resyncDurableForTurn(ctx);
    if (!resyncAfterCancel.ok) {
      return { interrupted: false, unconfirmed: true };
    }
    const terminalAfterCancel = await ctx.mutex.run(async () => ctx.state.terminal !== null);
    if (terminalAfterCancel) {
      return { interrupted: false, alreadyTerminal: true };
    }
    const log = await this.readDurableLogForTurn(ctx);
    if (log === null || hasActiveExecutionInEvents(log.events)) {
      return { interrupted: false, unconfirmed: true };
    }
    const synthetic = await this.synthesizeInterruptedTerminal(ctx);
    if (!synthetic) {
      const terminalCheck = await ctx.mutex.run(async () => ctx.state.terminal !== null);
      if (terminalCheck) {
        return { interrupted: false, alreadyTerminal: true };
      }
      return { interrupted: false, unconfirmed: true };
    }
    return {
      interrupted: false,
      confirmedAborted: true,
      syntheticTerminal: true,
    };
  }

  private async cancelPendingInbox(
    ctx: TurnContext,
  ): Promise<{ ok: true; cancelled: boolean } | { ok: false; code: string }> {
    try {
      const inbox = await this.deps.adapter.listInbox(ctx.state.opencodeSessionId);
      const present = inbox.some(
        (item) => isRecord(item) && item.id === ctx.state.opencodeUserMessageId,
      );
      if (!present) {
        return { ok: true, cancelled: false };
      }
      await this.deps.adapter.cancelInboxItem({
        sessionId: ctx.state.opencodeSessionId,
        inboxId: ctx.state.opencodeUserMessageId,
      });
      const after = await this.deps.adapter.listInbox(ctx.state.opencodeSessionId);
      if (after.some((item) => isRecord(item) && item.id === ctx.state.opencodeUserMessageId)) {
        return { ok: false, code: 'INBOX_NOT_CANCELLED' };
      }
      return { ok: true, cancelled: true };
    } catch (error) {
      return { ok: false, code: safeFailureCode(error).code };
    }
  }

  private async synthesizeInterruptedTerminal(ctx: TurnContext): Promise<boolean> {
    return ctx.mutex.run(async () => {
      if (
        ctx.state.terminal !== null ||
        !ctx.state.promptAccepted ||
        ctx.quarantineMode ||
        ctx.state.status === 'terminal_acked' ||
        ctx.state.status === 'quarantine_complete'
      ) {
        return false;
      }
      const eventId = EventIdSchema.parse(`agent_${ctx.state.turnId}_interrupted`);
      if (ctx.acceptedEventIds.has(eventId)) {
        return false;
      }
      const rawEvent: OpencodeEventEnvelope = {
        id: eventId,
        created: this.now().getTime(),
        type: 'session.execution.interrupted',
        location: { directory: this.paths.workspacePath },
        data: {
          sessionID: ctx.state.opencodeSessionId,
          inboxID: ctx.state.opencodeUserMessageId,
          reason: 'user',
          synthetic: true,
        },
      };
      const agentSeq = ctx.spool.length === 0 ? 0 : lastAgentSeqOf(ctx.spool) + 1;
      const record: SpoolEvent = {
        turnId: ctx.state.turnId,
        agentSeq,
        eventId,
        receivedAt: this.nowIso(),
        rawEvent,
      };
      await appendSpoolEvent(this.deps.store, this.paths, record);
      ctx.spool.push(record);
      ctx.acceptedEventIds.add(eventId);
      ctx.state.terminal = { outcome: 'interrupted', eventId, durableCursor: null };
      ctx.state.syntheticTerminal = true;
      ctx.state.status = 'terminal_pending';
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
      this.lastActivityAt = this.now();
      this.idleNotified = false;
      await this.updateSessionStateLocked((session) => {
        session.lastActivityAt = this.lastActivityAt.toISOString();
      });
      return true;
    });
  }

  async reconcileTurn(turnId: string, body: ReconcileRequestBody = {}): Promise<ReconcileResponse> {
    this.validateClaims(body);
    if (!TurnIdSchema.safeParse(turnId).success) {
      throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid turn ID');
    }
    const ctx = await this.loadTurnContext(turnId);
    const existingComplete = await ctx.mutex.run(async () => {
      if (
        ctx.state.reconciliation?.status === 'complete' &&
        ctx.state.status === 'quarantine_complete'
      ) {
        return ctx.state.reconciliation;
      }
      return null;
    });
    if (existingComplete !== null) {
      return this.toReconcileResponse(turnId, existingComplete);
    }
    if (this.activeTurnId !== null && this.activeTurnId !== turnId) {
      throw new RuntimeAgentError('SESSION_BUSY', 'A different Turn is active');
    }
    if (this.activeTurnId === null) {
      this.activeTurnId = turnId;
    }
    const reason = body.reason ?? 'reconcile_command';
    let record: ReconciliationRecord;
    try {
      record = await this.runQuarantineDrain(ctx, {
        reason,
        interruptActiveExecution: body.interruptActiveExecution ?? true,
      });
    } catch (error) {
      await this.markQuarantineError(ctx, safeFailureCode(error).code);
      record = await this.buildAndPersistReconcileError(ctx, reason, null, error);
    }
    return this.toReconcileResponse(turnId, record);
  }

  async listSessionMessages(
    opencodeSessionId: string,
    rawQuery: { readonly limit?: string; readonly order?: string; readonly cursor?: string } = {},
  ): Promise<MessageList> {
    if (
      opencodeSessionId.length === 0 ||
      opencodeSessionId.length > 256 ||
      opencodeSessionId.includes('..')
    ) {
      throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid opencodeSessionId');
    }
    for (const character of opencodeSessionId) {
      const code = character.codePointAt(0) ?? 0;
      if (code <= 0x20 || code === 0x7f || character === '/' || character === '\\') {
        throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid opencodeSessionId');
      }
    }
    const parsedSessionId = OpencodeSessionIdSchema.safeParse(opencodeSessionId);
    if (!parsedSessionId.success) {
      throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid opencodeSessionId');
    }

    let limit = 50;
    if (rawQuery.limit !== undefined) {
      if (!/^\d+$/.test(rawQuery.limit)) {
        throw new RuntimeAgentError('INVALID_REQUEST', 'limit must be a positive integer');
      }
      const parsedLimit = Number(rawQuery.limit);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
        throw new RuntimeAgentError('INVALID_REQUEST', 'limit must be between 1 and 200');
      }
      limit = parsedLimit;
    }
    let order: 'asc' | 'desc' = 'asc';
    if (rawQuery.order !== undefined) {
      if (rawQuery.order !== 'asc' && rawQuery.order !== 'desc') {
        throw new RuntimeAgentError('INVALID_REQUEST', 'order must be asc or desc');
      }
      order = rawQuery.order;
    }
    let cursor: string | undefined;
    if (rawQuery.cursor !== undefined) {
      if (
        rawQuery.cursor.length === 0 ||
        rawQuery.cursor.length > 4_096 ||
        !/^[\x21-\x7e]+$/.test(rawQuery.cursor)
      ) {
        throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid history cursor');
      }
      cursor = rawQuery.cursor;
    }

    const knownSessionIds = new Set<string>();
    if (this.meta?.opencodeSessionId != null) {
      knownSessionIds.add(this.meta.opencodeSessionId);
    }
    const currentSessionState = this.sessionState as SessionState | undefined;
    if (currentSessionState?.opencodeSessionId != null) {
      knownSessionIds.add(currentSessionState.opencodeSessionId);
    }
    if (knownSessionIds.size === 0 && this.meta === null) {
      try {
        const persistedMeta = await readDriveMeta(this.deps.store, this.paths);
        if (persistedMeta.opencodeSessionId !== null) {
          knownSessionIds.add(persistedMeta.opencodeSessionId);
        }
      } catch {
        // Metadata may not be initialized yet on a fresh Drive.
      }
    }
    if (knownSessionIds.size === 0 && currentSessionState === undefined) {
      try {
        const persistedSession = await readSessionState(
          this.deps.store,
          this.paths,
          this.config.sessionId,
          this.nowIso(),
        );
        if (persistedSession.opencodeSessionId !== null) {
          knownSessionIds.add(persistedSession.opencodeSessionId);
        }
      } catch {
        // Ignore missing or unreadable session state for history validation.
      }
    }
    if (knownSessionIds.size > 0 && !knownSessionIds.has(opencodeSessionId)) {
      throw new RuntimeAgentError(
        'OPENCODE_SESSION_MISMATCH',
        'Requested OpenCode session does not belong to this Runtime session',
      );
    }

    const empty = (): MessageList => MessageListSchema.parse({ items: [], nextCursor: null });
    if (
      !this.bootstrapped ||
      !this.opencodeReady ||
      this.phase === 'starting' ||
      this.phase === 'finalizing' ||
      this.phase === 'stopped'
    ) {
      // History is empty before OpenCode has been started/ready for this Runtime.
      if (this.config.scopedTurn)
        throw new RuntimeAgentError(
          'RUNTIME_NOT_READY',
          'Scoped conversation history is unavailable',
        );
      return empty();
    }

    try {
      const page = await this.deps.adapter.listMessages({
        sessionId: opencodeSessionId,
        limit,
        order,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const parsed = MessageListSchema.safeParse({
        items: page.messages,
        nextCursor: page.nextCursor,
      });
      if (!parsed.success) {
        throw new RuntimeAgentError('INTERNAL_ERROR', 'OpenCode returned an invalid history page', {
          detail: 'invalid_history_message',
        });
      }
      return parsed.data;
    } catch (error) {
      if (isRuntimeAgentError(error)) {
        throw error;
      }
      if (isOpenCodeAdapterError(error)) {
        if (error.code === 'OPENCODE_NOT_FOUND') {
          return empty();
        }
        if (error.code === 'OPENCODE_INVALID_REQUEST') {
          throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid history cursor', {
            detail: 'invalid_history_cursor',
          });
        }
        throw new RuntimeAgentError('INTERNAL_ERROR', 'Failed to read OpenCode history', {
          detail: `opencode_${error.code}`,
        });
      }
      throw new RuntimeAgentError('INTERNAL_ERROR', 'Failed to read OpenCode history', {
        detail: 'history_read_failed',
      });
    }
  }

  async drainSpoolEvents(turnId: string, afterAgentSeq: number): Promise<SpoolEvent[]> {
    if (!TurnIdSchema.safeParse(turnId).success) {
      throw new RuntimeAgentError('INVALID_REQUEST', 'Invalid turn ID');
    }
    const ctx = this.contexts.get(turnId);
    if (ctx !== undefined) {
      return ctx.spool.filter((event) => event.agentSeq > afterAgentSeq);
    }
    const state = await readTurnState(this.deps.store, this.paths, turnId);
    if (state === null) {
      throw new RuntimeAgentError('TURN_NOT_FOUND', 'Turn not found');
    }
    const events = await readSpoolEvents(this.deps.store, this.paths, turnId);
    return events.filter((event) => event.agentSeq > afterAgentSeq);
  }

  // ---------------------------------------------------------------------------
  // OpenCode event ingestion / durable resync
  // ---------------------------------------------------------------------------

  private async handleLiveEvent(rawEvent: OpenCodeV2Event): Promise<void> {
    await this.bootstrapGate;
    if (rawEvent.type === 'server.connected') {
      return;
    }
    if (this.deps.onOpencodeEvent !== undefined) {
      try {
        this.deps.onOpencodeEvent(rawEvent);
      } catch {
        // Observer errors must never break event ingestion.
      }
    }
    const normalized = normalizeOpencodeEvent(rawEvent);
    if (normalized === null) {
      return;
    }
    if (this.phase === 'stopped' || this.phase === 'finalizing') {
      return;
    }
    if (this.activeTurnId === null) {
      return;
    }
    const ctx = this.contexts.get(this.activeTurnId);
    if (ctx === undefined) {
      return;
    }
    const emission = await ctx.mutex.run<EmissionResult | null>(async () => {
      if (
        !ctx.acceptingEvents ||
        ctx.quarantineMode ||
        !isIngestStatus(ctx.state.status) ||
        ctx.acceptedEventIds.has(normalized.id)
      ) {
        return null;
      }
      const result = ctx.correlator.ingest(rawEvent);
      if (!result.accepted) {
        return null;
      }
      const agentSeq = ctx.spool.length === 0 ? 0 : lastAgentSeqOf(ctx.spool) + 1;
      const record: SpoolEvent = {
        turnId: ctx.state.turnId,
        agentSeq,
        eventId: EventIdSchema.parse(normalized.id),
        receivedAt: this.nowIso(),
        rawEvent: normalized,
      };
      await appendSpoolEvent(this.deps.store, this.paths, record);
      ctx.spool.push(record);
      ctx.acceptedEventIds.add(normalized.id);
      let terminalNew = false;
      if (result.terminal !== null) {
        ctx.state.terminal = {
          outcome: result.terminal.outcome,
          eventId: normalized.id,
          durableCursor:
            result.terminal.durableCursor === null
              ? null
              : plainCursor(result.terminal.durableCursor),
        };
        if (ctx.state.promptAccepted) {
          ctx.state.status = 'terminal_pending';
        }
        terminalNew = true;
      }
      ctx.state.assistantMessageIds = [...ctx.correlator.getAssistantMessageIds()];
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
      this.lastActivityAt = this.now();
      this.idleNotified = false;
      await this.updateSessionStateLocked((session) => {
        session.lastActivityAt = this.lastActivityAt.toISOString();
        session.lastTurnId = ctx.state.turnId;
      });
      const unacked = ctx.spool.filter((event) => event.agentSeq > ctx.ackAgentSeq);
      let pendingBytes = 0;
      for (const event of unacked) {
        pendingBytes += Buffer.byteLength(JSON.stringify(toAgentEvent(event)));
      }
      return {
        accepted: true,
        terminalNew,
        pendingEvents: unacked.length,
        pendingBytes,
      };
    });
    if (emission === null) {
      return;
    }
    if (ctx.state.promptAccepted && !ctx.quarantineMode && isAcceptedStatus(ctx.state.status)) {
      if (emission.terminalNew) {
        this.scheduleFlush(ctx, { immediate: true });
      } else {
        const threshold =
          emission.pendingEvents >= this.config.eventBatchMaxEvents ||
          emission.pendingBytes >= this.config.eventBatchMaxBytes;
        this.scheduleFlush(ctx, { immediate: threshold });
      }
    }
  }

  private async resyncActiveTurnAfterReconnect(): Promise<void> {
    if (this.activeTurnId === null) {
      return;
    }
    const ctx = this.contexts.get(this.activeTurnId);
    if (
      ctx === undefined ||
      !ctx.state.promptAccepted ||
      ctx.quarantineMode ||
      !isAcceptedStatus(ctx.state.status)
    ) {
      return;
    }
    const resync = await this.resyncDurableForTurn(ctx);
    if (!resync.ok) {
      return;
    }
    if (ctx.state.terminal !== null && ctx.state.terminalCursor === null) {
      await this.ensureTerminalSync(ctx);
    }
    if (ctx.state.promptAccepted && !ctx.quarantineMode) {
      this.kickSenderNow(ctx);
    }
  }

  private async readDurableLogForTurn(ctx: TurnContext): Promise<OpenCodeDurableLogResult | null> {
    try {
      return await this.deps.adapter.readDurableLog({
        sessionId: ctx.state.opencodeSessionId,
        ...(ctx.state.startCursor === null ? {} : { after: ctx.state.startCursor }),
      });
    } catch {
      return null;
    }
  }

  private async resyncDurableForTurn(
    ctx: TurnContext,
  ): Promise<{ ok: true; appended: number } | { ok: false }> {
    if (
      ctx.quarantineMode ||
      isQuarantineStatus(ctx.state.status) ||
      ctx.state.status === 'terminal_acked' ||
      ctx.state.status === 'failed_before_prompt'
    ) {
      return { ok: true, appended: 0 };
    }
    const latest = latestDurableCursorOfEvents(ctx.spool);
    const afterCursor =
      latest !== null && latest.aggregateID === ctx.state.opencodeSessionId
        ? latest
        : ctx.state.startCursor;
    let log: OpenCodeDurableLogResult;
    try {
      log = await this.deps.adapter.readDurableLog({
        sessionId: ctx.state.opencodeSessionId,
        ...(afterCursor === null ? {} : { after: afterCursor }),
      });
    } catch {
      return { ok: false };
    }
    if (log.synced.aggregateID !== ctx.state.opencodeSessionId) {
      return { ok: false };
    }
    const appended = await this.applyDurableEventsToTurn(ctx, log.events);
    if (appended > 0) {
      this.lastActivityAt = this.now();
      this.idleNotified = false;
      await this.updateSessionStateLocked((session) => {
        session.lastActivityAt = this.lastActivityAt.toISOString();
      });
    }
    return { ok: true, appended };
  }

  private async applyDurableEventsToTurn(
    ctx: TurnContext,
    events: readonly OpenCodeV2Event[],
  ): Promise<number> {
    return ctx.mutex.run(async () => {
      if (
        ctx.quarantineMode ||
        isQuarantineStatus(ctx.state.status) ||
        ctx.state.status === 'terminal_acked' ||
        ctx.state.status === 'failed_before_prompt'
      ) {
        return 0;
      }
      let appended = 0;
      for (const rawEvent of events) {
        if (ctx.state.terminal !== null && ctx.state.syntheticTerminal) {
          break;
        }
        const normalized = normalizeOpencodeEvent(rawEvent);
        if (normalized === null) {
          continue;
        }
        if (ctx.acceptedEventIds.has(normalized.id)) {
          continue;
        }
        const result = ctx.correlator.ingest(rawEvent);
        if (!result.accepted) {
          continue;
        }
        const agentSeq = ctx.spool.length === 0 ? 0 : lastAgentSeqOf(ctx.spool) + 1;
        const record: SpoolEvent = {
          turnId: ctx.state.turnId,
          agentSeq,
          eventId: EventIdSchema.parse(normalized.id),
          receivedAt: this.nowIso(),
          rawEvent: normalized,
        };
        await appendSpoolEvent(this.deps.store, this.paths, record);
        ctx.spool.push(record);
        ctx.acceptedEventIds.add(normalized.id);
        appended += 1;
        if (result.terminal !== null) {
          ctx.state.terminal = {
            outcome: result.terminal.outcome,
            eventId: normalized.id,
            durableCursor:
              result.terminal.durableCursor === null
                ? null
                : plainCursor(result.terminal.durableCursor),
          };
          if (ctx.state.promptAccepted) {
            ctx.state.status = 'terminal_pending';
          }
        }
      }
      if (appended > 0) {
        ctx.state.assistantMessageIds = [...ctx.correlator.getAssistantMessageIds()];
        ctx.state.updatedAt = this.nowIso();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
      }
      return appended;
    });
  }

  // ---------------------------------------------------------------------------
  // Terminal cursor sync and event batch sender
  // ---------------------------------------------------------------------------

  private ensureTerminalSync(ctx: TurnContext): Promise<void> {
    if (ctx.terminalSyncPromise !== null) {
      return ctx.terminalSyncPromise;
    }
    const task = this.doSyncTerminalCursor(ctx).finally(() => {
      ctx.terminalSyncPromise = null;
    });
    ctx.terminalSyncPromise = task;
    return task;
  }

  private async doSyncTerminalCursor(ctx: TurnContext): Promise<void> {
    for (let attempt = 1; attempt <= this.config.terminalSyncMaxAttempts; attempt += 1) {
      if (
        ctx.quarantineMode ||
        isQuarantineStatus(ctx.state.status) ||
        ctx.state.terminal === null ||
        ctx.state.terminalCursor !== null
      ) {
        return;
      }
      const terminalCursorAfter =
        ctx.state.terminal.durableCursor ??
        latestDurableCursorOfEvents(ctx.spool) ??
        ctx.state.startCursor;
      try {
        const result = await this.deps.adapter.readDurableLog({
          sessionId: ctx.state.opencodeSessionId,
          ...(terminalCursorAfter === null ? {} : { after: terminalCursorAfter }),
        });
        if (result.synced.aggregateID !== ctx.state.opencodeSessionId) {
          throw new OpenCodeAdapterError(
            'OPENCODE_DURABLE_LOG_MALFORMED',
            'durable log synced aggregate does not match the OpenCode session',
          );
        }
        const terminalCursor: AgentTerminalCursor = {
          opencodeEndCursor: result.cursor,
          watermark: String(result.synced.seq),
        };
        const applied = await ctx.mutex.run(async () => {
          if (
            ctx.quarantineMode ||
            isQuarantineStatus(ctx.state.status) ||
            ctx.state.terminalCursor !== null
          ) {
            return false;
          }
          ctx.state.terminalCursor = terminalCursor;
          ctx.state.status = 'terminal_synced';
          ctx.state.updatedAt = this.nowIso();
          await writeTurnState(this.deps.store, this.paths, ctx.state);
          return true;
        });
        if (applied) {
          return;
        }
        return;
      } catch (error) {
        if (attempt >= this.config.terminalSyncMaxAttempts) {
          const code = safeFailureCode(error).code;
          await ctx.mutex.run(async () => {
            if (ctx.state.terminalCursor !== null || isQuarantineStatus(ctx.state.status)) {
              return;
            }
            ctx.quarantineMode = true;
            ctx.acceptingEvents = false;
            this.clearSenderTimer(ctx);
            ctx.senderAbort.abort();
            ctx.state.status = 'quarantine_error';
            ctx.state.promptAccepted = false;
            ctx.state.quarantineReason = 'terminal_cursor_unavailable';
            ctx.state.failureDetail = code;
            ctx.state.updatedAt = this.nowIso();
            await writeTurnState(this.deps.store, this.paths, ctx.state);
          });
          await this.updateSessionStateLocked((session) => {
            session.recoveryRequired = true;
            session.lastActivityAt = this.nowIso();
          });
          return;
        }
        const waited = await delayAbortable(
          this.config.terminalSyncRetryDelayMs * attempt,
          ctx.senderAbort.signal,
        );
        if (!waited) {
          return;
        }
      }
    }
  }

  private clearSenderTimer(ctx: TurnContext): void {
    if (ctx.senderTimer !== null) {
      clearTimeout(ctx.senderTimer);
      ctx.senderTimer = null;
    }
  }

  private scheduleFlush(ctx: TurnContext, options: { immediate: boolean }): void {
    if (
      !this.bootstrapped ||
      this.phase === 'stopped' ||
      this.phase === 'finalizing' ||
      ctx.quarantineMode ||
      !ctx.state.promptAccepted ||
      ctx.state.status === 'terminal_acked'
    ) {
      return;
    }
    if (options.immediate) {
      this.clearSenderTimer(ctx);
      this.kickSenderNow(ctx);
      return;
    }
    if (ctx.senderTimer !== null) {
      return;
    }
    ctx.senderTimer = setTimeout(() => {
      ctx.senderTimer = null;
      this.kickSenderNow(ctx);
    }, this.config.eventBatchDelayMs);
    (ctx.senderTimer as { unref?: () => void }).unref?.();
  }

  private kickSenderNow(ctx: TurnContext): void {
    if (
      !this.bootstrapped ||
      this.phase === 'stopped' ||
      this.phase === 'finalizing' ||
      ctx.quarantineMode ||
      !ctx.state.promptAccepted ||
      ctx.state.status === 'terminal_acked'
    ) {
      return;
    }
    if (ctx.senderRunning) {
      ctx.senderRequested = true;
      return;
    }
    ctx.senderRunning = true;
    ctx.senderRequested = false;
    void this.runSender(ctx)
      .catch(() => {
        // Failures are recorded on the Turn state inside runSender/sendBatch.
      })
      .finally(() => {
        ctx.senderRunning = false;
        if (ctx.senderRequested) {
          ctx.senderRequested = false;
          this.kickSenderNow(ctx);
        }
      });
  }

  private senderEligible(ctx: TurnContext): boolean {
    return (
      this.bootstrapped &&
      this.phase !== 'stopped' &&
      this.phase !== 'finalizing' &&
      !ctx.quarantineMode &&
      ctx.state.promptAccepted &&
      !isQuarantineStatus(ctx.state.status) &&
      ctx.state.status !== 'terminal_acked' &&
      isAcceptedStatus(ctx.state.status)
    );
  }

  private async runSender(ctx: TurnContext): Promise<void> {
    for (;;) {
      if (!this.senderEligible(ctx)) {
        return;
      }
      type SenderSnapshot =
        | { kind: 'stop' }
        | { kind: 'sync_terminal' }
        | { kind: 'error'; reason: string }
        | {
            kind: 'batch';
            request: EventBatchRequest;
            includesTerminal: boolean;
            lastAgentSeq: number;
          };
      const snapshot = await ctx.mutex.run<SenderSnapshot>(async () => {
        if (!this.senderEligible(ctx)) {
          return { kind: 'stop' };
        }
        const unacked = ctx.spool.filter((event) => event.agentSeq > ctx.ackAgentSeq);
        if (unacked.length === 0) {
          return { kind: 'stop' };
        }
        const terminalState = ctx.state.terminal;
        if (terminalState !== null) {
          const terminalIndex = ctx.spool.findIndex(
            (event) => event.eventId === terminalState.eventId,
          );
          if (terminalIndex === -1) {
            return { kind: 'error', reason: 'terminal_event_missing' };
          }
          if (terminalIndex !== ctx.spool.length - 1) {
            return { kind: 'error', reason: 'agent_event_after_terminal' };
          }
          if (ctx.state.terminalCursor === null) {
            return { kind: 'sync_terminal' };
          }
        }
        const batchEvents: SpoolEvent[] = [];
        let bytes = 512;
        for (const event of unacked) {
          const encoded = JSON.stringify(toAgentEvent(event));
          const size = Buffer.byteLength(encoded);
          if (
            batchEvents.length > 0 &&
            (batchEvents.length >= this.config.eventBatchMaxEvents ||
              bytes + size > this.config.eventBatchMaxBytes)
          ) {
            break;
          }
          batchEvents.push(event);
          bytes += size;
          if (batchEvents.length >= this.config.eventBatchMaxEvents) {
            break;
          }
        }
        const first = batchEvents[0];
        const last = batchEvents[batchEvents.length - 1];
        if (first === undefined || last === undefined) {
          return { kind: 'stop' };
        }
        const includesTerminal = terminalState !== null && last.eventId === terminalState.eventId;
        const terminalCursor =
          includesTerminal && ctx.state.terminalCursor !== null
            ? ctx.state.terminalCursor
            : undefined;
        const request = EventBatchRequestSchema.parse({
          sessionId: ctx.state.sessionId,
          runtimeGeneration: ctx.state.runtimeGeneration,
          ...(ctx.state.operationId === undefined ? {} : { operationId: ctx.state.operationId }),
          turnId: ctx.state.turnId,
          firstAgentSeq: first.agentSeq,
          lastAgentSeq: last.agentSeq,
          events: batchEvents.map(toAgentEvent),
          ...(terminalCursor === undefined ? {} : { terminalCursor }),
        });
        return {
          kind: 'batch',
          request,
          includesTerminal,
          lastAgentSeq: last.agentSeq,
        };
      });

      if (snapshot.kind === 'stop') {
        return;
      }
      if (snapshot.kind === 'sync_terminal') {
        await this.ensureTerminalSync(ctx);
        if (ctx.state.terminalCursor === null || !this.senderEligible(ctx)) {
          return;
        }
        continue;
      }
      if (snapshot.kind === 'error') {
        await this.markQuarantine(ctx, snapshot.reason);
        await this.markQuarantineError(ctx, snapshot.reason);
        return;
      }

      const sendResult = await this.sendBatchWithRetry(ctx, snapshot.request);
      if (sendResult.kind !== 'ok') {
        return;
      }
      await ctx.mutex.run(async () => {
        const spoolLast = lastAgentSeqOf(ctx.spool);
        const ack = Math.max(ctx.ackAgentSeq, Math.min(sendResult.response.ackAgentSeq, spoolLast));
        if (ack > ctx.ackAgentSeq) {
          await writeAckFile(this.deps.store, this.paths, {
            turnId: ctx.state.turnId,
            ackAgentSeq: ack,
            ...(sendResult.response.lastSeq >= 0 ? { lastSeq: sendResult.response.lastSeq } : {}),
            nowIso: this.nowIso(),
          });
          ctx.ackAgentSeq = ack;
        }
        if (snapshot.includesTerminal && sendResult.response.ackAgentSeq >= snapshot.lastAgentSeq) {
          await this.applyTerminalAckLocked(ctx);
        }
        ctx.state.updatedAt = this.nowIso();
        await writeTurnState(this.deps.store, this.paths, ctx.state);
      });
    }
  }

  private async applyTerminalAckLocked(ctx: TurnContext): Promise<void> {
    const updatedAt = this.nowIso();
    const nextState: TurnState = {
      ...ctx.state,
      status: 'terminal_acked',
      promptAccepted: false,
      updatedAt,
    };
    const endCursor = nextState.terminalCursor?.opencodeEndCursor ?? null;
    await writeTurnState(this.deps.store, this.paths, nextState);
    this.lastActivityAt = this.now();
    this.idleNotified = false;
    await this.updateSessionStateLocked((session) => {
      if (!this.config.scopedTurn && endCursor !== null) {
        session.durableCursor = endCursor;
      }
      session.lastActivityAt = this.lastActivityAt.toISOString();
      session.lastTurnId = nextState.turnId;
      if (!this.config.scopedTurn) session.recoveryRequired = false;
    });
    ctx.state.status = 'terminal_acked';
    ctx.state.promptAccepted = false;
    ctx.state.updatedAt = updatedAt;
    ctx.acceptingEvents = false;
    if (this.activeTurnId === nextState.turnId) {
      this.activeTurnId = null;
    }
  }

  private async sendBatchWithRetry(
    ctx: TurnContext,
    request: EventBatchRequest,
  ): Promise<
    { kind: 'ok'; response: EventBatchResponse } | { kind: 'aborted' } | { kind: 'fatal' }
  > {
    let attempt = 0;
    for (;;) {
      if (!this.senderEligible(ctx) || ctx.senderAbort.signal.aborted) {
        return { kind: 'aborted' };
      }
      attempt += 1;
      try {
        const response = await this.deps.controlPlane.sendEvents(this.config.runtimeId, request, {
          signal: ctx.senderAbort.signal,
        });
        if (response.ackAgentSeq < request.lastAgentSeq) {
          throw new ControlPlaneHttpError('INVALID_ACK', 'Control plane returned a stale ack', {
            retryable: true,
          });
        }
        return { kind: 'ok', response };
      } catch (error) {
        if (ctx.senderAbort.signal.aborted) {
          return { kind: 'aborted' };
        }
        if (isControlPlaneHttpError(error)) {
          if (error.code === 'ABORTED') {
            return { kind: 'aborted' };
          }
          if (error.code === 'AGENT_EVENT_AFTER_TERMINAL') {
            await this.markQuarantine(ctx, 'agent_event_after_terminal');
            try {
              await this.runQuarantineDrain(ctx, {
                reason: 'agent_event_after_terminal',
                interruptActiveExecution: true,
              });
            } catch {
              await this.markQuarantineError(ctx, 'AGENT_EVENT_AFTER_TERMINAL');
            }
            return { kind: 'aborted' };
          }
          if (error.code === 'AGENT_SEQ_GAP') {
            const waited = await delayAbortable(
              Math.min(2_000, this.config.callbackRetryDelayMs * 2 ** Math.min(attempt - 1, 5)),
              ctx.senderAbort.signal,
            );
            if (!waited) return { kind: 'aborted' };
            continue;
          }
          if (
            error.status === 401 ||
            error.status === 403 ||
            error.code === 'RUNTIME_GENERATION_MISMATCH' ||
            error.code === 'STALE_RUNTIME_GENERATION' ||
            error.code === 'RUNTIME_NOT_CURRENT' ||
            error.code === 'RUNTIME_UNAUTHORIZED'
          ) {
            await this.markSenderFatal(ctx, error.code);
            return { kind: 'fatal' };
          }
          if (error.retryable) {
            const waited = await delayAbortable(
              Math.min(2_000, this.config.callbackRetryDelayMs * 2 ** Math.min(attempt - 1, 5)),
              ctx.senderAbort.signal,
            );
            if (!waited) return { kind: 'aborted' };
            continue;
          }
          await this.markSenderFatal(ctx, error.code);
          return { kind: 'fatal' };
        }
        const waited = await delayAbortable(
          Math.min(2_000, this.config.callbackRetryDelayMs * 2 ** Math.min(attempt - 1, 5)),
          ctx.senderAbort.signal,
        );
        if (!waited) return { kind: 'aborted' };
      }
    }
  }

  private async markSenderFatal(ctx: TurnContext, code: string): Promise<void> {
    await ctx.mutex.run(async () => {
      if (ctx.state.status === 'terminal_acked' || ctx.state.status === 'quarantine_complete') {
        return;
      }
      ctx.quarantineMode = true;
      ctx.acceptingEvents = false;
      this.clearSenderTimer(ctx);
      ctx.senderAbort.abort();
      ctx.state.status = 'quarantine_pending';
      ctx.state.promptAccepted = false;
      ctx.state.quarantineReason = `event_batch_failed:${code}`;
      ctx.state.failureDetail = code;
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
    });
  }

  // ---------------------------------------------------------------------------
  // Quarantine drain
  // ---------------------------------------------------------------------------

  private runQuarantineDrain(
    ctx: TurnContext,
    options: { reason: string; interruptActiveExecution: boolean },
  ): Promise<ReconciliationRecord> {
    if (ctx.quarantineDrainPromise !== null) {
      return ctx.quarantineDrainPromise;
    }
    const task = this.doQuarantineDrain(ctx, options).finally(() => {
      ctx.quarantineDrainPromise = null;
    });
    ctx.quarantineDrainPromise = task;
    return task;
  }

  private async analyzeTurnForQuarantine(ctx: TurnContext): Promise<DurableLogAnalysis> {
    await this.abortPromptAfterGrace(ctx);
    const snapshot = await ctx.mutex.run(async () => {
      ctx.quarantineMode = true;
      ctx.acceptingEvents = false;
      this.clearSenderTimer(ctx);
      ctx.senderAbort.abort();
      return {
        state: ctx.state,
        spool: [...ctx.spool],
      };
    });
    const correlator = this.createCorrelator(snapshot.state);
    let syntheticTerminal: { outcome: 'interrupted'; eventId: string } | null = null;
    if (snapshot.state.syntheticTerminal && snapshot.state.terminal !== null) {
      syntheticTerminal = {
        outcome: 'interrupted',
        eventId: snapshot.state.terminal.eventId,
      };
    }
    for (const record of snapshot.spool) {
      if (record.eventId === syntheticTerminal?.eventId) {
        continue;
      }
      try {
        correlator.ingest(record.rawEvent as unknown as OpenCodeV2Event);
      } catch {
        // Keep proceeding with durable log evidence.
      }
    }
    const durable = await this.deps.adapter.readDurableLog({
      sessionId: snapshot.state.opencodeSessionId,
      ...(snapshot.state.startCursor === null ? {} : { after: snapshot.state.startCursor }),
    });
    if (this.config.scopedTurn)
      this.observedScopedCursor(durable, snapshot.state.opencodeSessionId);
    if (durable.synced.aggregateID !== snapshot.state.opencodeSessionId) {
      throw new Error('durable cursor aggregate mismatch');
    }
    for (const event of durable.events) {
      try {
        correlator.ingest(event);
      } catch {
        // Durable log ingestion is best-effort for correlation; cursor still must sync.
      }
    }
    const correlatedTerminal = correlator.getTerminal();
    const terminal =
      correlatedTerminal !== null
        ? correlatedTerminal
        : syntheticTerminal !== null
          ? {
              outcome: syntheticTerminal.outcome,
              event: {
                id: syntheticTerminal.eventId,
              } as unknown as OpenCodeV2Event,
            }
          : null;
    const execution: ReconciliationRecord['execution'] =
      correlatedTerminal !== null
        ? { outcome: correlatedTerminal.outcome, eventId: correlatedTerminal.event.id }
        : syntheticTerminal !== null
          ? { outcome: syntheticTerminal.outcome, eventId: syntheticTerminal.eventId }
          : { outcome: 'none', eventId: null };
    const activeExecution =
      terminal === null &&
      (correlator.getPhase() === 'executing' || hasActiveExecutionInEvents(durable.events));
    return {
      durable,
      correlator,
      terminal: correlatedTerminal,
      syntheticTerminal,
      execution,
      activeExecution,
      reconciledAgentSeq: snapshot.spool.length === 0 ? null : lastAgentSeqOf(snapshot.spool),
    };
  }

  private async doQuarantineDrain(
    ctx: TurnContext,
    options: { reason: string; interruptActiveExecution: boolean },
  ): Promise<ReconciliationRecord> {
    const existingComplete = await ctx.mutex.run(async () => {
      if (
        ctx.state.reconciliation?.status === 'complete' &&
        ctx.state.status === 'quarantine_complete'
      ) {
        return ctx.state.reconciliation;
      }
      return null;
    });
    if (existingComplete !== null) {
      return existingComplete;
    }
    await this.markQuarantine(ctx, options.reason);
    await this.abortPromptAfterGrace(ctx);

    let analysis: DurableLogAnalysis | null = null;
    try {
      analysis = await this.analyzeTurnForQuarantine(ctx);
      let interrupted = false;
      if (analysis.activeExecution && options.interruptActiveExecution) {
        try {
          await this.deps.adapter.interrupt({ sessionId: ctx.state.opencodeSessionId });
          interrupted = true;
        } catch {
          interrupted = false;
        }
        for (let poll = 0; poll < this.config.quarantineMaxPolls; poll += 1) {
          if (poll > 0 || interrupted) {
            await delay(this.config.quarantinePollIntervalMs * poll);
          }
          analysis = await this.analyzeTurnForQuarantine(ctx);
          if (!analysis.activeExecution) {
            break;
          }
        }
      }
      if (!analysis.activeExecution) {
        const cancel = await this.cancelPendingInbox(ctx);
        if (!cancel.ok) {
          return this.persistReconcileError(
            ctx,
            options.reason,
            analysis,
            'INBOX_NOT_CANCELLED',
            'Failed to cancel the queued inbox item',
          );
        }
        if (cancel.cancelled) {
          analysis = await this.analyzeTurnForQuarantine(ctx);
        }
      }
      if (analysis.activeExecution) {
        return this.persistReconcileError(
          ctx,
          options.reason,
          analysis,
          'ACTIVE_EXECUTION_REMAINS',
          'OpenCode execution is still active after interrupt',
        );
      }
      const record: ReconciliationRecord = {
        status: 'complete',
        reconciledAgentSeq: analysis.reconciledAgentSeq,
        execution: analysis.execution,
        opencodeEndCursor: plainCursor(analysis.durable.cursor),
        watermark: String(analysis.durable.synced.seq),
        activeExecution: false,
        logSynced: true,
        reason: options.reason,
        error: null,
        updatedAt: this.nowIso(),
      };
      await this.persistReconcileComplete(ctx, record);
      return record;
    } catch (error) {
      if (analysis !== null) {
        return this.persistReconcileError(
          ctx,
          options.reason,
          analysis,
          safeFailureCode(error).code,
          'Failed to confirm the durable cursor during quarantine drain',
        );
      }
      return this.buildAndPersistReconcileError(ctx, options.reason, null, error);
    }
  }

  private async persistReconcileComplete(
    ctx: TurnContext,
    record: ReconciliationRecord,
  ): Promise<void> {
    await ctx.mutex.run(async () => {
      const updatedAt = this.nowIso();
      const nextState: TurnState = {
        ...ctx.state,
        reconciliation: record,
        status: 'quarantine_complete',
        promptAccepted: false,
        failureDetail: null,
        updatedAt,
      };
      await writeTurnState(this.deps.store, this.paths, nextState);
      this.lastActivityAt = this.now();
      this.idleNotified = false;
      if (!this.config.scopedTurn) {
        await this.updateSessionStateLocked((session) => {
          if (record.opencodeEndCursor !== null) {
            session.durableCursor = record.opencodeEndCursor;
          }
          session.opencodeSessionId = nextState.opencodeSessionId;
          session.recoveryRequired = false;
          session.lastActivityAt = this.lastActivityAt.toISOString();
          session.lastTurnId = nextState.turnId;
        });
      }
      ctx.state.reconciliation = record;
      ctx.state.status = 'quarantine_complete';
      ctx.state.promptAccepted = false;
      ctx.state.failureDetail = null;
      ctx.state.updatedAt = updatedAt;
      ctx.acceptingEvents = false;
      ctx.quarantineMode = true;
      if (this.activeTurnId === nextState.turnId) {
        this.activeTurnId = null;
      }
    });
  }

  private async persistReconcileError(
    ctx: TurnContext,
    reason: string,
    analysis: DurableLogAnalysis | null,
    code: string,
    message: string,
  ): Promise<ReconciliationRecord> {
    const record: ReconciliationRecord = {
      status: 'error',
      reconciledAgentSeq: analysis?.reconciledAgentSeq ?? null,
      execution: analysis?.execution ?? { outcome: 'none', eventId: null },
      opencodeEndCursor: analysis === null ? null : plainCursor(analysis.durable.cursor),
      watermark: analysis === null ? null : String(analysis.durable.synced.seq),
      activeExecution: analysis?.activeExecution ?? false,
      logSynced: analysis !== null,
      reason,
      error: { code, message },
      updatedAt: this.nowIso(),
    };
    await this.applyReconcileError(ctx, record);
    return record;
  }

  private async buildAndPersistReconcileError(
    ctx: TurnContext,
    reason: string,
    analysis: DurableLogAnalysis | null,
    error: unknown,
  ): Promise<ReconciliationRecord> {
    const safe = safeFailureCode(error);
    return this.persistReconcileError(ctx, reason, analysis, safe.code, safe.message);
  }

  private async applyReconcileError(ctx: TurnContext, record: ReconciliationRecord): Promise<void> {
    await ctx.mutex.run(async () => {
      ctx.state.reconciliation = record;
      ctx.state.status = 'quarantine_error';
      ctx.state.promptAccepted = false;
      ctx.acceptingEvents = false;
      ctx.quarantineMode = true;
      ctx.state.failureDetail = record.error?.code ?? 'reconcile_error';
      ctx.state.updatedAt = this.nowIso();
      await writeTurnState(this.deps.store, this.paths, ctx.state);
      await this.updateSessionStateLocked((session) => {
        session.recoveryRequired = true;
        session.lastActivityAt = this.nowIso();
      });
    });
  }

  private toReconcileResponse(turnId: string, record: ReconciliationRecord): ReconcileResponse {
    return {
      turnId,
      status: record.status,
      reconciledAgentSeq: record.reconciledAgentSeq,
      execution: record.execution,
      opencodeEndCursor: record.opencodeEndCursor,
      watermark: record.watermark,
      activeExecution: record.activeExecution,
      logSynced: record.logSynced,
      recoveryRequired: record.status === 'error',
      reason: record.reason,
      error: record.error,
    };
  }

  // ---------------------------------------------------------------------------
  // Readiness / heartbeat / idle
  // ---------------------------------------------------------------------------

  private async emitReadyOnce(startupMs: number): Promise<void> {
    if (this.readySent) {
      return;
    }
    const body = RuntimeReadyRequestSchema.parse({
      sessionId: this.config.sessionId,
      runtimeGeneration: this.config.runtimeGeneration,
      ...(this.config.operationId === undefined ? {} : { operationId: this.config.operationId }),
      ...(this.opencodeVersion === null ? {} : { opencodeVersion: this.opencodeVersion }),
      startupMs,
    });
    await this.deps.controlPlane.ready(this.config.runtimeId, body);
    this.readySent = true;
    this.opencodeFailure = null;
  }

  private scheduleReadyRetry(startupMs: number): void {
    if (
      this.readyRetryTimer !== null ||
      this.readySent ||
      this.phase === 'stopped' ||
      this.phase === 'finalizing'
    ) {
      return;
    }
    this.readyRetryCount += 1;
    const waitMs = Math.min(
      5_000,
      this.config.callbackRetryDelayMs * 2 ** Math.min(this.readyRetryCount - 1, 6),
    );
    this.readyRetryTimer = setTimeout(() => {
      this.readyRetryTimer = null;
      if (this.phase === 'stopped' || this.phase === 'finalizing' || this.readySent) {
        return;
      }
      void this.emitReadyOnce(startupMs).catch(() => {
        this.scheduleReadyRetry(startupMs);
      });
    }, waitMs);
    (this.readyRetryTimer as { unref?: () => void }).unref?.();
  }

  private startHeartbeatTimer(): void {
    if (this.config.scopedTurn || !this.config.autoHeartbeat || this.heartbeatTimer !== null) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      void this.tickHeartbeat().catch(() => {
        // Transient callback failures are retried on the next heartbeat interval.
      });
    }, this.config.heartbeatIntervalMs);
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async tickHeartbeat(): Promise<void> {
    if (
      this.config.scopedTurn ||
      !this.bootstrapped ||
      this.phase === 'stopped' ||
      this.phase === 'finalizing' ||
      this.heartbeatInFlight
    ) {
      return;
    }
    this.heartbeatInFlight = true;
    try {
      const activeContext =
        this.activeTurnId === null ? undefined : this.contexts.get(this.activeTurnId);
      const activeTurnId =
        activeContext !== undefined && isUnresolvedStatus(activeContext.state.status)
          ? this.activeTurnId
          : null;
      const lastAgentSeq = activeContext === undefined ? -1 : lastAgentSeqOf(activeContext.spool);
      const pendingEvents =
        activeContext === undefined
          ? 0
          : activeContext.spool.filter((event) => event.agentSeq > activeContext.ackAgentSeq)
              .length;
      const now = this.now();
      const elapsed = now.getTime() - this.lastActivityAt.getTime();
      const idle =
        activeTurnId === null &&
        !this.sessionState.recoveryRequired &&
        elapsed >= this.config.idleTimeoutMs;
      const operationId = activeContext?.state.operationId ?? this.config.operationId;
      const body = HeartbeatRequestSchema.parse({
        sessionId: this.config.sessionId,
        runtimeGeneration: this.config.runtimeGeneration,
        ...(operationId === undefined ? {} : { operationId }),
        activeTurnId,
        idle,
        spool: {
          lastAgentSeq: lastAgentSeq < 0 ? 0 : lastAgentSeq,
          pendingEvents,
        },
        lastActivityAt: this.lastActivityAt.toISOString(),
      });
      await this.deps.controlPlane.heartbeat(this.config.runtimeId, body);
      this.lastHeartbeatAt = now;
      if (idle) {
        if (!this.idleNotified) {
          const idleBody = IdleRequestSchema.parse({
            sessionId: this.config.sessionId,
            runtimeGeneration: this.config.runtimeGeneration,
            ...(this.config.operationId === undefined
              ? {}
              : { operationId: this.config.operationId }),
            lastActivityAt: this.lastActivityAt.toISOString(),
          });
          await this.deps.controlPlane.idle(this.config.runtimeId, idleBody);
          this.idleNotified = true;
        }
      } else {
        this.idleNotified = false;
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  getLastHeartbeatAt(): Date | null {
    return this.lastHeartbeatAt;
  }
}
