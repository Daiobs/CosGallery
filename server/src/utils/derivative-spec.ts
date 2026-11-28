import path from 'node:path';

export const THUMBNAIL_QUALITY = 82;
export const PREVIEW_QUALITY = 86;
export const WEBP_EFFORT = 4;
export const VIDEO_PREVIEW_MAX_LONG_EDGE = 1280;
export const VIDEO_PREVIEW_MAX_SHORT_EDGE = 720;
export const VIDEO_PREVIEW_QUALITY = 24;
export const VIDEO_AUDIO_BITRATE = '128k';
// Increment when algorithm behavior changes beyond the explicit parameters.
export const DERIVATIVE_RECIPE_VERSION = 1;

export const IMAGE_DERIVATIVE_EXTENSION = '.webp';
export const VIDEO_PREVIEW_EXTENSION = '.mp4';
export const DERIVATIVE_STAMP_SUFFIX = '.version.json';

const DERIVATIVE_TEMP_FILE_PATTERN = /^\.(.+)\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.tmp\.(webp|mp4)$/i;
const DERIVATIVE_STAMP_TEMP_SUFFIX_PATTERN = /\.version\.json\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.tmp$/i;

export function derivativeStampPath(output: string): string {
  return `${output}${DERIVATIVE_STAMP_SUFFIX}`;
}

export function isDerivativeStampFile(filePath: string): boolean {
  const baseName = path.basename(filePath);
  return (
    baseName.length > DERIVATIVE_STAMP_SUFFIX.length &&
    baseName.toLowerCase().endsWith(DERIVATIVE_STAMP_SUFFIX)
  );
}

export function stripDerivativeStampSuffix(filePath: string): string {
  return isDerivativeStampFile(filePath)
    ? filePath.slice(0, -DERIVATIVE_STAMP_SUFFIX.length)
    : filePath;
}

export function isDerivativeStampTemporaryFile(name: string): boolean {
  const baseName = path.basename(name);
  const match = DERIVATIVE_STAMP_TEMP_SUFFIX_PATTERN.exec(baseName);
  return match !== null && match.index > 0;
}

export function stripDerivativeStampTemporarySuffix(filePath: string): string | null {
  const baseName = path.basename(filePath);
  const match = DERIVATIVE_STAMP_TEMP_SUFFIX_PATTERN.exec(baseName);
  if (match === null || match.index === 0) {
    return null;
  }

  return filePath.slice(0, -match[0].length);
}

// Matches the generator-owned .<stem>.<randomUUID>.tmp.<codec> name only;
// a legitimate filename containing "tmp" remains a published media file.
export function isDerivativeTemporaryFile(name: string): boolean {
  return DERIVATIVE_TEMP_FILE_PATTERN.test(path.basename(name));
}

export function resolveDerivativeTemporaryOwnerPath(filePath: string): string | null {
  const baseName = path.basename(filePath);
  const match = DERIVATIVE_TEMP_FILE_PATTERN.exec(baseName);
  if (!match) {
    return null;
  }

  const ownerName = `${match[1]}.${match[2]}`;
  const directory = path.dirname(filePath);
  return directory === '.' ? ownerName : path.join(directory, ownerName);
}

export function isPublishedDerivativeFile(name: string, kind: 'thumbnail' | 'preview'): boolean {
  const lower = name.toLowerCase();
  return !isDerivativeTemporaryFile(name) && (lower.endsWith(IMAGE_DERIVATIVE_EXTENSION)
    || (kind === 'preview' && lower.endsWith(VIDEO_PREVIEW_EXTENSION)));
}
