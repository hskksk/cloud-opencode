import postgres, { type Sql } from 'postgres';
import { createDb, type Db, type DbHandle } from '../src/client.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '';

export const hasDatabase = TEST_DATABASE_URL.length > 0;

export function createTestDb(): { handle: DbHandle; db: Db; adminSql: Sql } {
  const handle = createDb({
    url: TEST_DATABASE_URL,
    max: 12,
    applicationName: 'cloud-opencode-db-test',
  });
  const adminSql = postgres(TEST_DATABASE_URL, {
    max: 2,
    prepare: false,
    onnotice: false,
    connection: { application_name: 'cloud-opencode-db-test-admin' },
  });
  return { handle, db: handle.db, adminSql };
}

export async function resetControlTables(adminSql: Sql): Promise<void> {
  await adminSql`
    truncate table
      control.message_cache,
      control.outbox_events,
      control.operations,
      control.turn_reconciliations,
      control.turn_events,
      control.turns,
      control.runtimes,
      control.volumes,
      control.managed_sessions,
      control.idempotency_keys,
      control.api_keys,
      control.owners
    restart identity cascade
  `;
}

export async function seedOwner(adminSql: Sql, ownerId: string, name = ownerId): Promise<void> {
  await adminSql`
    insert into control.owners (id, name)
    values (${ownerId}, ${name})
    on conflict (id) do nothing
  `;
}

export async function seedApiKey(
  adminSql: Sql,
  input: { id: string; ownerId: string; keyPrefix: string; keyHash: string },
): Promise<void> {
  await adminSql`
    insert into control.api_keys (id, owner_id, key_prefix, key_hash)
    values (${input.id}, ${input.ownerId}, ${input.keyPrefix}, ${input.keyHash})
  `;
}

export async function expireOperationLease(adminSql: Sql, operationId: string): Promise<void> {
  await adminSql`
    update control.operations
    set lease_expires_at = now() - interval '1 minute'
    where id = ${operationId}
  `;
}
