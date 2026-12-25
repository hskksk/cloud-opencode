import { build as bundle } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildRuntimeImage,
  type RuntimeImageCommand,
} from '../packages/runtime-provider/src/runtime-image.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_AGENT_ENTRY = join(REPO_ROOT, 'apps/runtime-agent/src/main.ts');

async function bundleRuntimeAgent(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-opencode-runtime-agent-'));
  await bundle({
    entryPoints: [RUNTIME_AGENT_ENTRY],
    outfile: join(dir, 'main.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
    logLevel: 'silent',
  });
  await writeFile(
    join(dir, 'runtime-agent'),
    '#!/bin/sh\nexec node /opt/cloud-opencode/runtime-agent/main.mjs "$@"\n',
  );
  return dir;
}

function defaultCommands(opencodeVersion: string): RuntimeImageCommand[] {
  return [{ cmd: 'npm', args: ['install', '-g', `@opencode/cli@${opencodeVersion}`] }];
}

interface CliOptions {
  opencodeVersion: string | null;
  baseImage: string | undefined;
  region: string | undefined;
  commands: RuntimeImageCommand[];
  agentDir: string | undefined;
  expirationDays: number | undefined;
  verifyOpencodeVersion: boolean;
}

function takeFlag(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  if (index === -1) return null;
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`Missing value for ${name}`);
  }
  args.splice(index, 2);
  return value;
}

function parseCommands(raw: string | undefined): RuntimeImageCommand[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('RUNTIME_BOOTSTRAP_COMMANDS must be valid JSON', { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error('RUNTIME_BOOTSTRAP_COMMANDS must be an array');
  }
  return parsed.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`RUNTIME_BOOTSTRAP_COMMANDS[${index}] must be an object`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.cmd !== 'string' || record.cmd.trim().length === 0) {
      throw new Error(`RUNTIME_BOOTSTRAP_COMMANDS[${index}].cmd is required`);
    }
    if (
      record.args !== undefined &&
      (!Array.isArray(record.args) || record.args.some((arg) => typeof arg !== 'string'))
    ) {
      throw new Error(`RUNTIME_BOOTSTRAP_COMMANDS[${index}].args must be a string array`);
    }
    if (
      record.env !== undefined &&
      (typeof record.env !== 'object' ||
        record.env === null ||
        Array.isArray(record.env) ||
        Object.values(record.env).some((value) => typeof value !== 'string'))
    ) {
      throw new Error(`RUNTIME_BOOTSTRAP_COMMANDS[${index}].env must be a string map`);
    }
    if (record.cwd !== undefined && typeof record.cwd !== 'string') {
      throw new Error(`RUNTIME_BOOTSTRAP_COMMANDS[${index}].cwd must be a string`);
    }
    return {
      cmd: record.cmd,
      ...(record.args === undefined ? {} : { args: record.args as string[] }),
      ...(record.env === undefined ? {} : { env: record.env as Record<string, string> }),
      ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
    };
  });
}

function parseOptions(argv: string[]): CliOptions {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const opencodeVersion =
    takeFlag(args, '--opencode-version') ?? process.env.OPENCODE_VERSION ?? null;
  const baseImage = takeFlag(args, '--base-image') ?? process.env.RUNTIME_IMAGE_BASE;
  const region = takeFlag(args, '--region') ?? process.env.SANDBOX_REGION;
  const agentDir = takeFlag(args, '--agent-dir') ?? process.env.RUNTIME_AGENT_DIR;
  const expirationRaw =
    takeFlag(args, '--expiration-days') ?? process.env.RUNTIME_IMAGE_EXPIRATION_DAYS;
  const expirationDays =
    expirationRaw === undefined ? undefined : Number.parseInt(expirationRaw, 10);
  const verifyFlag = takeFlag(args, '--skip-opencode-verify');
  const verifyOpencodeVersion =
    verifyFlag === null && process.env.RUNTIME_IMAGE_VERIFY_OPENCODE !== 'false';
  if (args.length > 0) {
    throw new Error(`Unknown arguments: ${args.join(' ')}`);
  }
  return {
    opencodeVersion,
    baseImage,
    region,
    commands: parseCommands(process.env.RUNTIME_BOOTSTRAP_COMMANDS),
    agentDir,
    expirationDays,
    verifyOpencodeVersion,
  };
}

function printUsage(): void {
  process.stderr.write(
    [
      'Usage: bootstrap-runtime.ts --opencode-version <version> [options]',
      '',
      'Builds the fixed Vercel Sandbox runtime image Snapshot (OpenCode + runtime-agent).',
      '',
      'Options:',
      '  --opencode-version <version>   Fixed OpenCode CLI version (or OPENCODE_VERSION)',
      '  --base-image <image>           Base VCR image (or RUNTIME_IMAGE_BASE)',
      '  --region <region>              Sandbox region (or SANDBOX_REGION, default hnd1)',
      '  --agent-dir <path>             Local runtime-agent directory to upload (or RUNTIME_AGENT_DIR);',
      '                                 default bundles apps/runtime-agent and installs a launcher',
      '  --expiration-days <days>       Snapshot TTL days (default 30)',
      '  --skip-opencode-verify         Skip `opencode --version` verification',
      '',
      'Commands are read from RUNTIME_BOOTSTRAP_COMMANDS as JSON (default installs @opencode/cli):',
      '  [{"cmd":"npm","args":["install","-g","@opencode/cli@<version>"]}]',
      '',
      'Never pass secret values in commands or env.',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    printUsage();
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.opencodeVersion === null || options.opencodeVersion.trim().length === 0) {
    printUsage();
    process.stderr.write('opencodeVersion is required (--opencode-version or OPENCODE_VERSION)\n');
    process.exitCode = 1;
    return;
  }
  let bundledAgentDir: string | null = null;
  try {
    const agentDir = options.agentDir ?? (bundledAgentDir = await bundleRuntimeAgent());
    const commands =
      options.commands.length > 0 ? options.commands : defaultCommands(options.opencodeVersion);
    const result = await buildRuntimeImage({
      opencodeVersion: options.opencodeVersion,
      ...(options.baseImage === undefined ? {} : { baseImage: options.baseImage }),
      ...(options.region === undefined ? {} : { region: options.region }),
      commands,
      agentDir,
      verifyOpencodeVersion: options.verifyOpencodeVersion,
      ...(options.expirationDays === undefined || Number.isNaN(options.expirationDays)
        ? {}
        : { expirationDays: options.expirationDays }),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(
      `bootstrap-runtime failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  } finally {
    if (bundledAgentDir !== null) await rm(bundledAgentDir, { recursive: true, force: true });
  }
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(resolve(entry)).href === import.meta.url) {
  await main();
}
