import { Check, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Created, DateOnly, Id, Money, Str, Text, Ts, Uuid } from '../database/columns.js';
import { Account } from '../accounting/entities.js';
import { Branch } from '../organizations/entities.js';
import { PaymentMethod } from '../sales/entities.js';

@Entity('expense_categories')
export class ExpenseCategory extends Audited {
  @Id() id: string;
  @Index('uq_expense_categories_name', { unique: true }) @Str(100) name: string;
  /** Expense GL account debited when an expense in this category is posted. */
  @Uuid() accountId: string;
  @ManyToOne(() => Account) @JoinColumn({ name: 'account_id' }) account?: Relation<Account>;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

@Entity('expenses')
@Check('chk_expenses_status', `status IN ('PENDING','APPROVED','REJECTED','CANCELLED')`)
@Check('chk_expenses_amount', `amount > 0`)
@Index('idx_expenses_branch_date', ['branchId', 'expenseDate'])
export class Expense {
  @Id() id: string;
  @Index('uq_expenses_no', { unique: true }) @Str(40) expenseNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() categoryId: string;
  @ManyToOne(() => ExpenseCategory) @JoinColumn({ name: 'category_id' }) category?: Relation<ExpenseCategory>;
  @Money({ default: undefined }) amount: string;
  @Uuid() paymentMethodId: string;
  @ManyToOne(() => PaymentMethod) @JoinColumn({ name: 'payment_method_id' }) paymentMethod?: Relation<PaymentMethod>;
  @Text({ nullable: true }) description: string | null;
  @Str(100, { nullable: true }) reference: string | null;
  @Str(20, { default: 'PENDING' }) status: string;
  /** Business date the expense was posted (null while pending). */
  @DateOnly({ nullable: true }) expenseDate: string | null;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) approvedBy: string | null;
  @Ts({ nullable: true }) approvedAt: Date | null;
  @Uuid({ nullable: true }) closedBy: string | null;
  @Ts({ nullable: true }) closedAt: Date | null;
  @Text({ nullable: true }) closeReason: string | null;
}
