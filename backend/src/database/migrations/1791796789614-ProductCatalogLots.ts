import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Product IDs, MRP, optional tax type, multiple barcodes and lot-wise stock.
 *
 * Existing data is kept exactly as it is; only new columns and tables are filled:
 *  - Product ID: existing products are numbered P000001… in the order they were created.
 *  - MRP: no MRP was ever recorded, so it is set equal to the current Sale Price. That implies
 *    no saving and no price change; the real MRP can be entered per product afterwards.
 *  - Tax type: products that already carry a VAT rate are marked as VAT; the rest stay untaxed.
 *  - Barcodes: each product's existing barcode becomes its primary barcode record.
 *  - Lots: stock on hand had no lot or expiry recorded. It is placed, branch by branch, in a
 *    "DEFAULT" lot per product marked LEGACY, with NO expiry date — none is invented. Past
 *    invoices, purchases and stock movements are not rewritten (their lot stays empty).
 *  - Integrity: the lots of a product at a branch must always add up to its branch stock
 *    (checked at COMMIT), and a barcode can belong to one product only (unique index).
 */
export class ProductCatalogLots1791796789614 implements MigrationInterface {
  name = 'ProductCatalogLots1791796789614';

  public async up(q: QueryRunner): Promise<void> {
    // ---- barcodes
    await q.query(`CREATE TABLE "product_barcodes" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "product_id" uuid NOT NULL, "barcode" character varying(60) NOT NULL, "kind" character varying(20) NOT NULL DEFAULT 'ADDITIONAL', "label" character varying(100), "is_primary" boolean NOT NULL DEFAULT false, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "created_by" uuid, CONSTRAINT "chk_product_barcodes_kind" CHECK (kind IN ('MANUFACTURER','ADDITIONAL','INTERNAL')), CONSTRAINT "PK_459d7d53aebb732e6c8460247d6" PRIMARY KEY ("id"))`);
    await q.query(`CREATE UNIQUE INDEX "uq_product_barcodes_barcode" ON "product_barcodes"  ("barcode") `);
    await q.query(`CREATE INDEX "idx_product_barcodes_product" ON "product_barcodes"  ("product_id") `);
    await q.query(`CREATE UNIQUE INDEX "uq_product_barcodes_primary" ON "product_barcodes"  ("product_id") WHERE is_primary`);
    // ---- lots
    await q.query(`CREATE TABLE "product_lots" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "product_id" uuid NOT NULL, "lot_no" character varying(60) NOT NULL, "expiry_date" date, "unit_cost" numeric(18,6) NOT NULL DEFAULT '0', "is_default" boolean NOT NULL DEFAULT false, "source" character varying(20) NOT NULL DEFAULT 'PURCHASE', "note" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "created_by" uuid, CONSTRAINT "chk_product_lots_source" CHECK (source IN ('LEGACY','PURCHASE','ADJUSTMENT','SYSTEM')), CONSTRAINT "PK_42f4d0a466e282d49692260b947" PRIMARY KEY ("id"))`);
    await q.query(`CREATE UNIQUE INDEX "uq_product_lots_default" ON "product_lots"  ("product_id") WHERE is_default`);
    await q.query(`CREATE UNIQUE INDEX "uq_product_lots_no" ON "product_lots"  ("product_id", "lot_no") `);
    await q.query(`CREATE TABLE "lot_stocks" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "branch_id" uuid NOT NULL, "product_id" uuid NOT NULL, "lot_id" uuid NOT NULL, "quantity" numeric(14,3) NOT NULL DEFAULT '0', "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "chk_lot_stocks_qty" CHECK (quantity >= 0), CONSTRAINT "PK_d4176785818c6a2fa3584196350" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "idx_lot_stocks_bp" ON "lot_stocks"  ("branch_id", "product_id") `);
    await q.query(`CREATE UNIQUE INDEX "uq_lot_stocks" ON "lot_stocks"  ("branch_id", "lot_id") `);

    // ---- products
    await q.query(`ALTER TABLE "products" ADD "product_code" character varying(20)`);
    await q.query(
      `UPDATE products p SET product_code = 'P' || lpad(n.rn::text, 6, '0')
         FROM (SELECT id, row_number() OVER (ORDER BY created_at, sku) AS rn FROM products) n WHERE n.id = p.id`,
    );
    await q.query(`ALTER TABLE "products" ALTER COLUMN "product_code" SET NOT NULL`);
    await q.query(
      `INSERT INTO document_sequences (scope, doc_type, period, last_number) SELECT 'GLOBAL', 'PRODUCT', 'ALL', COUNT(*) FROM products
       ON CONFLICT (scope, doc_type, period) DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number)`,
    );
    await q.query(`ALTER TABLE "products" ADD "mrp" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`UPDATE products SET mrp = selling_price`);
    await q.query(`ALTER TABLE "products" ADD "tax_type" character varying(20)`);
    await q.query(`UPDATE products SET tax_type = 'VAT' WHERE vat_rate > 0`);
    await q.query(`ALTER TABLE "products" ADD "track_lots" boolean NOT NULL DEFAULT false`);
    await q.query(`ALTER TABLE "products" ADD "track_expiry" boolean NOT NULL DEFAULT false`);

    // ---- snapshots on documents (existing rows keep NULL: nothing is filled in after the fact)
    await q.query(`ALTER TABLE "sales_invoices" ADD "savings_total" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`ALTER TABLE "sales_invoice_items" ADD "lot_id" uuid`);
    await q.query(`ALTER TABLE "sales_invoice_items" ADD "lot_no" character varying(60)`);
    await q.query(`ALTER TABLE "sales_invoice_items" ADD "lot_expiry" date`);
    await q.query(`ALTER TABLE "sales_invoice_items" ADD "mrp" numeric(14,2)`);
    await q.query(`ALTER TABLE "sales_invoice_items" ADD "tax_type" character varying(20)`);
    await q.query(`ALTER TABLE "stock_movements" ADD "lot_id" uuid`);
    await q.query(`ALTER TABLE "stock_adjustment_items" ADD "lot_id" uuid`);
    await q.query(`ALTER TABLE "stock_adjustment_items" ADD "lot_no" character varying(60)`);
    await q.query(`ALTER TABLE "stock_adjustment_items" ADD "expiry_date" date`);
    await q.query(`ALTER TABLE "purchase_invoice_items" ADD "lot_id" uuid`);

    await q.query(`CREATE UNIQUE INDEX "uq_products_code" ON "products"  ("product_code") `);
    await q.query(`ALTER TABLE "products" ADD CONSTRAINT "chk_products_expiry" CHECK (track_lots OR NOT track_expiry)`);
    await q.query(`ALTER TABLE "products" ADD CONSTRAINT "chk_products_tax" CHECK ((tax_type IS NULL AND vat_rate = 0) OR (tax_type IS NOT NULL AND tax_type IN ('VAT','SD','OTHER') AND vat_rate > 0 AND vat_rate <= 100))`);
    await q.query(`ALTER TABLE "products" ADD CONSTRAINT "chk_products_mrp" CHECK (mrp >= 0 AND selling_price <= mrp)`);
    await q.query(`ALTER TABLE "product_barcodes" ADD CONSTRAINT "FK_08e75dc13a9057314738f004496" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "product_lots" ADD CONSTRAINT "FK_2bd2e69cea010a598c9b6108193" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "lot_stocks" ADD CONSTRAINT "FK_5851bc21d708656b38da835b5a0" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "lot_stocks" ADD CONSTRAINT "FK_d5c9091649d8782c8a404742669" FOREIGN KEY ("lot_id") REFERENCES "product_lots"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // ---- existing barcodes become primary barcode records
    await q.query(
      `INSERT INTO product_barcodes (product_id, barcode, kind, is_primary, created_at)
       SELECT id, barcode, 'MANUFACTURER', true, created_at FROM products WHERE barcode IS NOT NULL`,
    );

    // ---- existing stock goes into a legacy default lot per product, with no expiry
    await q.query(
      `INSERT INTO product_lots (product_id, lot_no, is_default, source, note)
       SELECT DISTINCT product_id, 'DEFAULT', true, 'LEGACY', 'Stock held before lot tracking was introduced; no lot number or expiry date was recorded'
         FROM branch_stocks WHERE quantity > 0`,
    );
    await q.query(
      `INSERT INTO lot_stocks (branch_id, product_id, lot_id, quantity)
       SELECT bs.branch_id, bs.product_id, l.id, bs.quantity
         FROM branch_stocks bs JOIN product_lots l ON l.product_id = bs.product_id AND l.is_default WHERE bs.quantity > 0`,
    );
    const mismatch: { n: string }[] = await q.query(
      `SELECT COUNT(*) AS n FROM branch_stocks bs
        WHERE bs.quantity <> COALESCE((SELECT SUM(ls.quantity) FROM lot_stocks ls WHERE ls.branch_id = bs.branch_id AND ls.product_id = bs.product_id), 0)`,
    );
    if (Number(mismatch[0].n) > 0) throw new Error(`Lot stock does not add up to branch stock for ${mismatch[0].n} product/branch rows`);

    // ---- lots must always add up to the branch stock
    await q.query(`
      CREATE FUNCTION afps_check_lot_stock() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE branch_qty numeric; lot_qty numeric;
      BEGIN
        SELECT quantity INTO branch_qty FROM branch_stocks WHERE branch_id = NEW.branch_id AND product_id = NEW.product_id;
        SELECT COALESCE(SUM(quantity), 0) INTO lot_qty FROM lot_stocks WHERE branch_id = NEW.branch_id AND product_id = NEW.product_id;
        IF COALESCE(branch_qty, 0) <> lot_qty THEN
          RAISE EXCEPTION 'Lot stock % does not add up to the branch stock %. Stock changes only through stock movements.', lot_qty, COALESCE(branch_qty, 0)
            USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_branch_stocks_lots AFTER INSERT OR UPDATE ON branch_stocks
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_lot_stock()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_lot_stocks_total AFTER INSERT OR UPDATE ON lot_stocks
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_lot_stock()`,
    );

    // ---- new permissions; Managers keep seeing cost (they could before) and may correct lot details
    await q.query(
      `INSERT INTO permissions (code, module, action, description) VALUES
         ('products.cost_view', 'products', 'cost_view', 'See Cost Price, average cost and stock value'),
         ('products.tax_edit', 'products', 'tax_edit', 'Configure product tax / VAT'),
         ('products.barcode_manage', 'products', 'barcode_manage', 'Add, generate, edit and remove product barcodes'),
         ('inventory.lot_manage', 'inventory', 'lot_manage', 'Correct lot details (expiry date, notes)')
       ON CONFLICT (code) DO NOTHING`,
    );
    await q.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
        WHERE r.code = 'MANAGER' AND p.code IN ('products.cost_view', 'inventory.lot_manage')
       ON CONFLICT DO NOTHING`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM role_permissions rp USING permissions p WHERE rp.permission_id = p.id AND p.code IN ('products.cost_view','products.tax_edit','products.barcode_manage','inventory.lot_manage')`);
    await q.query(`DELETE FROM permissions WHERE code IN ('products.cost_view','products.tax_edit','products.barcode_manage','inventory.lot_manage')`);
    await q.query(`DROP TRIGGER IF EXISTS trg_lot_stocks_total ON lot_stocks`);
    await q.query(`DROP TRIGGER IF EXISTS trg_branch_stocks_lots ON branch_stocks`);
    await q.query(`DROP FUNCTION IF EXISTS afps_check_lot_stock()`);
    await q.query(`ALTER TABLE "lot_stocks" DROP CONSTRAINT "FK_d5c9091649d8782c8a404742669"`);
    await q.query(`ALTER TABLE "lot_stocks" DROP CONSTRAINT "FK_5851bc21d708656b38da835b5a0"`);
    await q.query(`ALTER TABLE "product_lots" DROP CONSTRAINT "FK_2bd2e69cea010a598c9b6108193"`);
    await q.query(`ALTER TABLE "product_barcodes" DROP CONSTRAINT "FK_08e75dc13a9057314738f004496"`);
    await q.query(`ALTER TABLE "products" DROP CONSTRAINT "chk_products_mrp"`);
    await q.query(`ALTER TABLE "products" DROP CONSTRAINT "chk_products_tax"`);
    await q.query(`ALTER TABLE "products" DROP CONSTRAINT "chk_products_expiry"`);
    await q.query(`DROP INDEX "public"."uq_products_code"`);
    await q.query(`ALTER TABLE "purchase_invoice_items" DROP COLUMN "lot_id"`);
    await q.query(`ALTER TABLE "stock_adjustment_items" DROP COLUMN "expiry_date"`);
    await q.query(`ALTER TABLE "stock_adjustment_items" DROP COLUMN "lot_no"`);
    await q.query(`ALTER TABLE "stock_adjustment_items" DROP COLUMN "lot_id"`);
    await q.query(`ALTER TABLE "stock_movements" DROP COLUMN "lot_id"`);
    await q.query(`ALTER TABLE "sales_invoice_items" DROP COLUMN "tax_type"`);
    await q.query(`ALTER TABLE "sales_invoice_items" DROP COLUMN "mrp"`);
    await q.query(`ALTER TABLE "sales_invoice_items" DROP COLUMN "lot_expiry"`);
    await q.query(`ALTER TABLE "sales_invoice_items" DROP COLUMN "lot_no"`);
    await q.query(`ALTER TABLE "sales_invoice_items" DROP COLUMN "lot_id"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP COLUMN "savings_total"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "track_expiry"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "track_lots"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "tax_type"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "mrp"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "product_code"`);
    await q.query(`DROP TABLE "lot_stocks"`);
    await q.query(`DROP TABLE "product_lots"`);
    await q.query(`DROP TABLE "product_barcodes"`);
  }
}
