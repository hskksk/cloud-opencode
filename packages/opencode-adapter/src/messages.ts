import { OpenCodeAdapterError } from './errors.js';

export interface CanonicalMessageContent {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface CanonicalMessageTime {
  created: number;
  [key: string]: unknown;
}

/**
 * Stable canonical conversation message returned by the public messages API.
 * OpenCode-specific fields such as files, agent, model, finish and error are preserved.
 */
export interface CanonicalMessage {
  id: string;
  type: 'user' | 'assistant';
  content: CanonicalMessageContent[];
  time: CanonicalMessageTime;
  [key: string]: unknown;
}

const USER_EXTRA_FIELDS = ['metadata', 'files', 'agents', 'skills'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(index: number | null, detail: string): OpenCodeAdapterError {
  return new OpenCodeAdapterError('OPENCODE_MESSAGE_MALFORMED', detail, {
    details: index === null ? undefined : { index },
  });
}

function readTime(raw: Record<string, unknown>, index: number | null): CanonicalMessageTime {
  const time = raw.time;
  if (!isRecord(time) || typeof time.created !== 'number' || !Number.isFinite(time.created)) {
    throw malformed(index, 'OpenCode V2 message is missing numeric time.created');
  }
  return { ...time, created: time.created };
}

function readContent(
  raw: Record<string, unknown>,
  index: number | null,
): CanonicalMessageContent[] {
  if (!Array.isArray(raw.content)) {
    throw malformed(index, 'OpenCode V2 assistant message is missing content[]');
  }
  return raw.content.map((item) => {
    if (!isRecord(item) || typeof item.type !== 'string' || item.type.length === 0) {
      throw malformed(index, 'OpenCode V2 assistant message content item is missing type');
    }
    return { ...item, type: item.type };
  });
}

/**
 * Converts one OpenCode V2 message into the canonical public shape.
 * Non-conversational V2 message types are ignored by returning null.
 * V1 fields (`role`, `parts`, `properties`) are intentionally never read.
 */
export function canonicalizeOpenCodeMessage(
  raw: unknown,
  index: number | null = null,
): CanonicalMessage | null {
  if (!isRecord(raw)) {
    throw malformed(index, 'OpenCode message must be an object');
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw malformed(index, 'OpenCode V2 message is missing id');
  }
  if (typeof raw.type !== 'string' || raw.type.length === 0) {
    throw malformed(index, 'OpenCode V2 message is missing type');
  }

  if (raw.type === 'user') {
    if (typeof raw.text !== 'string') {
      throw malformed(index, 'OpenCode V2 user message is missing text');
    }
    const time = readTime(raw, index);
    const canonical: CanonicalMessage = {
      id: raw.id,
      type: 'user',
      content: [{ type: 'text', text: raw.text }],
      time,
    };
    for (const field of USER_EXTRA_FIELDS) {
      if (raw[field] !== undefined) {
        canonical[field] = raw[field];
      }
    }
    return canonical;
  }

  if (raw.type === 'assistant') {
    return {
      ...raw,
      id: raw.id,
      type: 'assistant',
      content: readContent(raw, index),
      time: readTime(raw, index),
    };
  }

  return null;
}

/**
 * Converts a V2 message page while dropping non-conversational message types.
 */
export function canonicalizeOpenCodeMessages(rawMessages: readonly unknown[]): CanonicalMessage[] {
  const result: CanonicalMessage[] = [];
  for (let index = 0; index < rawMessages.length; index += 1) {
    const message = canonicalizeOpenCodeMessage(rawMessages[index], index);
    if (message !== null) {
      result.push(message);
    }
  }
  return result;
}
