/**
 * Per-owner rate limiting port. The in-memory implementation is a best-effort
 * single-instance limiter: serverless deployments with multiple function
 * instances each keep their own counters. A distributed limiter (for example a
 * Postgres or Redis backed implementation) can replace this port through
 * `createControlPlane({ rateLimiter })` without changing the HTTP layer.
 */
export type RateLimitScope = 'global' | 'write';

export interface RateLimitRequest {
  readonly ownerId: string;
  readonly method: string;
  readonly path: string;
  /** Epoch milliseconds. Defaults to the limiter's injected clock. */
  readonly now?: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly scope: RateLimitScope | null;
  /** Configured limit for the deciding scope. 0 means disabled. */
  readonly limit: number;
  readonly remaining: number;
  /** Seconds until the current window resets. */
  readonly resetSeconds: number;
  /** Present when the request is denied. */
  readonly retryAfterSeconds?: number;
}

export interface RateLimiter {
  check(request: RateLimitRequest): RateLimitDecision;
}

export interface InMemoryRateLimiterOptions {
  /** All /v1/* requests per owner per minute. 0 disables the global limit. */
  readonly globalPerMinute?: number;
  /** POST/PATCH/DELETE requests per owner per minute. 0 disables the write limit. */
  readonly writePerMinute?: number;
  /** Window length in milliseconds. Defaults to 60 seconds (per minute limits). */
  readonly windowMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
  /** Safety bound on tracked windows; expired entries are pruned first. */
  readonly maxEntries?: number;
}

const WRITE_METHODS = new Set(['POST', 'PATCH', 'DELETE', 'PUT']);

export function isWriteMethod(method: string): boolean {
  return WRITE_METHODS.has(method.trim().toUpperCase());
}

interface WindowCounter {
  readonly windowStart: number;
  count: number;
}

export class InMemoryRateLimiter implements RateLimiter {
  private readonly globalLimit: number;
  private readonly writeLimit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly windows = new Map<string, WindowCounter>();

  constructor(options: InMemoryRateLimiterOptions = {}) {
    this.globalLimit = Math.max(0, Math.floor(options.globalPerMinute ?? 0));
    this.writeLimit = Math.max(0, Math.floor(options.writePerMinute ?? 0));
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  }

  private readCounter(key: string, windowStart: number): number {
    const entry = this.windows.get(key);
    if (!entry || entry.windowStart !== windowStart) return 0;
    return entry.count;
  }

  private writeCounter(key: string, windowStart: number, count: number): void {
    this.windows.set(key, { windowStart, count });
  }

  private prune(windowStart: number): void {
    for (const [key, entry] of this.windows) {
      if (entry.windowStart !== windowStart) this.windows.delete(key);
    }
    // If still oversized (e.g. one window with many owners), drop oldest
    // insertion order entries to keep memory bounded.
    while (this.windows.size > this.maxEntries) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }

  private evaluate(
    key: string,
    limit: number,
    windowStart: number,
    nowMs: number,
  ): { allowed: boolean; nextCount: number; remaining: number; resetSeconds: number } {
    const windowEnd = windowStart + this.windowMs;
    const resetSeconds = Math.max(1, Math.ceil((windowEnd - nowMs) / 1000));
    if (limit <= 0) {
      return { allowed: true, nextCount: 0, remaining: 0, resetSeconds };
    }
    const current = this.readCounter(key, windowStart);
    if (current >= limit) {
      return { allowed: false, nextCount: current, remaining: 0, resetSeconds };
    }
    const nextCount = current + 1;
    return { allowed: true, nextCount, remaining: Math.max(0, limit - nextCount), resetSeconds };
  }

  check(request: RateLimitRequest): RateLimitDecision {
    const nowMs = request.now ?? this.now();
    const windowStart = Math.floor(nowMs / this.windowMs) * this.windowMs;

    if (this.globalLimit <= 0 && this.writeLimit <= 0) {
      return { allowed: true, scope: null, limit: 0, remaining: 0, resetSeconds: 0 };
    }
    if (this.windows.size > this.maxEntries) {
      this.prune(windowStart);
    }

    const globalKey = `global:${request.ownerId}`;
    const globalResult = this.evaluate(globalKey, this.globalLimit, windowStart, nowMs);

    const write = isWriteMethod(request.method) && this.writeLimit > 0;
    const writeKey = `write:${request.ownerId}`;
    const writeResult = write ? this.evaluate(writeKey, this.writeLimit, windowStart, nowMs) : null;

    // Do not consume any quota when the request is rejected.
    if (!globalResult.allowed) {
      return {
        allowed: false,
        scope: 'global',
        limit: this.globalLimit,
        remaining: 0,
        resetSeconds: globalResult.resetSeconds,
        retryAfterSeconds: globalResult.resetSeconds,
      };
    }
    if (writeResult && !writeResult.allowed) {
      return {
        allowed: false,
        scope: 'write',
        limit: this.writeLimit,
        remaining: 0,
        resetSeconds: writeResult.resetSeconds,
        retryAfterSeconds: writeResult.resetSeconds,
      };
    }

    if (this.globalLimit > 0) {
      this.writeCounter(globalKey, windowStart, globalResult.nextCount);
    }
    if (writeResult && write) {
      this.writeCounter(writeKey, windowStart, writeResult.nextCount);
    }

    // Report the tightest remaining budget in headers.
    if (writeResult && this.writeLimit > 0 && writeResult.remaining < globalResult.remaining) {
      return {
        allowed: true,
        scope: 'write',
        limit: this.writeLimit,
        remaining: writeResult.remaining,
        resetSeconds: Math.min(writeResult.resetSeconds, globalResult.resetSeconds),
      };
    }
    return {
      allowed: true,
      scope: this.globalLimit > 0 ? 'global' : 'write',
      limit: this.globalLimit > 0 ? this.globalLimit : this.writeLimit,
      remaining: this.globalLimit > 0 ? globalResult.remaining : (writeResult?.remaining ?? 0),
      resetSeconds:
        this.globalLimit > 0 ? globalResult.resetSeconds : (writeResult?.resetSeconds ?? 0),
    };
  }
}

export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(decision.limit),
    'RateLimit-Remaining': String(decision.remaining),
    'RateLimit-Reset': String(decision.resetSeconds),
  };
  if (decision.retryAfterSeconds !== undefined) {
    headers['retry-after'] = String(Math.max(0, Math.ceil(decision.retryAfterSeconds)));
  }
  return headers;
}
