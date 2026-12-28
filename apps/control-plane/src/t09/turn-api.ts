import { and, desc, eq, lt, or } from 'drizzle-orm';
import {
  SESSION_ID_PATTERN,
  SendMessageRequestSchema,
  TURN_ID_PATTERN,
  TurnsCursorPayloadSchema,
  decodeListCursor,
  encodeListCursor,
  type SendMessageRequest,
  type SessionId,
  type Turn,
  type TurnId,
  type TurnList,
} from '@cloud-opencode/contracts';
import {
  TurnRepository,
  getSessionById,
  withAppOwnerScope,
  turns,
  type Db,
  type OutboxEventRow,
  type TurnRow,
} from '@cloud-opencode/db';
import { computeDeadline } from '../config.js';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';
import { computeRequestHash } from '../http/request.js';
import { toTurnDto } from '../services/session-dto.js';
import type { TurnApiService } from '../services/extensions.js';
import type { TurnEventsRelayServiceImpl } from './sse-relay.js';
import { silentLogger, type Logger } from '../util/errors.js';

export interface TurnApiServiceOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly relay: TurnEventsRelayServiceImpl;
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  readonly logger?: Logger;
}

export class TurnApiServiceImpl implements TurnApiService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly repository: TurnRepository;
  private readonly relay: TurnEventsRelayServiceImpl;
  private readonly publishOutbox: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  private readonly logger: Logger;

  constructor(options: TurnApiServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.repository = new TurnRepository(options.db, {
      journalTtlHours: options.config.journalTtlHours,
    });
    this.relay = options.relay;
    this.publishOutbox = options.publishOutbox ?? (async () => undefined);
    this.logger = options.logger ?? silentLogger;
  }

  async sendMessage(input: {
    ownerId: string;
    sessionId: string;
    body: SendMessageRequest;
    idempotencyKey?: string;
    accept?: 'application/json' | 'text/event-stream';
  }): Promise<{ status: 202; turn: Turn } | { status: 200; stream: ReadableStream<Uint8Array> }> {
    const body = SendMessageRequestSchema.parse(input.body);
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const normalizedPath = `/v1/sessions/${input.sessionId}/messages`;
    const idempotency = input.idempotencyKey
      ? {
          key: input.idempotencyKey,
          method: 'POST',
          path: normalizedPath,
          requestHash: computeRequestHash({
            method: 'POST',
            path: normalizedPath,
            body,
          }),
          ttlMs: this.config.idempotencyTtlHours * 60 * 60 * 1000,
        }
      : null;
    const accepted = await this.repository.accept({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      ...(this.config.sandboxMode === 'scoped'
        ? {
            scoped: {
              deadlineAt: (createdAt: Date) =>
                computeDeadline(
                  {
                    sandboxTimeoutMs: this.config.sandboxTimeoutMs,
                    turnTimeoutMs: this.config.turnTimeoutMs ?? 1_500_000,
                  },
                  createdAt,
                ).deadlineAt,
            },
          }
        : {}),
      text: body.text,
      ...(body.agent === undefined ? {} : { agent: body.agent }),
      ...(body.model === undefined ? {} : { model: body.model }),
      ...(idempotency ? { idempotency } : {}),
    });
    try {
      await this.publishOutbox(accepted.outbox);
    } catch (error) {
      this.logger.warn?.('turn_dispatch_publish_failed', {
        turnId: accepted.turn.id,
        operationId: accepted.operation.id,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
    if (input.accept === 'text/event-stream') {
      const stream = await this.relay.createAcceptedStream({
        ownerId: input.ownerId,
        sessionId: input.sessionId,
        turnId: accepted.turn.id,
      });
      return { status: 200, stream };
    }
    return { status: 202, turn: toTurnDto(accepted.turn) };
  }

  async getTurn(ownerId: string, sessionId: string, turnId: string): Promise<Turn> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    if (!TURN_ID_PATTERN.test(turnId)) {
      throw new ApiProblemError('TURN_NOT_FOUND');
    }
    const session = await getSessionById(this.db, ownerId, sessionId);
    if (!session) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const turn = await this.repository.get(ownerId, turnId);
    if (!turn || turn.sessionId !== sessionId) {
      throw new ApiProblemError('TURN_NOT_FOUND');
    }
    return toTurnDto(turn);
  }

  async listTurns(input: {
    ownerId: string;
    sessionId: string;
    limit: number;
    cursor?: string | null;
  }): Promise<TurnList> {
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const session = await getSessionById(this.db, input.ownerId, input.sessionId);
    if (!session) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    let beforeCreatedAt: Date | null = null;
    let beforeId: string | null = null;
    if (input.cursor !== undefined && input.cursor !== null && input.cursor.length > 0) {
      const decoded = decodeListCursor(input.cursor, this.config.cursorSecret, {
        resource: 'turns',
        sessionId: input.sessionId as SessionId,
      });
      if (!decoded.ok || decoded.payload.resource !== 'turns') {
        throw new ApiProblemError('INVALID_CURSOR');
      }
      const cursorPayload = TurnsCursorPayloadSchema.parse(decoded.payload);
      beforeCreatedAt = new Date(cursorPayload.createdAt);
      beforeId = cursorPayload.id;
    }
    const limit = Math.min(Math.max(1, input.limit), 200);
    const rows = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const conditions = [eq(turns.sessionId, input.sessionId), eq(turns.ownerId, input.ownerId)];
      if (beforeCreatedAt !== null && beforeId !== null) {
        const condition = or(
          lt(turns.createdAt, beforeCreatedAt),
          and(eq(turns.createdAt, beforeCreatedAt), lt(turns.id, beforeId)),
        );
        if (condition) conditions.push(condition);
      }
      return tx
        .select()
        .from(turns)
        .where(and(...conditions))
        .orderBy(desc(turns.createdAt), desc(turns.id))
        .limit(limit + 1);
    });
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeListCursor(
            {
              v: 1,
              resource: 'turns',
              sessionId: input.sessionId as SessionId,
              createdAt: last.createdAt.toISOString(),
              id: last.id as TurnId,
              sort: 'created_at_desc',
            },
            this.config.cursorSecret,
          )
        : null;
    return {
      items: page.map((row: TurnRow) => toTurnDto(row)),
      nextCursor,
    };
  }
}
