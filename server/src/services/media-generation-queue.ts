import pLimit from 'p-limit';
import { appConfig } from '../config/env.js';

function normalizeConcurrency(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

const configuredDerivativeConcurrency = normalizeConcurrency(appConfig.scanDerivativeConcurrency, 2);

// Isolate fast image thumbnail/preview generation from slow FFmpeg video
// transcoding and remuxing so long video jobs never head-of-line block grids.
export const imageGenerationLimit = pLimit(configuredDerivativeConcurrency);
export const videoGenerationLimit = pLimit(Math.max(1, Math.min(2, configuredDerivativeConcurrency)));
export const mediaGenerationLimit = imageGenerationLimit;
