import { normalizeSessionQuery, type Session } from '@cloud-opencode/contracts/public-api';

export { normalizeSessionQuery };
export type {
  SelectionCatalog as Catalog,
  StoredHistory,
  TurnDiff,
} from '@cloud-opencode/contracts/public-api';

export function matchesSessionQuery(session: Session, query: string) {
  if (!query) return true;
  const fields = normalizeSessionQuery(
    [session.title?.trim() || session.id.slice(0, 12), session.source?.url, session.source?.ref]
      .filter(Boolean)
      .join(' '),
  );
  return query.split(' ').every((term) => fields.includes(term));
}
