import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { isolatedTestEnvironment } from '../scripts/test-environment.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isolatedDefaultDataRoot = path.join(os.tmpdir(), `foldergram-vitest-${process.pid}`);
const availableCpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const defaultMaxWorkers =
  process.platform === 'win32'
    ? Math.min(Math.max(2, availableCpus), 3)
    : Math.min(Math.max(2, availableCpus), 4);
const isCi = process.env.CI === 'true' || process.env.CI === '1';

export default defineConfig({
  envDir: false,
  root: __dirname,
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup-worker-env.ts', './test/setup.ts'],
    // Explicit storage/config overrides also replace paths inherited from an IDE
    // or shell; setup-worker-env.ts narrows each fork to its own PID-scoped root
    // before any src/ module is imported.
    env: isolatedTestEnvironment(isolatedDefaultDataRoot),
    pool: 'forks',
    fileParallelism: true,
    maxWorkers: defaultMaxWorkers,
    minWorkers: 1,
    ...(isCi ? { testTimeout: 20_000, hookTimeout: 20_000 } : {})
  }
});
