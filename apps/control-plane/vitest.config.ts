import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'node',
    testTimeout: 30_000,
    include: ['test/**/*.test.ts'],
    // Integration tests share one local control schema and truncate tables
    // before each test, so files must not run concurrently against it.
    fileParallelism: false,
  },
});
