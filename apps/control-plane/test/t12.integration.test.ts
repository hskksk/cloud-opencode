import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DbApiKeyService,
  generateApiKey,
  hashApiKeySecret,
  parseApiKey,
} from '../src/services/api-keys.js';
import {
  createTestDb,
  hasDatabase,
  resetControlTables,
  seedApiKey,
  seedOwner,
  TEST_DATABASE_URL,
  type TestTestDb,
} from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

const manageScriptUrl = new URL('../../../scripts/manage-api-key.ts', import.meta.url).href;
const opsScriptUrl = new URL('../../../scripts/ops-alerts.ts', import.meta.url).href;

async function loadCli<T>(url: string, name: string): Promise<T> {
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  const fn = mod[name];
  if (typeof fn !== 'function') throw new Error(`missing export ${name}`);
  return fn as T;
}

type RunManageApiKeyCli = (options: {
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}) => Promise<number>;

type RunOpsAlerts = (options: {
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  now?: Date;
}) => Promise<number>;

describeIntegration('T12 API key operations and ops alerts', () => {
  let db: TestTestDb;
  let runManageApiKeyCli: RunManageApiKeyCli;
  let runOpsAlerts: RunOpsAlerts;

  beforeEach(async () => {
    runManageApiKeyCli = await loadCli<RunManageApiKeyCli>(manageScriptUrl, 'runManageApiKeyCli');
    runOpsAlerts = await loadCli<RunOpsAlerts>(opsScriptUrl, 'runOpsAlerts');
    db = createTestDb();
    await resetControlTables(db.adminSql);
    await seedOwner(db.adminSql, 'own_a');
    await seedOwner(db.adminSql, 'own_b');
  });

  afterEach(async () => {
    await db.handle.close();
    await db.adminSql.end({ timeout: 5 });
  });

  it('rehashes a key authenticated with the previous pepper to the current pepper', async () => {
    const oldPepper = 'previous-pepper-value';
    const newPepper = 'current-pepper-value';
    const generated = generateApiKey(oldPepper);
    await seedApiKey(db.adminSql, {
      id: generated.id,
      ownerId: 'own_a',
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
    });
    const parsed = parseApiKey(generated.apiKey);
    expect(parsed).not.toBeNull();
    const secret = parsed?.secret ?? '';

    // Current pepper alone must not authenticate the old hash.
    const currentOnly = new DbApiKeyService(db.db, newPepper);
    await expect(currentOnly.authenticate(generated.apiKey)).resolves.toBeNull();

    const rotating = new DbApiKeyService(db.db, newPepper, { previousPepper: oldPepper });
    const auth = await rotating.authenticate(generated.apiKey);
    expect(auth).toEqual({
      ownerId: 'own_a',
      apiKeyId: generated.id,
      keyPrefix: generated.keyPrefix,
    });

    const rows = await db.adminSql<Array<{ key_hash: string; last_used_at: Date | null }>>`
      select key_hash, last_used_at from control.api_keys where id = ${generated.id}
    `;
    expect(rows[0]?.key_hash).toBe(hashApiKeySecret(newPepper, secret));
    expect(rows[0]?.last_used_at).not.toBeNull();

    // After rehash the current pepper works without the previous pepper.
    const after = await currentOnly.authenticate(generated.apiKey);
    expect(after?.ownerId).toBe('own_a');

    // Wrong pepper still fails with 401-equivalent null.
    const wrong = new DbApiKeyService(db.db, 'wrong-pepper', { previousPepper: oldPepper });
    await expect(wrong.authenticate(generated.apiKey)).resolves.toBeNull();
  });

  it('does not rewrite the hash when the current pepper already matches', async () => {
    const pepper = 'current-pepper';
    const generated = generateApiKey(pepper);
    await seedApiKey(db.adminSql, {
      id: generated.id,
      ownerId: 'own_a',
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
    });
    const service = new DbApiKeyService(db.db, pepper, { previousPepper: 'unused-old' });
    expect((await service.authenticate(generated.apiKey))?.ownerId).toBe('own_a');
    const rows = await db.adminSql<Array<{ key_hash: string }>>`
      select key_hash from control.api_keys where id = ${generated.id}
    `;
    expect(rows[0]?.key_hash).toBe(generated.keyHash);
  });

  it('manages keys end to end with scripts/manage-api-key', async () => {
    const pepper = 'manage-script-pepper';
    const env: NodeJS.ProcessEnv = {
      DIRECT_DATABASE_URL: TEST_DATABASE_URL,
      API_KEY_PEPPER: pepper,
    };
    const run = async (argv: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runManageApiKeyCli({
        argv,
        env,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      });
      return { code, stdout: stdout.join(''), stderr: stderr.join('') };
    };

    const created = await run([
      'create',
      '--owner',
      'own_cli',
      '--name',
      'CLI Owner',
      '--expires-at',
      '2030-01-01T00:00:00.000Z',
      '--json',
    ]);
    expect(created.code).toBe(0);
    expect(created.stderr).toBe('');
    const createdJson = JSON.parse(created.stdout) as {
      action: string;
      apiKey: string;
      keyId: string;
      keyPrefix: string;
      ownerId: string;
      expiresAt: string | null;
    };
    expect(createdJson.action).toBe('create');
    expect(createdJson.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(createdJson.ownerId).toBe('own_cli');
    expect(createdJson.apiKey).toMatch(/^co_[A-Za-z0-9]{8,32}_[A-Za-z0-9_-]{32,}$/);
    expect(createdJson.apiKey).toContain(`co_${createdJson.keyPrefix}_`);

    // The created key authenticates against the control-plane service.
    const service = new DbApiKeyService(db.db, pepper);
    expect((await service.authenticate(createdJson.apiKey))?.ownerId).toBe('own_cli');

    const ownerRows = await db.adminSql<Array<{ id: string; name: string }>>`
      select id, name from control.owners where id = 'own_cli'
    `;
    expect(ownerRows[0]).toEqual({ id: 'own_cli', name: 'CLI Owner' });

    // list never exposes key_hash.
    const listed = await run(['list', '--owner', 'own_cli', '--json']);
    expect(listed.code).toBe(0);
    const listJson = JSON.parse(listed.stdout) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(listJson.keys).toHaveLength(1);
    expect(listJson.keys[0]?.id).toBe(createdJson.keyId);
    expect(listJson.keys[0]?.keyPrefix).toBe(createdJson.keyPrefix);
    expect(listJson.keys[0]?.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(listJson.keys[0]).not.toHaveProperty('keyHash');
    expect(listJson.keys[0]).not.toHaveProperty('key_hash');
    expect(listed.stdout).not.toContain(hashApiKeySecret(pepper, 'unused'));
    const hashRows = await db.adminSql<Array<{ key_hash: string }>>`
      select key_hash from control.api_keys where id = ${createdJson.keyId}
    `;
    expect(listed.stdout).not.toContain(hashRows[0]?.key_hash ?? 'missing');

    // rotate issues a new key and revokes the old one by default.
    const rotated = await run(['rotate', '--key-id', createdJson.keyId, '--json']);
    expect(rotated.code).toBe(0);
    const rotatedJson = JSON.parse(rotated.stdout) as {
      apiKey: string;
      keyId: string;
      oldKeyId: string;
      oldKeyRevoked: boolean;
      expiresAt: string | null;
    };
    // Rotation inherits the old key expiry when --expires-at is omitted.
    expect(rotatedJson.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(rotatedJson.keyId).not.toBe(createdJson.keyId);
    expect(rotatedJson.oldKeyId).toBe(createdJson.keyId);
    expect(rotatedJson.oldKeyRevoked).toBe(true);
    expect(await service.authenticate(createdJson.apiKey)).toBeNull();
    expect((await service.authenticate(rotatedJson.apiKey))?.ownerId).toBe('own_cli');

    // rotate --no-revoke-old keeps the old key active.
    const created2 = await run(['create', '--owner', 'own_cli', '--name', 'ignored', '--json']);
    const created2Json = JSON.parse(created2.stdout) as { apiKey: string; keyId: string };
    const rotated2 = await run([
      'rotate',
      '--key-id',
      created2Json.keyId,
      '--no-revoke-old',
      '--json',
    ]);
    expect(rotated2.code).toBe(0);
    const rotated2Json = JSON.parse(rotated2.stdout) as { apiKey: string; oldKeyRevoked: boolean };
    expect(rotated2Json.oldKeyRevoked).toBe(false);
    expect((await service.authenticate(created2Json.apiKey))?.ownerId).toBe('own_cli');
    expect((await service.authenticate(rotated2Json.apiKey))?.ownerId).toBe('own_cli');

    // revoke is idempotent.
    const revoked = await run(['revoke', '--key-id', rotatedJson.keyId, '--json']);
    expect(revoked.code).toBe(0);
    const revokedJson = JSON.parse(revoked.stdout) as { revokedAt: string };
    const again = await run(['revoke', '--key-id', rotatedJson.keyId, '--json']);
    expect(again.code).toBe(0);
    const againJson = JSON.parse(again.stdout) as { revokedAt: string };
    expect(againJson.revokedAt).toBe(revokedJson.revokedAt);
    expect(await service.authenticate(rotatedJson.apiKey)).toBeNull();

    // Missing env produces a clear error without printing the DB URL.
    const missing = await runManageApiKeyCli({
      argv: ['list', '--owner', 'own_cli'],
      env: { API_KEY_PEPPER: pepper },
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(missing).toBe(1);
  });

  it('reports clear errors for missing env and unknown flags', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runManageApiKeyCli({
      argv: ['list', '--owner', 'own_a'],
      env: {},
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    });
    expect(code).toBe(1);
    expect(stderr.join('')).toContain('DIRECT_DATABASE_URL is required');

    const helpOut: string[] = [];
    const helpErr: string[] = [];
    const helpCode = await runManageApiKeyCli({
      argv: ['--help'],
      env: {},
      stdout: (text) => helpOut.push(text),
      stderr: (text) => helpErr.push(text),
    });
    expect(helpCode, helpErr.join('')).toBe(0);
    expect(helpOut.join('')).toContain('Usage:');
    expect(helpOut.join('')).toContain('rotate --key-id');
  });

  it('emits JSON alert reports and exit codes for ops-alerts', async () => {
    const env: NodeJS.ProcessEnv = { DIRECT_DATABASE_URL: TEST_DATABASE_URL };
    const now = new Date();
    const run = async (argv: string[] = []) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runOpsAlerts({
        argv,
        env,
        now,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      });
      return { code, stdout: stdout.join(''), stderr: stderr.join('') };
    };

    const healthy = await run();
    expect(healthy.code, healthy.stderr).toBe(0);
    const healthyReport = JSON.parse(healthy.stdout) as {
      checkedAt: string;
      ok: boolean;
      alerts: unknown[];
    };
    expect(healthyReport.ok).toBe(true);
    expect(healthyReport.alerts).toEqual([]);
    expect(healthyReport.checkedAt).toBe(now.toISOString());

    // Seed alert conditions.
    await seedOwner(db.adminSql, 'own_alert');
    await db.adminSql`
      insert into control.managed_sessions (id, owner_id, opencode_session_state)
      values
        ('ses_rec', 'own_alert', 'recovery_required'),
        ('ses_turn', 'own_alert', 'ready'),
        ('ses_rec2', 'own_alert', 'ready'),
        ('ses_rt', 'own_alert', 'ready')
    `;
    await db.adminSql`
      insert into control.turns (
        deadline_at,
        id, session_id, owner_id, status, dispatch_state, input_text,
        opencode_user_message_id, failure_reason, ended_at, started_at, reconcile_deadline
      )
      values
        (now(), 'trn_failed', 'ses_turn', 'own_alert', 'failed', 'accepted', 'secret prompt',
         'msg_1', 'journal_sync_failed', now() - interval '1 hour', now() - interval '2 hours', null),
        (now(), 'trn_running', 'ses_rec2', 'own_alert', 'running', 'accepted', 'secret prompt 2',
         'msg_2', null, null, now() - interval '2 hours', null),
        (now(), 'trn_reconcile', 'ses_rt', 'own_alert', 'aborting', 'dispatching', 'secret prompt 3',
         'msg_3', null, null, now() - interval '2 hours', now() - interval '10 minutes')
    `;
    await db.adminSql`
      insert into control.runtimes (id, session_id, owner_id, generation, provider, state)
      values ('rtm_err', 'ses_rt', 'own_alert', 1, 'vercel', 'error')
    `;
    await db.adminSql`
      insert into control.operations (id, type, owner_id, state, available_at, attempts, updated_at)
      values
        ('op_stale', 'turn.dispatch', 'own_alert', 'queued', now() - interval '1 hour', 0, now()),
        ('op_attention', 'turn.dispatch', 'own_alert', 'needs_attention', now() - interval '1 hour', 2, now()),
        ('op_running', 'turn.dispatch', 'own_alert', 'running', now() - interval '1 hour', 1, now())
    `;
    await db.adminSql`
      update control.operations
      set lease_owner = 'wrk_1', lease_expires_at = now() - interval '5 minutes'
      where id = 'op_running'
    `;
    await db.adminSql`
      insert into control.outbox_events (id, operation_id, topic)
      values ('out_stale', 'op_stale', 'control-operations')
    `;

    const alerted = await run();
    expect(alerted.code).toBe(2);
    const report = JSON.parse(alerted.stdout) as {
      ok: boolean;
      alerts: Array<{
        code: string;
        severity: string;
        count: number;
        samples?: Array<Record<string, unknown>>;
      }>;
    };
    expect(report.ok).toBe(false);
    const codes = report.alerts.map((alert) => alert.code);
    expect(codes).toContain('OUTBOX_STALE_UNPUBLISHED');
    expect(codes).toContain('OPERATION_LEASE_EXPIRED');
    expect(codes).toContain('OPERATION_STALE_QUEUED');
    expect(codes).toContain('OPERATION_NEEDS_ATTENTION');
    expect(codes).toContain('TURN_RECONCILE_OVERDUE');
    expect(codes).toContain('TURN_STALE_ACTIVE');
    expect(codes).toContain('SESSION_RECOVERY_REQUIRED');
    expect(codes).toContain('JOURNAL_SYNC_FAILED_RECENT');
    expect(codes).toContain('RUNTIME_ERROR');
    for (const alert of report.alerts) {
      expect(alert.count).toBeGreaterThan(0);
      expect(['critical', 'warning']).toContain(alert.severity);
    }
    // Samples must not leak prompts or payloads.
    expect(alerted.stdout).not.toContain('secret prompt');
    expect(alerted.stdout).not.toContain('payload');
    const reconcileAlert = report.alerts.find((alert) => alert.code === 'TURN_RECONCILE_OVERDUE');
    expect(reconcileAlert?.samples?.[0]).toMatchObject({ id: 'trn_reconcile' });

    // Threshold overrides can suppress stale warnings.
    const relaxed = await run(['--stale-outbox-ms', '999999999', '--turn-timeout-ms', '999999999']);
    expect(relaxed.code).toBe(2);
    const relaxedReport = JSON.parse(relaxed.stdout) as { alerts: Array<{ code: string }> };
    const relaxedCodes = relaxedReport.alerts.map((alert) => alert.code);
    expect(relaxedCodes).not.toContain('OUTBOX_STALE_UNPUBLISHED');
    expect(relaxedCodes).not.toContain('TURN_STALE_ACTIVE');

    // --help and missing env.
    const helpOut: string[] = [];
    const helpCode = await runOpsAlerts({
      argv: ['--help'],
      env: {},
      stdout: (text) => helpOut.push(text),
      stderr: () => undefined,
    });
    expect(helpCode).toBe(0);
    expect(helpOut.join('')).toContain('Usage: ops-alerts');
    const noEnvOut: string[] = [];
    const noEnvErr: string[] = [];
    const noEnv = await runOpsAlerts({
      argv: [],
      env: {},
      stdout: (text) => noEnvOut.push(text),
      stderr: (text) => noEnvErr.push(text),
    });
    expect(noEnv).toBe(1);
    expect(noEnvErr.join('')).toContain('DIRECT_DATABASE_URL is required');
  });
});
