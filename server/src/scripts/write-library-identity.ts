import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { databaseManager } from '../db/database.js';
import {
  LIBRARY_IDENTITY_FILE_NAME,
  LibraryIdentityWriteError,
  writeLibraryIdentityFile
} from '../services/library-identity-service.js';

export interface WriteLibraryIdentityCliOutcome {
  exitCode: number;
  output: Record<string, unknown>;
}

const USAGE = 'Usage: library:write-identity --confirm-write-identity-file';

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/[A-Za-z]:[\\/][^\s"'`<>|;]+/g, '<path>')
    .replace(/(?:^|[\s(])\/(?:[^\s"'`<>|;]+\/)+[^\s"'`<>|;]+/g, ' <path>');
}

export function runWriteLibraryIdentityCli(argv: readonly string[] = process.argv.slice(2)): WriteLibraryIdentityCliOutcome {
  const args = argv.filter((arg) => arg !== '--');
  let confirmWrite = false;
  const unexpected: string[] = [];

  for (const arg of args) {
    if (arg === '--confirm-write-identity-file') {
      confirmWrite = true;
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

  try {
    const result = writeLibraryIdentityFile({ confirmWrite: true });
    return {
      exitCode: 0,
      output: {
        ok: true,
        written: result.written,
        alreadyExisted: result.alreadyExisted,
        libraryId: result.libraryId,
        createdAt: result.createdAt,
        fileName: result.fileName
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
