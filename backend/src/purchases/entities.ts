import { Check, Entity, Index, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Cost, Created, DateOnly, Id, Int, Money, Qty, Str, Text, Uuid } from '../database/columns.js';
import { Branch } from '../organizations/entities.js';
import { Product } from '../products/entities.js';
import { PaymentMethod } from '../sales/entities.js';

@Entity('vendors')
@Check('chk_vendors_status', `status IN ('ACTIVE','INACTIVE')`)
export class Vendor extends Audited {
  @Id() id: string;
  @Index('uq_vendors_code', { unique: true }) @Str(30) vendorCode: string;
  @Index('idx_vendors_name') @Str(150) name: string;
  @Str(100, { nullable: true }) contactPerson: string | null;
  @Str(40, { nullable: true }) phone: string | null;
  @Str(150, { nullable: true }) email: string | null;
  @Text({ nullable: true }) address: string | null;
  @Str(100, { nullable: true }) paymentTerms: string | null;
  /** Cached outstanding payable; vendor_transactions is the ledger. Negative = vendor owes us. */
  @Money() payableBalance: string;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

/** Append-only vendor ledger. amount > 0 increases payable, amount < 0 reduces it. */
@Entity('vendor_transactions')
@Check('chk_vendor_txn_type', `type IN ('PURCHASE','PAYMENT','PURCHASE_RETURN','REFUND','ADJUSTMENT')`)
@Check('chk_vendor_txn_amount', `amount <> 0`)
@Index('idx_vendor_txn_vendor', ['vendorId', 'createdAt'])
@Index('idx_vendor_txn_branch_date', ['branchId', 'businessDate'])
export class VendorTransaction {
  @Id() id: string;
  @Uuid() vendorId: string;
  @ManyToOne(() => Vendor) @JoinColumn({ name: 'vendor_id' }) vendor?: Relation<Vendor>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Str(20) type: string;
  @Money({ default: undefined }) amount: string;
  @Money({ default: undefined }) balanceAfter: string;
  @Str(40) referenceType: string;
  @Uuid({ nullable: true }) referenceId: string | null;
  @Str(60, { nullable: true }) referenceNo: string | null;
  @DateOnly() businessDate: string;
  @Text({ nullable: true }) remarks: string | null;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
}

@Entity('purchase_invoices')
@Check('chk_purchase_invoices_status', `status IN ('RECEIVED','PARTIALLY_RETURNED','RETURNED','CANCELLED')`)
@Check('chk_purchase_invoices_type', `purchase_type IN ('CENTRAL','BRANCH')`)
@Check('chk_purchase_invoices_totals', `subtotal >= 0 AND additional_cost >= 0 AND total >= 0 AND paid_amount >= 0`)
@Check('chk_purchase_invoices_due_settled', `due_settled >= 0 AND due_settled <= vendor_amount - paid_amount`)
@Index('idx_purchase_invoices_branch_date', ['branchId', 'businessDate'])
@Index('idx_purchase_invoices_vendor', ['vendorId'])
export class PurchaseInvoice {
  @Id() id: string;
  @Index('uq_purchase_invoices_no', { unique: true }) @Str(40) purchaseNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() vendorId: string;
  @ManyToOne(() => Vendor) @JoinColumn({ name: 'vendor_id' }) vendor?: Relation<Vendor>;
  @Str(60, { nullable: true }) vendorInvoiceNo: string | null;
  @Str(10, { default: 'BRANCH' }) purchaseType: string;
  @Str(20, { default: 'RECEIVED' }) status: string;
  /** Sum of quantity × unit cost. */
  @Money() subtotal: string;
  /** Landed cost (freight, loading…) allocated to lines by value. */
  @Money() additionalCost: string;
  /** If set the landed cost was paid directly by this method instead of being billed by the vendor. */
  @Uuid({ nullable: true }) additionalCostMethodId: string | null;
  /** Inventory value received = subtotal + additionalCost. */
  @Money() total: string;
  /** Amount owed to the vendor for this purchase when it was received. */
  @Money() vendorAmount: string;
  /** Paid to the vendor at purchase time (the initial payment). Never changes afterwards. */
  @Money() paidAmount: string;
  /**
   * What has since been settled of the initial due (vendorAmount − paidAmount): later vendor
   * payments and return credits applied to this purchase. Always the sum of its
   * purchase_settlements rows (checked by the database), so:
   *   remaining due = vendorAmount − paidAmount − dueSettled.
   */
  @Money() dueSettled: string;
  @Money() returnedTotal: string;
  @DateOnly() businessDate: string;
  @Text({ nullable: true }) remarks: string | null;
  /** Client-generated key: a retried or double-clicked request never receives the goods twice. */
  @Index('uq_purchase_invoices_idem', { unique: true, where: 'idempotency_key IS NOT NULL' })
  @Str(80, { nullable: true }) idempotencyKey: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @OneToMany(() => PurchaseInvoiceItem, (i) => i.invoice, { cascade: ['insert'] }) items?: Relation<PurchaseInvoiceItem[]>;
}

@Entity('purchase_invoice_items')
@Check('chk_pii_qty', `quantity > 0 AND returned_quantity >= 0 AND returned_quantity <= quantity`)
@Check('chk_pii_cost', `unit_cost >= 0`)
@Index('idx_pii_invoice', ['invoiceId'])
@Index('idx_pii_product', ['productId'])
export class PurchaseInvoiceItem {
  @Id() id: string;
  @Uuid() invoiceId: string;
  @ManyToOne(() => PurchaseInvoice, (i) => i.items) @JoinColumn({ name: 'invoice_id' }) invoice?: Relation<PurchaseInvoice>;
  @Int() lineNo: number;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  /** Lot the goods were received into. Null on purchases from before lot tracking. */
  @Uuid({ nullable: true }) lotId: string | null;
  @Qty({ default: undefined }) quantity: string;
  /** Vendor price per unit. */
  @Money() unitCost: string;
  @Money() lineTotal: string;
  @Money() allocatedLandedCost: string;
  /** lineTotal + allocatedLandedCost — the value added to inventory. */
  @Money() totalCost: string;
  @Cost() unitLandedCost: string;
  @Qty() returnedQuantity: string;
}

@Entity('vendor_payments')
@Check('chk_vendor_payments_amount', `amount > 0`)
@Index('idx_vendor_payments_vendor', ['vendorId'])
@Index('idx_vendor_payments_branch_date', ['branchId', 'businessDate'])
export class VendorPayment {
  @Id() id: string;
  @Index('uq_vendor_payments_no', { unique: true }) @Str(40) paymentNo: string;
  @Uuid() vendorId: string;
  @ManyToOne(() => Vendor) @JoinColumn({ name: 'vendor_id' }) vendor?: Relation<Vendor>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() paymentMethodId: string;
  @ManyToOne(() => PaymentMethod) @JoinColumn({ name: 'payment_method_id' }) paymentMethod?: Relation<PaymentMethod>;
  @Money({ default: undefined }) amount: string;
  @Str(100, { nullable: true }) reference: string | null;
  @Text({ nullable: true }) remarks: string | null;
  /**
   * Set only for the initial payment made while receiving that purchase. A later payment has
   * no purchase here: what it settled is in purchase_settlements (it may cover several purchases).
   */
  @Uuid({ nullable: true }) purchaseInvoiceId: string | null;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) cashSessionId: string | null;
  /** Client-generated key: a retried or double-clicked request never pays twice. */
  @Index('uq_vendor_payments_idem', { unique: true, where: 'idempotency_key IS NOT NULL' })
  @Str(80, { nullable: true }) idempotencyKey: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
}

/**
 * How later reductions of a vendor's payable were applied to individual purchases. One row
 * per (ledger entry, purchase): a later vendor payment, a return credit, or vendor credit
 * carried into a new purchase. Append-only; a negative amount moves credit off a purchase.
 * The initial payment made with the purchase is not here — it is purchase.paidAmount.
 */
@Entity('purchase_settlements')
@Check('chk_ps_type', `type IN ('PAYMENT','RETURN_CREDIT','CREDIT_APPLIED')`)
@Check('chk_ps_amount', `amount <> 0`)
@Index('idx_ps_purchase', ['purchaseInvoiceId'])
@Index('idx_ps_transaction', ['vendorTransactionId'])
export class PurchaseSettlement {
  @Id() id: string;
  @Uuid() purchaseInvoiceId: string;
  @ManyToOne(() => PurchaseInvoice) @JoinColumn({ name: 'purchase_invoice_id' }) purchaseInvoice?: Relation<PurchaseInvoice>;
  @Uuid() vendorId: string;
  /** The vendor-ledger entry this amount comes from. */
  @Uuid() vendorTransactionId: string;
  @ManyToOne(() => VendorTransaction) @JoinColumn({ name: 'vendor_transaction_id' }) vendorTransaction?: Relation<VendorTransaction>;
  /** The vendor payment, when the entry is a payment. */
  @Uuid({ nullable: true }) vendorPaymentId: string | null;
  @Str(20) type: string;
  @Money({ default: undefined }) amount: string;
  @DateOnly() businessDate: string;
  @Created() createdAt: Date;
}

@Entity('purchase_returns')
@Check('chk_purchase_returns_kind', `kind IN ('RETURN','CANCELLATION')`)
@Index('idx_purchase_returns_branch_date', ['branchId', 'businessDate'])
export class PurchaseReturn {
  @Id() id: string;
  @Index('uq_purchase_returns_no', { unique: true }) @Str(40) returnNo: string;
  @Index('idx_purchase_returns_invoice') @Uuid() purchaseInvoiceId: string;
  @ManyToOne(() => PurchaseInvoice) @JoinColumn({ name: 'purchase_invoice_id' }) purchaseInvoice?: Relation<PurchaseInvoice>;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() vendorId: string;
  @ManyToOne(() => Vendor) @JoinColumn({ name: 'vendor_id' }) vendor?: Relation<Vendor>;
  @Str(20, { default: 'RETURN' }) kind: string;
  @Text({ nullable: true }) reason: string | null;
  /** Value credited by the vendor (returned quantity × vendor price). */
  @Money() total: string;
  /** Inventory value removed at the branch weighted-average cost. */
  @Money() costTotal: string;
  /** If set the vendor refunded by this method; otherwise the payable was reduced. */
  @Uuid({ nullable: true }) refundMethodId: string | null;
  @DateOnly() businessDate: string;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @OneToMany(() => PurchaseReturnItem, (i) => i.purchaseReturn, { cascade: ['insert'] }) items?: Relation<PurchaseReturnItem[]>;
}

@Entity('purchase_return_items')
@Check('chk_pri_qty', `quantity > 0`)
export class PurchaseReturnItem {
  @Id() id: string;
  @Uuid() returnId: string;
  @ManyToOne(() => PurchaseReturn, (r) => r.items) @JoinColumn({ name: 'return_id' }) purchaseReturn?: Relation<PurchaseReturn>;
  @Uuid() purchaseItemId: string;
  @ManyToOne(() => PurchaseInvoiceItem) @JoinColumn({ name: 'purchase_item_id' }) purchaseItem?: Relation<PurchaseInvoiceItem>;
  @Uuid() productId: string;
  @Qty({ default: undefined }) quantity: string;
  @Money() unitCost: string;
  @Money() lineTotal: string;
  @Money() costTotal: string;
}
