import { Check, Entity, Index, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Cost, Created, DateOnly, Id, Int, Money, Pct, Qty, Str, Text, Uuid } from '../database/columns.js';
import { Account } from '../accounting/entities.js';
import { Employee, EmployeeDueTransaction } from '../employees/entities.js';
import { Branch } from '../organizations/entities.js';
import { Product } from '../products/entities.js';
import { User } from '../users/entities.js';

export const PAYMENT_METHOD_TYPES = ['CASH', 'BANK', 'EMPLOYEE_DUE', 'SALARY_CREDIT', 'OTHER'] as const;
export type PaymentMethodType = (typeof PAYMENT_METHOD_TYPES)[number];

/**
 * Configurable payment methods (SRS §27). Each tender that moves money (CASH/BANK/OTHER)
 * settles into a GL account; EMPLOYEE_DUE uses the receivable mapping; SALARY_CREDIT
 * settles into the Salary Credit receivable account via its mapped account.
 */
@Entity('payment_methods')
@Check('chk_payment_methods_type', `type IN ('CASH','BANK','EMPLOYEE_DUE','SALARY_CREDIT','OTHER')`)
export class PaymentMethod extends Audited {
  @Id() id: string;
  @Index('uq_payment_methods_code', { unique: true }) @Str(30) code: string;
  @Str(80) name: string;
  @Str(20) type: string;
  /** Cash/bank/clearing account; null for EMPLOYEE_DUE (uses the receivable mapping). */
  @Uuid({ nullable: true }) accountId: string | null;
  @ManyToOne(() => Account) @JoinColumn({ name: 'account_id' }) account?: Relation<Account>;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

export const INVOICE_STATUSES = ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED', 'CANCELLED'] as const;

@Entity('sales_invoices')
@Check('chk_sales_invoices_status', `status IN ('COMPLETED','PARTIALLY_RETURNED','RETURNED','CANCELLED')`)
@Check('chk_sales_invoices_totals', `total >= 0 AND paid_amount >= 0 AND due_amount >= 0 AND total = paid_amount + due_amount`)
// Change is only given once the invoice is fully paid, so it can never coexist with a due.
@Check('chk_sales_invoices_change', `change_amount >= 0 AND (change_amount = 0 OR due_amount = 0)`)
// What is still owed on the invoice is dueAmount − dueReversed − dueSettled, never below zero.
@Check('chk_sales_invoices_due_settled', `due_settled >= 0 AND due_reversed >= 0 AND due_reversed + due_settled <= due_amount`)
@Index('idx_sales_invoices_branch_date', ['branchId', 'businessDate'])
@Index('idx_sales_invoices_employee', ['employeeId'])
@Index('idx_sales_invoices_employee_branch', ['employeeId', 'branchId'])
@Index('idx_sales_invoices_from_return', ['exchangedFromReturnId'], { where: 'exchanged_from_return_id IS NOT NULL' })
export class SalesInvoice {
  @Id() id: string;
  @Index('uq_sales_invoices_no', { unique: true }) @Str(40) invoiceNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() employeeId: string;
  @ManyToOne(() => Employee) @JoinColumn({ name: 'employee_id' }) employee?: Relation<Employee>;
  @Uuid() salesmanId: string;
  @ManyToOne(() => User) @JoinColumn({ name: 'salesman_id' }) salesman?: Relation<User>;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  @Str(20, { default: 'COMPLETED' }) status: string;
  /** Sum of quantity × unit price before discounts. */
  @Money() subtotal: string;
  @Money() discountTotal: string;
  @Money() taxTotal: string;
  @Money() total: string;
  /** Portion settled by non-due methods (what the shop keeps, excluding change). */
  @Money() paidAmount: string;
  /** Unpaid portion charged to employee credit: total − paidAmount. */
  @Money() dueAmount: string;
  /** Cash handed back to the customer. Not part of the invoice value or of any payment. */
  @Money() changeAmount: string;
  /** MRP savings: Σ (MRP − actual selling price) × quantity over the lines, discounts included once. */
  @Money() savingsTotal: string;
  @Money() cogsTotal: string;
  @Money() returnedTotal: string;
  /** Due already reversed by returns/cancellation (never exceeds dueAmount). */
  @Money() dueReversed: string;
  /** Due of this invoice settled later by collections, salary deductions or credit adjustments. */
  @Money() dueSettled: string;
  @DateOnly() businessDate: string;
  @Index('uq_sales_invoices_idem', { unique: true, where: 'idempotency_key IS NOT NULL' })
  @Str(80, { nullable: true })
  idempotencyKey: string | null;
  @Text({ nullable: true }) remarks: string | null;
  /** When this invoice is the replacement side of an exchange, the sales_returns row that created it. */
  @Uuid({ nullable: true }) exchangedFromReturnId: string | null;
  @Created() createdAt: Date;
  @OneToMany(() => SalesInvoiceItem, (i) => i.invoice, { cascade: ['insert'] }) items?: Relation<SalesInvoiceItem[]>;
  @OneToMany(() => SalesPayment, (p) => p.invoice, { cascade: ['insert'] }) payments?: Relation<SalesPayment[]>;
}

@Entity('sales_invoice_items')
@Check('chk_sii_qty', `quantity > 0 AND returned_quantity >= 0 AND returned_quantity <= quantity`)
@Check('chk_sii_amounts', `unit_price >= 0 AND discount >= 0 AND line_total >= 0`)
@Index('idx_sii_invoice', ['invoiceId'])
@Index('idx_sii_product', ['productId'])
export class SalesInvoiceItem {
  @Id() id: string;
  @Uuid() invoiceId: string;
  @ManyToOne(() => SalesInvoice, (i) => i.items) @JoinColumn({ name: 'invoice_id' }) invoice?: Relation<SalesInvoice>;
  @Int() lineNo: number;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  // Snapshots so reprinted invoices never change when masters are edited.
  @Str(60) sku: string;
  @Str(200) productName: string;
  @Str(15) unitCode: string;
  /** Lot the goods were taken from, with its number and expiry as they were at the sale. Null on invoices from before lot tracking. */
  @Uuid({ nullable: true }) lotId: string | null;
  @Str(60, { nullable: true }) lotNo: string | null;
  @DateOnly({ nullable: true }) lotExpiry: string | null;
  @Qty({ default: undefined }) quantity: string;
  /** MRP at the time of sale; null on invoices from before MRP was recorded. */
  @Money({ nullable: true, default: null }) mrp: string | null;
  @Money() unitPrice: string;
  @Money() discount: string;
  /** quantity × unitPrice − discount */
  @Money() netAmount: string;
  /** Tax type applied at the time of sale; null when the line carried no tax. */
  @Str(20, { nullable: true }) taxType: string | null;
  @Pct() taxRate: string;
  @Money() taxAmount: string;
  /** netAmount + taxAmount */
  @Money() lineTotal: string;
  /** Sale-time weighted-average cost snapshot (reproducible COGS). */
  @Cost() unitCost: string;
  @Money() cogsAmount: string;
  @Qty() returnedQuantity: string;
}

@Entity('sales_payments')
@Check('chk_sales_payments_amount', `amount > 0`)
@Check('chk_sales_payments_tendered', `tendered IS NULL OR tendered >= amount`)
@Index('idx_sales_payments_invoice', ['invoiceId'])
export class SalesPayment {
  @Id() id: string;
  @Uuid() invoiceId: string;
  @ManyToOne(() => SalesInvoice, (i) => i.payments) @JoinColumn({ name: 'invoice_id' }) invoice?: Relation<SalesInvoice>;
  @Uuid() paymentMethodId: string;
  @ManyToOne(() => PaymentMethod) @JoinColumn({ name: 'payment_method_id' }) paymentMethod?: Relation<PaymentMethod>;
  /** Amount applied to the invoice. */
  @Money({ default: undefined }) amount: string;
  /** Cash handed over for this payment (amount + change); null for non-cash and employee due. */
  @Money({ nullable: true, default: null }) tendered: string | null;
  @Str(100, { nullable: true }) reference: string | null;
}

/**
 * Which invoice a due settlement paid off. Collections, salary deductions and credit
 * adjustments reduce the employee's one balance; this table records how each of them was
 * applied to the employee's open invoices, oldest first. A negative amount is collection
 * money a return moved off the invoice (the goods it paid for came back); it reappears as a
 * positive amount on the other invoices it now settles. Append-only.
 */
@Entity('invoice_due_settlements')
@Check('chk_ids_amount', `amount <> 0`)
@Index('idx_ids_invoice', ['invoiceId'])
@Index('idx_ids_transaction', ['dueTransactionId'])
export class InvoiceDueSettlement {
  @Id() id: string;
  @Uuid() invoiceId: string;
  @ManyToOne(() => SalesInvoice) @JoinColumn({ name: 'invoice_id' }) invoice?: Relation<SalesInvoice>;
  @Uuid() employeeId: string;
  /** The due-ledger entry (collection, salary settlement or adjustment) that paid this amount. */
  @Uuid() dueTransactionId: string;
  @ManyToOne(() => EmployeeDueTransaction) @JoinColumn({ name: 'due_transaction_id' }) dueTransaction?: Relation<EmployeeDueTransaction>;
  @Money({ default: undefined }) amount: string;
  @DateOnly() businessDate: string;
  @Created() createdAt: Date;
}

@Entity('sales_returns')
@Check('chk_sales_returns_kind', `kind IN ('RETURN','CANCELLATION','EXCHANGE')`)
@Check(
  'chk_sales_returns_exchange',
  `(kind = 'EXCHANGE' AND exchange_total > 0 AND replacement_invoice_id IS NOT NULL)
   OR (kind <> 'EXCHANGE' AND exchange_total = 0 AND difference_amount = 0 AND replacement_invoice_id IS NULL)`,
)
@Index('idx_sales_returns_branch_date', ['branchId', 'businessDate'])
@Index('idx_sales_returns_replacement', ['replacementInvoiceId'], { where: 'replacement_invoice_id IS NOT NULL' })
export class SalesReturn {
  @Id() id: string;
  @Index('uq_sales_returns_no', { unique: true }) @Str(40) returnNo: string;
  @Index('idx_sales_returns_invoice') @Uuid() invoiceId: string;
  @ManyToOne(() => SalesInvoice) @JoinColumn({ name: 'invoice_id' }) invoice?: Relation<SalesInvoice>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() employeeId: string;
  @Str(20, { default: 'RETURN' }) kind: string;
  @Text({ nullable: true }) reason: string | null;
  @Money() netTotal: string;
  @Money() taxTotal: string;
  @Money() total: string;
  @Money() costTotal: string;
  /** Value of the replacement sale (0 for pure returns and cancellations). */
  @Money() exchangeTotal: string;
  /** Signed net = exchange_total − total. Positive = customer paid extra; negative = customer refunded. */
  @Money() differenceAmount: string;
  /** Replacement invoice created by the exchange (null for pure returns and cancellations). */
  @Uuid({ nullable: true }) replacementInvoiceId: string | null;
  @ManyToOne(() => SalesInvoice) @JoinColumn({ name: 'replacement_invoice_id' }) replacementInvoice?: Relation<SalesInvoice>;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @OneToMany(() => SalesReturnItem, (i) => i.salesReturn, { cascade: ['insert'] }) items?: Relation<SalesReturnItem[]>;
  @OneToMany(() => SalesReturnRefund, (r) => r.salesReturn, { cascade: ['insert'] }) refunds?: Relation<SalesReturnRefund[]>;
}

export const RETURN_ITEM_CONDITIONS = ['SELLABLE', 'DAMAGED'] as const;
export type ReturnItemCondition = (typeof RETURN_ITEM_CONDITIONS)[number];

@Entity('sales_return_items')
@Check('chk_sri_qty', `quantity > 0`)
@Check('chk_sri_condition', `condition IN ('SELLABLE','DAMAGED')`)
export class SalesReturnItem {
  @Id() id: string;
  @Uuid() returnId: string;
  @ManyToOne(() => SalesReturn, (r) => r.items) @JoinColumn({ name: 'return_id' }) salesReturn?: Relation<SalesReturn>;
  @Uuid() invoiceItemId: string;
  @ManyToOne(() => SalesInvoiceItem) @JoinColumn({ name: 'invoice_item_id' }) invoiceItem?: Relation<SalesInvoiceItem>;
  @Uuid() productId: string;
  @Qty({ default: undefined }) quantity: string;
  @Money() netAmount: string;
  @Money() taxAmount: string;
  @Money() lineTotal: string;
  /** Original sale cost snapshot — stock returns at the cost it left at. */
  @Cost() unitCost: string;
  @Money() costTotal: string;
  /** SELLABLE goods re-enter sellable stock; DAMAGED goods post to Inventory Loss and are never restocked. */
  @Str(20, { default: 'SELLABLE' }) condition: string;
}

/** How a return was settled: employee due reversal and/or refund by a tender. */
@Entity('sales_return_refunds')
@Check('chk_srr_amount', `amount > 0`)
export class SalesReturnRefund {
  @Id() id: string;
  @Uuid() returnId: string;
  @ManyToOne(() => SalesReturn, (r) => r.refunds) @JoinColumn({ name: 'return_id' }) salesReturn?: Relation<SalesReturn>;
  @Uuid() paymentMethodId: string;
  @ManyToOne(() => PaymentMethod) @JoinColumn({ name: 'payment_method_id' }) paymentMethod?: Relation<PaymentMethod>;
  @Money({ default: undefined }) amount: string;
}
