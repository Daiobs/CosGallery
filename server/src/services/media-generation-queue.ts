import pLimit from 'p-limit';
import { appConfig } from '../config/env.js';

function normalizeConcurrency(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

const configuredDerivativeConcurrency = normalizeConcurrency(appConfig.scanDerivativeConcurrency, 2);

// Isolate fast image & video poster generation from heavy FFmpeg video
// transcoding/remuxing so long video jobs never head-of-line block grids,
// and serialize heavy video transcodes at 1 to protect mechanical HDDs.
export const imageGenerationLimit = pLimit(configuredDerivativeConcurrency);
export const videoThumbnailLimit = pLimit(Math.max(1, Math.min(2, configuredDerivativeConcurrency)));
export const videoStoryboardLimit = pLimit(1);
export const videoTranscodeLimit = pLimit(1);
export const videoGenerationLimit = videoTranscodeLimit;
export const mediaGenerationLimit = imageGenerationLimit;
