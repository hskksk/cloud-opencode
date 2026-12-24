import {
  MessageSchema,
  TurnDiffSchema,
  TurnArchiveSchema,
  type Message,
  type TurnArchive,
  type TurnDiff,
} from '@cloud-opencode/contracts';
import type { OpenCodeV2Adapter } from '@cloud-opencode/opencode-adapter';
import { z } from 'zod';
import type { DriveStore } from '../drive.js';

type ArchiveAdapter = Pick<OpenCodeV2Adapter, 'listMessages' | 'diffTurn'>;
const archivedTerminal = z.strictObject({
  eventId: z.string(),
  archive: TurnArchiveSchema.nullable(),
});
export interface ArchiveCaptureMetric {
  durationMs: number;
  history: boolean;
  diff: boolean;
  persisted: boolean;
}

const archiveBytes = 96 * 1024;
const patchBytes = 24 * 1024;

async function readHistory(
  adapter: ArchiveAdapter,
  sessionId: string,
  userId: string,
  assistantIds: readonly string[],
  signal: AbortSignal,
): Promise<NonNullable<TurnArchive['history']>> {
  const wanted = new Set([userId, ...assistantIds]);
  const items: Message[] = [];
  let cursor: string | undefined;
  let bytes = 0;
  for (let i = 0; i < 4 && wanted.size > 0; i += 1) {
    try {
      const page = await adapter.listMessages(
        { sessionId, limit: 50, order: 'desc', cursor },
        { signal },
      );
      for (const message of page.messages) {
        if (!wanted.has(message.id) || (message.id === userId) !== (message.type === 'user'))
          continue;
        const parsed = MessageSchema.safeParse(message);
        if (!parsed.success) continue;
        const size = Buffer.byteLength(JSON.stringify(parsed.data)) + 1;
        if (bytes + size > archiveBytes || items.length >= 100) continue;
        items.push(parsed.data);
        bytes += size;
        wanted.delete(message.id);
      }
      if (!page.nextCursor || cursor === page.nextCursor) break;
      cursor = page.nextCursor;
    } catch (error) {
      if (items.length === 0) throw error;
      break;
    }
  }
  return { items, complete: wanted.size === 0 };
}

async function readDiff(
  adapter: ArchiveAdapter,
  sessionId: string,
  userId: string,
  workspace: string,
  signal: AbortSignal,
): Promise<TurnDiff> {
  const upstream = await adapter.diffTurn(sessionId, userId, { signal });
  const files: TurnDiff['files'] = [];
  let bytes = 0;
  let truncated = false;
  for (const { file, patch, status, additions, deletions, more } of upstream) {
    const path = file.startsWith(workspace + '/') ? file.slice(workspace.length + 1) : file;
    if (
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      /[\\\0]/.test(path)
    ) {
      truncated = true;
      continue;
    }
    const binary = /^(?:GIT binary patch|Binary files .+ differ)$/m.test(patch);
    const oversized = Buffer.byteLength(patch) > patchBytes;
    const partial = Boolean(more) || oversized;
    const entry = {
      path,
      status,
      additions,
      deletions,
      kind: binary ? 'binary' : partial ? 'truncated' : 'text',
      patch:
        binary || !patch
          ? null
          : oversized
            ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(
                Buffer.from(patch).subarray(0, patchBytes),
                { stream: true },
              )
            : patch,
    } satisfies TurnDiff['files'][number];
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + size > archiveBytes || files.length >= 100) {
      truncated = true;
      break;
    }
    files.push(entry);
    bytes += size;
  }
  return TurnDiffSchema.parse({ status: 'ready', files, truncated });
}

export async function captureTurnArchive(
  adapter: ArchiveAdapter,
  input: {
    sessionId: string;
    userId: string;
    assistantIds: readonly string[];
    workspace: string;
    signal: AbortSignal;
    timeoutMs: number;
  },
): Promise<TurnArchive | undefined> {
  const { sessionId, userId, assistantIds, workspace } = input;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]);
  const [history, diff] = await Promise.allSettled([
    readHistory(adapter, sessionId, userId, assistantIds, signal),
    readDiff(adapter, sessionId, userId, workspace, signal),
  ]);
  if (history.status === 'rejected' && diff.status === 'rejected') return undefined;
  return {
    ...(history.status === 'fulfilled' ? { history: history.value } : {}),
    ...(diff.status === 'fulfilled' ? { diff: diff.value } : {}),
  };
}

export async function loadOrCaptureTurnArchive(input: {
  store: DriveStore;
  path: string;
  eventId: string;
  signal: AbortSignal;
  capture: () => Promise<TurnArchive | undefined>;
  report?: (metric: ArchiveCaptureMetric) => void;
}): Promise<TurnArchive | undefined> {
  const { store, path, eventId, signal, capture, report } = input;
  try {
    const content = await store.readFile(path);
    const saved = content === null ? undefined : archivedTerminal.parse(JSON.parse(content));
    if (saved?.eventId === eventId) return saved.archive ?? undefined;
  } catch {
    // A missing or unreadable archive must not block terminal delivery.
  }

  const started = performance.now();
  const archive = await capture();
  if (signal.aborted) return archive;

  let persisted = false;
  try {
    await store.writeFileAtomic(path, JSON.stringify({ eventId, archive: archive ?? null }));
    persisted = true;
  } catch {
    // The batch can still carry the archive when the sidecar cannot be saved.
  }
  report?.({
    durationMs: Math.round(performance.now() - started),
    history: archive?.history !== undefined,
    diff: archive?.diff !== undefined,
    persisted,
  });
  return archive;
}
