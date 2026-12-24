import {
  MAX_SESSION_PRESETS_PER_KIND,
  type Environment,
  type RegisteredRepository,
  type SaveEnvironment,
  type SaveRepository,
} from '@cloud-opencode/contracts';
import { and, eq, sql } from 'drizzle-orm';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { environments, registeredRepositories } from './schema.js';

function environmentDto(row: typeof environments.$inferSelect): Environment {
  return { id: row.id, name: row.name, ...row.settings };
}

function repositoryDto(row: typeof registeredRepositories.$inferSelect): RegisteredRepository {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    ...(row.ref === null ? {} : { ref: row.ref }),
  };
}

export async function findEnvironment(tx: DbTransaction, ownerId: string, id: string) {
  const [row] = await tx
    .select()
    .from(environments)
    .where(and(eq(environments.ownerId, ownerId), eq(environments.id, id)));
  return row && environmentDto(row);
}

export async function findRegisteredRepository(tx: DbTransaction, ownerId: string, id: string) {
  const [row] = await tx
    .select()
    .from(registeredRepositories)
    .where(and(eq(registeredRepositories.ownerId, ownerId), eq(registeredRepositories.id, id)));
  return row && repositoryDto(row);
}

async function assertPresetCapacity(
  tx: DbTransaction,
  table: typeof environments | typeof registeredRepositories,
  ownerId: string,
  id: string,
) {
  const scope = table === environments ? 'environments' : 'repositories';
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`session-presets:${scope}:${ownerId}`}, 0))`,
  );
  const owner = eq(table.ownerId, ownerId);
  const [existing] = await tx
    .select({ id: table.id })
    .from(table)
    .where(and(owner, eq(table.id, id)));
  if (!existing && (await tx.$count(table, owner)) >= MAX_SESSION_PRESETS_PER_KIND) {
    throw new DbError('PRESET_LIMIT_REACHED');
  }
}

export class SessionPresetRepository {
  constructor(private readonly db: Db) {}

  listEnvironments(ownerId: string) {
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(environments)
        .where(eq(environments.ownerId, ownerId))
        .orderBy(environments.name, environments.id);
      return rows.map(environmentDto);
    });
  }

  listRepositories(ownerId: string) {
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(registeredRepositories)
        .where(eq(registeredRepositories.ownerId, ownerId))
        .orderBy(registeredRepositories.name, registeredRepositories.id);
      return rows.map(repositoryDto);
    });
  }

  saveEnvironment(ownerId: string, id: string, input: SaveEnvironment) {
    const { name, ...settings } = input;
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      await assertPresetCapacity(tx, environments, ownerId, id);
      await tx
        .insert(environments)
        .values({ id, ownerId, name, settings })
        .onConflictDoUpdate({
          target: [environments.ownerId, environments.id],
          set: { name, settings },
        });
      return { ...input, id };
    });
  }

  saveRepository(ownerId: string, id: string, input: SaveRepository) {
    const { name, url } = input;
    const ref = input.ref ?? null;
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      await assertPresetCapacity(tx, registeredRepositories, ownerId, id);
      await tx
        .insert(registeredRepositories)
        .values({ id, ownerId, name, url, ref })
        .onConflictDoUpdate({
          target: [registeredRepositories.ownerId, registeredRepositories.id],
          set: { name, url, ref },
        });
      return { ...input, id };
    });
  }

  async deleteEnvironment(ownerId: string, id: string) {
    await withAppOwnerScope(this.db, ownerId, (tx) =>
      tx
        .delete(environments)
        .where(and(eq(environments.ownerId, ownerId), eq(environments.id, id))),
    );
  }

  async deleteRepository(ownerId: string, id: string) {
    await withAppOwnerScope(this.db, ownerId, (tx) =>
      tx
        .delete(registeredRepositories)
        .where(and(eq(registeredRepositories.ownerId, ownerId), eq(registeredRepositories.id, id))),
    );
  }
}
