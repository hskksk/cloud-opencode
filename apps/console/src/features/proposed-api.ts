import type { MessageList, Session } from '@cloud-opencode/contracts/public-api';

// Console prototypes for issues #14–#17. These are provisional, not public API schemas.
export type Catalog = {
  models: { id: string; label: string; providerId: string }[];
  agents: { id: string; label: string; description?: string }[];
  defaults: { model: string | null; agent: string | null };
};

export type StoredHistory = MessageList & {
  availability: 'complete' | 'partial' | 'unavailable';
};

export type TurnDiff = {
  status: 'ready' | 'pending' | 'unavailable';
  truncated: boolean;
  files: {
    path: string;
    previousPath?: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    kind: 'text' | 'binary' | 'truncated';
    additions: number;
    deletions: number;
    patch: string | null;
  }[];
};

export function normalizeSessionQuery(value: string) {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function matchesSessionQuery(session: Session, query: string) {
  if (!query) return true;
  const fields = normalizeSessionQuery(
    [session.title?.trim() || session.id.slice(0, 12), session.source?.url, session.source?.ref]
      .filter(Boolean)
      .join(' '),
  );
  return query.split(' ').every((term) => fields.includes(term));
}
