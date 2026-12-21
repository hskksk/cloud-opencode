import type { Message, Turn } from '@cloud-opencode/contracts/public-api';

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

export function assignedMessages(turn: Turn, messages: Map<string, Message>) {
  return {
    user: messages.get(turn.opencodeUserMessageId),
    assistants: turn.opencodeAssistantMessageIds.flatMap((id) => {
      const message = messages.get(id);
      return message ? [message] : [];
    }),
  };
}
