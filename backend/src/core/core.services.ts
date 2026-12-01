import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { AuthUser } from '../auth/auth-user.js';
import { AuditLog, SystemSetting } from './entities.js';

/** Document types and their number prefixes (SRS §50). */
export const DOC = {
  SALE: 'SI',
  SALE_RETURN: 'SR',
  PURCHASE: 'PI',
  PURCHASE_RETURN: 'PR',
  TRANSFER: 'ST',
  ADJUSTMENT: 'SA',
  STOCK_COUNT: 'SC',
  EXPENSE: 'EX',
  DUE_COLLECTION: 'DC',
  VENDOR_PAYMENT: 'VP',
  JOURNAL: 'JE',
  CASH_MOVEMENT: 'CM',
  SALARY_BATCH: 'SD',
} as const;

@Injectable()
export class SequenceService {
  /**
   * Atomically reserves the next number. The upsert takes a row lock, so concurrent
   * transactions can never obtain the same value (no count(*) based numbering).
   */
  async next(manager: EntityManager, scope: string, docType: string, period: string): Promise<number> {
    const rows: { last_number: string }[] = await manager.query(
      `INSERT INTO document_sequences (scope, doc_type, period, last_number)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, doc_type, period)
       DO UPDATE SET last_number = document_sequences.last_number + 1
       RETURNING last_number`,
      [scope, docType, period],
    );
    return Number(rows[0].last_number);
  }

  /** e.g. SI-B01-2610-000042 — branch code in the number prevents cross-branch duplicates. */
  async documentNo(manager: EntityManager, docType: string, branchCode: string, businessDate: string): Promise<string> {
    const period = businessDate.slice(2, 4) + businessDate.slice(5, 7);
    const n = await this.next(manager, branchCode, docType, period);
    return `${docType}-${branchCode}-${period}-${String(n).padStart(6, '0')}`;
  }
}

export interface AuditEntry {
  action: string;
  module: string;
  branchId?: string | null;
  entityType?: string;
  entityId?: string | null;
  reference?: string | null;
  before?: unknown;
  after?: unknown;
  remarks?: string | null;
}

@Injectable()
export class AuditService {
  constructor(private readonly dataSource: DataSource) {}

  /** Writes an audit row. Pass the transaction manager so it commits with the change it describes. */
  async log(manager: EntityManager | null, user: AuthUser | null, entry: AuditEntry): Promise<void> {
    const m = manager ?? this.dataSource.manager;
    await m.insert(AuditLog, {
      userId: user?.id ?? null,
      username: user?.username ?? null,
      role: user?.roleCode ?? null,
      branchId: entry.branchId ?? null,
      action: entry.action,
      module: entry.module,
      entityType: entry.entityType ?? null,
      entityId: entry.entityId ?? null,
      reference: entry.reference ?? null,
      beforeJson: (entry.before ?? null) as never,
      afterJson: (entry.after ?? null) as never,
      remarks: entry.remarks ?? null,
      ip: user?.ip ?? null,
      requestId: user?.requestId ?? null,
    });
  }
}

/** Typed system settings with code defaults; values are editable by authorised admins. */
export const SETTING_DEFAULTS = {
  'credit.default_percentage': { value: 30, description: 'Default employee credit % of salary for new employees' },
  'credit.salary_basis_label': { value: 'Gross salary', description: 'Which salary figure is used as the credit basis (informational)' },
  'day.auto_rollover': { value: true, description: 'When the calendar date changes, end the previous business day at its book balance and start the new one automatically. Off: yesterday must be counted and closed before today can take transactions' },
  'inventory.block_expired_sales': { value: true, description: 'Refuse to sell from a lot whose expiry date has passed' },
  'sales.max_discount_percent': { value: 100, description: 'Maximum line discount % a user with discount permission may give' },
  'sales.return_window_days': { value: 0, description: 'Days after sale within which returns are accepted (0 = no limit)' },
  'transfers.require_approval': { value: true, description: 'Stock transfers must be approved before dispatch' },
  'adjustments.require_approval': { value: true, description: 'Stock adjustments must be approved before stock changes' },
  'expenses.require_approval': { value: false, description: 'Expenses must be approved before they are posted' },
  'invoice.footer_note': { value: 'Thank you.', description: 'Text printed at the bottom of receipts' },
} as const;
export type SettingKey = keyof typeof SETTING_DEFAULTS;

@Injectable()
export class SettingsService {
  private cache: Map<string, unknown> | null = null;
  constructor(private readonly dataSource: DataSource) {}

  private async load(): Promise<Map<string, unknown>> {
    if (!this.cache) {
      const rows = await this.dataSource.getRepository(SystemSetting).find();
      this.cache = new Map(rows.map((r) => [r.key, r.value]));
    }
    return this.cache;
  }

  async get<K extends SettingKey>(key: K): Promise<(typeof SETTING_DEFAULTS)[K]['value']> {
    const map = await this.load();
    return (map.has(key) ? map.get(key) : SETTING_DEFAULTS[key].value) as (typeof SETTING_DEFAULTS)[K]['value'];
  }

  async all() {
    const map = await this.load();
    return (Object.keys(SETTING_DEFAULTS) as SettingKey[]).map((key) => ({
      key,
      value: map.has(key) ? map.get(key) : SETTING_DEFAULTS[key].value,
      defaultValue: SETTING_DEFAULTS[key].value,
      description: SETTING_DEFAULTS[key].description,
    }));
  }

  async set(manager: EntityManager, key: SettingKey, value: unknown, userId: string) {
    await manager.upsert(
      SystemSetting,
      { key, value: value as never, description: SETTING_DEFAULTS[key].description, updatedBy: userId },
      ['key'],
    );
    this.cache = null;
  }

  invalidate() {
    this.cache = null;
  }
}
