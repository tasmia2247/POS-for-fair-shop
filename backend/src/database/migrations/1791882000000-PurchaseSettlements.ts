import { MigrationInterface, QueryRunner } from 'typeorm';
import { D, Decimal, money } from '../../common/decimal.js';

/**
 * Purchases know what is still owed on them.
 *
 * A vendor payment made after a purchase reduced the vendor's balance (ledger, Accounts
 * Payable and cashbook were always right) but was never applied to the purchase itself, so
 * Purchase History went on showing the due of the day the goods were received.
 *
 *  - purchase_settlements   how each later reduction of the payable — a vendor payment, a
 *                           return credit, vendor credit used by a new purchase — was applied
 *                           to individual purchases. Append-only.
 *  - purchase_invoices.due_settled   the total applied to the purchase; the database checks
 *                           at commit that it equals the purchase's settlement rows, and
 *                           that it never exceeds the initial due.
 *  - idempotency keys on purchases and vendor payments (a repeated request posts once).
 *  - permission dashboard.history (dashboard figures for other dates, months and years).
 *
 * Existing data: nothing is deleted or re-dated and no ledger, journal, cashbook or payment
 * row is modified. The vendor ledger already on file is replayed in order and its later
 * payments and return credits are allocated to the purchases exactly as new entries are —
 * the paying branch's oldest open purchase first — producing new settlement rows only.
 */
export class PurchaseSettlements1791882000000 implements MigrationInterface {
  name = 'PurchaseSettlements1791882000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "purchase_settlements" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "purchase_invoice_id" uuid NOT NULL, "vendor_id" uuid NOT NULL, "vendor_transaction_id" uuid NOT NULL, "vendor_payment_id" uuid, "type" character varying(20) NOT NULL, "amount" numeric(14,2) NOT NULL, "business_date" date NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "chk_ps_amount" CHECK (amount <> 0), CONSTRAINT "chk_ps_type" CHECK (type IN ('PAYMENT','RETURN_CREDIT','CREDIT_APPLIED')), CONSTRAINT "PK_941039144e5fd1a75214b471521" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "idx_ps_transaction" ON "purchase_settlements"  ("vendor_transaction_id") `);
    await q.query(`CREATE INDEX "idx_ps_purchase" ON "purchase_settlements"  ("purchase_invoice_id") `);
    await q.query(`ALTER TABLE "purchase_invoices" ADD "due_settled" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`ALTER TABLE "purchase_invoices" ADD "idempotency_key" character varying(80)`);
    await q.query(`ALTER TABLE "vendor_payments" ADD "idempotency_key" character varying(80)`);
    await q.query(`CREATE UNIQUE INDEX "uq_purchase_invoices_idem" ON "purchase_invoices"  ("idempotency_key") WHERE idempotency_key IS NOT NULL`);
    await q.query(`CREATE UNIQUE INDEX "uq_vendor_payments_idem" ON "vendor_payments"  ("idempotency_key") WHERE idempotency_key IS NOT NULL`);
    await q.query(`ALTER TABLE "purchase_invoices" ADD CONSTRAINT "chk_purchase_invoices_due_settled" CHECK (due_settled >= 0 AND due_settled <= vendor_amount - paid_amount)`);
    await q.query(`ALTER TABLE "purchase_settlements" ADD CONSTRAINT "FK_3fb14becc0d7ab9a256df49ba39" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "purchase_settlements" ADD CONSTRAINT "FK_e4911c953fe5bfa35c33bc53d4e" FOREIGN KEY ("vendor_transaction_id") REFERENCES "vendor_transactions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // A posted purchase may now also change its settled amount — and still nothing else.
    await q.query(`DROP TRIGGER trg_purchase_invoices_restrict ON "purchase_invoices"`);
    await q.query(
      `CREATE TRIGGER trg_purchase_invoices_restrict BEFORE UPDATE ON "purchase_invoices"
         FOR EACH ROW EXECUTE FUNCTION afps_restrict_update('status', 'returned_total', 'due_settled')`,
    );

    await this.allocateHistory(q);

    // Settlement entries are append-only, and a purchase's settled amount is always their sum.
    await q.query(
      `CREATE TRIGGER trg_purchase_settlements_immutable BEFORE UPDATE OR DELETE ON "purchase_settlements"
         FOR EACH ROW EXECUTE FUNCTION afps_forbid_mutation()`,
    );
    await q.query(`
      CREATE FUNCTION afps_check_purchase_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE purchase uuid; recorded numeric; settled numeric;
      BEGIN
        IF TG_TABLE_NAME = 'purchase_invoices' THEN purchase := NEW.id; ELSE purchase := NEW.purchase_invoice_id; END IF;
        SELECT due_settled INTO recorded FROM purchase_invoices WHERE id = purchase;
        SELECT COALESCE(SUM(amount), 0) INTO settled FROM purchase_settlements WHERE purchase_invoice_id = purchase;
        IF recorded IS DISTINCT FROM settled THEN
          RAISE EXCEPTION 'Purchase settled amount % does not match its settlement entries %. Purchase dues change only through vendor ledger entries.',
            COALESCE(recorded::text, 'missing'), settled USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_purchase_settlements_total AFTER INSERT ON purchase_settlements
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_purchase_settlement()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_purchase_invoices_settlement AFTER INSERT OR UPDATE OF due_settled ON purchase_invoices
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_purchase_settlement()`,
    );

    // Dashboard history (other dates, monthly and yearly summaries): for every role that can
    // see the dashboard today — never for Salesmen, who only get today's summary.
    await q.query(
      `INSERT INTO permissions (code, module, action, description) VALUES
         ('dashboard.history', 'dashboard', 'history', 'Dashboard for other dates: daily, monthly and yearly summaries')
       ON CONFLICT (code) DO NOTHING`,
    );
    await q.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT rp.role_id, h.id FROM role_permissions rp
         JOIN permissions v ON v.id = rp.permission_id AND v.code = 'dashboard.view'
         JOIN roles r ON r.id = rp.role_id AND r.code <> 'SALESMAN'
         CROSS JOIN permissions h WHERE h.code = 'dashboard.history'
       ON CONFLICT DO NOTHING`,
    );
  }

  /**
   * Replays each vendor's ledger in the order it was written and applies it to the purchases
   * as new entries are applied:
   *  - a payment made with a purchase is that purchase's initial payment (already on it);
   *  - a later payment settles the paying branch's oldest open purchase first, then the
   *    vendor's purchases at other branches;
   *  - a return credited by the vendor comes off the returned purchase, and what that
   *    purchase no longer owes moves to the vendor's other open purchases;
   *  - credit still unused is taken up by the vendor's next purchase.
   * A return that the vendor refunded leaves the payable — and so every purchase — unchanged.
   */
  private async allocateHistory(q: QueryRunner): Promise<void> {
    const vendors: { vendor_id: string }[] = await q.query(`SELECT DISTINCT vendor_id FROM vendor_transactions`);
    for (const { vendor_id: vendorId } of vendors) {
      const purchases: { id: string; branch_id: string; initial_due: string; created_at: Date }[] = await q.query(
        `SELECT id, branch_id, (vendor_amount - paid_amount) AS initial_due, created_at FROM purchase_invoices WHERE vendor_id = $1 ORDER BY created_at, purchase_no`, [vendorId]);
      const state = purchases.map((p) => ({ id: p.id, branchId: p.branch_id, at: p.created_at.getTime(), due: D(p.initial_due), settled: D(0) }));
      const open = (p: (typeof state)[number]) => Decimal.max(p.due.minus(p.settled), 0);
      const txns: { id: string; type: string; amount: string; reference_type: string; reference_id: string | null; branch_id: string; business_date: string; created_at: Date; returned_purchase: string | null; refunded: boolean }[] = await q.query(
        `SELECT t.id, t.type, t.amount, t.reference_type, t.reference_id, t.branch_id, t.business_date::text, t.created_at, r.purchase_invoice_id AS returned_purchase,
                EXISTS (SELECT 1 FROM vendor_transactions x WHERE x.vendor_id = t.vendor_id AND x.type = 'REFUND' AND x.reference_id = t.reference_id) AS refunded
           FROM vendor_transactions t LEFT JOIN purchase_returns r ON t.type = 'PURCHASE_RETURN' AND r.id = t.reference_id
          WHERE t.vendor_id = $1 ORDER BY t.created_at, t.id`, [vendorId]);
      let credit = D(0);
      for (const t of txns) {
        const record = async (p: (typeof state)[number], value: Decimal, type: string, paymentId: string | null) => {
          p.settled = p.settled.plus(value);
          await q.query(
            `INSERT INTO purchase_settlements (purchase_invoice_id, vendor_id, vendor_transaction_id, vendor_payment_id, type, amount, business_date, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [p.id, vendorId, t.id, paymentId, type, money(value), t.business_date, t.created_at]);
        };
        /** The entry's own branch first, then the others; oldest first within each. Returns what could not be placed. */
        const spread = async (value: Decimal, type: string, paymentId: string | null, except?: string) => {
          let left = value;
          const order = [...state.filter((p) => p.branchId === t.branch_id), ...state.filter((p) => p.branchId !== t.branch_id)];
          for (const p of order) {
            if (left.lessThanOrEqualTo(0)) break;
            if (p.id === except || p.at > t.created_at.getTime() || open(p).lessThanOrEqualTo(0)) continue;
            const used = Decimal.min(open(p), left);
            await record(p, used, type, paymentId);
            left = left.minus(used);
          }
          return left;
        };
        if (t.type === 'PURCHASE') {
          const p = state.find((x) => x.id === t.reference_id);
          if (p && credit.greaterThan(0) && open(p).greaterThan(0)) {
            const used = Decimal.min(credit, open(p));
            await record(p, used, 'CREDIT_APPLIED', null);
            credit = credit.minus(used);
          }
        } else if (t.type === 'PAYMENT' && t.reference_type === 'VENDOR_PAYMENT') {
          await spread(D(t.amount).abs(), 'PAYMENT', t.reference_id);
        } else if (t.type === 'PURCHASE_RETURN' && !t.refunded) {
          let left = D(t.amount).abs();
          const own = state.find((x) => x.id === t.returned_purchase);
          if (own && open(own).greaterThan(0)) {
            const used = Decimal.min(open(own), left);
            await record(own, used, 'RETURN_CREDIT', null);
            left = left.minus(used);
          }
          credit = credit.plus(await spread(left, 'RETURN_CREDIT', null, own?.id));
        }
      }
      for (const p of state) {
        if (p.settled.greaterThan(0)) await q.query(`UPDATE purchase_invoices SET due_settled = $2 WHERE id = $1`, [p.id, money(p.settled)]);
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM role_permissions rp USING permissions p WHERE rp.permission_id = p.id AND p.code = 'dashboard.history'`);
    await q.query(`DELETE FROM permissions WHERE code = 'dashboard.history'`);
    await q.query(`DROP TRIGGER IF EXISTS trg_purchase_invoices_settlement ON purchase_invoices`);
    await q.query(`DROP TRIGGER IF EXISTS trg_purchase_settlements_total ON purchase_settlements`);
    await q.query(`DROP FUNCTION IF EXISTS afps_check_purchase_settlement()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_purchase_settlements_immutable ON purchase_settlements`);
    await q.query(`ALTER TABLE "purchase_settlements" DROP CONSTRAINT "FK_e4911c953fe5bfa35c33bc53d4e"`);
    await q.query(`ALTER TABLE "purchase_settlements" DROP CONSTRAINT "FK_3fb14becc0d7ab9a256df49ba39"`);
    await q.query(`ALTER TABLE "purchase_invoices" DROP CONSTRAINT "chk_purchase_invoices_due_settled"`);
    await q.query(`DROP INDEX "public"."uq_vendor_payments_idem"`);
    await q.query(`DROP INDEX "public"."uq_purchase_invoices_idem"`);
    await q.query(`ALTER TABLE "vendor_payments" DROP COLUMN "idempotency_key"`);
    await q.query(`ALTER TABLE "purchase_invoices" DROP COLUMN "idempotency_key"`);
    await q.query(`DROP TRIGGER trg_purchase_invoices_restrict ON "purchase_invoices"`);
    await q.query(`ALTER TABLE "purchase_invoices" DROP COLUMN "due_settled"`);
    await q.query(
      `CREATE TRIGGER trg_purchase_invoices_restrict BEFORE UPDATE ON "purchase_invoices"
         FOR EACH ROW EXECUTE FUNCTION afps_restrict_update('status', 'returned_total')`,
    );
    await q.query(`DROP INDEX "public"."idx_ps_purchase"`);
    await q.query(`DROP INDEX "public"."idx_ps_transaction"`);
    await q.query(`DROP TABLE "purchase_settlements"`);
  }
}
