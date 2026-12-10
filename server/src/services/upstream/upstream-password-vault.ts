import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { appConfig } from '../../config/env.js';
import { UPSTREAM_UNPACK_PASSWORDS_SETTING_KEY } from '../../constants/app-setting-keys.js';
import { databaseManager } from '../../db/database.js';
import { hardenPrivateDirectory, hardenPrivateFile } from '../../utils/private-fs-acl.js';

const AAD = Buffer.from('cosgallery.upstream-unpack.passwords.v1');
const KEY_FILENAME = 'upstream-unpack-passwords.key';
const STORAGE_ERROR = 'Unable to read or protect upstream unpack passwords';

export interface UpstreamPasswordEntryView {
  id: string;
  source: string;
  label: string;
  updatedAt: string;
}

interface StoredEncryptedPasswordEntry {
  id: string;
  source: string;
  label: string;
  updatedAt: string;
  iv: string;
  tag: string;
  data: string;
}

interface StoredPasswordVaultPayload {
  version: 1;
  entries: StoredEncryptedPasswordEntry[];
}

export const addUpstreamPasswordSchema = z
  .object({
    source: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i, '来源标识格式无效'),
    label: z.string().trim().min(1).max(120),
    password: z
      .string()
      .min(1, '密码不能为空')
      .max(1024, '密码过长')
      .refine((v) => !/[\r\n\0]/.test(v), '密码不能包含换行或空字符')
  })
  .strict();

export class UpstreamPasswordVaultError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'UpstreamPasswordVaultError';
  }
}

/**
 * Multi-source write-only encrypted password vault for SafeArchiveUnpacker.
 * Reuses the exact AES-256-GCM + 32-byte ACL-hardened startup key file primitive
 * from LocalIngestPasswordStore with an independent AAD and setting key.
 * Plaintext passwords are NEVER returned over HTTP or included in error messages.
 */
export class UpstreamPasswordVault {
  constructor(
    private readonly db: DatabaseSync = databaseManager.connection,
    private readonly privateRoot: string = path.join(appConfig.dataRoot, 'private')
  ) {}

  private validatePrivateRoot(): string {
    const root = path.resolve(this.privateRoot);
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

  private validateKeyFile(filename: string): void {
    const stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error(STORAGE_ERROR);
  }

  private loadKey(create: boolean): Buffer {
    const root = this.validatePrivateRoot();
    const filename = path.join(root, KEY_FILENAME);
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
      this.validateKeyFile(filename);
      hardenPrivateFile(filename);
    }
    this.validateKeyFile(filename);
    const key = fs.readFileSync(filename);
    if (key.length !== 32) throw new Error(STORAGE_ERROR);
    return key;
  }

  private encryptSecret(password: string): { iv: string; tag: string; data: string } {
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.loadKey(true), iv);
      cipher.setAAD(AAD);
      const data = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
      return {
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64')
      };
    } catch {
      throw new UpstreamPasswordVaultError(STORAGE_ERROR, 'PASSWORD_VAULT_ENCRYPT_FAILED', 500);
    }
  }

  private decryptSecret(entry: Pick<StoredEncryptedPasswordEntry, 'iv' | 'tag' | 'data'>): string {
    try {
      const iv = Buffer.from(entry.iv, 'base64');
      const tag = Buffer.from(entry.tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error(STORAGE_ERROR);
      const decipher = createDecipheriv('aes-256-gcm', this.loadKey(false), iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const password = Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
      if (!password) throw new Error(STORAGE_ERROR);
      return password;
    } catch {
      throw new UpstreamPasswordVaultError(STORAGE_ERROR, 'PASSWORD_VAULT_DECRYPT_FAILED', 500);
    }
  }

  private readVaultPayload(): StoredPasswordVaultPayload {
    const row = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(UPSTREAM_UNPACK_PASSWORDS_SETTING_KEY) as { value?: string } | undefined;
    if (!row?.value) {
      return { version: 1, entries: [] };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<StoredPasswordVaultPayload>;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
        throw new Error(STORAGE_ERROR);
      }
      const entries = parsed.entries.filter(
        (entry): entry is StoredEncryptedPasswordEntry =>
          Boolean(entry) &&
          typeof entry.id === 'string' &&
          typeof entry.source === 'string' &&
          typeof entry.label === 'string' &&
          typeof entry.updatedAt === 'string' &&
          typeof entry.iv === 'string' &&
          typeof entry.tag === 'string' &&
          typeof entry.data === 'string'
      );
      return { version: 1, entries };
    } catch {
      throw new UpstreamPasswordVaultError(STORAGE_ERROR, 'PASSWORD_VAULT_CORRUPT', 500);
    }
  }

  private writeVaultPayload(payload: StoredPasswordVaultPayload): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(UPSTREAM_UNPACK_PASSWORDS_SETTING_KEY, JSON.stringify(payload));
  }

  /**
   * Lists non-sensitive password metadata only; never decrypts or returns plaintext.
   */
  listEntries(source?: string): UpstreamPasswordEntryView[] {
    const payload = this.readVaultPayload();
    const filter = source?.trim().toLowerCase();
    return payload.entries
      .filter((entry) => !filter || entry.source.toLowerCase() === filter)
      .map((entry) => ({
        id: entry.id,
        source: entry.source,
        label: entry.label,
        updatedAt: entry.updatedAt
      }));
  }

  addEntry(rawInput: unknown): UpstreamPasswordEntryView {
    const input = addUpstreamPasswordSchema.parse(rawInput);
    const payload = this.readVaultPayload();
    if (payload.entries.length >= 100) {
      throw new UpstreamPasswordVaultError('密码本条目数量已达上限（100 条），请先清理不再使用的条目。', 'PASSWORD_VAULT_LIMIT', 409);
    }
    const source = input.source.toLowerCase();
    const encrypted = this.encryptSecret(input.password);
    const now = new Date().toISOString();
    const entry: StoredEncryptedPasswordEntry = {
      id: randomUUID(),
      source,
      label: input.label,
      updatedAt: now,
      ...encrypted
    };
    payload.entries.push(entry);
    this.writeVaultPayload(payload);
    return {
      id: entry.id,
      source: entry.source,
      label: entry.label,
      updatedAt: entry.updatedAt
    };
  }

  removeEntry(id: string): { deleted: boolean } {
    const trimmed = id.trim();
    if (!trimmed) {
      throw new UpstreamPasswordVaultError('密码条目 ID 不能为空。', 'INVALID_PASSWORD_ID', 400);
    }
    const payload = this.readVaultPayload();
    const next = payload.entries.filter((entry) => entry.id !== trimmed);
    if (next.length === payload.entries.length) {
      return { deleted: false };
    }
    this.writeVaultPayload({ version: 1, entries: next });
    return { deleted: true };
  }

  /**
   * Internal server-only decryption for SafeArchiveUnpacker trial order.
   * Never exposed via HTTP routes or logs.
   */
  getCandidatePasswords(source: string): string[] {
    const normalized = source.trim().toLowerCase();
    const payload = this.readVaultPayload();
    const matched = payload.entries.filter((entry) => entry.source.toLowerCase() === normalized);
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const entry of matched) {
      const secret = this.decryptSecret(entry);
      if (!seen.has(secret)) {
        seen.add(secret);
        candidates.push(secret);
      }
    }
    return candidates;
  }
}
