import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { hardenPrivateDirectory, hardenPrivateFile } from '../../utils/private-fs-acl.js';

export const UPSTREAM_PASSWORD_KEY_FILENAME = 'upstream-unpack-passwords.key';
const AAD = Buffer.from('cosgallery.upstream-unpack.passwords.v1');
const STORAGE_ERROR = 'Unable to read or protect upstream unpack passwords';

export interface StoredEncryptedPasswordEntry {
  id: string;
  source: string;
  label: string;
  updatedAt: string;
  iv: string;
  tag: string;
  data: string;
}

export interface StoredPasswordVaultPayload {
  version: 1;
  entries: StoredEncryptedPasswordEntry[];
}

function validatePrivateRoot(privateRoot: string): string {
  const root = path.resolve(privateRoot);
  const ancestors: string[] = [];
  for (let current = root; ; current = path.dirname(current)) {
    ancestors.unshift(current);
    if (path.dirname(current) === current) break;
  }
  for (const current of ancestors) {
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(STORAGE_ERROR);
    }
  }
  return root;
}

function validateKeyFile(filename: string): void {
  const stat = fs.lstatSync(filename);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error(STORAGE_ERROR);
}

export function loadUpstreamPasswordKey(privateRoot: string, create: boolean): Buffer {
  const root = validatePrivateRoot(privateRoot);
  const filename = path.join(root, UPSTREAM_PASSWORD_KEY_FILENAME);
  if (create) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    hardenPrivateDirectory(root);
    if (!fs.existsSync(filename)) {
      try {
        fs.writeFileSync(filename, randomBytes(32), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    validateKeyFile(filename);
    hardenPrivateFile(filename);
  }
  validateKeyFile(filename);
  const key = fs.readFileSync(filename);
  if (key.length !== 32) throw new Error(STORAGE_ERROR);
  return key;
}

export function encryptUpstreamPasswordSecret(
  privateRoot: string,
  password: string
): { iv: string; tag: string; data: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', loadUpstreamPasswordKey(privateRoot, true), iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}

export function decryptUpstreamPasswordSecret(
  privateRoot: string,
  entry: Pick<StoredEncryptedPasswordEntry, 'iv' | 'tag' | 'data'>
): string {
  const iv = Buffer.from(entry.iv, 'base64');
  const tag = Buffer.from(entry.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error(STORAGE_ERROR);
  const decipher = createDecipheriv('aes-256-gcm', loadUpstreamPasswordKey(privateRoot, false), iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  const password = Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
  if (!password) throw new Error(STORAGE_ERROR);
  return password;
}

export function parseStrictUpstreamPasswordVaultPayload(rawJson: string): StoredPasswordVaultPayload {
  const parsed = JSON.parse(rawJson) as Partial<StoredPasswordVaultPayload>;
  if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error(STORAGE_ERROR);
  }
  for (const entry of parsed.entries) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      typeof entry.source !== 'string' ||
      typeof entry.label !== 'string' ||
      typeof entry.updatedAt !== 'string' ||
      typeof entry.iv !== 'string' ||
      typeof entry.tag !== 'string' ||
      typeof entry.data !== 'string'
    ) {
      throw new Error(STORAGE_ERROR);
    }
  }
  return { version: 1, entries: parsed.entries };
}

/**
 * Pure snapshot verification helper for application-recovery-worker (zero databaseManager imports).
 * Verifies every encrypted entry in `upstream_unpack.passwords.v1` can be decrypted with the
 * snapshot's copied `private/upstream-unpack-passwords.key`. Empty vaults require no keyfile.
 */
export function verifyUpstreamPasswordVaultSnapshot(rawJson: string, privateRoot: string): void {
  const payload = parseStrictUpstreamPasswordVaultPayload(rawJson);
  for (const entry of payload.entries) {
    decryptUpstreamPasswordSecret(privateRoot, entry);
  }
}
