import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'scripts',
          include: ['scripts/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/console',
          root: 'apps/console',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/control-plane',
          root: 'apps/control-plane',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/runtime-agent',
          root: 'apps/runtime-agent',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/contracts',
          root: 'packages/contracts',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/db',
          root: 'packages/db',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/domain',
          root: 'packages/domain',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/opencode-adapter',
          root: 'packages/opencode-adapter',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: '@cloud-opencode/runtime-provider',
          root: 'packages/runtime-provider',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
});
