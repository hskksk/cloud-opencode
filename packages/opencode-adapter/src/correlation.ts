import type { OpenCodeV2Event, DurableCursor, OpenCodeEventType } from './types.js';
import { isRecord, readEventDurableCursor, readEventSessionId } from './types.js';

export type TurnPhase = 'awaiting-input' | 'awaiting-execution' | 'executing' | 'terminal';

export type TurnIgnoreReason =
  | 'duplicate'
  | 'not_turn_event'
  | 'other_session'
  | 'cursor_mismatch'
  | 'before_start_cursor'
  | 'other_inbox'
  | 'not_correlated'
  | 'after_terminal';

export interface TurnCorrelationContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly opencodeUserMessageId: string;
  readonly startCursor?: DurableCursor | null;
}

export interface OpenCodeTurnTerminal {
  readonly outcome: 'succeeded' | 'failed' | 'interrupted';
  readonly event: OpenCodeV2Event;
  readonly reason?: string;
  readonly error?: unknown;
  readonly durableCursor: DurableCursor | null;
}

export type TurnIngestResult =
  | {
      readonly accepted: true;
      readonly event: OpenCodeV2Event;
      readonly phase: TurnPhase;
      readonly terminal: OpenCodeTurnTerminal | null;
    }
  | {
      readonly accepted: false;
      readonly reason: TurnIgnoreReason;
      readonly phase: TurnPhase;
      readonly terminal: OpenCodeTurnTerminal | null;
    };

const INBOX_EVENT_TYPES = new Set<OpenCodeEventType>([
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.inbox.delivery.changed',
]);

const TERMINAL_EVENT_TYPES = new Set<OpenCodeEventType>([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
]);

export function isInboxEventType(type: string): boolean {
  return INBOX_EVENT_TYPES.has(type as OpenCodeEventType);
}

export function isExecutionTerminalType(
  type: string,
): type is
  'session.execution.succeeded' | 'session.execution.failed' | 'session.execution.interrupted' {
  return TERMINAL_EVENT_TYPES.has(type as OpenCodeEventType);
}

export function readAssistantMessageId(event: OpenCodeV2Event): string | null {
  const data = (event as { readonly data?: unknown }).data;
  if (!isRecord(data)) {
    return null;
  }
  return typeof data.assistantMessageID === 'string' && data.assistantMessageID.length > 0
    ? data.assistantMessageID
    : null;
}

function readInboxId(event: OpenCodeV2Event): string | null {
  const data = (event as { readonly data?: unknown }).data;
  if (!isRecord(data)) {
    return null;
  }
  return typeof data.inboxID === 'string' ? data.inboxID : null;
}

/**
 * Correlates OpenCode V2 events to one managed Turn.
 *
 * Correlation uses the CP-issued user message ID (inboxID) and durable cursor, not
 * metadata.managedTurnId. Accepted events are held until `markPromptAccepted()` so execution
 * events that arrive before the prompt HTTP response are never published before turn.started.
 */
export class TurnEventCorrelator {
  readonly context: TurnCorrelationContext;

  private phase: TurnPhase = 'awaiting-input';
  private promptAccepted = false;
  private readonly acceptedEvents: OpenCodeV2Event[] = [];
  private readonly acceptedEventIds = new Set<string>();
  private readonly assistantMessageIds: string[] = [];
  private readonly assistantMessageIdSet = new Set<string>();
  private drainedCount = 0;
  private inputEnqueued = false;
  private inputDelivered = false;
  private lastDurableCursor: DurableCursor | null = null;
  private terminal: OpenCodeTurnTerminal | null = null;

  constructor(context: TurnCorrelationContext) {
    if (
      context.sessionId.length === 0 ||
      context.turnId.length === 0 ||
      context.opencodeUserMessageId.length === 0
    ) {
      throw new Error('Turn correlation requires sessionId, turnId and opencodeUserMessageId');
    }
    this.context = context;
  }

  getPhase(): TurnPhase {
    return this.phase;
  }

  isPromptAccepted(): boolean {
    return this.promptAccepted;
  }

  isTerminal(): boolean {
    return this.terminal !== null;
  }

  getAcceptedEvents(): readonly OpenCodeV2Event[] {
    return this.acceptedEvents;
  }

  getPendingReleaseEvents(): readonly OpenCodeV2Event[] {
    return this.acceptedEvents.slice(this.drainedCount);
  }

  getHeldEventCount(): number {
    return this.acceptedEvents.length - this.drainedCount;
  }

  getAssistantMessageIds(): readonly string[] {
    return this.assistantMessageIds;
  }

  getTerminal(): OpenCodeTurnTerminal | null {
    return this.terminal;
  }

  getLastDurableCursor(): DurableCursor | null {
    return this.lastDurableCursor;
  }

  getInputCorrelation(): {
    readonly enqueued: boolean;
    readonly delivered: boolean;
  } {
    return { enqueued: this.inputEnqueued, delivered: this.inputDelivered };
  }

  /**
   * Marks the prompt as accepted after the prompt response and CP commit. This opens the
   * event release gate; previously accepted events remain in their original order.
   */
  markPromptAccepted(): void {
    this.promptAccepted = true;
  }

  /**
   * Returns accepted events that have not been released yet. Before prompt acceptance this
   * returns an empty list while the events stay held for later release.
   */
  drainReleasableEvents(): OpenCodeV2Event[] {
    if (!this.promptAccepted) {
      return [];
    }
    const releasable = this.acceptedEvents.slice(this.drainedCount);
    this.drainedCount = this.acceptedEvents.length;
    return releasable;
  }

  ingest(event: OpenCodeV2Event): TurnIngestResult {
    if (this.acceptedEventIds.has(event.id)) {
      return this.ignored('duplicate');
    }

    const sessionId = readEventSessionId(event);
    if (sessionId === null) {
      return this.ignored('not_turn_event');
    }
    if (sessionId !== this.context.sessionId) {
      return this.ignored('other_session');
    }

    const durableCursor = readEventDurableCursor(event);
    const startCursor = this.context.startCursor ?? null;
    if (startCursor !== null && durableCursor !== null) {
      if (durableCursor.aggregateID !== startCursor.aggregateID) {
        return this.ignored('cursor_mismatch');
      }
      if (durableCursor.seq <= startCursor.seq) {
        return this.ignored('before_start_cursor');
      }
    }

    if (this.phase === 'terminal') {
      return this.ignored('after_terminal');
    }

    const data = isRecord((event as { readonly data?: unknown }).data)
      ? (event as { readonly data: Record<string, unknown> }).data
      : {};

    if (isInboxEventType(event.type)) {
      const inboxId = readInboxId(event);
      if (inboxId === null) {
        return this.ignored('not_correlated');
      }
      if (inboxId !== this.context.opencodeUserMessageId) {
        return this.ignored('other_inbox');
      }
      if (event.type === 'session.inbox.enqueued') {
        this.inputEnqueued = true;
      } else if (event.type === 'session.inbox.delivered') {
        this.inputDelivered = true;
        if (this.phase === 'awaiting-input') {
          this.phase = 'awaiting-execution';
        }
      }
      return this.accept(event, durableCursor);
    }

    if (event.type === 'session.execution.started') {
      // OpenCode 2.6.7+ can emit execution.started before inbox.delivered;
      // accept the start regardless of delivery order and enter executing.
      if (this.phase === 'awaiting-input' || this.phase === 'awaiting-execution') {
        this.phase = 'executing';
      }
      return this.accept(event, durableCursor);
    }

    if (this.phase !== 'executing') {
      return this.ignored('not_correlated');
    }

    const result = this.accept(event, durableCursor);

    if (isExecutionTerminalType(event.type)) {
      if (event.type === 'session.execution.succeeded') {
        this.terminal = {
          outcome: 'succeeded',
          event,
          durableCursor,
        };
      } else if (event.type === 'session.execution.failed') {
        this.terminal = {
          outcome: 'failed',
          event,
          error: data.error,
          durableCursor,
        };
      } else {
        this.terminal = {
          outcome: 'interrupted',
          event,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          durableCursor,
        };
      }
      this.phase = 'terminal';
    }

    return { ...result, phase: this.phase, terminal: this.terminal };
  }

  private accept(event: OpenCodeV2Event, durableCursor: DurableCursor | null): TurnIngestResult {
    this.acceptedEventIds.add(event.id);
    this.acceptedEvents.push(event);
    if (durableCursor !== null) {
      this.lastDurableCursor = durableCursor;
    }

    const assistantMessageId = readAssistantMessageId(event);
    if (assistantMessageId !== null && !this.assistantMessageIdSet.has(assistantMessageId)) {
      this.assistantMessageIdSet.add(assistantMessageId);
      this.assistantMessageIds.push(assistantMessageId);
    }

    return {
      accepted: true,
      event,
      phase: this.phase,
      terminal: this.terminal,
    };
  }

  private ignored(reason: TurnIgnoreReason): TurnIngestResult {
    return {
      accepted: false,
      reason,
      phase: this.phase,
      terminal: this.terminal,
    };
  }
}
