import type { MigrationInterface, QueryRunner } from 'typeorm';
import { D, Decimal, money } from '../../common/decimal.js';

/**
 * Per-invoice due settlement, and the cashbook access rules.
 *  1. Each invoice records how much of its due was settled after checkout
 *     (sales_invoices.due_settled) and by which ledger entry (invoice_due_settlements), so
 *     Sales History can show what is still owed on an invoice. Collections, salary
 *     deductions and credit adjustments settle the oldest open invoice first.
 *  2. Existing history is allocated the same way — nothing posted is rewritten; only the new
 *     settled column of existing invoices is filled in.
 *  3. The database checks at COMMIT that an invoice's settled amount equals its settlement
 *     rows, and that an employee's open invoices never exceed the employee's balance.
 *  4. Cashbook and cash-reconciliation permissions are removed from the Salesman role, and
 *     the retired "require a cash session" setting is dropped.
 */
export class DueSettlementAndCashbook1791781879269 implements MigrationInterface {
  name = 'DueSettlementAndCashbook1791781879269';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "invoice_due_settlements" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "invoice_id" uuid NOT NULL, "employee_id" uuid NOT NULL, "due_transaction_id" uuid NOT NULL, "amount" numeric(14,2) NOT NULL, "business_date" date NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "chk_ids_amount" CHECK (amount <> 0), CONSTRAINT "PK_30a2b5a9228746915ed50992882" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "idx_ids_transaction" ON "invoice_due_settlements"  ("due_transaction_id") `);
    await q.query(`CREATE INDEX "idx_ids_invoice" ON "invoice_due_settlements"  ("invoice_id") `);
    await q.query(`ALTER TABLE "sales_invoices" ADD "due_settled" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(`ALTER TABLE "sales_invoices" ADD CONSTRAINT "chk_sales_invoices_due_settled" CHECK (due_settled >= 0 AND due_reversed >= 0 AND due_reversed + due_settled <= due_amount)`);
    await q.query(`ALTER TABLE "invoice_due_settlements" ADD CONSTRAINT "FK_599518f19bac5ceb6d4ad1d52d2" FOREIGN KEY ("invoice_id") REFERENCES "sales_invoices"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "invoice_due_settlements" ADD CONSTRAINT "FK_58f2e7f6c8c773cfa05fe579031" FOREIGN KEY ("due_transaction_id") REFERENCES "employee_due_transactions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // A posted invoice may now also record settlement of its due; everything else stays locked.
    await q.query(`DROP TRIGGER trg_sales_invoices_restrict ON "sales_invoices"`);
    await q.query(
      `CREATE TRIGGER trg_sales_invoices_restrict BEFORE UPDATE ON "sales_invoices"
         FOR EACH ROW EXECUTE FUNCTION afps_restrict_update('status', 'returned_total', 'due_reversed', 'due_settled')`,
    );

    await this.allocateHistory(q);

    await q.query(
      `CREATE TRIGGER trg_invoice_due_settlements_immutable BEFORE UPDATE OR DELETE ON "invoice_due_settlements"
         FOR EACH ROW EXECUTE FUNCTION afps_forbid_mutation()`,
    );
    await q.query(`
      CREATE FUNCTION afps_check_invoice_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE invoice uuid; recorded numeric; settled numeric;
      BEGIN
        IF TG_TABLE_NAME = 'sales_invoices' THEN invoice := NEW.id; ELSE invoice := NEW.invoice_id; END IF;
        SELECT due_settled INTO recorded FROM sales_invoices WHERE id = invoice;
        SELECT COALESCE(SUM(amount), 0) INTO settled FROM invoice_due_settlements WHERE invoice_id = invoice;
        IF recorded IS DISTINCT FROM settled THEN
          RAISE EXCEPTION 'Invoice settled amount % does not match its settlement entries %. Invoice dues change only through due ledger entries.',
            COALESCE(recorded::text, 'missing'), settled USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_invoice_due_settlements_total AFTER INSERT ON invoice_due_settlements
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_invoice_settlement()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_sales_invoices_settlement AFTER UPDATE OF due_settled ON sales_invoices
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_invoice_settlement()`,
    );
    // The balance check now also covers invoices: what is open on an employee's invoices can
    // never be more than the employee owes.
    await q.query(`
      CREATE OR REPLACE FUNCTION afps_check_due_balance() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cached numeric; ledger numeric; open_invoices numeric;
      BEGIN
        SELECT current_due INTO cached FROM employee_credit_accounts WHERE employee_id = NEW.employee_id;
        SELECT COALESCE(SUM(amount), 0) INTO ledger FROM employee_due_transactions WHERE employee_id = NEW.employee_id;
        IF cached IS DISTINCT FROM ledger THEN
          RAISE EXCEPTION 'Employee balance % does not match the due ledger total %. Balances change only through due ledger entries.',
            COALESCE(cached::text, 'missing'), ledger USING ERRCODE = 'P0001';
        END IF;
        SELECT COALESCE(SUM(due_amount - due_reversed - due_settled), 0) INTO open_invoices FROM sales_invoices WHERE employee_id = NEW.employee_id;
        IF open_invoices > cached THEN
          RAISE EXCEPTION 'Open invoice due % exceeds the employee balance %.', open_invoices, cached USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);

    // Cashbook and cash reconciliation are closed to the Salesman role.
    await q.query(
      `DELETE FROM role_permissions rp USING roles r, permissions p
        WHERE rp.role_id = r.id AND rp.permission_id = p.id AND r.code = 'SALESMAN' AND p.module IN ('cash', 'day_close')`,
    );
    await q.query(`DELETE FROM system_settings WHERE key = 'pos.require_cash_session'`);
  }

  /**
   * Replays each employee's due ledger in order and allocates it to invoices exactly as new
   * entries are allocated: a sale opens due on its invoice; a return reverses due on its
   * invoice and moves any collection money that had paid for the returned goods to the
   * employee's other invoices; a collection, salary deduction or credit adjustment settles
   * the oldest open invoice first. Whatever no invoice can take belongs to a balance without
   * an invoice (a debit adjustment).
   */
  private async allocateHistory(q: QueryRunner): Promise<void> {
    const employees: { employee_id: string }[] = await q.query(`SELECT DISTINCT employee_id FROM employee_due_transactions`);
    for (const { employee_id: employeeId } of employees) {
      const invoices: { id: string; due_amount: string; created_at: Date }[] = await q.query(
        `SELECT id, due_amount, created_at FROM sales_invoices WHERE employee_id = $1 AND due_amount > 0 ORDER BY created_at, invoice_no`, [employeeId]);
      const state = invoices.map((i) => ({ id: i.id, at: i.created_at.getTime(), due: D(i.due_amount), reversed: D(0), settled: D(0) }));
      const open = (i: (typeof state)[number]) => Decimal.max(i.due.minus(i.reversed).minus(i.settled), 0);
      const txns: { id: string; type: string; amount: string; business_date: string; created_at: Date; invoice_id: string | null }[] = await q.query(
        `SELECT t.id, t.type, t.amount, t.business_date::text, t.created_at, r.invoice_id
           FROM employee_due_transactions t LEFT JOIN sales_returns r ON t.type = 'SALE_RETURN' AND r.id = t.reference_id
          WHERE t.employee_id = $1 ORDER BY t.created_at, t.id`, [employeeId]);
      for (const t of txns) {
        const amount = D(t.amount);
        if (amount.greaterThanOrEqualTo(0)) continue;
        const record = async (inv: (typeof state)[number], value: Decimal) => {
          inv.settled = inv.settled.plus(value);
          await q.query(
            `INSERT INTO invoice_due_settlements (invoice_id, employee_id, due_transaction_id, amount, business_date, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
            [inv.id, employeeId, t.id, money(value), t.business_date, t.created_at]);
        };
        const settleOldestFirst = async (value: Decimal, except?: string) => {
          let left = value;
          for (const inv of state) {
            if (left.lessThanOrEqualTo(0)) break;
            if (inv.id === except || inv.at > t.created_at.getTime() || open(inv).lessThanOrEqualTo(0)) continue;
            const used = Decimal.min(open(inv), left);
            await record(inv, used);
            left = left.minus(used);
          }
        };
        if (t.type === 'SALE_RETURN') {
          const inv = state.find((i) => i.id === t.invoice_id);
          if (!inv) continue;
          const reversal = amount.abs();
          const moved = Decimal.min(reversal.minus(Decimal.min(reversal, open(inv))), inv.settled);
          inv.reversed = inv.reversed.plus(reversal);
          if (moved.greaterThan(0)) {
            await record(inv, moved.negated());
            await settleOldestFirst(moved, inv.id);
          }
        } else {
          await settleOldestFirst(amount.abs());
        }
      }
      for (const inv of state) {
        if (!inv.settled.isZero()) await q.query(`UPDATE sales_invoices SET due_settled = $2 WHERE id = $1`, [inv.id, money(inv.settled)]);
      }
    }
    // Refuse to continue unless the result agrees with the posted invoices and every employee balance.
    const wrong: { what: string }[] = await q.query(
      `SELECT 'invoice ' || i.invoice_no || ': settled ' || i.due_settled || ' vs entries ' || COALESCE(x.total, 0) AS what
         FROM sales_invoices i LEFT JOIN (SELECT invoice_id, SUM(amount) AS total FROM invoice_due_settlements GROUP BY invoice_id) x ON x.invoice_id = i.id
        WHERE i.due_settled <> COALESCE(x.total, 0)
       UNION ALL
       SELECT 'employee ' || e.employee_code || ': open invoices ' || x.open_invoices || ' exceed balance ' || ca.current_due
         FROM employee_credit_accounts ca JOIN employees e ON e.id = ca.employee_id
         JOIN (SELECT employee_id, SUM(due_amount - due_reversed - due_settled) AS open_invoices FROM sales_invoices GROUP BY employee_id) x
           ON x.employee_id = ca.employee_id
        WHERE x.open_invoices > ca.current_due`,
    );
    if (wrong.length) throw new Error(`Due settlement history could not be allocated consistently: ${wrong.map((w) => w.what).join('; ')}`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Role grants removed by up() are not restored: re-tick them in Roles & Permissions if needed.
    await q.query(`
      CREATE OR REPLACE FUNCTION afps_check_due_balance() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cached numeric; ledger numeric;
      BEGIN
        SELECT current_due INTO cached FROM employee_credit_accounts WHERE employee_id = NEW.employee_id;
        SELECT COALESCE(SUM(amount), 0) INTO ledger FROM employee_due_transactions WHERE employee_id = NEW.employee_id;
        IF cached IS DISTINCT FROM ledger THEN
          RAISE EXCEPTION 'Employee balance % does not match the due ledger total %. Balances change only through due ledger entries.',
            COALESCE(cached::text, 'missing'), ledger USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);
    await q.query(`DROP TRIGGER IF EXISTS trg_sales_invoices_settlement ON sales_invoices`);
    await q.query(`DROP TRIGGER IF EXISTS trg_invoice_due_settlements_total ON invoice_due_settlements`);
    await q.query(`DROP FUNCTION IF EXISTS afps_check_invoice_settlement()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_invoice_due_settlements_immutable ON invoice_due_settlements`);
    await q.query(`DROP TRIGGER trg_sales_invoices_restrict ON "sales_invoices"`);
    await q.query(
      `CREATE TRIGGER trg_sales_invoices_restrict BEFORE UPDATE ON "sales_invoices"
         FOR EACH ROW EXECUTE FUNCTION afps_restrict_update('status', 'returned_total', 'due_reversed')`,
    );
    await q.query(`ALTER TABLE "invoice_due_settlements" DROP CONSTRAINT "FK_58f2e7f6c8c773cfa05fe579031"`);
    await q.query(`ALTER TABLE "invoice_due_settlements" DROP CONSTRAINT "FK_599518f19bac5ceb6d4ad1d52d2"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP CONSTRAINT "chk_sales_invoices_due_settled"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP COLUMN "due_settled"`);
    await q.query(`DROP INDEX "public"."idx_ids_invoice"`);
    await q.query(`DROP INDEX "public"."idx_ids_transaction"`);
    await q.query(`DROP TABLE "invoice_due_settlements"`);
  }
}
