import type { Message, Turn } from '@cloud-opencode/contracts/public-api';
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
  return [...ids].flatMap((id) => {
    const canonical = messages.get(id);
    const parts = projection?.text.get(id);
    const text = canonical ? messageText(canonical) : parts ? streamedText(parts) : '';
    return text ? [{ id, text }] : [];
  });
}
