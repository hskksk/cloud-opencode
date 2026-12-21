import type { Logger } from './errors.js';

export const REDACTED = '[REDACTED]';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function parseLogLevel(value: string | undefined | null): LogLevel | null {
  if (value === undefined || value === null) return null;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error'
  ) {
    return normalized;
  }
  return null;
}

/**
 * Field names whose values are never safe to log. Matches common secret and
 * credential carriers (headers, tokens, peppers, hashes, URLs with passwords
 * are handled at the string pattern level).
 */
const SENSITIVE_KEY_PATTERN =
  /(authorization|proxy-authorization|cookie|set-cookie|token|secret|passw(or)?d|api[-_]?key|key[-_]?hash|keyhash|pepper|credential|private[-_]?key|session[-_]?key|client[-_]?secret)/i;

const MAX_STRING_LENGTH = 2_048;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_ARRAY_LENGTH = 50;
const DEFAULT_MAX_OBJECT_KEYS = 100;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

interface StringMaskPattern {
  readonly pattern: RegExp;
  readonly replace: (...args: string[]) => string;
}

const STRING_MASK_PATTERNS: readonly StringMaskPattern[] = [
  // URL userinfo: scheme://user:password@host or scheme://user@host
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi,
    replace: (_match, scheme: string) => `${scheme}${REDACTED}@`,
  },
  // Authorization bearer/basic tokens
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replace: (_match, kind: string) => `${kind} ${REDACTED}`,
  },
  // cloud-opencode API keys (canonical wire format `co_<prefix>_<secret>`)
  {
    pattern: /\bco_[A-Za-z0-9]{8,32}_[A-Za-z0-9_-]{32,}\b/g,
    replace: () => REDACTED,
  },
  // GitHub classic and fine-grained tokens
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => REDACTED,
  },
  // OpenAI / OpenCode Go style API keys
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => REDACTED,
  },
  // JWTs
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => REDACTED,
  },
  // Environment assignment style secrets: NAME_WITH_SECRET=value
  {
    pattern:
      /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PEPPER|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|\S+)/g,
    replace: (_match, name: string) => `${name}=${REDACTED}`,
  },
];

/**
 * Mask secret-looking substrings in a single string and bound its length.
 */
export function maskSecretString(input: string, maxLength: number = MAX_STRING_LENGTH): string {
  let output = input;
  for (const { pattern, replace } of STRING_MASK_PATTERNS) {
    output = output.replace(pattern, replace as (...args: string[]) => string);
  }
  if (output.length > maxLength) {
    return `${output.slice(0, maxLength)}...[truncated]`;
  }
  return output;
}

export interface MaskOptions {
  readonly maxDepth?: number;
  readonly maxStringLength?: number;
  readonly maxArrayLength?: number;
  readonly maxObjectKeys?: number;
}

function maskValue(
  value: unknown,
  ancestors: WeakSet<object>,
  depth: number,
  options: Required<MaskOptions>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return maskSecretString(value, options.maxStringLength);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'symbol') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (depth >= options.maxDepth) return '[MaxDepth]';

  const object = value as object;
  if (ancestors.has(object)) return '[Circular]';
  ancestors.add(object);
  try {
    if (value instanceof Error) {
      const record = value as unknown as Record<string, unknown>;
      const summary: Record<string, unknown> = {
        name: typeof record.name === 'string' ? record.name : 'Error',
        message:
          typeof record.message === 'string'
            ? maskSecretString(record.message, options.maxStringLength)
            : '',
      };
      for (const key of ['code', 'status', 'statusCode']) {
        const item = record[key];
        if (typeof item === 'string' || typeof item === 'number') summary[key] = item;
      }
      if (record.cause !== undefined) {
        summary.cause = maskValue(record.cause, ancestors, depth + 1, options);
      }
      return summary;
    }
    if (Array.isArray(value)) {
      const items = value
        .slice(0, options.maxArrayLength)
        .map((item) => maskValue(item, ancestors, depth + 1, options));
      if (value.length > options.maxArrayLength) {
        items.push(`[${value.length - options.maxArrayLength} more items]`);
      }
      return items;
    }
    if (value instanceof Map) {
      const entries: Record<string, unknown> = {};
      let count = 0;
      for (const [key, item] of value.entries()) {
        if (count >= options.maxObjectKeys) break;
        const keyName = String(key);
        entries[keyName] = isSensitiveKey(keyName)
          ? REDACTED
          : maskValue(item, ancestors, depth + 1, options);
        count += 1;
      }
      return entries;
    }
    if (value instanceof Set) {
      return maskValue(Array.from(value.values()), ancestors, depth + 1, options);
    }

    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    let count = 0;
    for (const key of Object.keys(record)) {
      if (count >= options.maxObjectKeys) {
        output['...'] = '[Truncated]';
        break;
      }
      count += 1;
      if (isSensitiveKey(key)) {
        output[key] = REDACTED;
        continue;
      }
      output[key] = maskValue(record[key], ancestors, depth + 1, options);
    }
    return output;
  } finally {
    ancestors.delete(object);
  }
}

function resolveMaskOptions(options: MaskOptions = {}): Required<MaskOptions> {
  return {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxStringLength: options.maxStringLength ?? MAX_STRING_LENGTH,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxObjectKeys: options.maxObjectKeys ?? DEFAULT_MAX_OBJECT_KEYS,
  };
}

/**
 * Recursively mask secrets in an arbitrary log value. Objects, arrays, Error
 * instances, circular references and overly long strings are handled safely.
 */
export function maskSecrets(value: unknown, options: MaskOptions = {}): unknown {
  return maskValue(value, new WeakSet<object>(), 0, resolveMaskOptions(options));
}

/**
 * Mask secrets in a free-form message string.
 */
export function maskSecretsInString(input: string): string {
  return maskSecretString(input);
}

export interface JsonLoggerOptions {
  readonly level?: LogLevel;
  /** Sink receives one JSON line per log call (without trailing newline). */
  readonly sink?: (line: string) => void;
  readonly now?: () => Date;
  readonly base?: Record<string, unknown>;
  readonly maxStringLength?: number;
}

export interface JsonLogger extends Logger {
  debug?(message: string, fields?: Record<string, unknown>): void;
}

/**
 * JSON structured logger with secret masking and level filtering. Level order
 * is debug < info < warn < error; logs below the configured level are dropped.
 */
export function createJsonLogger(options: JsonLoggerOptions = {}): JsonLogger {
  const minWeight = LEVEL_WEIGHT[options.level ?? 'info'];
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const maxStringLength = options.maxStringLength ?? MAX_STRING_LENGTH;

  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_WEIGHT[level] < minWeight) return;
    const maskedBase =
      options.base === undefined
        ? {}
        : (maskSecrets(options.base, { maxStringLength }) as Record<string, unknown>);
    const maskedFields =
      fields === undefined
        ? {}
        : (maskSecrets(fields, { maxStringLength }) as Record<string, unknown>);
    const entry: Record<string, unknown> = {
      ...maskedBase,
      ...maskedFields,
      time: now().toISOString(),
      level,
      msg: maskSecretString(message, maxStringLength),
    };
    let line: string;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({
        time: entry.time,
        level,
        msg: entry.msg,
        logSerializationError: true,
      });
    }
    sink(line);
  };

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}
