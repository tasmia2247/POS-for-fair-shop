import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Product exchange on sales returns.
 *
 * A sales return may now be paired with a replacement sale in a single transaction, so a
 * customer can swap goods for other goods and settle only the net difference. The pure
 * return workflow is untouched — this adds optional columns and widens the kind check.
 *
 *  - sales_return_items.condition     SELLABLE (goes back into saleable stock, as today) or
 *                                     DAMAGED (does not re-enter sellable stock; the item's
 *                                     cost is posted to Inventory Loss and the lot is not
 *                                     restocked). Default SELLABLE preserves history.
 *  - sales_returns.kind               widened to accept 'EXCHANGE' alongside RETURN/CANCELLATION.
 *  - sales_returns.exchange_total     replacement sale value (0 for pure returns).
 *  - sales_returns.difference_amount  signed net = exchange_total − total. Positive = customer
 *                                     paid extra at exchange time; negative = customer was
 *                                     refunded; zero = even swap.
 *  - sales_returns.replacement_invoice_id   points to the SalesInvoice created for the
 *                                     replacement goods (null for pure returns).
 *  - sales_invoices.exchanged_from_return_id  reverse pointer on the replacement invoice.
 *  - permission sales_returns.exchange grants the right to run an exchange. Super Admin
 *                                     always has it; Managers inherit it by default.
 *
 * No existing row is modified: the new columns default to 0/null for every historical
 * return and invoice, and the kind check is widened, never narrowed.
 */
export class SalesExchange1792000000000 implements MigrationInterface {
  name = 'SalesExchange1792000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "sales_return_items" ADD "condition" character varying(20) NOT NULL DEFAULT 'SELLABLE'`);
    await q.query(`ALTER TABLE "sales_return_items" ADD CONSTRAINT "chk_sri_condition" CHECK (condition IN ('SELLABLE','DAMAGED'))`);

    await q.query(`ALTER TABLE "sales_returns" DROP CONSTRAINT "chk_sales_returns_kind"`);
    await q.query(`ALTER TABLE "sales_returns" ADD CONSTRAINT "chk_sales_returns_kind" CHECK (kind IN ('RETURN','CANCELLATION','EXCHANGE'))`);
    await q.query(`ALTER TABLE "sales_returns" ADD "exchange_total" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`ALTER TABLE "sales_returns" ADD "difference_amount" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`ALTER TABLE "sales_returns" ADD "replacement_invoice_id" uuid`);
    // Exchange rows must carry an exchange total and a replacement invoice; non-exchange rows must not.
    await q.query(
      `ALTER TABLE "sales_returns" ADD CONSTRAINT "chk_sales_returns_exchange" CHECK (
         (kind = 'EXCHANGE' AND exchange_total > 0 AND replacement_invoice_id IS NOT NULL)
         OR (kind <> 'EXCHANGE' AND exchange_total = 0 AND difference_amount = 0 AND replacement_invoice_id IS NULL))`,
    );

    await q.query(`ALTER TABLE "sales_invoices" ADD "exchanged_from_return_id" uuid`);
    // One side of this circular reference (replacement_invoice_id ↔ exchanged_from_return_id) must
    // be deferred, otherwise an exchange cannot insert both sides in a single transaction. The
    // replacement SalesInvoice is inserted first with its return pointer; the FK check happens at
    // COMMIT, by which time the sales_returns row exists.
    await q.query(
      `ALTER TABLE "sales_returns" ADD CONSTRAINT "FK_sales_returns_replacement" FOREIGN KEY ("replacement_invoice_id")
         REFERENCES "sales_invoices"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await q.query(
      `ALTER TABLE "sales_invoices" ADD CONSTRAINT "FK_sales_invoices_from_return" FOREIGN KEY ("exchanged_from_return_id")
         REFERENCES "sales_returns"("id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await q.query(`CREATE INDEX "idx_sales_returns_replacement" ON "sales_returns" ("replacement_invoice_id") WHERE replacement_invoice_id IS NOT NULL`);
    await q.query(`CREATE INDEX "idx_sales_invoices_from_return" ON "sales_invoices" ("exchanged_from_return_id") WHERE exchanged_from_return_id IS NOT NULL`);

    await q.query(
      `INSERT INTO permissions (code, module, action, description) VALUES
         ('sales_returns.exchange', 'sales_returns', 'exchange', 'Exchange returned items for replacement products')
       ON CONFLICT (code) DO NOTHING`,
    );
    // Super Admin always holds every permission by role, but seeded role_permissions are per-code —
    // give the exchange right to every role that already has sales_returns.create.
    await q.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT rp.role_id, h.id FROM role_permissions rp
         JOIN permissions v ON v.id = rp.permission_id AND v.code = 'sales_returns.create'
         CROSS JOIN permissions h WHERE h.code = 'sales_returns.exchange'
       ON CONFLICT DO NOTHING`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'sales_returns.exchange')`,
    );
    await q.query(`DELETE FROM permissions WHERE code = 'sales_returns.exchange'`);
    await q.query(`DROP INDEX "idx_sales_invoices_from_return"`);
    await q.query(`DROP INDEX "idx_sales_returns_replacement"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP CONSTRAINT "FK_sales_invoices_from_return"`);
    await q.query(`ALTER TABLE "sales_returns" DROP CONSTRAINT "FK_sales_returns_replacement"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP COLUMN "exchanged_from_return_id"`);
    await q.query(`ALTER TABLE "sales_returns" DROP CONSTRAINT "chk_sales_returns_exchange"`);
    await q.query(`ALTER TABLE "sales_returns" DROP COLUMN "replacement_invoice_id"`);
    await q.query(`ALTER TABLE "sales_returns" DROP COLUMN "difference_amount"`);
    await q.query(`ALTER TABLE "sales_returns" DROP COLUMN "exchange_total"`);
    await q.query(`ALTER TABLE "sales_returns" DROP CONSTRAINT "chk_sales_returns_kind"`);
    await q.query(`ALTER TABLE "sales_returns" ADD CONSTRAINT "chk_sales_returns_kind" CHECK (kind IN ('RETURN','CANCELLATION'))`);
    await q.query(`ALTER TABLE "sales_return_items" DROP CONSTRAINT "chk_sri_condition"`);
    await q.query(`ALTER TABLE "sales_return_items" DROP COLUMN "condition"`);
  }
}
