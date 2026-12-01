import { Check, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import type { Relation } from 'typeorm';
import { Bool, Created, DateOnly, Id, Int, Json, Money, Str, Text, Ts, Uuid } from '../database/columns.js';
import { Account } from '../accounting/entities.js';
import { Branch } from '../organizations/entities.js';
import { User } from '../users/entities.js';

/**
 * One row per branch business date. At most one OPEN day per branch (partial unique
 * index) which makes closing the previous day mandatory before a new one starts.
 */
@Entity('daily_closings')
@Index('uq_daily_closings_branch_date', ['branchId', 'businessDate'], { unique: true })
@Index('uq_daily_closings_one_open', ['branchId'], { unique: true, where: `status = 'OPEN'` })
@Check('chk_daily_closings_status', `status IN ('OPEN','CLOSED')`)
export class DailyClosing {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @DateOnly() businessDate: string;
  @Str(10, { default: 'OPEN' }) status: string;
  @Money() openingCash: string;
  @Money() cashIn: string;
  @Money() cashOut: string;
  @Money() expectedCash: string;
  @Money({ nullable: true, default: null }) actualCash: string | null;
  @Money({ nullable: true, default: null }) difference: string | null;
  @Text({ nullable: true }) differenceNote: string | null;
  /** Daily business summary snapshot stored at close (SRS §34). */
  @Json({ nullable: true }) summary: unknown;
  /** Null when the day was opened automatically by the first transaction of the date. */
  @Uuid({ nullable: true }) openedBy: string | null;
  @Created() openedAt: Date;
  @Bool() autoOpened: boolean;
  /**
   * Opened (or reopened) on purpose for a date that had already passed. Only such a day may
   * keep taking postings after its calendar date; every other day rolls over at midnight.
   */
  @Bool() backdated: boolean;
  /** Ended by the date rollover at its book balance, without a cash count (actual_cash stays null). */
  @Bool() autoClosed: boolean;
  @Uuid({ nullable: true }) closedBy: string | null;
  @Ts({ nullable: true }) closedAt: Date | null;
  @Int({ default: 0 }) reopenCount: number;
  @Uuid({ nullable: true }) reopenedBy: string | null;
  @Ts({ nullable: true }) reopenedAt: Date | null;
  @Text({ nullable: true }) reopenReason: string | null;
}

/** A salesman/cashier till session. One open session per user and branch. */
@Entity('cash_sessions')
@Index('uq_cash_sessions_one_open', ['branchId', 'userId'], { unique: true, where: `status = 'OPEN'` })
@Index('idx_cash_sessions_branch_date', ['branchId', 'businessDate'])
@Check('chk_cash_sessions_status', `status IN ('OPEN','CLOSED')`)
@Check('chk_cash_sessions_opening', `opening_cash >= 0`)
export class CashSession {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() userId: string;
  @ManyToOne(() => User) @JoinColumn({ name: 'user_id' }) user?: Relation<User>;
  @DateOnly() businessDate: string;
  @Str(10, { default: 'OPEN' }) status: string;
  /** Float handed to the cashier from branch cash (not a new cash inflow). */
  @Money() openingCash: string;
  @Money() cashIn: string;
  @Money() cashOut: string;
  @Money() expectedCash: string;
  @Money({ nullable: true, default: null }) actualCash: string | null;
  @Money({ nullable: true, default: null }) difference: string | null;
  @Text({ nullable: true }) remarks: string | null;
  @Created() openedAt: Date;
  @Ts({ nullable: true }) closedAt: Date | null;
  @Uuid({ nullable: true }) closedBy: string | null;
}

/** Append-only physical-cash ledger used for session and day reconciliation. */
@Entity('cash_transactions')
@Check('chk_cash_txn_direction', `direction IN ('IN','OUT')`)
@Check('chk_cash_txn_amount', `amount > 0`)
@Index('idx_cash_txn_branch_date', ['branchId', 'businessDate'])
@Index('idx_cash_txn_session', ['cashSessionId'])
export class CashTransaction {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  @Str(3) direction: string;
  @Money({ default: undefined }) amount: string;
  /** SALE, DUE_COLLECTION, SALE_REFUND, PURCHASE, VENDOR_PAYMENT, VENDOR_REFUND, EXPENSE, CASH_MOVEMENT… */
  @Str(30) sourceType: string;
  @Uuid({ nullable: true }) sourceId: string | null;
  @Str(60, { nullable: true }) referenceNo: string | null;
  @Str(300, { nullable: true }) description: string | null;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
}

/** Manual cash receipt/payment (bank deposit, owner funding, other receipts…). */
@Entity('cash_movements')
@Check('chk_cash_movements_direction', `direction IN ('IN','OUT')`)
@Check('chk_cash_movements_amount', `amount > 0`)
export class CashMovement {
  @Id() id: string;
  @Index('uq_cash_movements_no', { unique: true }) @Str(40) movementNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Str(3) direction: string;
  @Money({ default: undefined }) amount: string;
  /** The other side of the entry (bank, equity, other income…). */
  @Uuid() contraAccountId: string;
  @ManyToOne(() => Account) @JoinColumn({ name: 'contra_account_id' }) contraAccount?: Relation<Account>;
  @Text({ nullable: true }) description: string | null;
  @DateOnly() businessDate: string;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
}
