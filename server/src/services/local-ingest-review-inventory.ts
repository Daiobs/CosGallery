/** Normalize separators, preserving the real Unicode filename; compare keys separately. */
export function normalizeReviewPath(value: string): string {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f:<>"|?*]/u.test(value)) {
    throw new Error('Unsafe review relative path');
  }
  const normalized = value.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error('Unsafe review relative path');
  }
  return normalized;
}
