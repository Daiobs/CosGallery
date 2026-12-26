import os from 'node:os';
import path from 'node:path';

import { isolatedTestEnvironment } from '../../scripts/test-environment.mjs';

// Run before application imports in the coordinator and each worker.
// The process ID keeps their default roots separate.
const workerDataRoot = path.join(os.tmpdir(), `foldergram-vitest-${process.pid}`);
Object.assign(process.env, isolatedTestEnvironment(workerDataRoot));
