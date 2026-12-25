import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { ProviderError, wrapProviderError } from './errors.js';

export interface RuntimeImageCommand {
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface BuildRuntimeImageOptions {
  opencodeVersion: string;
  baseImage?: string;
  region?: string;
  commands?: RuntimeImageCommand[];
  /** Optional local runtime-agent directory uploaded into /opt/cloud-opencode/runtime-agent. */
  agentDir?: string;
  verifyOpencodeVersion?: boolean;
  expirationDays?: number;
  sandboxName?: string;
}

export interface RuntimeImageResult {
  snapshotId: string;
  sandboxName: string;
  opencodeVersion: string;
  createdAt: string;
  expiresAt: string | null;
}

async function collectAgentFiles(
  agentDir: string,
): Promise<Array<{ path: string; content: Buffer }>> {
  const files: Array<{ path: string; content: Buffer }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const rel = relative(agentDir, fullPath).split(sep).join('/');
        files.push({
          path: `/opt/cloud-opencode/runtime-agent/${rel}`,
          content: await readFile(fullPath),
        });
      }
    }
  };
  await walk(agentDir);
  return files;
}

function validateCommand(command: RuntimeImageCommand): void {
  if (command.cmd.trim().length === 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'Command cmd is required');
  }
}

/**
 * Build the fixed Runtime image Snapshot with OpenCode and runtime-agent installed.
 * Never put Vercel/Supabase/GitHub/LLM credentials into the image or command env.
 */
export async function buildRuntimeImage(
  options: BuildRuntimeImageOptions,
): Promise<RuntimeImageResult> {
  if (options.opencodeVersion.trim().length === 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'opencodeVersion is required');
  }
  const expirationDays = options.expirationDays ?? 30;
  if (!Number.isFinite(expirationDays) || expirationDays <= 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'expirationDays must be positive');
  }
  const commands = options.commands ?? [];
  for (const command of commands) validateCommand(command);

  const baseImage = options.baseImage ?? 'vercel/sandbox/universal:latest';
  const region = options.region ?? 'hnd1';
  const sandboxName =
    options.sandboxName ??
    `runtime-image-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

  let sandbox: Sandbox;
  try {
    sandbox = await Sandbox.create({
      name: sandboxName,
      image: baseImage,
      region,
      persistent: false,
    });
  } catch (error) {
    throw wrapProviderError(error, 'Failed to create Runtime image build Sandbox');
  }

  try {
    if (options.agentDir !== undefined) {
      const files = await collectAgentFiles(options.agentDir);
      if (files.length > 0) {
        try {
          await sandbox.writeFiles(files);
        } catch (error) {
          throw wrapProviderError(error, 'Failed to upload runtime-agent files');
        }
      }
    }

    for (const command of commands) {
      const result = await sandbox.runCommand({
        cmd: command.cmd,
        ...(command.args === undefined ? {} : { args: command.args }),
        ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        ...(command.env === undefined ? {} : { env: command.env }),
      });
      if (result.exitCode !== 0) {
        throw new ProviderError(
          'PROVIDER_API_ERROR',
          `Runtime image bootstrap command failed (${command.cmd}, exit ${String(result.exitCode)})`,
        );
      }
    }

    if (options.verifyOpencodeVersion !== false) {
      const result = await sandbox.runCommand({
        cmd: 'opencode',
        args: ['--version'],
      });
      const stdout = (await result.stdout()).trim();
      if (result.exitCode !== 0 || !stdout.includes(options.opencodeVersion)) {
        throw new ProviderError(
          'PROVIDER_API_ERROR',
          `OpenCode CLI version verification failed; expected ${options.opencodeVersion}`,
        );
      }
    }

    let snapshot;
    try {
      snapshot = await sandbox.snapshot({
        expiration: Math.round(expirationDays * 24 * 60 * 60 * 1000),
      });
    } catch (error) {
      throw wrapProviderError(error, 'Failed to snapshot the Runtime image');
    }
    const result: RuntimeImageResult = {
      snapshotId: snapshot.snapshotId,
      sandboxName,
      opencodeVersion: options.opencodeVersion,
      createdAt: snapshot.createdAt.toISOString(),
      expiresAt: snapshot.expiresAt?.toISOString() ?? null,
    };
    try {
      // Keep the snapshot, but do not leave the build Sandbox running.
      await sandbox.delete({ deleteOrphanSnapshots: false });
    } catch {
      // Best-effort cleanup; the snapshot is already available.
    }
    return result;
  } catch (error) {
    try {
      await sandbox.delete({ deleteOrphanSnapshots: true });
    } catch {
      // Best-effort cleanup preserves the original build error.
    }
    if (error instanceof ProviderError) throw error;
    throw wrapProviderError(error, 'Runtime image build failed');
  }
}
