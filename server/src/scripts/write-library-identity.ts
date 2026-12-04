import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import {
  LIBRARY_IDENTITY_FILE_NAME,
  LibraryIdentityWriteError,
  writeLibraryIdentityFile
} from '../services/library-identity-service.js';

export interface WriteLibraryIdentityCliOutcome {
  exitCode: number;
  output: Record<string, unknown>;
}

const USAGE = 'Usage: library:write-identity --confirm-write-identity-file [--volume <id|slug>] [--v2]';

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/[A-Za-z]:[\\/][^\s"'`<>|;]+/g, '<path>')
    .replace(/(?:^|[\s(])\/(?:[^\s"'`<>|;]+\/)+[^\s"'`<>|;]+/g, ' <path>');
}

function resolveVolumeIdFromSelector(selector: string): number | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  const db = databaseManager.connection;
  if (!tableExists(db, 'storage_volumes')) return null;
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    const row = db.prepare('SELECT id FROM storage_volumes WHERE id = ?').get(id) as { id: number } | undefined;
    return row?.id ?? null;
  }
  const row = db
    .prepare('SELECT id FROM storage_volumes WHERE LOWER(slug) = LOWER(?)')
    .get(trimmed) as { id: number } | undefined;
  return row?.id ?? null;
}

export function runWriteLibraryIdentityCli(argv: readonly string[] = process.argv.slice(2)): WriteLibraryIdentityCliOutcome {
  const args = argv.filter((arg) => arg !== '--');
  let confirmWrite = false;
  let forceV2 = false;
  let volumeSelector: string | null = null;
  const unexpected: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--confirm-write-identity-file') {
      confirmWrite = true;
    } else if (arg === '--v2') {
      forceV2 = true;
    } else if (arg === '--volume') {
      const nextValue = args[index + 1];
      if (!nextValue || nextValue.startsWith('--')) {
        unexpected.push(arg);
      } else {
        volumeSelector = nextValue;
        index += 1;
      }
    } else if (arg.startsWith('--volume=')) {
      const value = arg.slice('--volume='.length).trim();
      if (!value) {
        unexpected.push(arg);
      } else {
        volumeSelector = value;
      }
    } else {
      unexpected.push(arg);
    }
  }

  if (unexpected.length > 0) {
    return {
      exitCode: 1,
      output: {
        ok: false,
        code: 'INVALID_ARGUMENTS',
        message: `Unsupported argument(s). ${USAGE}`
      }
    };
  }

  if (!confirmWrite) {
    return {
      exitCode: 1,
      output: {
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        message: `Refused to write ${LIBRARY_IDENTITY_FILE_NAME} into GALLERY_ROOT without --confirm-write-identity-file. ${USAGE}`
      }
    };
  }

  let volumeId: number | undefined;
  if (volumeSelector !== null) {
    const resolved = resolveVolumeIdFromSelector(volumeSelector);
    if (resolved === null) {
      return {
        exitCode: 1,
        output: {
          ok: false,
          code: 'VOLUME_NOT_FOUND',
          message: `Storage volume "${volumeSelector}" was not found.`
        }
      };
    }
    volumeId = resolved;
  }

  try {
    const result =
      volumeId !== undefined || forceV2
        ? writeLibraryIdentityFile({
            confirmWrite: true,
            ...(volumeId !== undefined ? { volumeId } : {}),
            version: 2
          })
        : writeLibraryIdentityFile({ confirmWrite: true });
    return {
      exitCode: 0,
      output: {
        ok: true,
        written: result.written,
        alreadyExisted: result.alreadyExisted,
        libraryId: result.libraryId,
        createdAt: result.createdAt,
        fileName: result.fileName,
        ...(result.version === 2
          ? {
              version: result.version,
              ...(result.volumeUuid ? { volumeUuid: result.volumeUuid } : {}),
              ...(volumeId !== undefined ? { volumeId } : {})
            }
          : {})
      }
    };
  } catch (error) {
    if (error instanceof LibraryIdentityWriteError) {
      return {
        exitCode: 1,
        output: {
          ok: false,
          code: error.code,
          message: sanitizeErrorMessage(error.message)
        }
      };
    }
    return {
      exitCode: 1,
      output: {
        ok: false,
        code: 'WRITE_IDENTITY_FAILED',
        message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error))
      }
    };
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  try {
    const outcome = runWriteLibraryIdentityCli(process.argv.slice(2));
    const serialized = JSON.stringify(outcome.output, null, 2);
    if (outcome.exitCode === 0) {
      console.log(serialized);
    } else {
      console.error(serialized);
    }
    process.exitCode = outcome.exitCode;
  } finally {
    databaseManager.close();
  }
}
