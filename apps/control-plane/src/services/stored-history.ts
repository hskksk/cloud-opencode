import { sql } from 'drizzle-orm';
import { MessageSchema, type StoredHistory } from '@cloud-opencode/contracts';
import { turnArchives, turns, withAppOwnerScope, type Db } from '@cloud-opencode/db';

export async function readStoredHistory(
  db: Db,
  input: {
    ownerId: string;
    sessionId: string;
    order: 'asc' | 'desc';
    limit: number;
    cursor: { createdAt: number; id: string } | null;
  },
): Promise<Pick<StoredHistory, 'items' | 'availability'>> {
  const direction = input.order === 'asc' ? sql`asc` : sql`desc`;
  const comparison = input.order === 'asc' ? sql`>` : sql`<`;
  const rows = await withAppOwnerScope(db, input.ownerId, async (tx) =>
    tx.execute<{
      items: unknown[];
      incomplete: boolean;
      has_messages: boolean;
    }>(sql`
    with terminal as (
      select ${turns.id} as turn_id, ${turns.createdAt} as turn_created,
        ${turnArchives.data}->'history' as history
      from ${turns}
      left join ${turnArchives} on ${turnArchives.turnId} = ${turns.id}
        and ${turnArchives.sessionId} = ${turns.sessionId}
        and ${turnArchives.ownerId} = ${turns.ownerId}
      where ${turns.ownerId} = ${input.ownerId}
        and ${turns.sessionId} = ${input.sessionId}
        and ${turns.endedAt} is not null
        and (${turns.startedAt} is not null or ${turnArchives.data}->'history' is not null)
    ), messages as (
      select distinct on (id) message, message->>'id' collate "C" as id,
        (message->'time'->>'created')::double precision as created
      from terminal cross join lateral jsonb_array_elements(history->'items') as message
      order by id, turn_created desc, turn_id desc
    ), page as (
      select * from messages
      ${
        input.cursor
          ? sql`where (created, id) ${comparison} (${input.cursor.createdAt}, ${input.cursor.id})`
          : sql``
      }
      order by created ${direction}, id ${direction}
      limit ${input.limit + 1}
    )
    select coalesce((select jsonb_agg(message order by created ${direction}, id ${direction})
      from page), '[]'::jsonb) as items,
      exists (select 1 from terminal where history->>'complete' is distinct from 'true') as incomplete,
      exists (select 1 from messages) as has_messages
  `),
  );
  const row = rows[0]!;
  return {
    items: MessageSchema.array().parse(row.items),
    availability: row.incomplete ? (row.has_messages ? 'partial' : 'unavailable') : 'complete',
  };
}
