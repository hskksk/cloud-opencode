import { ClientError, OpenCode } from '@opencode/client';
import type {
  AgentInfo,
  ModelInfo,
  SessionInboxInfo,
  SessionInboxUser,
  SessionInfo,
  SessionInterruptResponse,
  SessionLogItem,
  SessionMessageInfo,
  SessionMessagesResponse,
  SessionPromptInput,
  ServerInfo,
} from '@opencode/client';
import {
  FIXED_OPENCODE_VERSION,
  OPENCODE_DEFAULT_BASE_URL,
  createOpenCodeBasicAuthHeaders,
} from './auth.js';
import {
  TurnEventCorrelator,
  isExecutionTerminalType,
  type TurnCorrelationContext,
} from './correlation.js';
import {
  OpenCodeAdapterError,
  isOpenCodeAdapterError,
  type OpenCodeAdapterErrorCode,
} from './errors.js';
import { canonicalizeOpenCodeMessages, type CanonicalMessage } from './messages.js';
import {
  formatModelRef,
  parseModelRef,
  sameModelRef,
  type OpenCodeModelInput,
  type OpenCodeModelRef,
} from './model.js';
import {
  isRecord,
  readEventDurableCursor,
  type DurableCursor,
  type OpenCodeV2Event,
} from './types.js';

export const OPENCODE_DEFAULT_DIRECTORY = '/vol/workspace';

export interface OpenCodeRequestOptions {
  readonly signal?: AbortSignal;
}

export interface OpenCodeV2AdapterOptions {
  /** Password configured for `OPENCODE_PASSWORD` on the serve process. */
  readonly password: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly defaultDirectory?: string;
  readonly allowedAgents?: readonly string[];
  readonly allowedModels?: readonly OpenCodeModelInput[];
  readonly expectedServerVersion?: string | null;
  readonly expectedProjectId?: string;
}

export interface OpenCodePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: 'allow' | 'deny' | 'ask';
}

export interface CreateOpenCodeSessionInput {
  /** CP-issued OpenCode session ID. Never replaced automatically on retry. */
  readonly id: string;
  readonly title?: string;
  readonly agent?: string;
  readonly model?: OpenCodeModelInput;
  readonly directory?: string;
  readonly permissions?: readonly OpenCodePermissionRule[];
  readonly metadata?: Record<string, unknown>;
}

export interface VerifyOpenCodeSessionInput {
  readonly sessionId: string;
  readonly directory?: string;
  readonly projectId?: string;
}

export interface EnsureOpenCodeSessionResult {
  readonly session: SessionInfo;
  readonly created: boolean;
}

export interface SwitchOpenCodeAgentInput {
  readonly sessionId: string;
  readonly agent: string;
}

export interface SwitchOpenCodeModelInput {
  readonly sessionId: string;
  readonly model: OpenCodeModelInput;
}

export interface OpenCodePromptInput {
  readonly sessionId: string;
  readonly userMessageId: string;
  readonly turnId: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly files?: NonNullable<SessionPromptInput['files']>;
  readonly agents?: NonNullable<SessionPromptInput['agents']>;
  readonly skills?: NonNullable<SessionPromptInput['skills']>;
  readonly delivery?: 'steer' | 'queue';
  readonly resume?: boolean;
}

export interface OpenCodePromptResult {
  readonly inboxItem: SessionInboxUser;
  readonly inboxId: string;
  readonly sessionId: string;
  readonly userMessageId: string;
  readonly turnId: string;
}

export interface OpenCodeInterruptInput {
  readonly sessionId: string;
  readonly resume?: boolean;
}

export interface OpenCodeInboxItemInput {
  readonly sessionId: string;
  readonly inboxId: string;
}

export interface ListOpenCodeMessagesInput {
  readonly sessionId: string;
  readonly limit?: number;
  readonly order?: 'asc' | 'desc';
  readonly cursor?: string;
}

export interface OpenCodeMessagePage {
  readonly messages: CanonicalMessage[];
  readonly nextCursor: string | null;
  readonly previousCursor: string | null;
}

export interface ListOpenCodeCatalogInput {
  readonly directory?: string;
}

export interface StreamDurableLogInput {
  readonly sessionId: string;
  readonly after?: DurableCursor | number;
  readonly follow?: boolean;
}

export interface ReadDurableLogInput {
  readonly sessionId: string;
  readonly after?: DurableCursor | number;
}

export interface OpenCodeLogSynced {
  readonly type: 'log.synced';
  readonly aggregateID: string;
  readonly seq?: number;
}

export type OpenCodeSessionLogItem = SessionLogItem;

export interface OpenCodeDurableLogResult {
  /** Durable session events only (log.synced is exposed separately). */
  readonly events: OpenCodeV2Event[];
  /** Raw log items in received order, including log.synced. */
  readonly items: OpenCodeSessionLogItem[];
  /** Watermark reported by log.synced, used as the terminal durable end cursor. */
  readonly synced: DurableCursor;
  /** Absolute cursor to persist after the read. Always equals synced. */
  readonly cursor: DurableCursor;
}

export interface SubscribeOpenCodeEventsOptions extends OpenCodeRequestOptions {
  readonly types?: readonly string[];
  readonly onActivity?: () => void;
}

function requestOptions(
  options?: OpenCodeRequestOptions,
): { readonly signal?: AbortSignal } | undefined {
  return options?.signal ? { signal: options.signal } : undefined;
}

function readTag(error: unknown): string | null {
  if (!isRecord(error)) {
    return null;
  }
  const tag = error._tag ?? error.name;
  return typeof tag === 'string' ? tag : null;
}

function readStatus(error: unknown): number | undefined {
  if (isRecord(error)) {
    if (typeof error.status === 'number') {
      return error.status;
    }
    const cause = error.cause;
    if (isRecord(cause) && typeof cause.status === 'number') {
      return cause.status;
    }
  }
  return undefined;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

export function translateOpenCodeError(error: unknown, operation: string): OpenCodeAdapterError {
  if (isOpenCodeAdapterError(error)) {
    return error;
  }

  if (error instanceof ClientError) {
    if (error.reason === 'Transport') {
      return new OpenCodeAdapterError(
        'OPENCODE_TRANSPORT_ERROR',
        `${operation}: OpenCode transport error`,
        { cause: error, retryable: true },
      );
    }
    if (error.reason === 'UnexpectedStatus') {
      const status = readStatus(error);
      return new OpenCodeAdapterError(
        'OPENCODE_UNEXPECTED_STATUS',
        `${operation}: unexpected OpenCode HTTP status${status === undefined ? '' : ` ${status}`}`,
        { cause: error, status, retryable: status !== undefined && status >= 500 },
      );
    }
    return new OpenCodeAdapterError(
      'OPENCODE_PROTOCOL_ERROR',
      `${operation}: invalid OpenCode response (${error.reason})`,
      { cause: error },
    );
  }

  const tag = readTag(error);
  const status = readStatus(error);
  const message = errorMessage(error, `${operation}: OpenCode request failed`);
  const details = isRecord(error) ? { ...error } : undefined;

  if (tag === 'UnauthorizedError' || tag === 'ForbiddenError') {
    return new OpenCodeAdapterError('OPENCODE_UNAUTHORIZED', message, {
      cause: error,
      status: status ?? 401,
      details,
    });
  }
  if (
    tag === 'SessionNotFoundError' ||
    tag === 'MessageNotFoundError' ||
    tag === 'LocationNotFoundError' ||
    tag === 'AgentNotFoundError' ||
    tag === 'ModelNotFoundError' ||
    tag === 'PermissionNotFoundError' ||
    tag === 'FormNotFoundError' ||
    tag === 'SkillNotFoundError'
  ) {
    return new OpenCodeAdapterError('OPENCODE_NOT_FOUND', message, {
      cause: error,
      status: status ?? 404,
      details,
    });
  }
  if (tag === 'ConflictError' || tag === 'SessionBusyError') {
    return new OpenCodeAdapterError('OPENCODE_CONFLICT', message, {
      cause: error,
      status: status ?? 409,
      details,
    });
  }
  if (tag === 'UnsupportedModelError') {
    return new OpenCodeAdapterError('OPENCODE_MODEL_UNAVAILABLE', message, {
      cause: error,
      status: status ?? 400,
      details,
    });
  }
  if (tag === 'InvalidRequestError' || tag === 'InvalidCursorError' || tag === 'SkillLoadError') {
    return new OpenCodeAdapterError('OPENCODE_INVALID_REQUEST', message, {
      cause: error,
      status: status ?? 400,
      details,
    });
  }

  const code: OpenCodeAdapterErrorCode =
    status === 401 ? 'OPENCODE_UNAUTHORIZED' : 'OPENCODE_API_ERROR';
  return new OpenCodeAdapterError(code, message, {
    cause: error,
    status,
    details: tag === null ? details : { ...(details ?? {}), tag },
  });
}

/**
 * Thin adapter over the fixed-version `@opencode/client` (OpenCode V2 HTTP API).
 * It owns authentication, session verification, prompt/interrupt calls, message
 * canonicalization, durable log reads and event correlation helpers.
 */
export class OpenCodeV2Adapter {
  private readonly client: ReturnType<typeof OpenCode.make>;
  private readonly defaultDirectory: string;
  private readonly allowedAgents: ReadonlySet<string> | null;
  private readonly allowedModels: readonly OpenCodeModelRef[] | null;
  private readonly expectedServerVersion: string | null;
  private readonly expectedProjectId: string | undefined;

  constructor(options: OpenCodeV2AdapterOptions) {
    if (typeof options.password !== 'string' || options.password.length === 0) {
      throw new OpenCodeAdapterError(
        'OPENCODE_INVALID_CONFIG',
        'OpenCode adapter requires a non-empty serve password',
      );
    }
    this.defaultDirectory = options.defaultDirectory ?? OPENCODE_DEFAULT_DIRECTORY;
    this.allowedAgents = options.allowedAgents ? new Set(options.allowedAgents) : null;
    this.allowedModels = options.allowedModels
      ? options.allowedModels.map((model) => parseModelRef(model))
      : null;
    this.expectedServerVersion =
      options.expectedServerVersion === undefined
        ? FIXED_OPENCODE_VERSION
        : options.expectedServerVersion;
    this.expectedProjectId = options.expectedProjectId;

    const clientOptions = {
      baseUrl: options.baseUrl ?? OPENCODE_DEFAULT_BASE_URL,
      headers: createOpenCodeBasicAuthHeaders(options.password),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    };
    this.client = OpenCode.make(clientOptions);
  }

  get directory(): string {
    return this.defaultDirectory;
  }

  async getServerInfo(options?: OpenCodeRequestOptions): Promise<ServerInfo> {
    let info: ServerInfo;
    try {
      info = await this.client.server.info(requestOptions(options));
    } catch (error) {
      throw translateOpenCodeError(error, 'server.info');
    }
    if (!isRecord(info) || typeof info.version !== 'string') {
      throw new OpenCodeAdapterError(
        'OPENCODE_PROTOCOL_ERROR',
        'server.info: response is missing version',
      );
    }
    if (this.expectedServerVersion !== null && info.version !== this.expectedServerVersion) {
      throw new OpenCodeAdapterError(
        'OPENCODE_VERSION_MISMATCH',
        `OpenCode server version ${info.version} does not match pinned ${this.expectedServerVersion}`,
        {
          details: {
            expected: this.expectedServerVersion,
            actual: info.version,
          },
        },
      );
    }
    return info;
  }

  async createSession(
    input: CreateOpenCodeSessionInput,
    options?: OpenCodeRequestOptions,
  ): Promise<SessionInfo> {
    if (typeof input.id !== 'string' || input.id.length === 0) {
      throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'Session id is required');
    }
    const directory = this.resolveDirectory(input.directory);
    if (input.agent !== undefined) {
      this.assertAgentAllowed(input.agent);
    }
    const model = input.model === undefined ? undefined : this.resolveAllowedModel(input.model);

    let session: SessionInfo;
    try {
      session = await this.client.session.create(
        {
          id: input.id,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(model !== undefined ? { model } : {}),
          location: { directory },
          ...(input.metadata !== undefined ? { metadata: input.metadata as never } : {}),
          ...(input.permissions !== undefined ? { permissions: input.permissions as never } : {}),
        },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.create');
    }

    this.assertSessionMatches(session, {
      sessionId: input.id,
      directory,
      projectId: this.expectedProjectId,
    });
    return session;
  }

  async getSession(sessionId: string, options?: OpenCodeRequestOptions): Promise<SessionInfo> {
    try {
      return await this.client.session.get({ sessionID: sessionId }, requestOptions(options));
    } catch (error) {
      throw translateOpenCodeError(error, 'session.get');
    }
  }

  async verifySession(
    input: VerifyOpenCodeSessionInput,
    options?: OpenCodeRequestOptions,
  ): Promise<SessionInfo> {
    const session = await this.getSession(input.sessionId, options);
    this.assertSessionMatches(session, {
      sessionId: input.sessionId,
      directory: this.resolveDirectory(input.directory),
      projectId: input.projectId ?? this.expectedProjectId,
    });
    return session;
  }

  /**
   * Looks up the CP-issued session ID first (safe on resume/reopen), verifies its
   * location/project, and only creates with the same ID when it does not exist.
   */
  async ensureSession(
    input: CreateOpenCodeSessionInput,
    options?: OpenCodeRequestOptions,
  ): Promise<EnsureOpenCodeSessionResult> {
    const directory = this.resolveDirectory(input.directory);
    try {
      const existing = await this.getSession(input.id, options);
      this.assertSessionMatches(existing, {
        sessionId: input.id,
        directory,
        projectId: this.expectedProjectId,
      });
      return { session: existing, created: false };
    } catch (error) {
      const mapped = isOpenCodeAdapterError(error)
        ? error
        : translateOpenCodeError(error, 'session.get');
      if (mapped.code !== 'OPENCODE_NOT_FOUND') {
        throw mapped;
      }
    }

    const session = await this.createSession(input, options);
    return { session, created: true };
  }

  async switchAgent(
    input: SwitchOpenCodeAgentInput,
    options?: OpenCodeRequestOptions,
  ): Promise<void> {
    this.assertAgentAllowed(input.agent);
    try {
      await this.client.session.switchAgent(
        { sessionID: input.sessionId, agent: input.agent },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.switchAgent');
    }
  }

  async switchModel(
    input: SwitchOpenCodeModelInput,
    options?: OpenCodeRequestOptions,
  ): Promise<void> {
    const model = this.resolveAllowedModel(input.model);
    try {
      await this.client.session.switchModel(
        { sessionID: input.sessionId, model },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.switchModel');
    }
  }

  /**
   * Sends the user prompt. The response is an inbox item, not Turn completion.
   * The same userMessageId is sent on retry so OpenCode can deduplicate it.
   */
  async prompt(
    input: OpenCodePromptInput,
    options?: OpenCodeRequestOptions,
  ): Promise<OpenCodePromptResult> {
    if (input.userMessageId.length === 0) {
      throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'userMessageId is required');
    }
    if (input.turnId.length === 0) {
      throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'turnId is required');
    }
    if (input.text.length === 0) {
      throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'Prompt text is required');
    }

    const metadata = {
      ...(input.metadata ?? {}),
      managedTurnId: input.turnId,
    };

    let inboxItem: SessionInboxUser;
    try {
      inboxItem = await this.client.session.prompt(
        {
          sessionID: input.sessionId,
          id: input.userMessageId,
          text: input.text,
          metadata: metadata as never,
          ...(input.files !== undefined ? { files: input.files } : {}),
          ...(input.agents !== undefined ? { agents: input.agents } : {}),
          ...(input.skills !== undefined ? { skills: input.skills } : {}),
          ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
          ...(input.resume !== undefined ? { resume: input.resume } : {}),
        },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.prompt');
    }

    if (
      !isRecord(inboxItem) ||
      inboxItem.type !== 'user' ||
      inboxItem.id !== input.userMessageId ||
      inboxItem.sessionID !== input.sessionId
    ) {
      throw new OpenCodeAdapterError(
        'OPENCODE_PROTOCOL_ERROR',
        'session.prompt returned an inbox item that does not match the requested message',
        {
          details: {
            sessionId: input.sessionId,
            userMessageId: input.userMessageId,
          },
        },
      );
    }

    return {
      inboxItem,
      inboxId: inboxItem.id,
      sessionId: input.sessionId,
      userMessageId: input.userMessageId,
      turnId: input.turnId,
    };
  }

  async interrupt(
    input: OpenCodeInterruptInput,
    options?: OpenCodeRequestOptions,
  ): Promise<SessionInterruptResponse> {
    let response: SessionInterruptResponse;
    try {
      response = await this.client.session.interrupt(
        {
          sessionID: input.sessionId,
          ...(input.resume !== undefined ? { resume: input.resume } : {}),
        },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.interrupt');
    }
    if (!isRecord(response) || typeof response.interrupted !== 'boolean') {
      throw new OpenCodeAdapterError(
        'OPENCODE_PROTOCOL_ERROR',
        'session.interrupt response is missing boolean interrupted',
      );
    }
    return { interrupted: response.interrupted };
  }

  async listInbox(
    sessionId: string,
    options?: OpenCodeRequestOptions,
  ): Promise<SessionInboxInfo[]> {
    try {
      return await this.client.session.inbox.list(
        { sessionID: sessionId },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.inbox.list');
    }
  }

  async cancelInboxItem(
    input: OpenCodeInboxItemInput,
    options?: OpenCodeRequestOptions,
  ): Promise<void> {
    try {
      await this.client.session.inbox.cancel(
        { sessionID: input.sessionId, inboxID: input.inboxId },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.inbox.cancel');
    }
  }

  async listMessages(
    input: ListOpenCodeMessagesInput,
    options?: OpenCodeRequestOptions,
  ): Promise<OpenCodeMessagePage> {
    let response: SessionMessagesResponse;
    try {
      response = await this.client.message.list(
        {
          sessionID: input.sessionId,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.order !== undefined ? { order: input.order } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'message.list');
    }

    if (!isRecord(response) || !Array.isArray(response.data) || !isRecord(response.cursor)) {
      throw new OpenCodeAdapterError(
        'OPENCODE_PROTOCOL_ERROR',
        'message.list response is missing data[] or cursor',
      );
    }
    const rawCursor = response.cursor as unknown as Record<string, unknown>;
    const next = rawCursor.next;
    const previous = rawCursor.previous;
    if (
      (next !== undefined && next !== null && typeof next !== 'string') ||
      (previous !== undefined && previous !== null && typeof previous !== 'string')
    ) {
      throw new OpenCodeAdapterError(
        'OPENCODE_PROTOCOL_ERROR',
        'message.list cursor fields must be strings or null',
      );
    }

    return {
      messages: canonicalizeOpenCodeMessages(response.data as readonly unknown[]),
      nextCursor: typeof next === 'string' ? next : null,
      previousCursor: typeof previous === 'string' ? previous : null,
    };
  }

  async listAgents(
    input: ListOpenCodeCatalogInput = {},
    options?: OpenCodeRequestOptions,
  ): Promise<AgentInfo[]> {
    try {
      const result = await this.client.agent.list(
        { location: { directory: input.directory ?? this.defaultDirectory } },
        requestOptions(options),
      );
      return result.data;
    } catch (error) {
      throw translateOpenCodeError(error, 'agent.list');
    }
  }

  async diffTurn(sessionId: string, userMessageId: string, options?: OpenCodeRequestOptions) {
    try {
      return await this.client.session.diff(
        { sessionID: sessionId, from: userMessageId },
        requestOptions(options),
      );
    } catch (error) {
      throw translateOpenCodeError(error, 'session.diff');
    }
  }

  async listModels(
    input: ListOpenCodeCatalogInput = {},
    options?: OpenCodeRequestOptions,
  ): Promise<ModelInfo[]> {
    try {
      const result = await this.client.model.list(
        { location: { directory: input.directory ?? this.defaultDirectory } },
        requestOptions(options),
      );
      return result.data;
    } catch (error) {
      throw translateOpenCodeError(error, 'model.list');
    }
  }

  async assertModelAvailable(
    modelInput: OpenCodeModelInput,
    input: ListOpenCodeCatalogInput = {},
    options?: OpenCodeRequestOptions,
  ): Promise<ModelInfo> {
    const model = this.resolveAllowedModel(modelInput);
    const models = await this.listModels(input, options);
    const matched = models.find(
      (item) =>
        item.providerID === model.providerID && (item.id === model.id || item.modelID === model.id),
    );
    if (!matched || matched.enabled === false) {
      throw new OpenCodeAdapterError(
        'OPENCODE_MODEL_UNAVAILABLE',
        `Model ${formatModelRef(model)} is not available in the OpenCode catalog`,
        {
          details: {
            providerID: model.providerID,
            modelID: model.id,
          },
        },
      );
    }
    return matched;
  }

  /**
   * Returns the OpenCode V2 message ID list for a page of messages. The adapter,
   * not this helper, passes only validated session IDs to the caller.
   */
  async listRawMessagePage(
    input: ListOpenCodeMessagesInput,
    options?: OpenCodeRequestOptions,
  ): Promise<SessionMessageInfo[]> {
    try {
      const response = await this.client.message.list(
        {
          sessionID: input.sessionId,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.order !== undefined ? { order: input.order } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        },
        requestOptions(options),
      );
      return response.data;
    } catch (error) {
      throw translateOpenCodeError(error, 'message.list');
    }
  }

  /**
   * Live volatile event stream from `/api/event`. Begins with server.connected.
   * No replay/reconnect is performed here; callers resync with durable log/messages.
   */
  async *subscribeEvents(
    options: SubscribeOpenCodeEventsOptions = {},
  ): AsyncIterable<OpenCodeV2Event> {
    let iterator: AsyncIterable<unknown>;
    try {
      iterator = this.client.event.subscribe({
        ...(options.types !== undefined ? { types: options.types as never } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.onActivity !== undefined ? { onActivity: options.onActivity } : {}),
      });
    } catch (error) {
      throw translateOpenCodeError(error, 'event.subscribe');
    }

    try {
      for await (const event of iterator) {
        yield event as OpenCodeV2Event;
      }
    } catch (error) {
      throw translateOpenCodeError(error, 'event.subscribe');
    }
  }

  async *streamDurableLog(
    input: StreamDurableLogInput,
    options?: OpenCodeRequestOptions,
  ): AsyncIterable<OpenCodeSessionLogItem> {
    const after = typeof input.after === 'number' ? input.after : input.after?.seq;
    try {
      const items = this.client.experimental.session.log(
        {
          sessionID: input.sessionId,
          ...(after !== undefined ? { after } : {}),
          ...(input.follow !== undefined ? { follow: input.follow } : {}),
        },
        requestOptions(options),
      );
      for await (const item of items) {
        yield item;
      }
    } catch (error) {
      throw translateOpenCodeError(error, 'experimental.session.log');
    }
  }

  /**
   * Reads the stored durable log after the given cursor until log.synced.
   * A missing or inconsistent log.synced is treated as an incomplete read so the
   * caller never persists an unverified end cursor.
   */
  async readDurableLog(
    input: ReadDurableLogInput,
    options?: OpenCodeRequestOptions,
  ): Promise<OpenCodeDurableLogResult> {
    const afterCursor =
      typeof input.after === 'object' && input.after !== null ? input.after : null;
    const afterSeq = typeof input.after === 'number' ? input.after : afterCursor?.seq;

    const items: OpenCodeSessionLogItem[] = [];
    const events: OpenCodeV2Event[] = [];
    let syncedItem: OpenCodeLogSynced | null = null;
    let lastCursor: DurableCursor | null = afterCursor;

    for await (const item of this.streamDurableLog(
      {
        sessionId: input.sessionId,
        ...(afterSeq !== undefined ? { after: afterSeq } : {}),
        follow: false,
      },
      options,
    )) {
      items.push(item);
      if (!isRecord(item) || typeof item.type !== 'string') {
        throw new OpenCodeAdapterError(
          'OPENCODE_DURABLE_LOG_MALFORMED',
          'durable log item is missing type',
        );
      }

      if (item.type === 'log.synced') {
        const aggregateID = (item as { readonly aggregateID?: unknown }).aggregateID;
        const seq = (item as { readonly seq?: unknown }).seq;
        if (typeof aggregateID !== 'string' || aggregateID.length === 0) {
          throw new OpenCodeAdapterError(
            'OPENCODE_DURABLE_LOG_MALFORMED',
            'log.synced is missing aggregateID',
          );
        }
        if (seq !== undefined && typeof seq !== 'number') {
          throw new OpenCodeAdapterError(
            'OPENCODE_DURABLE_LOG_MALFORMED',
            'log.synced seq must be a number',
          );
        }
        syncedItem = {
          type: 'log.synced',
          aggregateID,
          ...(seq !== undefined ? { seq } : {}),
        };
        break;
      }

      const event = item as OpenCodeV2Event;
      const eventCursor = readEventDurableCursor(event);
      if (eventCursor === null) {
        throw new OpenCodeAdapterError(
          'OPENCODE_DURABLE_LOG_MALFORMED',
          `durable log event ${String((event as { readonly id?: unknown }).id)} is missing durable cursor`,
        );
      }
      if (
        afterCursor !== null &&
        eventCursor.aggregateID === afterCursor.aggregateID &&
        eventCursor.seq <= afterCursor.seq
      ) {
        continue;
      }
      events.push(event);
      lastCursor = eventCursor;
    }

    if (syncedItem === null) {
      throw new OpenCodeAdapterError(
        'OPENCODE_DURABLE_LOG_INCOMPLETE',
        'durable log ended before log.synced watermark',
      );
    }

    const lastForAggregate =
      lastCursor !== null && lastCursor.aggregateID === syncedItem.aggregateID ? lastCursor : null;
    if (
      syncedItem.seq !== undefined &&
      lastForAggregate !== null &&
      syncedItem.seq < lastForAggregate.seq
    ) {
      throw new OpenCodeAdapterError(
        'OPENCODE_DURABLE_LOG_MALFORMED',
        'log.synced watermark is behind the last durable event',
        {
          details: {
            watermark: syncedItem.seq,
            lastEventSeq: lastForAggregate.seq,
          },
        },
      );
    }

    let watermarkSeq = syncedItem.seq ?? lastForAggregate?.seq;
    if (
      watermarkSeq === undefined &&
      afterCursor !== null &&
      afterCursor.aggregateID === syncedItem.aggregateID
    ) {
      watermarkSeq = afterCursor.seq;
    }
    if (watermarkSeq === undefined) {
      throw new OpenCodeAdapterError(
        'OPENCODE_DURABLE_LOG_MALFORMED',
        'log.synced is missing seq and there is no prior durable cursor',
      );
    }

    const synced: DurableCursor = {
      aggregateID: syncedItem.aggregateID,
      seq: watermarkSeq,
    };
    return {
      events,
      items,
      synced,
      cursor: synced,
    };
  }

  createTurnCorrelator(context: TurnCorrelationContext): TurnEventCorrelator {
    return new TurnEventCorrelator(context);
  }

  private resolveDirectory(directory: string | undefined): string {
    const resolved = directory ?? this.defaultDirectory;
    if (resolved.length === 0 || !resolved.startsWith('/')) {
      throw new OpenCodeAdapterError(
        'OPENCODE_INVALID_CONFIG',
        'OpenCode session directory must be an absolute path',
      );
    }
    return resolved;
  }

  private assertAgentAllowed(agent: string): void {
    if (agent.length === 0) {
      throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'Agent must not be empty');
    }
    if (this.allowedAgents !== null && !this.allowedAgents.has(agent)) {
      throw new OpenCodeAdapterError(
        'OPENCODE_AGENT_NOT_ALLOWED',
        `Agent ${agent} is not in the allowed agent list`,
        { details: { agent } },
      );
    }
  }

  private resolveAllowedModel(input: OpenCodeModelInput): OpenCodeModelRef {
    const model = parseModelRef(input);
    if (this.allowedModels !== null) {
      const allowed = this.allowedModels.some((candidate) =>
        sameModelRef(candidate, model, { matchVariant: true }),
      );
      if (!allowed) {
        throw new OpenCodeAdapterError(
          'OPENCODE_MODEL_NOT_ALLOWED',
          `Model ${formatModelRef(model)} is not in the allowed model list`,
          { details: { model: formatModelRef(model) } },
        );
      }
    }
    return model;
  }

  private assertSessionMatches(
    session: unknown,
    expected: {
      readonly sessionId: string;
      readonly directory: string;
      readonly projectId?: string;
    },
  ): void {
    if (!isRecord(session)) {
      throw new OpenCodeAdapterError(
        'OPENCODE_SESSION_MISMATCH',
        'OpenCode session response is not an object',
      );
    }
    const actualId = session.id;
    const location = session.location;
    const actualDirectory = isRecord(location) ? location.directory : undefined;
    const actualProjectId = session.projectID;

    const mismatches: string[] = [];
    if (actualId !== expected.sessionId) {
      mismatches.push('id');
    }
    if (actualDirectory !== expected.directory) {
      mismatches.push('location.directory');
    }
    if (expected.projectId !== undefined && actualProjectId !== expected.projectId) {
      mismatches.push('projectID');
    }
    if (mismatches.length > 0) {
      throw new OpenCodeAdapterError(
        'OPENCODE_SESSION_MISMATCH',
        `OpenCode session does not match expected ${mismatches.join(', ')}`,
        {
          details: {
            sessionId: expected.sessionId,
            expectedDirectory: expected.directory,
            actualDirectory,
            expectedProjectId: expected.projectId,
            actualProjectId,
            mismatches,
          },
        },
      );
    }
  }
}

export function isOpenCodeEventTerminal(event: OpenCodeV2Event): boolean {
  return isExecutionTerminalType(event.type);
}
