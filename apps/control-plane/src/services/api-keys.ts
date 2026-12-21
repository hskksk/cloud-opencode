import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { generateApiKeyId } from '@cloud-opencode/contracts';
import {
  apiKeys,
  lookupApiKeyByPrefix,
  owners,
  withAppOwnerScope,
  type Db,
} from '@cloud-opencode/db';

export interface AuthenticatedApiKey {
  readonly ownerId: string;
  readonly apiKeyId: string;
  readonly keyPrefix: string;
}

export interface ApiKeyService {
  authenticate(token: string): Promise<AuthenticatedApiKey | null>;
}

export interface GeneratedApiKey {
  readonly id: string;
  readonly apiKey: string;
  readonly keyPrefix: string;
  readonly keyHash: string;
}

const API_KEY_PATTERN =
  /^co_([A-Za-z0-9]{8,32})_([A-Za-z0-9_-]{32,})$|^co_([A-Za-z0-9]{8,32})\.[A-Za-z0-9_-]{32,}$/;

// The canonical wire format is `co_<prefix>_<secret>`. The dot form is
// accepted only when extracting the prefix for compatibility with older
// manual seeds; verification still uses the full secret after the prefix.
export function parseApiKey(token: string): { prefix: string; secret: string } | null {
  const first = /^co_([A-Za-z0-9]{8,32})_([A-Za-z0-9_-]{32,})$/.exec(token);
  if (first) {
    const [, prefix, secret] = first;
    if (!prefix || !secret) return null;
    return { prefix, secret };
  }
  return null;
}

export function hashApiKeySecret(pepper: string, secret: string): string {
  return createHmac('sha256', pepper).update(secret).digest('hex');
}

export function generateApiKey(pepper: string, options: { at?: Date } = {}): GeneratedApiKey {
  const id = generateApiKeyId(options.at);
  const keyPrefix = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const keyHash = hashApiKeySecret(pepper, secret);
  return {
    id,
    apiKey: `co_${keyPrefix}_${secret}`,
    keyPrefix,
    keyHash,
  };
}

function hashesEqual(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');
  if (expectedBuffer.length !== providedBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, providedBuffer);
}

export interface DbApiKeyServiceOptions {
  /**
   * Previous pepper(s) accepted during pepper rotation. A key verified with a
   * previous pepper is transparently rehashed with the current pepper on the
   * next successful authentication.
   */
  readonly previousPepper?: string | null;
  readonly previousPeppers?: readonly string[];
}

export class DbApiKeyService implements ApiKeyService {
  private readonly db: Db;
  private readonly pepper: string;
  private readonly previousPeppers: readonly string[];

  constructor(db: Db, pepper: string, options: DbApiKeyServiceOptions = {}) {
    this.db = db;
    this.pepper = pepper;
    const candidates: string[] = [];
    if (options.previousPepper !== undefined && options.previousPepper !== null) {
      candidates.push(options.previousPepper);
    }
    if (options.previousPeppers !== undefined) {
      candidates.push(...options.previousPeppers);
    }
    const seen = new Set<string>([pepper]);
    this.previousPeppers = candidates.filter((candidate) => {
      if (candidate.length === 0 || seen.has(candidate)) return false;
      seen.add(candidate);
      return true;
    });
  }

  private matches(rowHash: string, secret: string): { matched: boolean; needsRehash: boolean } {
    const currentHash = hashApiKeySecret(this.pepper, secret);
    if (hashesEqual(rowHash, currentHash)) {
      return { matched: true, needsRehash: false };
    }
    for (const previous of this.previousPeppers) {
      const previousHash = hashApiKeySecret(previous, secret);
      if (hashesEqual(rowHash, previousHash)) {
        return { matched: true, needsRehash: true };
      }
    }
    return { matched: false, needsRehash: false };
  }

  async authenticate(token: string): Promise<AuthenticatedApiKey | null> {
    const parsed = parseApiKey(token);
    if (parsed === null) return null;
    const row = await lookupApiKeyByPrefix(this.db, parsed.prefix);
    if (!row) return null;
    if (row.keyPrefix !== parsed.prefix) return null;
    if (row.revokedAt !== null) return null;
    const now = new Date();
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return null;
    const verification = this.matches(row.keyHash, parsed.secret);
    if (!verification.matched) return null;

    // Verify the owner is active and touch last_used_at in one owner-scoped
    // transaction. The ownerId always comes from the verified key row, never
    // from the HTTP request. During pepper rotation the row hash is upgraded
    // to the current pepper in the same transaction (guarded by the old hash
    // so concurrent authenticators cannot clobber a newer value).
    const active = await withAppOwnerScope(this.db, row.ownerId, async (tx) => {
      const ownerRows = await tx
        .select({ id: owners.id, status: owners.status })
        .from(owners)
        .where(eq(owners.id, row.ownerId))
        .limit(1);
      const owner = ownerRows[0];
      if (!owner || owner.status !== 'active') return false;
      if (verification.needsRehash) {
        const newHash = hashApiKeySecret(this.pepper, parsed.secret);
        await tx
          .update(apiKeys)
          .set({ keyHash: newHash, lastUsedAt: now, updatedAt: now })
          .where(
            and(
              eq(apiKeys.id, row.id),
              eq(apiKeys.ownerId, row.ownerId),
              eq(apiKeys.keyHash, row.keyHash),
            ),
          );
      } else {
        await tx
          .update(apiKeys)
          .set({ lastUsedAt: now, updatedAt: now })
          .where(and(eq(apiKeys.id, row.id), eq(apiKeys.ownerId, row.ownerId)));
      }
      return true;
    });
    if (!active) return null;
    return { ownerId: row.ownerId, apiKeyId: row.id, keyPrefix: row.keyPrefix };
  }
}

export { API_KEY_PATTERN };
