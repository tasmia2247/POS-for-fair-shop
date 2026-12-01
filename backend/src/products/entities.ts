import { Check, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Bool, Cost, Created, Id, Money, Pct, Qty, Str, Uuid } from '../database/columns.js';

@Entity('categories')
export class Category extends Audited {
  @Id() id: string;
  @Index('uq_categories_name', { unique: true }) @Str(100) name: string;
  @Uuid({ nullable: true }) parentId: string | null;
  @ManyToOne(() => Category) @JoinColumn({ name: 'parent_id' }) parent?: Relation<Category>;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

@Entity('brands')
export class Brand extends Audited {
  @Id() id: string;
  @Index('uq_brands_name', { unique: true }) @Str(100) name: string;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

@Entity('units')
@Check('chk_units_factor', `conversion_factor > 0`)
export class Unit extends Audited {
  @Id() id: string;
  @Index('uq_units_name', { unique: true }) @Str(60) name: string;
  @Str(15) shortCode: string;
  /** Optional conversion: 1 of this unit = conversionFactor × base unit. */
  @Uuid({ nullable: true }) baseUnitId: string | null;
  @ManyToOne(() => Unit) @JoinColumn({ name: 'base_unit_id' }) baseUnit?: Relation<Unit>;
  @Cost({ default: '1' }) conversionFactor: string;
  /** Whether fractional quantities may be sold (e.g. KG yes, Piece no). */
  @Bool(true) allowDecimal: boolean;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

export const TAX_TYPES = ['VAT', 'SD', 'OTHER'] as const;
export type TaxType = (typeof TAX_TYPES)[number];

@Entity('products')
@Check('chk_products_status', `status IN ('ACTIVE','INACTIVE')`)
@Check('chk_products_prices', `selling_price >= 0 AND purchase_cost >= 0 AND vat_rate >= 0`)
// MRP is the maximum retail price: the shop's own sale price can never be above it.
@Check('chk_products_mrp', `mrp >= 0 AND selling_price <= mrp`)
// Tax is either not configured at all, or has both a type and a rate.
@Check('chk_products_tax', `(tax_type IS NULL AND vat_rate = 0) OR (tax_type IS NOT NULL AND tax_type IN ('VAT','SD','OTHER') AND vat_rate > 0 AND vat_rate <= 100)`)
@Check('chk_products_expiry', `track_lots OR NOT track_expiry`)
export class Product extends Audited {
  @Id() id: string;
  /** Product ID: system-assigned, never reused, never edited (e.g. P000042). */
  @Index('uq_products_code', { unique: true }) @Str(20) productCode: string;
  @Index('uq_products_sku', { unique: true }) @Str(60) sku: string;
  /** Primary barcode, kept equal to the product's primary row in product_barcodes. */
  @Index('uq_products_barcode', { unique: true, where: 'barcode IS NOT NULL' })
  @Str(60, { nullable: true })
  barcode: string | null;
  @Index('idx_products_name') @Str(200) name: string;
  @Uuid() categoryId: string;
  @ManyToOne(() => Category) @JoinColumn({ name: 'category_id' }) category?: Relation<Category>;
  @Uuid({ nullable: true }) brandId: string | null;
  @ManyToOne(() => Brand) @JoinColumn({ name: 'brand_id' }) brand?: Relation<Brand>;
  @Uuid() unitId: string;
  @ManyToOne(() => Unit) @JoinColumn({ name: 'unit_id' }) unit?: Relation<Unit>;
  /**
   * Cost Price: the reference purchase cost entered on the product. It is a master value and
   * is never overwritten by transactions; inventory valuation and COGS always use the branch
   * moving weighted-average cost built from actual purchase costs.
   */
  @Money() purchaseCost: string;
  /** Sale Price: the default selling price on an invoice. */
  @Money() sellingPrice: string;
  /** Maximum Retail Price printed on the pack. */
  @Money() mrp: string;
  /** Tax type when tax is configured for the product; null = no tax. */
  @Str(20, { nullable: true }) taxType: string | null;
  /** Tax rate %, 0 when tax is not configured. Tax-exclusive: added on top of the net line amount. */
  @Pct() vatRate: string;
  @Qty() reorderLevel: string;
  /** Stock is received and sold by named lot/batch. */
  @Bool(false) trackLots: boolean;
  /** Each lot must carry an expiry date, and expired lots cannot be sold. Requires trackLots. */
  @Bool(false) trackExpiry: boolean;
  @Str(20, { default: 'ACTIVE' }) status: string;
}

export const BARCODE_KINDS = ['MANUFACTURER', 'ADDITIONAL', 'INTERNAL'] as const;

/**
 * Every barcode that identifies a product: the manufacturer's code, additional codes for the
 * same product (another pack run, flavour or variant) and codes generated in-house. A barcode
 * belongs to exactly one product — enforced by the unique index.
 */
@Entity('product_barcodes')
@Check('chk_product_barcodes_kind', `kind IN ('MANUFACTURER','ADDITIONAL','INTERNAL')`)
@Index('uq_product_barcodes_primary', ['productId'], { unique: true, where: 'is_primary' })
@Index('idx_product_barcodes_product', ['productId'])
export class ProductBarcode {
  @Id() id: string;
  @Uuid() productId: string;
  @ManyToOne(() => Product, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'product_id' }) product?: Relation<Product>;
  @Index('uq_product_barcodes_barcode', { unique: true }) @Str(60) barcode: string;
  @Str(20, { default: 'ADDITIONAL' }) kind: string;
  /** What this code is for, e.g. "Strawberry 200 g" or "Old pack". */
  @Str(100, { nullable: true }) label: string | null;
  @Bool(false) isPrimary: boolean;
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) createdBy: string | null;
}
