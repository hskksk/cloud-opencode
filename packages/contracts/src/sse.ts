import { SseEventNameSchema, SseEventSchema, type SseEvent } from './public-api.js';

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

type Frame = { event: string; id?: string; data: string };
const maxFrameLength = 1024 * 1024;

/** Parse the public journal wire format, preserving whether each frame carried an explicit id. */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let event = '';
  let id: string | undefined;
  let lines: string[] = [];
  let dataLength = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      const breaks = /\r\n|\r|\n/g;
      let offset = 0;
      for (let match = breaks.exec(pending); match; match = breaks.exec(pending)) {
        if (!chunk.done && match[0] === '\r' && breaks.lastIndex === pending.length) break;
        const line = pending.slice(offset, match.index);
        offset = breaks.lastIndex;
        if (!line) {
          if (lines.length) yield { event: event || 'message', id, data: lines.join('\n') };
          event = '';
          id = undefined;
          lines = [];
          dataLength = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        if (field === 'id' && !value.includes('\0')) id = value;
        if (field === 'data') {
          dataLength += value.length + 1;
          if (dataLength > maxFrameLength) throw new Error('SSE frame is too large');
          lines.push(value);
        }
      }
      pending = pending.slice(offset);
      if (pending.length > maxFrameLength) throw new Error('SSE line is too large');
      if (chunk.done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type JournalEvent = { seq: number | null; event: SseEvent | null };

export function journalEvent(frame: Frame): JournalEvent | undefined {
  const name = SseEventNameSchema.safeParse(frame.event);
  let seq: number | null = null;
  if (frame.id !== undefined) {
    if (!/^(0|[1-9][0-9]*)$/.test(frame.id)) throw new Error('Invalid SSE event ID');
    seq = Number(frame.id);
    if (!Number.isSafeInteger(seq)) throw new Error('Invalid SSE event ID');
  }
  if (!name.success) return seq === null ? undefined : { seq, event: null };

  const event = SseEventSchema.parse({ event: name.data, seq, data: JSON.parse(frame.data) });
  return { seq, event };
}
