import { and, eq } from 'drizzle-orm';
import {
  decodeListCursor,
  encodeListCursor,
  MessageListSchema,
  MessageSchema,
  SESSION_ID_PATTERN,
  type Message,
  type MessageList,
  type SessionId,
} from '@cloud-opencode/contracts';
import {
  createRuntimeInTransaction,
  lockSessionForUpdate,
  readMessageCachePage,
  type SessionDetail,
  runtimes,
  volumes,
  withAppOwnerScope,
  type Db,
  type ManagedSessionRow,
  type RuntimeRow,
} from '@cloud-opencode/db';
import { ApiProblemError, HistoryReaderUnavailableError } from '../errors.js';
import type { ControlPlaneConfig } from '../config.js';
import {
  classifyDriveAttachment,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import { assertOwnerRuntimeQuotaInTransaction } from './quota.js';
import { buildEnsureRuntimeInput, buildScopedBootstrapInput } from './runtime-bootstrap.js';
import type { SessionService } from './session-service.js';

export type HistoryOrder = 'asc' | 'desc';

export interface ConversationHistoryReaderInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly opencodeSessionId: string;
  readonly runtimeId: string;
  readonly runtimeGeneration: number;
  readonly agentEndpoint: string;
  readonly timeoutMs?: number;
  readonly strict?: boolean;
}

export interface ConversationHistoryReader {
  listMessages(input: ConversationHistoryReaderInput): Promise<readonly unknown[]>;
}

export class UnconfiguredConversationHistoryReader implements ConversationHistoryReader {
  async listMessages(): Promise<readonly unknown[]> {
    throw new HistoryReaderUnavailableError();
  }
}

export interface ListMessagesServiceInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly limit: number;
  readonly order: HistoryOrder;
  readonly cursor?: string | null;
}

export interface HistoryService {
  listMessages(input: ListMessagesServiceInput): Promise<MessageList>;
}

function compareMessages(left: Message, right: Message): number {
  if (left.time.created !== right.time.created) {
    return left.time.created < right.time.created ? -1 : 1;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export function paginateMessages(input: {
  messages: readonly Message[];
  limit: number;
  order: HistoryOrder;
  cursor: { createdAt: number; id: string } | null;
}): { items: Message[]; nextCursor: { createdAt: number; id: string } | null } {
  const sorted = [...input.messages].sort((a, b) =>
    input.order === 'asc' ? compareMessages(a, b) : compareMessages(b, a),
  );
  const filtered = input.cursor
    ? sorted.filter((message) => {
        if (input.order === 'asc') {
          if (message.time.created !== input.cursor!.createdAt) {
            return message.time.created > input.cursor!.createdAt;
          }
          return message.id > input.cursor!.id;
        }
        if (message.time.created !== input.cursor!.createdAt) {
          return message.time.created < input.cursor!.createdAt;
        }
        return message.id < input.cursor!.id;
      })
    : sorted;
  const page = filtered.slice(0, input.limit);
  const hasMore = filtered.length > input.limit;
  const last = page[page.length - 1];
  return {
    items: page,
    nextCursor: hasMore && last ? { createdAt: last.time.created, id: last.id } : null,
  };
}

export class DefaultHistoryService implements HistoryService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly sessions: SessionService;
  private readonly runtimes: RuntimeProvider;
  private readonly volumeProvider?: VolumeProvider;
  private readonly reader: ConversationHistoryReader;

  constructor(options: {
    db: Db;
    config: ControlPlaneConfig;
    sessions: SessionService;
    runtimes: RuntimeProvider;
    reader?: ConversationHistoryReader;
    volumeProvider?: VolumeProvider;
  }) {
    this.db = options.db;
    this.config = options.config;
    this.sessions = options.sessions;
    this.runtimes = options.runtimes;
    this.volumeProvider = options.volumeProvider;
    this.reader = options.reader ?? new UnconfiguredConversationHistoryReader();
  }

  async listMessages(input: ListMessagesServiceInput): Promise<MessageList> {
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const detail = await this.sessions.getDetail(input.ownerId, input.sessionId);
    if (!detail.volume || detail.volume.state === 'error' || detail.volume.state === 'deleted') {
      throw new ApiProblemError('VOLUME_EXPIRED');
    }
    const order = input.order;
    if (order !== 'asc' && order !== 'desc') {
      throw new ApiProblemError('INVALID_REQUEST', { detail: 'order must be asc or desc' });
    }
    let cursor: { createdAt: number; id: string } | null = null;
    if (input.cursor !== undefined && input.cursor !== null && input.cursor.length > 0) {
      const decoded = decodeListCursor(input.cursor, this.config.cursorSecret, {
        resource: 'messages',
        sessionId: input.sessionId as SessionId,
        sort: order,
      });
      if (!decoded.ok || decoded.payload.resource !== 'messages') {
        throw new ApiProblemError('INVALID_CURSOR');
      }
      cursor = { createdAt: decoded.payload.createdAt, id: decoded.payload.id };
    }
    if (this.config.sandboxMode === 'scoped' && detail.session.deletingAt) {
      throw new ApiProblemError('SESSION_DELETING');
    }
    if (
      detail.session.opencodeSessionId === null ||
      (this.config.sandboxMode === 'scoped' &&
        detail.session.opencodeSessionState === 'uninitialized')
    ) {
      return MessageListSchema.parse({ items: [], nextCursor: null });
    }
    if (detail.session.deletingAt !== null) throw new ApiProblemError('SESSION_DELETING');
    const page =
      this.config.sandboxMode === 'scoped'
        ? await this.readScopedHistory(input, detail, cursor)
        : await this.readLegacyHistory(input, detail, cursor, detail.session.opencodeSessionId);
    const nextCursor = page.nextCursor
      ? encodeListCursor(
          {
            v: 1,
            resource: 'messages',
            sessionId: input.sessionId as SessionId,
            createdAt: page.nextCursor.createdAt,
            id: page.nextCursor.id,
            sort: order,
          },
          this.config.cursorSecret,
        )
      : null;
    return MessageListSchema.parse({ items: page.items, nextCursor });
  }

  private async readLegacyHistory(
    input: ListMessagesServiceInput,
    detail: SessionDetail,
    cursor: { createdAt: number; id: string } | null,
    opencodeSessionId: string,
  ) {
    const runtime = await this.ensureRuntimeForHistoryRead(detail.session, detail.runtime);
    const messages = await this.reader.listMessages({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      opencodeSessionId,
      runtimeId: runtime.id,
      runtimeGeneration: runtime.generation,
      agentEndpoint: runtime.agentEndpoint,
    });
    return paginateMessages({
      ...input,
      cursor,
      messages: messages.map((message) => MessageSchema.parse(message)),
    });
  }

  private async readScopedHistory(
    input: ListMessagesServiceInput,
    detail: SessionDetail,
    cursor: { createdAt: number; id: string } | null,
  ) {
    const { session, runtime, volume, activeTurn } = detail;
    if (
      runtime &&
      volume &&
      activeTurn?.status === 'running' &&
      !session.cleanupStep &&
      session.opencodeSessionId &&
      this.volumeProvider
    ) {
      try {
        const { ref, volume: drive } = buildScopedBootstrapInput({
          config: this.config,
          session,
          runtime,
          volume,
        });
        const status = await this.runtimes.describe(ref);
        const attachment = classifyDriveAttachment(
          drive,
          await this.volumeProvider.describe(drive),
          {
            sandboxName: ref.sandboxName,
            sandboxSessionId: ref.ownership.sandboxSessionId,
          },
        );
        if (
          status.endpoint &&
          status.sessionStatus === 'running' &&
          status.managedBy === 'cloud-opencode' &&
          status.sessionId === session.id &&
          status.runtimeId === runtime.id &&
          status.runtimeGeneration === runtime.generation &&
          status.region === drive.region &&
          status.mounts['/vol']?.drive === drive.name &&
          status.mounts['/vol']?.mode === 'read-write' &&
          status.sandboxSessionId === ref.ownership.sandboxSessionId &&
          attachment === 'attached'
        ) {
          const messages = await this.reader.listMessages({
            ownerId: input.ownerId,
            sessionId: session.id,
            opencodeSessionId: session.opencodeSessionId,
            runtimeId: runtime.id,
            runtimeGeneration: runtime.generation,
            agentEndpoint: status.endpoint,
            timeoutMs: 10_000,
            strict: true,
          });
          const current = await this.sessions.getDetail(input.ownerId, input.sessionId);
          if (current.session.deletingAt || current.runtime?.id !== runtime.id) {
            throw new ApiProblemError('HISTORY_UNAVAILABLE');
          }
          return paginateMessages({
            ...input,
            cursor,
            messages: messages.map((message) => MessageSchema.parse(message)),
          });
        }
      } catch {
        // Fall back to a complete cache generation if live reads become unavailable.
      }
    }
    const cached = await readMessageCachePage(this.db, { ...input, cursor });
    if (!cached) throw new ApiProblemError('HISTORY_UNAVAILABLE');
    return cached;
  }

  private async ensureRuntimeForHistoryRead(
    session: ManagedSessionRow,
    currentRuntime: RuntimeRow | null,
  ): Promise<RuntimeRow & { agentEndpoint: string }> {
    if (
      currentRuntime &&
      (currentRuntime.state === 'ready' || currentRuntime.state === 'busy') &&
      currentRuntime.agentEndpoint !== null
    ) {
      return currentRuntime as RuntimeRow & { agentEndpoint: string };
    }
    if (
      currentRuntime &&
      (currentRuntime.state === 'starting' ||
        currentRuntime.state === 'stopping' ||
        currentRuntime.state === 'error')
    ) {
      throw new ApiProblemError('RUNTIME_START_FAILED', {
        detail: 'Runtime is not available for a synchronous history read',
      });
    }
    if (session.opencodeSessionState === 'recovery_required') {
      throw new ApiProblemError('SESSION_RECOVERY_REQUIRED');
    }
    if (session.deletingAt !== null) {
      throw new ApiProblemError('SESSION_DELETING');
    }

    const started = await withAppOwnerScope(this.db, session.ownerId, async (tx) => {
      const lockedSession = await lockSessionForUpdate(tx, session.ownerId, session.id);
      if (lockedSession.deletingAt !== null) {
        throw new ApiProblemError('SESSION_DELETING');
      }
      const volumeRows = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, session.id), eq(volumes.ownerId, session.ownerId)));
      const volume = volumeRows[0];
      if (!volume || volume.state !== 'ready') {
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: 'Volume is not ready for a synchronous history read',
        });
      }
      const liveRows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.sessionId, session.id), eq(runtimes.ownerId, session.ownerId)))
        .limit(10);
      const live = liveRows.find((row) => row.state !== 'stopped') ?? null;
      if (live) {
        if ((live.state === 'ready' || live.state === 'busy') && live.agentEndpoint) {
          return { runtime: live, session: lockedSession, volume, existing: true as const };
        }
        throw new ApiProblemError('RUNTIME_START_FAILED', {
          detail: 'Runtime is not ready for a synchronous history read',
        });
      }
      await assertOwnerRuntimeQuotaInTransaction(tx, {
        ownerId: session.ownerId,
        maxConcurrent: this.config.maxConcurrentRuntimesPerOwner,
      });
      const created = await createRuntimeInTransaction(tx, {
        ownerId: session.ownerId,
        sessionId: session.id,
        provider: 'vercel_sandbox',
      });
      return {
        runtime: created.runtime,
        session: created.session,
        volume,
        existing: false as const,
      };
    });

    if (started.existing) {
      return started.runtime as RuntimeRow & { agentEndpoint: string };
    }

    try {
      const handle = await this.runtimes.ensureRunning(
        buildEnsureRuntimeInput({
          config: this.config,
          session: started.session,
          runtime: started.runtime,
          volume: started.volume,
        }),
      );
      const now = new Date();
      const updated = await withAppOwnerScope(this.db, session.ownerId, async (tx) => {
        const rows = await tx
          .update(runtimes)
          .set({
            state: 'ready',
            sandboxName: handle.sandboxName,
            sandboxSessionId: handle.sandboxSessionId,
            agentEndpoint: handle.endpoint,
            agentStartedAt: new Date(handle.startedAt),
            heartbeatAt: now,
            idleDeadline: new Date(now.getTime() + this.config.idleTimeoutMs),
            opencodeVersion: this.config.opencodeVersion,
            lastError: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(runtimes.id, started.runtime.id),
              eq(runtimes.ownerId, session.ownerId),
              eq(runtimes.state, 'starting'),
            ),
          )
          .returning();
        return rows[0] ?? null;
      });
      if (!updated || !updated.agentEndpoint) {
        throw new ApiProblemError('RUNTIME_START_FAILED');
      }
      return updated as RuntimeRow & { agentEndpoint: string };
    } catch (error) {
      if (error instanceof ApiProblemError) throw error;
      await withAppOwnerScope(this.db, session.ownerId, async (tx) => {
        await tx
          .update(runtimes)
          .set({ state: 'error', lastError: 'runtimes_start_failed', updatedAt: new Date() })
          .where(
            and(
              eq(runtimes.id, started.runtime.id),
              eq(runtimes.ownerId, session.ownerId),
              eq(runtimes.state, 'starting'),
            ),
          );
      });
      throw new ApiProblemError('RUNTIME_START_FAILED');
    }
  }
}
