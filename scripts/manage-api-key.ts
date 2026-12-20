import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createDb, type DbHandle } from '../packages/db/src/client.js';
import { generateApiKey } from '../apps/control-plane/src/services/api-keys.js';
import { maskSecretsInString } from '../apps/control-plane/src/util/logging.js';

/**
 * Operational CLI for public API keys.
 *
 * Subcommands:
 *   create --owner <ownerId> --name <ownerName> [--expires-at <iso>]
 *   rotate --key-id <keyId> [--expires-at <iso>] [--no-revoke-old]
 *   revoke --key-id <keyId>
 *   list   --owner <ownerId>
 *
 * Requires DIRECT_DATABASE_URL (direct / session connection, never the
 * Supabase Transaction Pooler) and API_KEY_PEPPER. The plaintext API key is
 * printed once to stdout on create/rotate and never stored. key_hash, pepper
 * and the database URL are never printed.
 */

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

const USAGE = `Usage:
  manage-api-key create --owner <ownerId> --name <ownerName> [--expires-at <iso>] [--json]
  manage-api-key rotate --key-id <keyId> [--expires-at <iso>] [--no-revoke-old] [--json]
  manage-api-key revoke --key-id <keyId> [--json]
  manage-api-key list --owner <ownerId> [--json]

Environment:
  DIRECT_DATABASE_URL   Direct / session Postgres connection string (required)
  API_KEY_PEPPER        Current API key pepper used for HMAC (required)

The plaintext apiKey is printed once to stdout on create/rotate. Store it
immediately; it cannot be recovered from the database.`;

interface ParsedArgs {
  readonly positionals: string[];
  readonly values: Record<string, string>;
  readonly flags: Set<string>;
  readonly json: boolean;
}

const VALUE_FLAGS = new Set(['--owner', '--owner-name', '--name', '--expires-at', '--key-id']);
const BOOLEAN_FLAGS = new Set(['--no-revoke-old', '--json', '--help', '-h']);

export function parseManageArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--json') {
      json = true;
      flags.add(arg);
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (!VALUE_FLAGS.has(name)) {
        throw new CliError(`Unknown option: ${name}`);
      }
      let value: string | undefined;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else {
        value = argv[index + 1];
        index += 1;
      }
      if (value === undefined) {
        throw new CliError(`Missing value for ${name}`);
      }
      values[name] = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  return { positionals, values, flags, json };
}

function parseExpiresAt(raw: string | undefined): Date | null {
  if (raw === undefined) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new CliError('--expires-at must be a valid ISO 8601 timestamp');
  }
  return parsed;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return String(value);
}

interface OwnerRow {
  id: string;
  name: string;
  status: string;
}

interface KeyRow {
  id: string;
  owner_id: string;
  key_prefix: string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
  created_at: Date | string | null;
}

interface KeyForRotateRow {
  id: string;
  owner_id: string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
}

export interface ManageApiKeyCliOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Injectable connection factory for tests. */
  readonly connect?: (url: string) => DbHandle;
}

function safeErrorLine(error: unknown): string {
  if (error instanceof CliError) return error.message;
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : null;
    const constraint =
      typeof record.constraint_name === 'string'
        ? record.constraint_name
        : typeof record.constraint === 'string'
          ? record.constraint
          : null;
    if (code !== null) {
      return `operation failed (${code}${constraint === null ? '' : `: ${constraint}`})`;
    }
    if (typeof record.message === 'string' && record.message.length > 0) {
      return `operation failed: ${maskSecretsInString(record.message).slice(0, 200)}`;
    }
  }
  return 'operation failed';
}

function writeJson(stdout: (text: string) => void, payload: unknown): void {
  stdout(`${JSON.stringify(payload)}\n`);
}

function writeLine(stdout: (text: string) => void, line: string): void {
  stdout(`${line}\n`);
}

function printKey(
  stdout: (text: string) => void,
  json: boolean,
  payload: {
    action: 'create' | 'rotate';
    apiKey: string;
    keyId: string;
    keyPrefix: string;
    ownerId: string;
    expiresAt: string | null;
    oldKeyId?: string;
    oldKeyRevoked?: boolean;
  },
): void {
  if (json) {
    writeJson(stdout, payload);
    return;
  }
  writeLine(stdout, `${payload.action} api key`);
  writeLine(stdout, `apiKey: ${payload.apiKey}`);
  writeLine(stdout, `keyId: ${payload.keyId}`);
  writeLine(stdout, `keyPrefix: ${payload.keyPrefix}`);
  writeLine(stdout, `ownerId: ${payload.ownerId}`);
  writeLine(stdout, `expiresAt: ${payload.expiresAt ?? 'never'}`);
  if (payload.oldKeyId !== undefined) {
    writeLine(stdout, `oldKeyId: ${payload.oldKeyId}`);
    writeLine(stdout, `oldKeyRevoked: ${payload.oldKeyRevoked ? 'true' : 'false'}`);
  }
  writeLine(stdout, 'The plaintext apiKey is shown only once. Store it in a secret manager now.');
}

async function executeCreate(
  sql: DbHandle['sql'],
  args: ParsedArgs,
  pepper: string,
  stdout: (text: string) => void,
): Promise<number> {
  const ownerId = args.values['--owner']?.trim();
  if (!ownerId) throw new CliError('--owner is required');
  const ownerNameInput = (args.values['--name'] ?? args.values['--owner-name'])?.trim();
  const expiresAt = parseExpiresAt(args.values['--expires-at']);
  const generated = generateApiKey(pepper);

  await sql.begin(async (tx) => {
    const existing = await tx<OwnerRow[]>`
      select id, name, status from control.owners where id = ${ownerId} limit 1
    `;
    if (existing[0] === undefined) {
      if (!ownerNameInput) {
        throw new CliError('--name is required when the owner does not exist yet');
      }
      await tx`
        insert into control.owners (id, name, status)
        values (${ownerId}, ${ownerNameInput}, 'active')
      `;
    }
    const expiresAtIso = expiresAt === null ? null : expiresAt.toISOString();
    await tx`
      insert into control.api_keys (id, owner_id, key_prefix, key_hash, expires_at)
      values (
        ${generated.id},
        ${ownerId},
        ${generated.keyPrefix},
        ${generated.keyHash},
        ${expiresAtIso}::timestamptz
      )
    `;
  });
  printKey(stdout, args.json, {
    action: 'create',
    apiKey: generated.apiKey,
    keyId: generated.id,
    keyPrefix: generated.keyPrefix,
    ownerId,
    expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
  });
  return 0;
}

async function executeRotate(
  sql: DbHandle['sql'],
  args: ParsedArgs,
  pepper: string,
  stdout: (text: string) => void,
): Promise<number> {
  const keyId = args.values['--key-id']?.trim();
  if (!keyId) throw new CliError('--key-id is required');
  const explicitExpiresAt = parseExpiresAt(args.values['--expires-at']);
  const revokeOld = !args.flags.has('--no-revoke-old');
  const generated = generateApiKey(pepper);

  const result = await sql.begin(async (tx) => {
    const oldRows = await tx<KeyForRotateRow[]>`
      select id, owner_id, expires_at, revoked_at
      from control.api_keys
      where id = ${keyId}
      for update
    `;
    const old = oldRows[0];
    if (!old) throw new CliError(`API key not found: ${keyId}`);
    const newExpiresAt =
      explicitExpiresAt !== null
        ? explicitExpiresAt
        : old.expires_at === null
          ? null
          : old.expires_at instanceof Date
            ? old.expires_at
            : new Date(old.expires_at);
    const newExpiresAtIso = newExpiresAt === null ? null : newExpiresAt.toISOString();
    await tx`
      insert into control.api_keys (id, owner_id, key_prefix, key_hash, expires_at)
      values (
        ${generated.id},
        ${old.owner_id},
        ${generated.keyPrefix},
        ${generated.keyHash},
        ${newExpiresAtIso}::timestamptz
      )
    `;
    if (revokeOld) {
      await tx`
        update control.api_keys
        set revoked_at = coalesce(revoked_at, now()), updated_at = now()
        where id = ${old.id}
      `;
    }
    return {
      ownerId: old.owner_id,
      oldRevoked: revokeOld,
      expiresAt: newExpiresAt === null ? null : newExpiresAt.toISOString(),
    };
  });

  printKey(stdout, args.json, {
    action: 'rotate',
    apiKey: generated.apiKey,
    keyId: generated.id,
    keyPrefix: generated.keyPrefix,
    ownerId: result.ownerId,
    expiresAt: result.expiresAt,
    oldKeyId: keyId,
    oldKeyRevoked: result.oldRevoked,
  });
  return 0;
}

async function executeRevoke(
  sql: DbHandle['sql'],
  args: ParsedArgs,
  stdout: (text: string) => void,
): Promise<number> {
  const keyId = args.values['--key-id']?.trim();
  if (!keyId) throw new CliError('--key-id is required');
  const rows = await sql<KeyRow[]>`
    update control.api_keys
    set revoked_at = coalesce(revoked_at, now()), updated_at = now()
    where id = ${keyId}
    returning id, owner_id, key_prefix, expires_at, revoked_at, last_used_at, created_at
  `;
  const row = rows[0];
  if (!row) throw new CliError(`API key not found: ${keyId}`);
  if (args.json) {
    writeJson(stdout, {
      action: 'revoke',
      keyId: row.id,
      ownerId: row.owner_id,
      keyPrefix: row.key_prefix,
      revokedAt: isoOrNull(row.revoked_at),
    });
    return 0;
  }
  writeLine(stdout, 'revoked api key');
  writeLine(stdout, `keyId: ${row.id}`);
  writeLine(stdout, `ownerId: ${row.owner_id}`);
  writeLine(stdout, `keyPrefix: ${row.key_prefix}`);
  writeLine(stdout, `revokedAt: ${isoOrNull(row.revoked_at)}`);
  return 0;
}

async function executeList(
  sql: DbHandle['sql'],
  args: ParsedArgs,
  stdout: (text: string) => void,
): Promise<number> {
  const ownerId = args.values['--owner']?.trim();
  if (!ownerId) throw new CliError('--owner is required');
  const rows = await sql<KeyRow[]>`
    select id, owner_id, key_prefix, expires_at, revoked_at, last_used_at, created_at
    from control.api_keys
    where owner_id = ${ownerId}
    order by created_at, id
  `;
  const keys = rows.map((row) => ({
    id: row.id,
    ownerId: row.owner_id,
    keyPrefix: row.key_prefix,
    expiresAt: isoOrNull(row.expires_at),
    revokedAt: isoOrNull(row.revoked_at),
    lastUsedAt: isoOrNull(row.last_used_at),
    createdAt: isoOrNull(row.created_at),
  }));
  if (args.json) {
    writeJson(stdout, { action: 'list', ownerId, keys });
    return 0;
  }
  writeLine(stdout, `api keys for owner ${ownerId}: ${keys.length}`);
  for (const key of keys) {
    writeLine(
      stdout,
      [
        `id=${key.id}`,
        `prefix=${key.keyPrefix}`,
        `expiresAt=${key.expiresAt ?? 'never'}`,
        `revokedAt=${key.revokedAt ?? 'active'}`,
        `lastUsedAt=${key.lastUsedAt ?? 'never'}`,
        `createdAt=${key.createdAt ?? 'unknown'}`,
      ].join(' '),
    );
  }
  return 0;
}

export async function runManageApiKeyCli(options: ManageApiKeyCliOptions): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  const env = options.env ?? process.env;
  let handle: DbHandle | null = null;
  try {
    const parsed = parseManageArgs(options.argv);
    const subcommand = parsed.positionals[0];
    if (parsed.flags.has('--help') || parsed.flags.has('-h')) {
      writeLine(stdout, USAGE);
      return 0;
    }
    if (subcommand === undefined) {
      if (options.argv.length > 0) {
        throw new CliError('A subcommand is required (create, rotate, revoke, list)');
      }
      writeLine(stdout, USAGE);
      return 0;
    }
    if (
      subcommand !== 'create' &&
      subcommand !== 'rotate' &&
      subcommand !== 'revoke' &&
      subcommand !== 'list'
    ) {
      throw new CliError(`Unknown subcommand: ${subcommand}`);
    }
    if (parsed.positionals.length > 1) {
      throw new CliError(`Unexpected argument: ${parsed.positionals[1] ?? ''}`);
    }
    // Validate subcommand-specific required flags before touching the DB.
    if (subcommand === 'create' && !parsed.values['--owner']?.trim()) {
      throw new CliError('--owner is required');
    }
    if (
      (subcommand === 'rotate' || subcommand === 'revoke') &&
      !parsed.values['--key-id']?.trim()
    ) {
      throw new CliError('--key-id is required');
    }
    if (subcommand === 'list' && !parsed.values['--owner']?.trim()) {
      throw new CliError('--owner is required');
    }
    if (subcommand === 'revoke' && parsed.flags.has('--no-revoke-old')) {
      throw new CliError('--no-revoke-old is only valid with rotate');
    }

    const url = env.DIRECT_DATABASE_URL?.trim();
    if (!url) {
      throw new CliError('DIRECT_DATABASE_URL is required');
    }
    const pepper = env.API_KEY_PEPPER;
    if (pepper === undefined || pepper.trim().length === 0) {
      throw new CliError('API_KEY_PEPPER is required');
    }
    handle = options.connect
      ? options.connect(url)
      : createDb({ url, max: 2, applicationName: 'cloud-opencode-manage-api-key' });

    switch (subcommand) {
      case 'create':
        return await executeCreate(handle.sql, parsed, pepper, stdout);
      case 'rotate':
        return await executeRotate(handle.sql, parsed, pepper, stdout);
      case 'revoke':
        return await executeRevoke(handle.sql, parsed, stdout);
      case 'list':
        return await executeList(handle.sql, parsed, stdout);
      default:
        throw new CliError(`Unknown subcommand: ${subcommand}`);
    }
  } catch (error) {
    stderr(`${safeErrorLine(error)}\n`);
    return 1;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Closing a failed connection must not print secrets or mask the exit code.
      }
    }
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  runManageApiKeyCli({ argv: process.argv.slice(2) }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('operation failed\n');
      process.exitCode = 1;
    },
  );
}
