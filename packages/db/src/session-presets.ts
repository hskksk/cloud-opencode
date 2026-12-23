import type {
  Environment,
  RegisteredRepository,
  SaveEnvironment,
  SaveRepository,
} from '@cloud-opencode/contracts';
import { and, eq } from 'drizzle-orm';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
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
