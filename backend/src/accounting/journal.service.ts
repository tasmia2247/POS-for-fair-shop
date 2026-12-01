import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { D, Decimal, money, Num } from '../common/decimal.js';
import { AppException } from '../common/errors.js';
import { DOC, SequenceService } from '../core/core.services.js';
import { Account, AccountMapping, JournalEntry, JournalEntryLine } from './entities.js';

export type MappingKey =
  | 'CASH_IN_HAND'
  | 'EMPLOYEE_RECEIVABLE'
  | 'SALARY_CREDIT_RECEIVABLE'
  | 'INVENTORY'
  | 'INVENTORY_IN_TRANSIT'
  | 'SALARY_DEDUCTION_CLEARING'
  | 'VENDOR_PAYABLE'
  | 'VAT_PAYABLE'
  | 'OPENING_BALANCE_EQUITY'
  | 'SALES_REVENUE'
  | 'SALES_RETURNS'
  | 'INVENTORY_GAIN'
  | 'COGS'
  | 'PURCHASE_VARIANCE'
  | 'INVENTORY_LOSS'
  | 'CASH_OVER_SHORT';

export interface JournalLineInput {
  /** Either a configurable event mapping key or an explicit account id. */
  key?: MappingKey;
  accountId?: string | null;
  debit?: Num;
  credit?: Num;
  description?: string;
}

export interface JournalInput {
  branch: { id: string; code: string };
  businessDate: string;
  referenceType: string;
  referenceId?: string | null;
  referenceNo?: string | null;
  description?: string;
  source?: 'SYSTEM' | 'MANUAL';
  reversesEntryId?: string | null;
  createdBy?: string | null;
  lines: JournalLineInput[];
}

/** Pure validation of double-entry rules; exported for unit testing. */
export function normaliseJournalLines(lines: { debit?: Num; credit?: Num }[]) {
  const out = lines
    .map((l, index) => ({ index, debit: D(l.debit).toDecimalPlaces(2), credit: D(l.credit).toDecimalPlaces(2) }))
    .filter((l) => !(l.debit.isZero() && l.credit.isZero()));
  for (const l of out) {
    if (l.debit.lessThan(0) || l.credit.lessThan(0)) throw new Error('Journal amounts cannot be negative');
    if (!l.debit.isZero() && !l.credit.isZero()) throw new Error('A journal line cannot have both debit and credit');
  }
  const debit = out.reduce((s, l) => s.plus(l.debit), new Decimal(0));
  const credit = out.reduce((s, l) => s.plus(l.credit), new Decimal(0));
  return { lines: out, debit, credit, balanced: debit.equals(credit) };
}

@Injectable()
export class JournalService {
  private mappingCache: Map<string, string> | null = null;
  constructor(
    private readonly dataSource: DataSource,
    private readonly sequences: SequenceService,
  ) {}

  invalidateMappings() {
    this.mappingCache = null;
  }

  async accountIdFor(key: MappingKey, manager: EntityManager = this.dataSource.manager): Promise<string> {
    if (!this.mappingCache) {
      const rows = await manager.find(AccountMapping);
      this.mappingCache = new Map(rows.map((r) => [r.key, r.accountId]));
    }
    const id = this.mappingCache.get(key);
    if (!id) {
      throw new AppException(HttpStatus.CONFLICT, 'ACCOUNT_MAPPING_MISSING', `No account is mapped for ${key}`);
    }
    return id;
  }

  /**
   * Posts a balanced journal entry inside the caller's transaction. Returns null when
   * every line is zero (nothing to record). Unbalanced input is rejected here and again
   * by the deferred database constraint trigger at COMMIT.
   */
  async post(m: EntityManager, input: JournalInput): Promise<JournalEntry | null> {
    let normalised: ReturnType<typeof normaliseJournalLines>;
    try {
      normalised = normaliseJournalLines(input.lines);
    } catch (e) {
      throw new AppException(HttpStatus.CONFLICT, 'JOURNAL_INVALID', (e as Error).message);
    }
    if (normalised.lines.length === 0) return null;
    if (!normalised.balanced) {
      throw new AppException(
        HttpStatus.CONFLICT,
        'JOURNAL_UNBALANCED',
        `Journal for ${input.referenceType} ${input.referenceNo ?? ''} does not balance`,
        { debit: normalised.debit.toFixed(2), credit: normalised.credit.toFixed(2) },
      );
    }

    const resolved: { accountId: string; debit: Decimal; credit: Decimal; description?: string }[] = [];
    for (const l of normalised.lines) {
      const src = input.lines[l.index];
      const accountId = src.accountId ?? (src.key ? await this.accountIdFor(src.key, m) : null);
      if (!accountId) {
        throw new AppException(HttpStatus.CONFLICT, 'JOURNAL_INVALID', 'Journal line is missing an account');
      }
      resolved.push({ accountId, debit: l.debit, credit: l.credit, description: src.description });
    }
    const ids = [...new Set(resolved.map((r) => r.accountId))];
    const accounts = await m.find(Account, { where: { id: In(ids) } });
    for (const id of ids) {
      const acc = accounts.find((a) => a.id === id);
      if (!acc || acc.status !== 'ACTIVE' || acc.isGroup) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'ACCOUNT_NOT_POSTABLE',
          `Account ${acc?.code ?? id} is missing, inactive or a group account`,
        );
      }
    }

    const entryNo = await this.sequences.documentNo(m, DOC.JOURNAL, input.branch.code, input.businessDate);
    const entry = await m.save(
      m.create(JournalEntry, {
        entryNo,
        branchId: input.branch.id,
        businessDate: input.businessDate,
        referenceType: input.referenceType,
        referenceId: input.referenceId ?? null,
        referenceNo: input.referenceNo ?? null,
        description: input.description ?? null,
        source: input.source ?? 'SYSTEM',
        status: 'POSTED',
        reversesEntryId: input.reversesEntryId ?? null,
        totalAmount: money(normalised.debit),
        createdBy: input.createdBy ?? null,
      }),
    );
    await m.insert(
      JournalEntryLine,
      resolved.map((r, i) => ({
        journalEntryId: entry.id,
        lineNo: i + 1,
        accountId: r.accountId,
        debit: r.debit.toFixed(2),
        credit: r.credit.toFixed(2),
        description: r.description ?? null,
      })),
    );
    return entry;
  }
}
