import { generateUlid } from '@cloud-opencode/contracts';
import { pgErrorCode, pgConstraintName } from './errors.js';

export function camelizeKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

export function camelizeRow<T>(row: Record<string, unknown>): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const camelKey = camelizeKey(key);
    if (
      (camelKey.endsWith('At') || camelKey.endsWith('Until') || camelKey.endsWith('Deadline')) &&
      (typeof value === 'string' || typeof value === 'number')
    ) {
      const date = new Date(value);
      result[camelKey] = Number.isNaN(date.getTime()) ? value : date;
      continue;
    }
    result[camelKey] = value;
  }
  return result as T;
}

export function camelizeRows<T>(rows: readonly Record<string, unknown>[]): T[] {
  return rows.map((row) => camelizeRow<T>(row));
}

export function generateOutboxId(at: Date = new Date()): string {
  return `out_${generateUlid(at)}`;
}

/**
 * Normalize an Idempotency path to method + path without query string. The
 * caller is responsible for passing the route-normalized path with concrete
 * path parameters resolved.
 */
export function normalizeIdempotencyPath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] ?? rawPath;
  if (withoutQuery.length === 0) return '/';
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

export function normalizeIdempotencyMethod(method: string): string {
  return method.trim().toUpperCase();
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (pgErrorCode(error) !== '23505') return false;
  if (!constraint) return true;
  return pgConstraintName(error) === constraint;
}

export function isForeignKeyViolation(error: unknown): boolean {
  return pgErrorCode(error) === '23503';
}

export function isCheckViolation(error: unknown): boolean {
  return pgErrorCode(error) === '23514';
}

export function addMilliseconds(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

export function resolveNow(now?: Date): Date {
  return now ?? new Date();
}
