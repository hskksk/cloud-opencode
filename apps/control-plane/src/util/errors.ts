import { maskSecretsInString } from './logging.js';

export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record.code === 'string' && record.code.length > 0) return record.code;
    if (typeof record.name === 'string' && record.name.length > 0) return record.name;
  }
  return 'INTERNAL_ERROR';
}

export function safeErrorSummary(error: unknown): string {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : '';
  const masked = maskSecretsInString(message);
  const trimmed = masked.length > 160 ? `${masked.slice(0, 157)}...` : masked;
  return trimmed.length > 0 ? `${code}: ${trimmed}` : code;
}

export interface Logger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: Logger = {};
