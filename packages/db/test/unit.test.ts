import { describe, expect, it } from 'vitest';
import { schema, schemaTables } from '../src/index.js';
import { camelizeRow, normalizeIdempotencyMethod, normalizeIdempotencyPath } from '../src/utils.js';

describe('db package pure helpers', () => {
  it('declares all 13 control tables', () => {
    expect(Object.keys(schema).sort()).toEqual(
      [
        'apiKeys',
        'idempotencyKeys',
        'managedSessions',
        'messageCache',
        'reaperScan',
        'operations',
        'outboxEvents',
        'owners',
        'runtimes',
        'turnEvents',
        'turnReconciliations',
        'turns',
        'volumes',
      ].sort(),
    );
    expect(schemaTables).toHaveLength(13);
  });

  it('camelizes database rows without touching JSON values', () => {
    const row = camelizeRow<{ ownerId: string; payload: { nested_key: number } }>({
      owner_id: 'own_a',
      payload: { nested_key: 1 },
    });
    expect(row).toEqual({ ownerId: 'own_a', payload: { nested_key: 1 } });
  });

  it('normalizes idempotency path and method', () => {
    expect(normalizeIdempotencyPath('/v1/sessions?foo=1')).toBe('/v1/sessions');
    expect(normalizeIdempotencyPath('v1/sessions')).toBe('/v1/sessions');
    expect(normalizeIdempotencyMethod(' post ')).toBe('POST');
  });
});
