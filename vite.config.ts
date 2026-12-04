import { configDefaults, defineConfig } from 'vitest/config';

const SOAKS = ['test/soak.test.ts'];
const TESTS = { environment: 'node', testTimeout: 180_000, hookTimeout: 180_000 } as const;

export default defineConfig({
  base: './',
  build: {
    target: 'es2023',
    chunkSizeWarningLimit: 2000,
  },
  server: {
    port: 5184,
  },
  preview: {
    port: 4184,
  },
  test: {
    projects: [
      { test: { ...TESTS, name: '1 checks', include: ['test/**/*.test.ts'], exclude: [...configDefaults.exclude, ...SOAKS], sequence: { groupOrder: 0 } } },
      { test: { ...TESTS, name: '2 soaks', include: SOAKS, sequence: { groupOrder: 1 } } },
    ],
  },
});
