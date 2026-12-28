import {
  CreateSessionRequestSchema,
  decodeListCursor,
  encodeListCursor,
  SESSION_ID_PATTERN,
  SessionListResponseSchema,
  SessionPhaseSchema,
  UpdateSessionRequestSchema,
  type CreateSessionRequest,
  type SessionResponse as Session,
  type SessionListResponse as SessionList,
  type SessionPhase,
  type UpdateSessionRequest,
} from '@cloud-opencode/contracts';
import {
  SessionRepository,
  type Db,
  type OutboxEventRow,
  type SessionDetail,
} from '@cloud-opencode/db';
import { ApiProblemError } from '../errors.js';
import { isRepositoryAllowed, type ControlPlaneConfig } from '../config.js';
import { computeRequestHash } from '../http/request.js';
import { toSessionDto } from './session-dto.js';

export interface CreateSessionServiceResult {
  readonly session: Session;
  readonly outbox: OutboxEventRow | null;
  readonly operationId: string | null;
  readonly replayed: boolean;
}

export interface ListSessionsServiceInput {
  readonly ownerId: string;
  readonly limit: number;
  readonly phase?: SessionPhase | null;
  readonly cursor?: string | null;
}

export interface UpdateSessionServiceInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly patch: UpdateSessionRequest;
}

export class SessionService {
  private readonly config: ControlPlaneConfig;
  private readonly repository: SessionRepository;

  constructor(options: { db: Db; config: ControlPlaneConfig; repository?: SessionRepository }) {
    this.config = options.config;
    this.repository = options.repository ?? new SessionRepository(options.db);
  }

  getRepository(): SessionRepository {
    return this.repository;
  }

  async create(
    ownerId: string,
    input: {
      body: CreateSessionRequest;
      idempotencyKey?: string;
    },
  ): Promise<CreateSessionServiceResult> {
    const body = CreateSessionRequestSchema.parse(input.body);
    if (
      body.source !== undefined &&
      !isRepositoryAllowed(this.config.githubAllowedRepositories, ownerId, body.source.url)
    ) {
      throw new ApiProblemError('REPOSITORY_NOT_ALLOWED', {
        detail: 'Repository is not in the owner allowlist',
      });
    }
    const idempotency = input.idempotencyKey
      ? {
          key: input.idempotencyKey,
          method: 'POST',
          path: '/v1/sessions',
          requestHash: computeRequestHash({
            method: 'POST',
            path: '/v1/sessions',
            body,
          }),
          ttlMs: this.config.idempotencyTtlHours * 60 * 60 * 1000,
        }
      : null;
    const result = await this.repository.create({
      ownerId,
      title: body.title ?? null,
      agent: body.agent ?? null,
      model: body.model ?? null,
      source: body.source ? { url: body.source.url, ref: body.source.ref ?? null } : null,
      network: body.network ? { domains: body.network.domains } : null,
      volume: body.volume ? { sizeGiB: body.volume.sizeGiB ?? null } : null,
      metadata: body.metadata ?? {},
      idempotency,
    });
    const detail = await this.repository.detail(
      ownerId,
      result.session.id,
      this.config.sandboxMode,
    );
    if (!detail) {
      throw new Error('Session disappeared after creation');
    }
    return {
      session: toSessionDto(detail, this.config.sandboxMode),
      outbox: result.outbox ?? null,
      operationId: result.operation.id,
      replayed: result.replayed,
    };
  }

  async list(input: ListSessionsServiceInput): Promise<SessionList> {
    const phase = input.phase ?? null;
    let cursorPayload: {
      createdAt: string;
      id: string;
    } | null = null;
    if (input.cursor !== undefined && input.cursor !== null && input.cursor.length > 0) {
      const decoded = decodeListCursor(input.cursor, this.config.cursorSecret, {
        resource: 'sessions',
        phase,
      });
      if (!decoded.ok || decoded.payload.resource !== 'sessions') {
        throw new ApiProblemError('INVALID_CURSOR');
      }
      cursorPayload = { createdAt: decoded.payload.createdAt, id: decoded.payload.id };
    }

    let beforeCreatedAt: Date | null = cursorPayload ? new Date(cursorPayload.createdAt) : null;
    let beforeId: string | null = cursorPayload?.id ?? null;
    const limit = input.limit;
    const collected: { session: Session; createdAt: Date }[] = [];
    let hasMore = false;

    for (let iter = 0; iter < 10_000; iter += 1) {
      const remaining = limit + 1 - collected.length;
      const fetchLimit = Math.min(200, Math.max(remaining, 50));
      const rows = await this.repository.list(input.ownerId, {
        limit: fetchLimit,
        beforeCreatedAt,
        beforeId,
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        const detail = await this.repository.detail(input.ownerId, row.id, this.config.sandboxMode);
        if (!detail) continue;
        if (phase !== null && detail.phase !== phase) continue;
        collected.push({
          session: toSessionDto(detail, this.config.sandboxMode),
          createdAt: detail.session.createdAt,
        });
        if (collected.length > limit) {
          hasMore = true;
          break;
        }
      }
      if (hasMore) break;
      if (rows.length < fetchLimit) break;
      const lastRow = rows[rows.length - 1];
      if (!lastRow) break;
      beforeCreatedAt = lastRow.createdAt;
      beforeId = lastRow.id;
    }

    const page = collected.slice(0, limit);
    const items = page.map((entry) => entry.session);
    let nextCursor: string | null = null;
    if (hasMore && page.length > 0) {
      const last = page[page.length - 1];
      if (last) {
        nextCursor = encodeListCursor(
          {
            v: 1,
            resource: 'sessions',
            createdAt: last.createdAt.toISOString(),
            id: last.session.id,
            sort: 'created_at_desc',
            phase,
          },
          this.config.cursorSecret,
        );
      }
    }
    return SessionListResponseSchema.parse({ items, nextCursor });
  }

  async get(ownerId: string, sessionId: string): Promise<Session> {
    const detail = await this.getDetail(ownerId, sessionId);
    return toSessionDto(detail, this.config.sandboxMode);
  }

  async getDetail(ownerId: string, sessionId: string): Promise<SessionDetail> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const detail = await this.repository.detail(ownerId, sessionId, this.config.sandboxMode);
    if (!detail) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    return detail;
  }

  async update(input: UpdateSessionServiceInput): Promise<Session> {
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const patch = UpdateSessionRequestSchema.parse(input.patch);
    await this.repository.update(input.ownerId, input.sessionId, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
    });
    const detail = await this.repository.detail(
      input.ownerId,
      input.sessionId,
      this.config.sandboxMode,
    );
    if (!detail) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    return toSessionDto(detail, this.config.sandboxMode);
  }
}

export function parseSessionPhaseFilter(raw: string | undefined): SessionPhase | undefined {
  if (raw === undefined) return undefined;
  const parsed = SessionPhaseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiProblemError('INVALID_REQUEST', {
      detail: 'phase must be a valid SessionPhase',
    });
  }
  return parsed.data;
}
