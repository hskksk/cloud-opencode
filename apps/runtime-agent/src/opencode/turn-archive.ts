import {
  MessageSchema,
  TurnDiffSchema,
  type Message,
  type TurnArchive,
  type TurnDiff,
} from '@cloud-opencode/contracts';
import type { OpenCodeV2Adapter } from '@cloud-opencode/opencode-adapter';

const archiveBytes = 96 * 1024;

async function readHistory(
  adapter: OpenCodeV2Adapter,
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
  adapter: OpenCodeV2Adapter,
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
    const partial = Boolean(more) || Buffer.byteLength(patch) > 24 * 1024;
    const entry = {
      path,
      status,
      additions,
      deletions,
      kind: binary ? 'binary' : partial ? 'truncated' : 'text',
      patch:
        binary || !patch
          ? null
          : Buffer.from(patch)
              .subarray(0, 24 * 1024)
              .toString(),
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
  adapter: OpenCodeV2Adapter,
  input: {
    sessionId: string;
    userId: string;
    assistantIds: readonly string[];
    workspace: string;
    signal: AbortSignal;
  },
): Promise<TurnArchive | undefined> {
  const { sessionId, userId, assistantIds, workspace } = input;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(4_000)]);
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
