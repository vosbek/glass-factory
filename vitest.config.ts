import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // fixtures/ holds invented projects (tools/anchors/fixtures/rt has a test file of its own): never run them.
  test: { include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts', 'tools/**/*.test.ts', 'infra/test/**/*.test.ts'], exclude: [...configDefaults.exclude, '**/fixtures/**'] },
});
