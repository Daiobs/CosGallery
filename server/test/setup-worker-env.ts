import os from 'node:os';
import path from 'node:path';

import { isolatedTestEnvironment } from '../../scripts/test-environment.mjs';

// Runs BEFORE ./setup.ts (which imports databaseManager -> env.ts) so every
// Vitest fork worker receives its own OS-PID-scoped default DATA_ROOT under
// os.tmpdir() instead of colliding on the coordinator's single DATA_ROOT.
const workerDataRoot = path.join(os.tmpdir(), `foldergram-vitest-${process.pid}`);
Object.assign(process.env, isolatedTestEnvironment(workerDataRoot));
