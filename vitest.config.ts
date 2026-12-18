import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@morf/core': path.resolve(rootDir, 'packages/core/src/index.ts'),
    },
  },
  test: {
    include: ['packages/core/test/**/*.test.ts', 'apps/desktop/test/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks',
  },
});
