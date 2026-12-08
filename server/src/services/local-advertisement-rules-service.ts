import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { databaseManager } from '../db/database.js';
import { assertStoragePersistentWritable } from '../db/database-open-guard.js';
import { tableExists } from '../db/schema-compat.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  BUILTIN_ADVERTISEMENT_IMAGE_NAMES,
  baselineAdvertisementRuleMatcher,
  createAdvertisementRuleMatcher,
  isRiskyGenericImageFilename,
  normalizeAdvertisementFilename,
  validateAdvertisementRuleFilename,
  type AdvertisementRuleMatchMode,
  type AdvertisementRuleMatcher,
  type AdvertisementRuleSpec
} from '../utils/local-advertisements.js';

export interface LocalAdvertisementRuleView {
  id: number;
  filename: string;
  normalizedFilename: string;
  matchMode: AdvertisementRuleMatchMode;
  fileSize: number | null;
  sha256: string | null;
  isBuiltin: boolean;
  isEnabled: boolean;
  isRiskyGenericName: boolean;
  note: string;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

export class AdvertisementRuleError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly details?: { code?: string; existingRuleId?: number; existingDisabled?: boolean }
  ) {
    super(message);
    this.name = 'AdvertisementRuleError';
  }
}

export const createAdvertisementRuleSchema = z
  .object({
    filename: z.string().trim().min(1).max(255),
    matchMode: z.enum(['filename_size', 'filename_only']).default('filename_size'),
    fileSize: z.number().int().positive().max(1024 * 1024 * 1024).nullable().optional(),
    // Kept as optional nullable input so callers supplying a non-empty sha256 receive
    // an explicit fail-closed 400 error instead of silent ignore or opaque schema failure.
    sha256: z.string().trim().nullable().optional(),
    note: z.string().trim().max(500).default(''),
    acknowledgeNumericRisk: z.boolean().optional()
  })
  .strict();

export const updateAdvertisementRuleSchema = z
  .object({
    isEnabled: z.boolean().optional(),
    note: z.string().trim().max(500).optional()
  })
  .strict()
  .refine((value) => value.isEnabled !== undefined || value.note !== undefined, '请至少提供需要更新的字段');

type RawRuleRow = {
  id: number;
  filename: string;
  normalized_filename: string;
  match_mode: AdvertisementRuleMatchMode;
  file_size: number | null;
  sha256: string | null;
  is_builtin: number;
  is_enabled: number;
  note: string;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
};

function rowToView(row: RawRuleRow): LocalAdvertisementRuleView {
  return {
    id: Number(row.id),
    filename: String(row.filename),
    normalizedFilename: String(row.normalized_filename),
    matchMode: row.match_mode,
    fileSize: row.file_size == null ? null : Number(row.file_size),
    sha256: row.sha256 == null ? null : String(row.sha256),
    isBuiltin: Number(row.is_builtin) === 1,
    isEnabled: Number(row.is_enabled) === 1,
    isRiskyGenericName: isRiskyGenericImageFilename(String(row.filename)),
    note: String(row.note ?? ''),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    disabledAt: row.disabled_at == null ? null : String(row.disabled_at)
  };
}

function rowToSpec(row: RawRuleRow): AdvertisementRuleSpec {
  return {
    id: Number(row.id),
    filename: String(row.filename),
    normalizedFilename: String(row.normalized_filename),
    matchMode: row.match_mode,
    fileSize: row.file_size == null ? null : Number(row.file_size),
    isBuiltin: Number(row.is_builtin) === 1,
    isEnabled: Number(row.is_enabled) === 1
  };
}

/**
 * Loads current active + historical (soft-disabled) advertisement image rules from SQLite.
 * Falls back cleanly to built-in baseline rules when the table is absent (e.g. legacy test DBs).
 */
export function loadAdvertisementRulesSnapshot(db: DatabaseSync = databaseManager.connection): AdvertisementRuleMatcher {
  if (!tableExists(db, 'local_advertisement_rules')) {
    return baselineAdvertisementRuleMatcher;
  }
  const rows = db
    .prepare(
      `SELECT id, filename, normalized_filename, match_mode, file_size, sha256,
              is_builtin, is_enabled, note, created_at, updated_at, disabled_at
       FROM local_advertisement_rules
       ORDER BY is_builtin DESC, id ASC`
    )
    .all() as RawRuleRow[];
  const specs = rows.map(rowToSpec);
  // Always ensure the 7 built-in baseline rules remain recognized in historicalRules even if a legacy DB had empty rows.
  const seenBuiltin = new Set(specs.filter((s) => s.isBuiltin).map((s) => s.normalizedFilename));
  for (const name of BUILTIN_ADVERTISEMENT_IMAGE_NAMES) {
    const normalized = normalizeAdvertisementFilename(name);
    if (!seenBuiltin.has(normalized)) {
      specs.push({
        filename: name,
        normalizedFilename: normalized,
        matchMode: 'filename_only',
        fileSize: null,
        isBuiltin: true,
        isEnabled: false
      });
    }
  }
  return createAdvertisementRuleMatcher(specs);
}

export class LocalAdvertisementRulesService {
  constructor(private readonly db: DatabaseSync = databaseManager.connection) {}

  list(): { rulesVersion: string; items: LocalAdvertisementRuleView[] } {
    const matcher = loadAdvertisementRulesSnapshot(this.db);
    if (!tableExists(this.db, 'local_advertisement_rules')) {
      return { rulesVersion: matcher.signature, items: [] };
    }
    const rows = this.db
      .prepare(
        `SELECT id, filename, normalized_filename, match_mode, file_size, sha256,
                is_builtin, is_enabled, note, created_at, updated_at, disabled_at
         FROM local_advertisement_rules
         ORDER BY is_enabled DESC, is_builtin ASC, id DESC`
      )
      .all() as RawRuleRow[];
    return {
      rulesVersion: matcher.signature,
      items: rows.map(rowToView)
    };
  }

  create(raw: unknown): { rule: LocalAdvertisementRuleView; rulesVersion: string } {
    shutdownCoordinator.assertNotDraining('create advertisement rule');
    assertStoragePersistentWritable(storageService, 'create advertisement rule');
    if (!tableExists(this.db, 'local_advertisement_rules')) {
      throw new AdvertisementRuleError('广告规则表尚未迁移就绪', 503);
    }
    const parsed = createAdvertisementRuleSchema.parse(raw);
    if (typeof parsed.sha256 === 'string' && parsed.sha256.length > 0) {
      throw new AdvertisementRuleError(
        '当前版本仅支持“文件名 + 精确字节大小”或“仅按文件名”匹配，暂不支持按 SHA-256 精确匹配；请勿传递 sha256 字段以免产生误判预期。',
        400,
        { code: 'ADVERTISEMENT_RULE_SHA256_UNSUPPORTED' }
      );
    }

    let validated: { filename: string; normalizedFilename: string };
    try {
      validated = validateAdvertisementRuleFilename(parsed.filename);
    } catch (error) {
      throw new AdvertisementRuleError(error instanceof Error ? error.message : String(error), 400);
    }

    const matchMode = parsed.matchMode;
    const fileSize = matchMode === 'filename_size' ? (parsed.fileSize ?? null) : null;
    if (matchMode === 'filename_size' && (fileSize == null || !Number.isSafeInteger(fileSize) || fileSize <= 0)) {
      throw new AdvertisementRuleError('“文件名 + 精确字节大小”模式必须提供大于 0 的精确文件字节数', 400);
    }
    if (matchMode === 'filename_only' && isRiskyGenericImageFilename(validated.filename) && !parsed.acknowledgeNumericRisk) {
      throw new AdvertisementRuleError(
        `文件名“${validated.filename}”为常见数字/通用图名，仅按文件名匹配存在误伤正片风险；请优先绑定精确字节大小，或在确认风险后勾选风险确认项。`,
        400,
        { code: 'NUMERIC_FILENAME_RISK_ACK_REQUIRED' }
      );
    }

    const sha256: string | null = null;
    const nowIso = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT id, is_enabled
           FROM local_advertisement_rules
           WHERE normalized_filename = ? AND match_mode = ? AND COALESCE(file_size, -1) = COALESCE(?, -1)`
        )
        .get(validated.normalizedFilename, matchMode, fileSize) as { id: number; is_enabled: number } | undefined;
      if (existing) {
        const disabled = Number(existing.is_enabled) === 0;
        throw new AdvertisementRuleError(
          disabled
            ? `已存在相同的已停用规则（#${existing.id}），请直接重新启用该规则。`
            : `已存在相同的启用中广告规则（#${existing.id}），无需重复添加。`,
          409,
          { code: 'DUPLICATE_ADVERTISEMENT_RULE', existingRuleId: Number(existing.id), existingDisabled: disabled }
        );
      }

      const inserted = this.db
        .prepare(
          `INSERT INTO local_advertisement_rules (
             filename, normalized_filename, match_mode, file_size, sha256,
             is_builtin, is_enabled, note, created_at, updated_at, disabled_at
           ) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?, NULL)`
        )
        .run(
          validated.filename,
          validated.normalizedFilename,
          matchMode,
          fileSize,
          sha256,
          parsed.note,
          nowIso,
          nowIso
        );
      const created = this.db
        .prepare(
          `SELECT id, filename, normalized_filename, match_mode, file_size, sha256,
                  is_builtin, is_enabled, note, created_at, updated_at, disabled_at
           FROM local_advertisement_rules WHERE id = ?`
        )
        .get(Number(inserted.lastInsertRowid)) as RawRuleRow;
      this.db.exec('COMMIT');
      const matcher = loadAdvertisementRulesSnapshot(this.db);
      return { rule: rowToView(created), rulesVersion: matcher.signature };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw error;
    }
  }

  update(ruleId: number, raw: unknown): { rule: LocalAdvertisementRuleView; rulesVersion: string } {
    shutdownCoordinator.assertNotDraining('update advertisement rule');
    assertStoragePersistentWritable(storageService, 'update advertisement rule');
    if (!tableExists(this.db, 'local_advertisement_rules')) {
      throw new AdvertisementRuleError('广告规则表尚未迁移就绪', 503);
    }
    const parsed = updateAdvertisementRuleSchema.parse(raw);
    const nowIso = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT id, filename, normalized_filename, match_mode, file_size, sha256,
                  is_builtin, is_enabled, note, created_at, updated_at, disabled_at
           FROM local_advertisement_rules WHERE id = ?`
        )
        .get(ruleId) as RawRuleRow | undefined;
      if (!existing) {
        throw new AdvertisementRuleError('广告规则不存在', 404);
      }
      const nextEnabled = parsed.isEnabled !== undefined ? (parsed.isEnabled ? 1 : 0) : Number(existing.is_enabled);
      const nextNote = parsed.note !== undefined ? parsed.note : String(existing.note ?? '');
      const nextDisabledAt =
        parsed.isEnabled === undefined
          ? existing.disabled_at
          : parsed.isEnabled
            ? null
            : (existing.disabled_at ?? nowIso);

      this.db
        .prepare(
          `UPDATE local_advertisement_rules
           SET is_enabled = ?, note = ?, updated_at = ?, disabled_at = ?
           WHERE id = ?`
        )
        .run(nextEnabled, nextNote, nowIso, nextDisabledAt, ruleId);

      const updated = this.db
        .prepare(
          `SELECT id, filename, normalized_filename, match_mode, file_size, sha256,
                  is_builtin, is_enabled, note, created_at, updated_at, disabled_at
           FROM local_advertisement_rules WHERE id = ?`
        )
        .get(ruleId) as RawRuleRow;
      this.db.exec('COMMIT');
      const matcher = loadAdvertisementRulesSnapshot(this.db);
      return { rule: rowToView(updated), rulesVersion: matcher.signature };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw error;
    }
  }
}
