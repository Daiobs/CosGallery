import path from 'node:path';

import { normalizePath } from './path-utils.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts configured storage roots and arbitrary host filesystem paths (Windows drive,
 * UNC, and POSIX absolute paths — including quoted paths containing spaces) from diagnostic
 * error text before it is persisted to SQLite, written to warning logs, or returned over HTTP.
 */
export function sanitizeHostPathsInMessage(
  rawMessage: string,
  options: {
    knownRoots?: readonly (string | null | undefined)[];
    knownRootPlaceholder?: string;
    hostPathPlaceholder?: string;
  } = {}
): string {
  const knownRootPlaceholder = options.knownRootPlaceholder ?? '<configured-root>';
  const hostPathPlaceholder = options.hostPathPlaceholder ?? '<host-path>';

  const expandedRoots = (options.knownRoots ?? [])
    .filter((root): root is string => typeof root === 'string' && root.trim().length > 0)
    .flatMap((root) => {
      const normalized = normalizePath(root);
      const native = path.resolve(root);
      return normalized === native ? [native] : [native, normalized];
    })
    .sort((left, right) => right.length - left.length);

  let sanitized = rawMessage;
  for (const root of expandedRoots) {
    const escaped = escapeRegExp(root);
    const flags = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(root) ? 'gi' : 'g';
    sanitized = sanitized.replace(new RegExp(escaped, flags), knownRootPlaceholder);
  }

  // Quoted Windows drive paths (may contain spaces), e.g. scandir 'Z:\My Secret\VolB'
  sanitized = sanitized.replace(/(['"`])[A-Za-z]:[\\/][^'"`\r\n]+?\1/g, `$1${hostPathPlaceholder}$1`);
  // Quoted UNC paths (may contain spaces), e.g. '\\server\share\vol'
  sanitized = sanitized.replace(/(['"`])\\\\[^'"`\r\n]+?\1/g, `$1${hostPathPlaceholder}$1`);
  // Quoted POSIX absolute paths (may contain spaces), e.g. scandir '/mnt/private secret/vol'
  sanitized = sanitized.replace(/(['"`])\/(?!\/)[^'"`\r\n]+?\1/g, `$1${hostPathPlaceholder}$1`);

  // Unquoted Windows drive paths (backslash or forward slash)
  sanitized = sanitized.replace(/\b[A-Za-z]:[\\/][^\s'"`,;)]+/g, hostPathPlaceholder);
  // Unquoted UNC paths
  sanitized = sanitized.replace(/\\\\[^\s'"`,;)]+/g, hostPathPlaceholder);
  // Unquoted POSIX absolute paths preceded by start-of-string or delimiter (never URLs like https://)
  sanitized = sanitized.replace(/(^|[\s(=:：])\/(?!\/)[^\s'"`,;)]+/g, `$1${hostPathPlaceholder}`);

  return sanitized;
}
