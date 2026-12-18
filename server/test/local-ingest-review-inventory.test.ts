import { describe, expect, it } from 'vitest';
import { normalizeReviewPath } from '../src/services/local-ingest-review-inventory.js';

describe('strict review path normalization', () => {
  it('normalizes safe relative paths with backslashes while preserving Unicode form', () => {
    expect(normalizeReviewPath('原目录\\image.jpg')).toBe('原目录/image.jpg');
    expect(normalizeReviewPath('album\\e\u0301.jpg')).toBe('album/e\u0301.jpg');
  });

  it.each([
    '../x',
    '/x',
    '\\x',
    'C:\\x',
    'a/../x',
    'a//x',
    './x',
    'a/./x',
    'a/',
    'a\0x',
    'a\nx',
    'x:stream',
    'a. ',
    'CON.txt',
    'x?'
  ])('rejects unsafe path %j', (unsafe) => {
    expect(() => normalizeReviewPath(unsafe)).toThrow();
  });
});
