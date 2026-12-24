import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Vercel does not bundle pnpm workspace packages into Node Functions. Bundle
// each API entry so the deployed Functions contain all workspace code.
// Vercel runs the build command once per Function, so skip entries that are
// already thin wrappers during the same build.
const entries = [
  { entry: 'api/handler.ts', bundle: 'vercel-bundles/handler.mjs', hasDefault: true },
  { entry: 'api/cron/reaper.ts', bundle: 'vercel-bundles/reaper.mjs', hasDefault: false },
  {
    entry: 'api/outbox/dispatch.ts',
    bundle: 'vercel-bundles/outbox-dispatch.mjs',
    hasDefault: false,
  },
  {
    entry: 'api/queues/operations.ts',
    bundle: 'vercel-bundles/queue-operations.mjs',
    hasDefault: false,
  },
];
const marker = '// @ts-nocheck\n// @vercel-bundle\n';

await mkdir('vercel-bundles', { recursive: true });

for (const { entry, bundle, hasDefault } of entries) {
  const current = await readFile(entry, 'utf8');
  if (current.startsWith(marker)) continue;
  await build({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    // Keep CJS dependencies that dynamically require Node builtins working
    // inside the ESM bundle.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
    logLevel: 'info',
  });
  const relativeBundle = path.relative(path.dirname(entry), bundle).split(path.sep).join('/');
  const specifier = relativeBundle.startsWith('.') ? relativeBundle : `./${relativeBundle}`;
  const lines = [`${marker}export * from '${specifier}';`];
  if (hasDefault) lines.push(`export { default } from '${specifier}';`);
  await writeFile(entry, `${lines.join('\n')}\n`);
}
