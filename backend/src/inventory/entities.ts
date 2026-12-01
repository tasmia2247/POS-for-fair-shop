import { Check, Entity, Index, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import type { Relation } from 'typeorm';
import { Bool, Cost, Created, DateOnly, Id, Money, Qty, Str, Text, Ts, Updated, Uuid } from '../database/columns.js';
import { Branch } from '../organizations/entities.js';
import { Product } from '../products/entities.js';

/** Materialised current balance per branch + product (moving weighted-average cost). */
@Entity('branch_stocks')
@Index('uq_branch_stocks', ['branchId', 'productId'], { unique: true })
@Check('chk_branch_stocks_qty', `quantity >= 0`)
@Check('chk_branch_stocks_value', `total_cost >= 0`)
export class BranchStock {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  @Qty() quantity: string;
  @Cost() averageCost: string;
  /** Inventory value carried in the GL for this branch/product. */
  @Money() totalCost: string;
  @Updated() updatedAt: Date;
}

export const DEFAULT_LOT_NO = 'DEFAULT';

/**
 * A lot/batch of a product. Every unit of stock belongs to a lot. Products that are not
 * lot-tracked keep all their stock in one default lot (which also holds stock that existed
 * before lot tracking). Lots are per product, so a lot keeps its identity when it is
 * transferred between branches.
 */
@Entity('product_lots')
@Index('uq_product_lots_no', ['productId', 'lotNo'], { unique: true })
@Index('uq_product_lots_default', ['productId'], { unique: true, where: 'is_default' })
@Check('chk_product_lots_source', `source IN ('LEGACY','PURCHASE','ADJUSTMENT','SYSTEM')`)
export class ProductLot {
  @Id() id: string;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  @Str(60) lotNo: string;
  /** Null when no expiry was recorded for the lot. */
  @DateOnly({ nullable: true }) expiryDate: string | null;
  /** Landed unit cost when the lot was first received (information only; valuation is by weighted average). */
  @Cost() unitCost: string;
  @Bool(false) isDefault: boolean;
  @Str(20, { default: 'PURCHASE' }) source: string;
  @Text({ nullable: true }) note: string | null;
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) createdBy: string | null;
}

/** Quantity of a lot at a branch. The lots of a product at a branch always add up to branch_stocks. */
@Entity('lot_stocks')
@Index('uq_lot_stocks', ['branchId', 'lotId'], { unique: true })
@Index('idx_lot_stocks_bp', ['branchId', 'productId'])
@Check('chk_lot_stocks_qty', `quantity >= 0`)
export class LotStock {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() productId: string;
  @Uuid() lotId: string;
  @ManyToOne(() => ProductLot) @JoinColumn({ name: 'lot_id' }) lot?: Relation<ProductLot>;
  @Qty() quantity: string;
  @Updated() updatedAt: Date;
}

export const MOVEMENT_TYPES = [
  'PURCHASE',
  'PURCHASE_RETURN',
  'SALE',
  'SALE_RETURN',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'ADJUSTMENT_IN',
  'ADJUSTMENT_OUT',
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

/** Append-only stock ledger. quantity/totalCost are signed (+ in, − out). */
@Entity('stock_movements')
@Check(
  'chk_stock_movements_type',
  `type IN ('PURCHASE','PURCHASE_RETURN','SALE','SALE_RETURN','TRANSFER_OUT','TRANSFER_IN','ADJUSTMENT_IN','ADJUSTMENT_OUT')`,
)
@Check('chk_stock_movements_qty', `quantity <> 0`)
@Index('idx_stock_movements_bp', ['branchId', 'productId', 'createdAt'])
@Index('idx_stock_movements_date', ['branchId', 'businessDate'])
@Index('idx_stock_movements_ref', ['referenceType', 'referenceId'])
export class StockMovement {
  @Id() id: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  /** The lot that moved. Null only on movements recorded before lot tracking existed. */
  @Uuid({ nullable: true }) lotId: string | null;
  @Str(20) type: string;
  @Str(40) referenceType: string;
  @Uuid({ nullable: true }) referenceId: string | null;
  @Str(60, { nullable: true }) referenceNo: string | null;
  @Qty({ default: undefined }) quantity: string;
  @Cost() unitCost: string;
  @Money() totalCost: string;
  @Qty() balanceQuantity: string;
  @Money() balanceValue: string;
  @DateOnly() businessDate: string;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Created() createdAt: Date;
}

export const TRANSFER_STATUSES = ['REQUESTED', 'APPROVED', 'DISPATCHED', 'RECEIVED', 'REJECTED', 'CANCELLED'] as const;

@Entity('stock_transfers')
@Check('chk_stock_transfers_status', `status IN ('REQUESTED','APPROVED','DISPATCHED','RECEIVED','REJECTED','CANCELLED')`)
@Check('chk_stock_transfers_branches', `from_branch_id <> to_branch_id`)
export class StockTransfer {
  @Id() id: string;
  @Index('uq_stock_transfers_no', { unique: true }) @Str(40) transferNo: string;
  @Uuid() fromBranchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'from_branch_id' }) fromBranch?: Relation<Branch>;
  @Uuid() toBranchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'to_branch_id' }) toBranch?: Relation<Branch>;
  @Str(20, { default: 'REQUESTED' }) status: string;
  @Text({ nullable: true }) remarks: string | null;
  @Money() totalCost: string;
  @Uuid() requestedBy: string;
  @Created() requestedAt: Date;
  @Uuid({ nullable: true }) approvedBy: string | null;
  @Ts({ nullable: true }) approvedAt: Date | null;
  @Uuid({ nullable: true }) dispatchedBy: string | null;
  @Ts({ nullable: true }) dispatchedAt: Date | null;
  @DateOnly({ nullable: true }) dispatchDate: string | null;
  @Uuid({ nullable: true }) receivedBy: string | null;
  @Ts({ nullable: true }) receivedAt: Date | null;
  @DateOnly({ nullable: true }) receiveDate: string | null;
  @Uuid({ nullable: true }) closedBy: string | null;
  @Text({ nullable: true }) closeReason: string | null;
  @OneToMany(() => StockTransferItem, (i) => i.transfer, { cascade: ['insert'] }) items?: Relation<StockTransferItem[]>;
}

@Entity('stock_transfer_items')
@Check('chk_sti_qty', `quantity > 0`)
@Index('uq_sti_transfer_product', ['transferId', 'productId'], { unique: true })
export class StockTransferItem {
  @Id() id: string;
  @Uuid() transferId: string;
  @ManyToOne(() => StockTransfer, (t) => t.items) @JoinColumn({ name: 'transfer_id' }) transfer?: Relation<StockTransfer>;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  @Qty({ default: undefined }) quantity: string;
  /** Source branch weighted-average cost captured at dispatch and carried to the destination. */
  @Cost() unitCost: string;
  @Money() totalCost: string;
}

export const ADJUSTMENT_REASONS = ['DAMAGE', 'EXPIRY', 'LOSS', 'COUNT_DIFFERENCE', 'OPENING_STOCK', 'OTHER'] as const;

@Entity('stock_adjustments')
@Check('chk_stock_adjustments_status', `status IN ('PENDING','APPROVED','REJECTED')`)
@Check('chk_stock_adjustments_reason', `reason IN ('DAMAGE','EXPIRY','LOSS','COUNT_DIFFERENCE','OPENING_STOCK','OTHER')`)
export class StockAdjustment {
  @Id() id: string;
  @Index('uq_stock_adjustments_no', { unique: true }) @Str(40) adjustmentNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Str(20) reason: string;
  @Str(20, { default: 'PENDING' }) status: string;
  @Text({ nullable: true }) remarks: string | null;
  @Uuid({ nullable: true }) stockCountId: string | null;
  @Money() totalCost: string;
  /** Business date on which the adjustment was posted to stock (set at approval). */
  @DateOnly({ nullable: true }) businessDate: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) approvedBy: string | null;
  @Ts({ nullable: true }) approvedAt: Date | null;
  @Text({ nullable: true }) decisionNote: string | null;
  @OneToMany(() => StockAdjustmentItem, (i) => i.adjustment, { cascade: ['insert'] })
  items?: Relation<StockAdjustmentItem[]>;
}

@Entity('stock_adjustment_items')
@Check('chk_sai_delta', `quantity_delta <> 0`)
@Index('uq_sai_adjustment_product', ['adjustmentId', 'productId'], { unique: true })
export class StockAdjustmentItem {
  @Id() id: string;
  @Uuid() adjustmentId: string;
  @ManyToOne(() => StockAdjustment, (a) => a.items) @JoinColumn({ name: 'adjustment_id' }) adjustment?: Relation<StockAdjustment>;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  /** The lot to adjust. Null = oldest stock first for a decrease, the default lot for an increase. */
  @Uuid({ nullable: true }) lotId: string | null;
  /** For an increase into a new lot of a lot-tracked product. */
  @Str(60, { nullable: true }) lotNo: string | null;
  @DateOnly({ nullable: true }) expiryDate: string | null;
  /** + adds stock, − removes stock. */
  @Qty({ default: undefined }) quantityDelta: string;
  /** For increases: supplied/derived unit cost. For decreases: average cost at posting. */
  @Cost() unitCost: string;
  @Money() totalCost: string;
}

@Entity('stock_counts')
@Check('chk_stock_counts_status', `status IN ('DRAFT','POSTED','CANCELLED')`)
export class StockCount {
  @Id() id: string;
  @Index('uq_stock_counts_no', { unique: true }) @Str(40) countNo: string;
  @Uuid() branchId: string;
  @ManyToOne(() => Branch) @JoinColumn({ name: 'branch_id' }) branch?: Relation<Branch>;
  @Str(20, { default: 'DRAFT' }) status: string;
  @Text({ nullable: true }) remarks: string | null;
  @Uuid() createdBy: string;
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) postedBy: string | null;
  @Ts({ nullable: true }) postedAt: Date | null;
  @Uuid({ nullable: true }) adjustmentId: string | null;
  @OneToMany(() => StockCountItem, (i) => i.count, { cascade: ['insert'] }) items?: Relation<StockCountItem[]>;
}

@Entity('stock_count_items')
@Index('uq_sci_count_product', ['countId', 'productId'], { unique: true })
@Check('chk_sci_counted', `counted_quantity IS NULL OR counted_quantity >= 0`)
export class StockCountItem {
  @Id() id: string;
  @Uuid() countId: string;
  @ManyToOne(() => StockCount, (c) => c.items) @JoinColumn({ name: 'count_id' }) count?: Relation<StockCount>;
  @Uuid() productId: string;
  @ManyToOne(() => Product) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  /** System quantity when the sheet was created (re-read at posting). */
  @Qty() systemQuantity: string;
  @Qty({ nullable: true, default: null }) countedQuantity: string | null;
  @Qty({ nullable: true, default: null }) difference: string | null;
}
