import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { NodeDriveStore } from '../src/drive.js';
import { captureTurnArchive, loadOrCaptureTurnArchive } from '../src/opencode/turn-archive.js';

it('keeps UTF-8 intact and reuses the saved archive when a terminal event is resent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'turn-archive-'));
  const signal = new AbortController().signal;
  const diffTurn = vi.fn(async () => [
    {
      file: 'multibyte.txt',
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      patch: 'a'.repeat(24 * 1024 - 1) + '日',
    },
  ]);
  const listMessages = vi.fn(async () => ({
    messages: [],
    nextCursor: null,
    previousCursor: null,
  }));
  const input = {
    store: new NodeDriveStore(),
    eventId: 'terminal-1',
    path: join(root, 'archive.json'),
    signal,
    capture: () =>
      captureTurnArchive(
        { diffTurn, listMessages },
        {
          sessionId: 'ses_TEST',
          userId: 'msg_TEST',
          assistantIds: [],
          workspace: '/vol/workspace',
          signal,
          timeoutMs: 1500,
        },
      ),
  };
  try {
    const archive = await loadOrCaptureTurnArchive(input);
    expect(archive?.diff?.files[0]).toMatchObject({
      kind: 'truncated',
      patch: 'a'.repeat(24 * 1024 - 1),
    });
    expect(await loadOrCaptureTurnArchive({ ...input, store: new NodeDriveStore() })).toEqual(
      archive,
    );
    expect(diffTurn).toHaveBeenCalledTimes(1);
    expect(listMessages).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
