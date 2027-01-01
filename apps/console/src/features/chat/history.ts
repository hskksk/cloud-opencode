import {
  TURN_TERMINAL_STATUSES,
  type Message,
  type Turn,
} from '@cloud-opencode/contracts/public-api';
import { streamedText } from './projection';
import type { TurnProjection } from './projection';

export function chronologicalTurns(turns: Turn[]) {
  return [...turns].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

export function chronologicalMessages(messages: Message[]) {
  return [...messages].sort((a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id));
}

export function messageText(message: Message) {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n');
}

export function assistantMessages(
  turn: Turn,
  messages: Map<string, Message>,
  projection?: TurnProjection,
) {
  const ids = new Set([...turn.opencodeAssistantMessageIds, ...(projection?.text.keys() ?? [])]);
  const terminal =
    TURN_TERMINAL_STATUSES.has(turn.status) ||
    (projection?.status !== undefined && TURN_TERMINAL_STATUSES.has(projection.status));
  return [...ids].flatMap((id) => {
    const canonical = messages.get(id);
    const parts = projection?.text.get(id);
    const saved = canonical ? messageText(canonical) : '';
    const live = parts ? streamedText(parts) : '';
    const text = terminal ? saved || live : live || saved;
    return text ? [{ id, text }] : [];
  });
}
