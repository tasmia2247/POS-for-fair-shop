import { Check, Entity, Index, JoinColumn, ManyToOne, OneToMany, PrimaryColumn } from 'typeorm';
import type { Relation } from 'typeorm';
import { Bool, Created, DateOnly, Id, Int, Money, Str, Text, Uuid } from '../database/columns.js';
import { Branch } from '../organizations/entities.js';

export const ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

@Entity('chart_of_accounts')
@Check('chk_coa_type', `account_type IN ('ASSET','LIABILITY','EQUITY','INCOME','EXPENSE')`)
export class Account {
  @Id() id: string;
  @Index('uq_coa_code', { unique: true }) @Str(20) code: string;
  @Str(150) name: string;
  @Str(20) accountType: string;
  @Uuid({ nullable: true }) parentId: string | null;
  @ManyToOne(() => Account) @JoinColumn({ name: 'parent_id' }) parent?: Relation<Account>;
  /** Group accounts only aggregate children and cannot be posted to. */
  @Bool(false) isGroup: boolean;
  /** Cash & bank accounts drive the Cash Flow statement. */
  @Bool(false) isCashEquivalent: boolean;
  /** Seeded accounts used by event mappings cannot be deactivated. */
  @Bool(false) isSystem: boolean;
  @Str(20, { default: 'ACTIVE' }) status: string;
  @Created() createdAt: Date;
}

/** Configurable business-event → account mapping (TDS §8). */
@Entity('account_mappings')
export class AccountMapping {
  @PrimaryColumn({ type: 'varchar', length: 50 }) key: string;
  @Uuid() accountId: string;
  @ManyToOne(() => Account) @JoinColumn({ name: 'account_id' }) account?: Relation<Account>;
  @Str(200, { nullable: true }) description: string | null;
}

/** Source documents that may be posted to the general ledger only once (duplicate-posting guard). */
export const SINGLE_POSTING_DOCUMENTS =
  `reference_id IS NOT NULL AND reference_type IN ('SALE','SALE_RETURN','DUE_COLLECTION','DUE_ADJUSTMENT','SALARY_DEDUCTION')`;

/**
 * Journal header. Posted journals are immutable (database trigger); corrections are
 * made with a reversing entry that points back through reversesEntryId.
 */
@Entity('journal_entries')
@Index('idx_journal_entries_branch_date', ['branchId', 'businessDate'])
@Index('idx_journal_entries_reference', ['referenceType', 'referenceId'])
// A sale, return, due collection, due adjustment or salary batch posts exactly one journal per branch.
@Index('uq_journal_entries_document', ['referenceType', 'referenceId', 'branchId'], { unique: true, where: SINGLE_POSTING_DOCUMENTS })
export class JournalEntry {
  @Id() id: string;
  @Index('uq_journal_entries_no', { unique: true }) @Str(40) entryNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @DateOnly() businessDate: string;
  @Str(40) referenceType: string;
  @Uuid({ nullable: true }) referenceId: string | null;
  @Str(60, { nullable: true }) referenceNo: string | null;
  @Text({ nullable: true }) description: string | null;
  @Str(10, { default: 'SYSTEM' }) source: string;
  @Str(10, { default: 'POSTED' }) status: string;
  @Index('uq_journal_entries_reverses', { unique: true, where: 'reverses_entry_id IS NOT NULL' })
  @Uuid({ nullable: true })
  reversesEntryId: string | null;
  @Money() totalAmount: string;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
  @OneToMany(() => JournalEntryLine, (l) => l.entry, { cascade: ['insert'] }) lines?: Relation<JournalEntryLine[]>;
}

@Entity('journal_entry_lines')
@Check('chk_jel_non_negative', `debit >= 0 AND credit >= 0`)
@Check('chk_jel_one_sided', `(debit = 0) <> (credit = 0)`)
@Index('idx_jel_account', ['accountId'])
export class JournalEntryLine {
  @Id() id: string;
  @Index('idx_jel_entry') @Uuid() journalEntryId: string;
  @ManyToOne(() => JournalEntry, (e) => e.lines) @JoinColumn({ name: 'journal_entry_id' }) entry?: Relation<JournalEntry>;
  @Int() lineNo: number;
  @Uuid() accountId: string;
  @ManyToOne(() => Account) @JoinColumn({ name: 'account_id' }) account?: Relation<Account>;
  @Money() debit: string;
  @Money() credit: string;
  @Str(300, { nullable: true }) description: string | null;
}
