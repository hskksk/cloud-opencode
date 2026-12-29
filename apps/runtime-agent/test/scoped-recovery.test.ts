import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { opencodeDatabasePath } from '../src/opencode/database.js';
import { createHarness, TEST_OPENCODE_SESSION_ID } from './support/harness.js';

it.each([undefined, 42, 47, 52])(
  'requires the explicit observed cursor %s during dirty bootstrap',
  async (seq) => {
    const cursor = { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 47 };
    const harness = await createHarness({
      meta: { opencodeSessionId: TEST_OPENCODE_SESSION_ID },
      config: {
        scopedTurn: {
          turnId: 'trn_scopedrecovery',
          opencodeSessionId: TEST_OPENCODE_SESSION_ID,
          dbDirty: true,
          expectedCursor: cursor,
          deadlineAt: '2026-12-19T00:00:30.000Z',
        },
      },
    });
    try {
      const path = opencodeDatabasePath(harness.paths.driveRoot);
      await mkdir(dirname(path), { recursive: true });
      const sqlite = new DatabaseSync(path);
      sqlite.exec('CREATE TABLE fixture (id)');
      sqlite.close();
      await harness.adapter.ensureSession({
        id: TEST_OPENCODE_SESSION_ID,
        directory: harness.paths.workspacePath,
      });
      const reported = {
        aggregateID: TEST_OPENCODE_SESSION_ID,
        ...(seq === undefined ? {} : { seq }),
      };
      vi.spyOn(harness.adapter, 'readDurableLog').mockResolvedValue({
        synced: cursor,
        cursor,
        items: [{ type: 'log.synced', ...reported }],
        events: [],
      });
      const prompt = vi.spyOn(harness.adapter, 'prompt');
      if (seq === undefined || seq < 47) {
        await expect(harness.service.start()).rejects.toMatchObject({
          code: 'SESSION_RECOVERY_REQUIRED',
        });
        expect(harness.controlPlane.recoveryRequests).toMatchObject([
          { errorCode: 'cursor_unconfirmed' },
        ]);
        expect(harness.service.getStatus()).toMatchObject({
          opencodeReady: false,
          recoveryRequired: true,
        });
        expect(harness.controlPlane.readyRequests).toHaveLength(0);
      } else {
        await harness.service.start();
        expect(harness.controlPlane.recoveryRequests).toMatchObject([
          {
            expectedCursor: cursor,
            observedCursor: reported,
            recoverTurnId: null,
            endCursor: null,
          },
        ]);
        expect(harness.service.getStatus()).toMatchObject({
          opencodeReady: true,
          recoveryRequired: false,
        });
      }
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  },
);
