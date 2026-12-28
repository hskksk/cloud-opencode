import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { runDriveProbe } from '../packages/runtime-provider/scoped-drive-probe.js';

const t09 = 'apps/control-plane/test/t09.integration.test.ts';
const t10 = 'apps/control-plane/test/t10.integration.test.ts';
const worker = 'apps/control-plane/test/worker.integration.test.ts';
const db = 'packages/db/test/integration.test.ts';
const agent = 'apps/runtime-agent/test/';
const provider = 'packages/runtime-provider/test/';
const cases = new Map<string, readonly string[]>([
  ['F01', [t09, t10, agent + 'api-lifecycle.test.ts']],
  [
    'F02',
    ['apps/control-plane/test/history.integration.test.ts', t09, provider + 'fake-runtime.test.ts'],
  ],
  ['F03', [t09, provider + 'fake-runtime.test.ts', provider + 'lifecycle.test.ts']],
  ['F04', ['apps/control-plane/test/unit.test.ts', agent + 'api-lifecycle.test.ts', t10]],
  ['F05', [t10, db, agent + 'scoped-recovery.test.ts', agent + 'sqlite-finalize.test.ts']],
  ['F06', [t09, worker, t10]],
  ['F07', [t09, 'apps/control-plane/test/history.integration.test.ts', t10]],
  ['F08', [t10, worker, 'apps/control-plane/test/reaper-cron.unit.test.ts']],
  ['F09', [t09, t10, worker, 'apps/control-plane/test/reaper-cron.unit.test.ts']],
  ['F10', [t09, db, agent + 'spool-resend.test.ts']],
  ['F11', [t10, worker, 'apps/control-plane/test/api.integration.test.ts']],
  [
    'F12',
    [
      t09,
      t10,
      'apps/console/test/live-turn.test.ts',
      'apps/control-plane/test/t12.integration.test.ts',
    ],
  ],
]);

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      list: { type: 'boolean' },
      'test-environment': { type: 'boolean' },
    },
  });
  if (values.help || positionals.length === 0) {
    console.log(`Usage:
  pnpm scoped:acceptance --list
  TEST_DATABASE_URL=... pnpm scoped:acceptance F01 F05
  TEST_DATABASE_URL=... pnpm scoped:acceptance faults
  pnpm scoped:acceptance G1 --test-environment

faults runs the existing automated checks mapped to F01–F12.
G1 runs the real Drive probe on a dedicated test project.
See docs/runbook.md for setup and the remaining acceptance checks.`);
  }
  if (values.list) {
    for (const [id, files] of cases) console.log(`${id}: ${files.join(', ')}`);
    console.log('G1: real Drive mount, SQLite recovery, persistent Sandbox stop/resume');
  }
  if (values.help || positionals.length === 0) return;

  if (positionals.includes('G1')) {
    if (positionals.length !== 1 || !values['test-environment']) {
      throw new Error('Run G1 separately with --test-environment on a dedicated Vercel project');
    }
    await runDriveProbe();
    return;
  }

  const ids =
    positionals.length === 1 && positionals[0] === 'faults' ? [...cases.keys()] : positionals;
  const files = new Set<string>();
  for (const id of ids) {
    const matched = cases.get(id);
    if (!matched) throw new Error(`Unknown acceptance case: ${id}`);
    for (const file of matched) files.add(file);
  }
  if (!process.env.TEST_DATABASE_URL?.trim()) {
    throw new Error('Set TEST_DATABASE_URL to a disposable, migrated test database');
  }
  console.log(`Running automated coverage for ${ids.join(', ')}`);
  const result = spawnSync('pnpm', ['exec', 'vitest', 'run', ...files], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (process.exitCode === 0) {
    console.log('Automated checks passed. See the runbook for the remaining acceptance checks.');
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Acceptance command failed');
  process.exitCode = 1;
});
