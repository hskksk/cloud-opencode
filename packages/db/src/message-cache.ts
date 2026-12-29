import type { Message } from '@cloud-opencode/contracts';
import { and, asc, desc, eq, gt, lt, or, sql } from 'drizzle-orm';
import { withAppOwnerScope, withScope, type Db, type DbTransaction } from './client.js';
import { lockSessionForUpdate } from './locks.js';
import { managedSessions, messageCache } from './schema.js';

export async function replaceMessageCache(
  tx: DbTransaction,
  input: {
    ownerId: string;
    sessionId: string;
    runtimeId: string;
    generation: number;
    startedAt: Date;
    messages: Message[];
  },
): Promise<boolean> {
  const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
  if (
    session.deletingAt ||
    session.currentRuntimeId !== input.runtimeId ||
    session.cleanupStep !== 'shutdown'
  )
    return false;
  if (new Set(input.messages.map((message) => message.id)).size !== input.messages.length)
    return false;
  const expiresAt = new Date(input.startedAt.getTime() + 24 * 60 * 60 * 1000);
  await tx
    .delete(messageCache)
    .where(
      and(eq(messageCache.sessionId, session.id), eq(messageCache.generation, input.generation)),
    );
  for (let offset = 0; offset < input.messages.length; offset += 500) {
    await tx.insert(messageCache).values(
      input.messages.slice(offset, offset + 500).map((message) => ({
        sessionId: session.id,
        ownerId: session.ownerId,
        generation: input.generation,
        messageId: message.id,
        createdMs: message.time.created,
        body: message,
        expiresAt,
      })),
    );
  }
  await tx
    .update(managedSessions)
    .set({
      historyGeneration: input.generation,
      historyExpiresAt: expiresAt,
    })
    .where(eq(managedSessions.id, session.id));
  return true;
}

export async function readMessageCachePage(
  db: Db,
  input: {
    ownerId: string;
    sessionId: string;
    limit: number;
    order: 'asc' | 'desc';
    cursor: { createdAt: number; id: string } | null;
  },
) {
  return withAppOwnerScope(db, input.ownerId, async (tx) => {
    const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
    if (session.deletingAt || session.historyGeneration === null || !session.historyExpiresAt)
      return null;
    const [fresh] = await tx
      .select({ id: managedSessions.id })
      .from(managedSessions)
      .where(and(eq(managedSessions.id, session.id), sql`history_expires_at > clock_timestamp()`));
    if (!fresh) return null;
    const compare = input.order === 'asc' ? gt : lt;
    const order = input.order === 'asc' ? asc : desc;
    const cursor = input.cursor;
    const rows = await tx
      .select({ body: messageCache.body })
      .from(messageCache)
      .where(
        and(
          eq(messageCache.sessionId, session.id),
          eq(messageCache.ownerId, session.ownerId),
          eq(messageCache.generation, session.historyGeneration),
          sql`expires_at > clock_timestamp()`,
          cursor
            ? or(
                compare(messageCache.createdMs, cursor.createdAt),
                and(
                  eq(messageCache.createdMs, cursor.createdAt),
                  compare(messageCache.messageId, cursor.id),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(order(messageCache.createdMs), order(messageCache.messageId))
      .limit(input.limit + 1);
    const items = rows.slice(0, input.limit).map((row) => row.body);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        last && rows.length > input.limit ? { createdAt: last.time.created, id: last.id } : null,
    };
  });
}

export async function purgeExpiredMessageCache(db: Db, limit: number): Promise<void> {
  await withScope(db, { role: 'cache_gc' }, async (tx) => {
    await tx.execute(sql`
      with expired as (
        select session_id, generation, message_id from control.message_cache
        where expires_at <= statement_timestamp()
        order by expires_at, session_id, generation, message_id
        limit ${limit}::int
      )
      delete from control.message_cache as cache
      using expired
      where (cache.session_id, cache.generation, cache.message_id) =
            (expired.session_id, expired.generation, expired.message_id)
    `);
  });
}
