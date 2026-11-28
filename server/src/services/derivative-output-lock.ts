import path from 'node:path';
import { MaintenanceOperationLock } from './maintenance-operation-lock.js';
import { stripDerivativeStampSuffix } from '../utils/derivative-spec.js';

// Publication, serving, migration, and GC coordinate per canonical output path
// without holding the global maintenance lease for hot files.
// Global lock order: maintenanceOperationLock -> derivative-output-lock (never inverted).
// Scope: in-process coordination only; cross-process concurrency is not solved here.
const locks = new Map<string, { lock: MaintenanceOperationLock; users: number }>();

export function normalizeDerivativeOutputLockKey(output: string): string {
  const resolved = stripDerivativeStampSuffix(path.resolve(output));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function withOutput<T>(output: string, write: boolean, operation: () => Promise<T>): Promise<T> {
  const key = normalizeDerivativeOutputLockKey(output);
  let entry = locks.get(key);
  if (!entry) {
    entry = { lock: new MaintenanceOperationLock(), users: 0 };
    locks.set(key, entry);
  }
  entry.users += 1;
  try {
    return await (write ? entry.lock.runExclusive(operation) : entry.lock.runGeneration(operation));
  } finally {
    entry.users -= 1;
    if (entry.users === 0) locks.delete(key);
  }
}

export const withDerivativeOutputRead = <T>(output: string, operation: () => Promise<T>) => withOutput(output, false, operation);
export const withDerivativeOutputWrite = <T>(output: string, operation: () => Promise<T>) => withOutput(output, true, operation);

export async function withDerivativeOutputWritePair<T>(
  firstOutput: string,
  secondOutput: string,
  operation: () => Promise<T>
): Promise<T> {
  const firstKey = normalizeDerivativeOutputLockKey(firstOutput);
  const secondKey = normalizeDerivativeOutputLockKey(secondOutput);
  if (firstKey === secondKey) {
    return withDerivativeOutputWrite(firstOutput, operation);
  }

  const [outer, inner] = firstKey < secondKey ? [firstOutput, secondOutput] : [secondOutput, firstOutput];
  return withDerivativeOutputWrite(outer, () => withDerivativeOutputWrite(inner, operation));
}
