import type { SseEvent } from './public-api.js';

export const SSE_KEEP_ALIVE = ': keep-alive\n\n';

/**
 * Serialize a validated SSE event to wire format.
 * stream.continue (seq === null) deliberately has no id line and consumes no seq.
 */
export function serializeSseEvent(event: SseEvent): string {
  const lines: string[] = [];
  if (event.seq !== null) {
    lines.push(`id: ${event.seq}`);
  }
  lines.push(`event: ${event.event}`);
  lines.push(`data: ${JSON.stringify(event.data)}`);
  return `${lines.join('\n')}\n\n`;
}
