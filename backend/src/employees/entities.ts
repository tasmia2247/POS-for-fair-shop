import { Check, Entity, Index, JoinColumn, ManyToOne, OneToMany, OneToOne } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Bool, Created, DateOnly, Id, Money, Pct, Str, Text, Ts, Updated, Uuid } from '../database/columns.js';
import { Branch } from '../organizations/entities.js';

@Entity('employees')
@Check('chk_employees_status', `status IN ('ACTIVE','INACTIVE')`)
@Check('chk_employees_salary', `salary_amount >= 0`)
@Check('chk_employees_pct', `credit_percentage >= 0 AND credit_percentage <= 100`)
export class Employee extends Audited {
  @Id() id: string;
  /** HR employee ID — unique business identifier. */
  @Index('uq_employees_code', { unique: true }) @Str(40) employeeCode: string;
  @Index('idx_employees_name') @Str(150) name: string;
  @Str(150, { nullable: true }) company: string | null;
  @Str(100, { nullable: true }) department: string | null;
  @Str(100, { nullable: true }) designation: string | null;
  @Str(40, { nullable: true }) phone: string | null;
  /** Home branch, used for branch-wise receivable reporting and HR exports. */
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  /** Salary basis used for the credit limit (which salary component is a business decision). */
  @Money() salaryAmount: string;
  @Pct() creditPercentage: string;
  /** Salary Credit percentage: monthly spending allowance = salary × this. 0 disables. */
  @Pct() salaryCreditPercentage: string;
  /** Admin opt-in. The POS refuses Salary Credit tenders unless this is true. */
  @Bool(false) salaryCreditEnabled: boolean;
  @Str(20, { default: 'ACTIVE' }) employmentStatus: string;
  @Str(20, { default: 'ACTIVE' }) status: string;
  @OneToOne(() => EmployeeCreditAccount, (a) => a.employee) creditAccount?: Relation<EmployeeCreditAccount>;
}

/** Cached running balance; employee_due_transactions is the authoritative ledger. */
@Entity('employee_credit_accounts')
@Check('chk_eca_due_non_negative', `current_due >= 0`)
@Check('chk_eca_limit_non_negative', `credit_limit >= 0`)
export class EmployeeCreditAccount {
  @Id() id: string;
  @Index('uq_eca_employee', { unique: true }) @Uuid() employeeId: string;
  @OneToOne(() => Employee, (e) => e.creditAccount) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Money() creditLimit: string;
  @Money() currentDue: string;
  @Updated() updatedAt: Date;
}

export const DUE_TXN_TYPES = [
  'DUE_SALE',
  'COLLECTION',
  'SALARY_SETTLEMENT',
  'SALE_RETURN',
  'ADJUSTMENT',
] as const;
export type DueTxnType = (typeof DUE_TXN_TYPES)[number];

/** Append-only employee due ledger. amount > 0 increases due, amount < 0 reduces it. */
@Entity('employee_due_transactions')
@Check('chk_edt_type', `type IN ('DUE_SALE','COLLECTION','SALARY_SETTLEMENT','SALE_RETURN','ADJUSTMENT')`)
@Check('chk_edt_amount', `amount <> 0`)
@Check('chk_edt_balance', `balance_after >= 0`)
@Index('idx_edt_employee', ['employeeId', 'createdAt'])
@Index('idx_edt_branch_date', ['branchId', 'businessDate'])
// One ledger row per source document, employee and branch: a sale, return, collection,
// adjustment or salary batch can never be charged or credited twice. (A salary batch that
// reduced invoices at several branches has one row per branch it reduced.)
@Index('uq_edt_reference', ['referenceType', 'referenceId', 'employeeId', 'branchId'], { unique: true, where: 'reference_id IS NOT NULL' })
export class EmployeeDueTransaction {
  @Id() id: string;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Str(30) type: string;
  @Money({ default: undefined }) amount: string;
  @Money({ default: undefined }) balanceAfter: string;
  @Str(40) referenceType: string;
  @Uuid({ nullable: true }) referenceId: string | null;
  @Str(60, { nullable: true }) referenceNo: string | null;
  @Uuid({ nullable: true }) paymentMethodId: string | null;
  @DateOnly() businessDate: string;
  @Text({ nullable: true }) remarks: string | null;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
}

/** Due collection receipt (employee pays outstanding due at the shop). */
@Entity('due_collections')
@Check('chk_due_collections_amount', `amount > 0`)
export class DueCollection {
  @Id() id: string;
  @Index('uq_due_collections_no', { unique: true }) @Str(40) receiptNo: string;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() paymentMethodId: string;
  @Money({ default: undefined }) amount: string;
  @Money() dueBefore: string;
  @Money() dueAfter: string;
  @Str(100, { nullable: true }) reference: string | null;
  @Text({ nullable: true }) remarks: string | null;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  @Index('uq_due_collections_idem', { unique: true, where: 'idempotency_key IS NOT NULL' })
  @Str(80, { nullable: true })
  idempotencyKey: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
}

/** HR salary-deduction export batch. Exporting never changes balances; confirming does. */
@Entity('salary_deduction_batches')
@Check('chk_sdb_status', `status IN ('EXPORTED','CONFIRMED','CANCELLED')`)
export class SalaryDeductionBatch {
  @Id() id: string;
  @Index('uq_sdb_no', { unique: true }) @Str(40) batchNo: string;
  /** Null = all branches. */
  @Uuid({ nullable: true }) branchId: string | null;
  @DateOnly() periodStart: string;
  @DateOnly() periodEnd: string;
  @Str(20, { default: 'EXPORTED' }) status: string;
  @Money() totalProposed: string;
  @Money() totalConfirmed: string;
  @Text({ nullable: true }) remarks: string | null;
  /** Payroll run / reference the deduction was made under; unique (case-insensitive) across batches. */
  @Str(60, { nullable: true }) payrollReference: string | null;
  @Uuid() exportedBy: string;
  @Created() exportedAt: Date;
  @Uuid({ nullable: true }) confirmedBy: string | null;
  @Ts({ nullable: true }) confirmedAt: Date | null;
  @OneToMany(() => SalaryDeductionItem, (i) => i.batch, { cascade: ['insert'] }) items?: Relation<SalaryDeductionItem[]>;
}

@Entity('salary_deduction_items')
@Index('uq_sdi_batch_employee', ['batchId', 'employeeId'], { unique: true })
export class SalaryDeductionItem {
  @Id() id: string;
  @Uuid() batchId: string;
  @ManyToOne(() => SalaryDeductionBatch, (b) => b.items) @JoinColumn({ name: 'batch_id' }) batch?: Relation<SalaryDeductionBatch>;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Money() salaryAmount: string;
  @Money() creditLimit: string;
  @Money() outstandingDue: string;
  @Money() proposedDeduction: string;
  /** Actual amount HR confirmed as deducted; null until the batch is confirmed. */
  @Money({ nullable: true, default: null }) confirmedAmount: string | null;
}

// ---- Salary Credit (new; distinct from Ordinary Due above) ------------------

export const SALARY_CREDIT_CYCLE_STATUSES = ['OPEN', 'CLOSED'] as const;
export type SalaryCreditCycleStatus = (typeof SALARY_CREDIT_CYCLE_STATUSES)[number];

/**
 * One Salary Credit cycle per employee per month (5th → 4th in Asia/Dhaka). Created
 * lazily on first use and whenever a newer applicable cycle is needed. `used` is the
 * authoritative aggregate of the cycle's usage ledger (database checks it at COMMIT).
 */
@Entity('salary_credit_cycles')
@Check('chk_scc_status', `status IN ('OPEN','CLOSED')`)
@Check('chk_scc_window', `cycle_end >= cycle_start`)
@Check('chk_scc_amounts', `allowance >= 0 AND used >= 0 AND pending_deduction >= 0 AND used <= allowance`)
@Check('chk_scc_closed', `(status = 'CLOSED' AND closed_at IS NOT NULL) OR (status = 'OPEN' AND closed_at IS NULL)`)
@Index('uq_scc_employee_start', ['employeeId', 'cycleStart'], { unique: true })
@Index('uq_scc_employee_open', ['employeeId'], { unique: true, where: `status = 'OPEN'` })
@Index('idx_scc_status', ['status'])
export class SalaryCreditCycle {
  @Id() id: string;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @DateOnly() cycleStart: string;
  @DateOnly() cycleEnd: string;
  /** Snapshot of the employee's salary at cycle creation. */
  @Money({ default: undefined }) salaryAmount: string;
  /** Snapshot of the Salary Credit percentage at cycle creation. */
  @Pct({ default: undefined }) creditPercentage: string;
  /** salary × percentage / 100, frozen at creation. */
  @Money({ default: undefined }) allowance: string;
  @Money() used: string;
  /** Set to `used` at close; later returns within the still-pending window decrease both. */
  @Money() pendingDeduction: string;
  @Str(20, { default: 'OPEN' }) status: string;
  @Ts({ nullable: true }) closedAt: Date | null;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
  @Updated() updatedAt: Date;
}

export const SALARY_CREDIT_USAGE_TYPES = ['PURCHASE', 'RETURN_REVERSAL'] as const;
export type SalaryCreditUsageType = (typeof SALARY_CREDIT_USAGE_TYPES)[number];

/**
 * Append-only cycle-usage ledger. A PURCHASE row raises `used`; a RETURN_REVERSAL row
 * reduces it. `amount` is signed: PURCHASE > 0, RETURN_REVERSAL < 0.
 */
@Entity('salary_credit_usages')
@Check('chk_scu_type', `type IN ('PURCHASE','RETURN_REVERSAL')`)
@Check('chk_scu_amount', `amount <> 0`)
@Check('chk_scu_balance', `balance_after >= 0`)
@Check(
  'chk_scu_return_shape',
  `(type = 'PURCHASE' AND return_id IS NULL AND amount > 0)
   OR (type = 'RETURN_REVERSAL' AND return_id IS NOT NULL AND amount < 0)`,
)
@Index('uq_scu_purchase', ['cycleId', 'invoiceId'], { unique: true, where: `type = 'PURCHASE'` })
@Index('uq_scu_return', ['cycleId', 'returnId'], { unique: true, where: `type = 'RETURN_REVERSAL'` })
@Index('idx_scu_employee', ['employeeId', 'createdAt'])
@Index('idx_scu_branch_date', ['branchId', 'businessDate'])
@Index('idx_scu_invoice', ['invoiceId'])
export class SalaryCreditUsage {
  @Id() id: string;
  @Uuid() cycleId: string;
  @ManyToOne(() => SalaryCreditCycle) @JoinColumn({ name: 'cycle_id' }) cycle?: Relation<SalaryCreditCycle>;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() invoiceId: string;
  @Uuid({ nullable: true }) returnId: string | null;
  @Str(20) type: string;
  @Money({ default: undefined }) amount: string;
  @Money({ default: undefined }) balanceAfter: string;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
}

