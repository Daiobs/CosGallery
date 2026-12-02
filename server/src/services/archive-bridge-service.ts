import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { databaseManager } from '../db/database.js';

export const ARCHIVE_BRIDGE_TOKEN_HASH_KEY = 'archive_bridge_token_sha256';
export const ARCHIVE_BRIDGE_TOKEN_META_KEY = 'archive_bridge_token_meta_v1';

const DAY_MS = 86_400_000;

export const archiveBridgeTokenExpiresInDaysSchema = z.number().int().min(1).max(365);

const archiveBridgeTokenMetaSchema = z.object({
  version: z.literal(1),
  createdAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable()
}).strict();

type ArchiveBridgeTokenMeta = z.infer<typeof archiveBridgeTokenMetaSchema>;

type ParsedTokenMeta =
  | { state: 'absent' }
  | { state: 'corrupt' }
  | { state: 'valid'; meta: ArchiveBridgeTokenMeta };

export interface RotateArchiveBridgeTokenOptions {
  expiresInDays?: number | null;
}

export interface RotateArchiveBridgeTokenResult {
  token: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface ArchiveBridgeTokenStatus {
  configured: boolean;
  createdAt: string | null;
  expiresAt: string | null;
  expired: boolean;
  revokedAt: string | null;
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function parseTimestampMs(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export class ArchiveBridgeService {
  constructor(
    private readonly database: DatabaseSync = databaseManager.connection,
    private readonly now: () => number = () => Date.now()
  ) {}

  getStatus(): ArchiveBridgeTokenStatus {
    const tokenHash = this.readTokenHash();
    const parsedMeta = this.readMetadata();

    if (parsedMeta.state === 'corrupt') {
      return {
        configured: false,
        createdAt: null,
        expiresAt: null,
        expired: false,
        revokedAt: null
      };
    }

    if (parsedMeta.state === 'absent') {
      return {
        configured: tokenHash !== null,
        createdAt: null,
        expiresAt: null,
        expired: false,
        revokedAt: null
      };
    }

    const { meta } = parsedMeta;
    if (meta.revokedAt !== null) {
      return {
        configured: false,
        createdAt: meta.createdAt,
        expiresAt: null,
        expired: false,
        revokedAt: meta.revokedAt
      };
    }

    if (!tokenHash) {
      return {
        configured: false,
        createdAt: meta.createdAt,
        expiresAt: meta.expiresAt,
        expired: false,
        revokedAt: null
      };
    }

    const expiresAtMs = parseTimestampMs(meta.expiresAt);
    const expired = expiresAtMs !== null && expiresAtMs <= this.now();

    return {
      configured: !expired,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      expired,
      revokedAt: null
    };
  }

  isConfigured(): boolean {
    return this.getStatus().configured;
  }

  rotateTokenWithMetadata(options?: RotateArchiveBridgeTokenOptions): RotateArchiveBridgeTokenResult {
    let expiresInDays: number | null = null;
    if (options?.expiresInDays !== undefined && options.expiresInDays !== null) {
      expiresInDays = archiveBridgeTokenExpiresInDaysSchema.parse(options.expiresInDays);
    }

    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = expiresInDays === null ? null : new Date(nowMs + expiresInDays * DAY_MS).toISOString();
    const token = randomBytes(32).toString('base64url');
    const meta: ArchiveBridgeTokenMeta = {
      version: 1,
      createdAt,
      expiresAt,
      revokedAt: null
    };

    this.withSavepoint('archive_bridge_rotate', () => {
      const upsert = this.database.prepare(
        `INSERT INTO app_settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      );
      upsert.run(ARCHIVE_BRIDGE_TOKEN_HASH_KEY, hashToken(token).toString('hex'));
      upsert.run(ARCHIVE_BRIDGE_TOKEN_META_KEY, JSON.stringify(meta));
    });

    return { token, createdAt, expiresAt };
  }

  rotateToken(options?: RotateArchiveBridgeTokenOptions): string {
    return this.rotateTokenWithMetadata(options).token;
  }

  revokeToken(): { revokedAt: string } {
    const priorMeta = this.readMetadata();
    const createdAt = priorMeta.state === 'valid' ? priorMeta.meta.createdAt : null;
    const revokedAt = new Date(this.now()).toISOString();
    const meta: ArchiveBridgeTokenMeta = {
      version: 1,
      createdAt,
      expiresAt: null,
      revokedAt
    };

    this.withSavepoint('archive_bridge_revoke', () => {
      this.database.prepare('DELETE FROM app_settings WHERE key = ?').run(ARCHIVE_BRIDGE_TOKEN_HASH_KEY);
      this.database.prepare(
        `INSERT INTO app_settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(ARCHIVE_BRIDGE_TOKEN_META_KEY, JSON.stringify(meta));
    });

    return { revokedAt };
  }

  verifyToken(token: string): boolean {
    if (!token) return false;
    const expected = this.readTokenHash();
    if (!expected) return false;

    const parsedMeta = this.readMetadata();
    if (parsedMeta.state === 'corrupt') return false;
    if (parsedMeta.state === 'valid') {
      if (parsedMeta.meta.revokedAt !== null) return false;
      const expiresAtMs = parseTimestampMs(parsedMeta.meta.expiresAt);
      if (expiresAtMs !== null && expiresAtMs <= this.now()) return false;
    }

    const actual = hashToken(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private withSavepoint(name: string, action: () => void): void {
    this.database.exec(`SAVEPOINT ${name}`);
    try {
      action();
      this.database.exec(`RELEASE SAVEPOINT ${name}`);
    } catch (error) {
      try {
        this.database.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.database.exec(`RELEASE SAVEPOINT ${name}`);
      } catch {
        // Ignore rollback cleanup failure so the original error surfaces.
      }
      throw error;
    }
  }

  private readTokenHash(): Buffer | null {
    const row = this.database.prepare(
      'SELECT value FROM app_settings WHERE key = ?'
    ).get(ARCHIVE_BRIDGE_TOKEN_HASH_KEY) as { value: string } | undefined;
    if (!row || !/^[a-f0-9]{64}$/iu.test(row.value)) return null;
    return Buffer.from(row.value, 'hex');
  }

  private readMetadata(): ParsedTokenMeta {
    const row = this.database.prepare(
      'SELECT value FROM app_settings WHERE key = ?'
    ).get(ARCHIVE_BRIDGE_TOKEN_META_KEY) as { value: string } | undefined;
    if (!row) return { state: 'absent' };

    try {
      const parsed = archiveBridgeTokenMetaSchema.safeParse(JSON.parse(row.value));
      if (!parsed.success) return { state: 'corrupt' };
      const { createdAt, expiresAt, revokedAt } = parsed.data;
      if (
        (createdAt !== null && parseTimestampMs(createdAt) === null) ||
        (expiresAt !== null && parseTimestampMs(expiresAt) === null) ||
        (revokedAt !== null && parseTimestampMs(revokedAt) === null)
      ) {
        return { state: 'corrupt' };
      }
      return { state: 'valid', meta: parsed.data };
    } catch {
      return { state: 'corrupt' };
    }
  }
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLocaleLowerCase();
  return normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '::ffff:127.0.0.1';
}
