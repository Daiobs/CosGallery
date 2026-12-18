import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalIngestSettingsService } from '../src/services/local-ingest-settings-service.js';
import {
  assertLocalIngestRootPolicy,
  assertLocalIngestRootPolicySync
} from '../src/utils/local-ingest-paths.js';
import { runProcessWithTimeout } from '../src/utils/run-process.js';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await fs.rm(root, { recursive: true, force: true });
  }
});

describe.sequential('LocalIngest root and process boundaries', () => {
  it('rejects a saved libraryRoot that differs from the scanner GALLERY_ROOT', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-settings-'));
    roots.push(root);
    const expected = path.join(root, 'library');
    const other = path.join(root, 'other-library');
    const inbox = path.join(root, 'inbox');
    const processing = path.join(root, 'processing');
    await Promise.all([expected, other, inbox, processing].map((directory) => fs.mkdir(directory)));
    const service = new LocalIngestSettingsService(expected);
    expect(() => service.save({
      libraryRoot: other,
      inboxRoot: inbox,
      processingRoot: processing,
      sevenZipPath: service.get().sevenZipPath,
      fileStableSeconds: 5,
      recycleAfterIngest: true,
      maxExtractionDepth: 2,
      allowlist: []
    })).toThrow(/must match the GALLERY_ROOT/i);
  });

  it('preserves a legacy quarantineRoot without exposing or validating it in V1', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-legacy-quarantine-'));
    roots.push(root);
    const library = path.join(root, 'library');
    const inbox = path.join(root, 'inbox');
    const processing = path.join(root, 'processing');
    await Promise.all([library, inbox, processing].map((directory) => fs.mkdir(directory)));
    const values = new Map<string, string>([
      ['local_ingest.settings', JSON.stringify({
        libraryRoot: library,
        inboxRoot: inbox,
        processingRoot: processing,
        quarantineRoot: 'G:\\legacy-quarantine-do-not-touch',
        sevenZipPath: '7z',
        fileStableSeconds: 5,
        recycleAfterIngest: true,
        maxExtractionDepth: 2
      })],
      ['local_ingest.allowlist', '[]']
    ]);
    const repository = {
      get: (key: string) => values.get(key) ?? null,
      setMany: (entries: Array<{ key: string; value: string }>) => {
        for (const entry of entries) values.set(entry.key, entry.value);
      }
    };
    const service = new LocalIngestSettingsService(library, repository);
    const view = service.save({
      libraryRoot: library,
      inboxRoot: inbox,
      processingRoot: processing,
      sevenZipPath: service.get().sevenZipPath,
      fileStableSeconds: 10,
      recycleAfterIngest: true,
      maxExtractionDepth: 2,
      allowlist: []
    });
    expect(view).not.toHaveProperty('quarantineRoot');
    expect(JSON.parse(values.get('local_ingest.settings')!)).toMatchObject({
      fileStableSeconds: 10,
      quarantineRoot: 'G:\\legacy-quarantine-do-not-touch'
    });
  });

  it('rejects equal, nested, and non-absolute roots', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-roots-'));
    roots.push(root);
    const library = path.join(root, 'library');
    const inbox = path.join(root, 'inbox');
    const processing = path.join(root, 'processing');
    await Promise.all([library, inbox, processing].map((directory) => fs.mkdir(directory)));
    expect(() => assertLocalIngestRootPolicySync({
      libraryRoot: library,
      inboxRoot: library,
      processingRoot: processing
    }, library)).toThrow(/non-overlapping/i);
    expect(() => assertLocalIngestRootPolicySync({
      libraryRoot: library,
      inboxRoot: path.join(library, 'inbox'),
      processingRoot: processing
    }, library)).toThrow(/non-overlapping/i);
    expect(() => assertLocalIngestRootPolicySync({
      libraryRoot: library,
      inboxRoot: inbox,
      processingRoot: path.join(library, 'processing')
    }, library)).toThrow(/non-overlapping/i);
    const nestedLibrary = path.join(inbox, 'library');
    expect(() => assertLocalIngestRootPolicySync({
      libraryRoot: nestedLibrary,
      inboxRoot: inbox,
      processingRoot: processing
    }, nestedLibrary)).toThrow(/non-overlapping/i);
    expect(() => assertLocalIngestRootPolicySync({
      libraryRoot: library,
      inboxRoot: 'relative-inbox',
      processingRoot: processing
    }, library)).toThrow(/absolute path/i);
  });

  it('uses real paths so a junction or symlink cannot point the inbox into the library', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-links-'));
    roots.push(root);
    const library = path.join(root, 'library');
    const processing = path.join(root, 'processing');
    const linkedInbox = path.join(root, 'linked-inbox');
    await Promise.all([library, processing].map((directory) => fs.mkdir(directory)));
    await fs.symlink(library, linkedInbox, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(assertLocalIngestRootPolicy({
      libraryRoot: library,
      inboxRoot: linkedInbox,
      processingRoot: processing
    }, library)).rejects.toThrow(/non-overlapping/i);
  });

  it('terminates a timed-out process tree and stops descendant writes before returning', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-process-tree-'));
    roots.push(root);
    const output = path.join(root, 'writes.log');
    const childScript = path.join(root, 'child.mjs');
    const parentScript = path.join(root, 'parent.mjs');
    await fs.writeFile(childScript, `
      import fs from 'node:fs';
      const target = process.argv[2];
      fs.appendFileSync(target, 'start\\n');
      setInterval(() => fs.appendFileSync(target, 'tick\\n'), 25);
    `);
    await fs.writeFile(parentScript, `
      import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore' });
      child.unref();
      setInterval(() => {}, 1000);
    `);
    await expect(runProcessWithTimeout(process.execPath, [parentScript, childScript, output], 1_200)).rejects.toThrow(/timed out/i);
    const readSize = async () => {
      try {
        return (await fs.stat(output)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null | undefined)?.code === 'ENOENT') {
          return 0;
        }
        throw error;
      }
    };
    const sizeAfterTimeout = await readSize();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await readSize()).toBe(sizeAfterTimeout);
    await expect(runProcessWithTimeout(process.execPath, ['-e', 'process.exit(0)'], 2_000)).resolves.toMatchObject({ code: 0 });
  }, 10_000);
});
