import pLimit from 'p-limit';
import { appConfig } from '../config/env.js';

// Isolate fast image thumbnail/preview generation from slow FFmpeg video
// transcoding and remuxing so long video jobs never head-of-line block grids.
export const imageGenerationLimit = pLimit(appConfig.scanDerivativeConcurrency);
export const videoGenerationLimit = pLimit(Math.max(1, Math.min(2, appConfig.scanDerivativeConcurrency)));
export const mediaGenerationLimit = imageGenerationLimit;
