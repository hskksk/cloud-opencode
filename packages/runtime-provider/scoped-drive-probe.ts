import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Drive } from '@vercel/drives';
import { Sandbox, Snapshot, type SandboxRegion } from '@vercel/sandbox';
import { readHttpStatus } from './src/errors.js';

const drivePath = '/mnt/g1';
const writeProbe = String.raw`
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

for (const mode of ['WAL', 'DELETE']) {
  const path = '/mnt/g1/' + mode + '.sqlite';
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode=' + mode).get().journal_mode.toUpperCase(), mode);
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE events (id INTEGER PRIMARY KEY); BEGIN IMMEDIATE');
  if (mode === 'WAL') assert(existsSync(path + '-wal') && existsSync(path + '-shm'));

  const contender = spawnSync(process.execPath, ['-e', [
    "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
    "try { db.exec('BEGIN IMMEDIATE'); } catch (error) {",
    "  process.exit(error.errcode === 5 ? 0 : 1);",
    "}",
    "process.exit(1);",
  ].join('\n'), path]);
  assert.equal(contender.status, 0);
  db.exec('INSERT INTO events VALUES (1); COMMIT');
  db.close();

  const crashed = spawnSync(process.execPath, ['-e', [
    "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
    "db.exec('PRAGMA synchronous=FULL; INSERT INTO events VALUES (2); BEGIN IMMEDIATE; INSERT INTO events VALUES (3)');",
    "process.kill(process.pid, 'SIGKILL');",
  ].join('\n'), path]);
  assert.equal(crashed.signal, 'SIGKILL');
}
`;

const readProbe = String.raw`
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
for (const mode of ['WAL', 'DELETE']) {
  const db = new DatabaseSync('/mnt/g1/' + mode + '.sqlite');
  assert.deepEqual(db.prepare('SELECT id FROM events ORDER BY id').all().map(row => row.id), [1, 2]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  if (mode === 'WAL') assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  db.close();
}
`;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for G1`);
  return value;
}

export async function runDriveProbe(): Promise<void> {
  const credentials = {
    projectId: required('G1_VERCEL_PROJECT_ID'),
    teamId: required('G1_VERCEL_TEAM_ID'),
    token: required('G1_VERCEL_TOKEN'),
  };
  const region = required('G1_REGION') as SandboxRegion;
  const image = required('G1_SANDBOX_IMAGE');
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('G1_SANDBOX_IMAGE must pin a digest');

  const name = `g1-${randomUUID()}`;
  const names = new Set<string>();
  const sandboxes = new Map<string, Sandbox>();
  async function create(sandboxName: string, persistent = false): Promise<Sandbox> {
    names.add(sandboxName);
    const sandbox = await Sandbox.create({
      ...credentials,
      name: sandboxName,
      region,
      image,
      persistent,
      ...(persistent
        ? {
            snapshotExpiration: 7 * 24 * 60 * 60_000,
            keepLastSnapshots: { count: 1, deleteEvicted: true },
          }
        : {}),
      networkPolicy: 'deny-all',
      timeout: 5 * 60_000,
      mounts: { [drivePath]: { drive: name, mode: 'read-write' } },
    });
    sandboxes.set(sandboxName, sandbox);
    return sandbox;
  }

  async function release(sandbox: Sandbox, generation: number): Promise<void> {
    const sessionId = sandbox.currentSession().sessionId;
    const start = performance.now();
    await sandbox.stop();
    const stopResponseMs = Math.round(performance.now() - start);
    while (performance.now() - start < 120_000) {
      const drive = await Drive.get({ ...credentials, name });
      if (drive.currentSessionId == null && drive.currentSandboxName == null) {
        if (sandbox.persistent) {
          const stopped = await Sandbox.get({ ...credentials, name: sandbox.name, resume: false });
          if (stopped.status !== 'stopped' || !stopped.currentSnapshotId) {
            await delay(1_000);
            continue;
          }
          const snapshot = await Snapshot.get({
            ...credentials,
            snapshotId: stopped.currentSnapshotId,
          }).catch((error: unknown) => {
            if (readHttpStatus(error) === 404) return null;
            throw error;
          });
          if (snapshot?.status !== 'created' || snapshot.sourceSessionId !== sessionId) {
            await delay(1_000);
            continue;
          }
        }
        console.log(
          JSON.stringify({
            case: 'G1-drive-release',
            at: new Date().toISOString(),
            region,
            image,
            sandboxSdk: '5.4.0',
            driveSdk: '1.2.9',
            sandboxSessionId: sessionId,
            generation,
            stopResponseMs,
            releaseMs: Math.round(performance.now() - start),
          }),
        );
        return;
      }
      await delay(1_000);
    }
    throw new Error('Drive did not detach within 120 seconds');
  }

  async function cleanup(): Promise<void> {
    const results = await Promise.allSettled(
      [...names].map(async (sandboxName) => {
        try {
          const sandbox =
            sandboxes.get(sandboxName) ??
            (await Sandbox.get({ ...credentials, name: sandboxName, resume: false }));
          await sandbox.delete({ deleteOrphanSnapshots: true });
        } catch (error) {
          if (readHttpStatus(error) !== 404) throw error;
        }
      }),
    );
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error(`G1 Sandbox cleanup failed for ${name}; inspect the test project`);
    }
    const snapshotDeadline = performance.now() + 120_000;
    for (const sandboxName of names) {
      for (;;) {
        const snapshots = await Snapshot.list({ ...credentials, name: sandboxName });
        let pending = false;
        for await (const snapshot of snapshots) {
          if (snapshot.status !== 'deleted') {
            pending = true;
            break;
          }
        }
        if (!pending) break;
        if (performance.now() >= snapshotDeadline) {
          throw new Error(
            `G1 snapshot cleanup failed for ${sandboxName}; inspect the test project`,
          );
        }
        await delay(1_000);
      }
    }
    try {
      const drive = await Drive.get({ ...credentials, name });
      await drive.delete();
    } catch (error) {
      if (readHttpStatus(error) !== 404) {
        throw new Error(`G1 Drive cleanup failed for ${name}; inspect the test project`, {
          cause: error,
        });
      }
    }
  }

  console.log(JSON.stringify({ case: 'G1-start', projectId: credentials.projectId, drive: name }));
  let step = 'create Drive';
  try {
    await Drive.getOrCreate({ ...credentials, name, region });
    step = 'mount Drive';
    const first = await create(`${name}-1`, true);
    const firstSessionId = first.currentSession().sessionId;
    step = 'reject a second mount';
    let rejected = false;
    try {
      await create(`${name}-conflict`);
    } catch (error) {
      if (readHttpStatus(error) !== 409) throw error;
      rejected = true;
    }
    if (!rejected) throw new Error('Vercel allowed a second read-write mount');
    step = 'check SQLite locking and writes';
    const write = await first.runCommand({ cmd: 'node', args: ['-e', writeProbe] });
    if (write.exitCode !== 0) throw new Error('SQLite lock/write/crash probe failed');
    step = 'wait for first Drive release';
    await release(first, 1);
    step = 'remount and verify SQLite recovery';
    const second = await create(`${name}-2`);
    const read = await second.runCommand({ cmd: 'node', args: ['-e', readProbe] });
    if (read.exitCode !== 0) throw new Error('SQLite remount/recovery probe failed');
    step = 'wait for second Drive release';
    await release(second, 2);
    step = 'resume the first Sandbox and check the new session and Drive';
    const stopped = await Sandbox.get({ ...credentials, name: first.name, resume: false });
    const timeout = 4 * 60_000;
    await stopped.update({ timeout, networkPolicy: 'deny-all', tags: { generation: '3' } });
    const resumed = await Sandbox.get({ ...credentials, name: first.name, resume: true });
    sandboxes.set(resumed.name, resumed);
    const resumedSession = resumed.currentSession();
    if (
      resumed.name !== first.name ||
      resumedSession.sessionId === firstSessionId ||
      resumedSession.timeout !== timeout ||
      resumed.tags?.generation !== '3'
    ) {
      throw new Error('Resumed Sandbox identity or session configuration differs');
    }
    const mounted = await Drive.get({ ...credentials, name });
    if (
      mounted.currentSandboxName !== resumed.name ||
      mounted.currentSessionId !== resumedSession.sessionId
    ) {
      throw new Error('Drive is not attached to the resumed Sandbox session');
    }
    const resumedRead = await resumed.runCommand({ cmd: 'node', args: ['-e', readProbe] });
    if (resumedRead.exitCode !== 0) throw new Error('SQLite read after resume failed');
    step = 'wait for resumed Drive release and snapshot';
    await release(resumed, 3);
  } catch (error) {
    throw new Error(`G1 Drive probe failed at ${step} for ${name}; inspect the test project`, {
      cause: error,
    });
  } finally {
    await cleanup();
  }
  console.log('G1 Drive probe passed. Complete the remaining G1 checks in the runbook.');
}
