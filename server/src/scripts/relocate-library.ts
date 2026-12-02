import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { databaseManager } from '../db/database.js';
import {
  LibraryRelocationError,
  libraryRelocationService
} from '../services/library-relocation-service.js';

export interface RelocateLibraryCliOutcome {
  exitCode: number;
  output: Record<string, unknown>;
}

const USAGE = [
  'Usage:',
  '  library:relocate --preview <newRoot>',
  '  library:relocate --apply <newRoot> --plan-digest <digest>'
].join('\n');

interface ParsedRelocateArgs {
  mode: 'preview' | 'apply';
  newRoot: string;
  planDigest: string | null;
}

function parseArgs(argv: readonly string[]): { ok: true; parsed: ParsedRelocateArgs } | { ok: false; message: string } {
  const args = argv.filter((arg) => arg !== '--');
  let mode: 'preview' | 'apply' | null = null;
  let newRoot: string | null = null;
  let planDigest: string | null = null;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--preview') {
      if (mode !== null) return { ok: false, message: `Specify only one of --preview or --apply.\n${USAGE}` };
      const value = args[index + 1];
      if (!value || value.startsWith('--')) return { ok: false, message: `--preview requires a <newRoot> argument.\n${USAGE}` };
      mode = 'preview';
      newRoot = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--preview=')) {
      if (mode !== null) return { ok: false, message: `Specify only one of --preview or --apply.\n${USAGE}` };
      const value = token.slice('--preview='.length);
      if (!value) return { ok: false, message: `--preview requires a <newRoot> argument.\n${USAGE}` };
      mode = 'preview';
      newRoot = value;
      continue;
    }
    if (token === '--apply') {
      if (mode !== null) return { ok: false, message: `Specify only one of --preview or --apply.\n${USAGE}` };
      const value = args[index + 1];
      if (!value || value.startsWith('--')) return { ok: false, message: `--apply requires a <newRoot> argument.\n${USAGE}` };
      mode = 'apply';
      newRoot = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--apply=')) {
      if (mode !== null) return { ok: false, message: `Specify only one of --preview or --apply.\n${USAGE}` };
      const value = token.slice('--apply='.length);
      if (!value) return { ok: false, message: `--apply requires a <newRoot> argument.\n${USAGE}` };
      mode = 'apply';
      newRoot = value;
      continue;
    }
    if (token === '--plan-digest') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) return { ok: false, message: `--plan-digest requires a <digest> argument.\n${USAGE}` };
      planDigest = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--plan-digest=')) {
      const value = token.slice('--plan-digest='.length);
      if (!value) return { ok: false, message: `--plan-digest requires a <digest> argument.\n${USAGE}` };
      planDigest = value;
      continue;
    }
    return { ok: false, message: `Unsupported argument: ${token}\n${USAGE}` };
  }

  if (!mode || !newRoot) {
    return { ok: false, message: USAGE };
  }
  if (mode === 'preview' && planDigest !== null) {
    return { ok: false, message: `--plan-digest is only valid with --apply.\n${USAGE}` };
  }
  if (mode === 'apply' && !planDigest) {
    return { ok: false, message: `--apply requires --plan-digest <digest>.\n${USAGE}` };
  }

  return {
    ok: true,
    parsed: { mode, newRoot, planDigest }
  };
}

export function runRelocateLibraryCli(argv: readonly string[] = process.argv.slice(2)): RelocateLibraryCliOutcome {
  const parsedResult = parseArgs(argv);
  if (!parsedResult.ok) {
    return {
      exitCode: 1,
      output: {
        ok: false,
        code: 'INVALID_ARGUMENTS',
        message: parsedResult.message
      }
    };
  }

  const { mode, newRoot, planDigest } = parsedResult.parsed;

  try {
    if (mode === 'preview') {
      const preview = libraryRelocationService.previewRelocation(newRoot);
      return {
        exitCode: preview.canApply ? 0 : 2,
        output: preview as unknown as Record<string, unknown>
      };
    }

    const applied = libraryRelocationService.applyRelocation(newRoot, {
      planDigest: planDigest!
    });
    return {
      exitCode: 0,
      output: applied as unknown as Record<string, unknown>
    };
  } catch (error) {
    if (error instanceof LibraryRelocationError) {
      return {
        exitCode: 1,
        output: {
          ok: false,
          code: error.code,
          message: error.message,
          ...(error.details ?? {})
        }
      };
    }
    return {
      exitCode: 1,
      output: {
        ok: false,
        code: 'RELOCATION_FAILED',
        message: error instanceof Error ? error.message : String(error)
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
    const outcome = runRelocateLibraryCli(process.argv.slice(2));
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
