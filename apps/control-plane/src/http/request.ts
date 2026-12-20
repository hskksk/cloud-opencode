import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { ApiProblemError } from '../errors.js';

export const REQUEST_BODY_LIMIT_BYTES = 128 * 1024;

export interface CanonicalRequestInput {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      output[key] = canonicalize(item);
    }
    return output;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value ?? {}));
}

export function computeRequestHash(input: CanonicalRequestInput): string {
  const path = input.path.split('?')[0] ?? input.path;
  const method = input.method.trim().toUpperCase();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const canonical = `${method}\n${normalizedPath}\n${canonicalJson(input.body ?? {})}`;
  return createHash('sha256').update(canonical).digest('hex');
}

export async function readJsonObject(
  c: Context,
  options: { required?: boolean } = {},
): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > REQUEST_BODY_LIMIT_BYTES) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request body is too large' });
  }
  if (raw.trim().length === 0) {
    if (options.required) {
      throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request body is required' });
    }
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request body must be valid JSON' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request body must be a JSON object' });
  }
  return parsed as Record<string, unknown>;
}

export function parseIdempotencyKey(c: Context): string | undefined {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return undefined;
  if (raw.length < 8 || raw.length > 128) {
    throw new ApiProblemError('INVALID_REQUEST', {
      detail: 'Idempotency-Key must be between 8 and 128 characters',
    });
  }
  return raw;
}

export function parseLimitQuery(c: Context, fallback = 50, max = 200): number {
  const raw = c.req.query('limit');
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'limit must be an integer' });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ApiProblemError('INVALID_REQUEST', {
      detail: `limit must be between 1 and ${max}`,
    });
  }
  return value;
}

export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Readonly<Record<string, string>> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}
