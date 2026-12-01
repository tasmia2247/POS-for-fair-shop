import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Invoice settlement and employee-due integrity.
 *  1. Invoices record the change handed back; cash payments record what was tendered.
 *     Existing rows keep their values (no change was recorded before, so it is 0 / unknown).
 *  2. A source document can be charged to the due ledger, and posted to the general ledger,
 *     only once — duplicate postings are refused by unique indexes.
 *  3. An employee's balance must equal the sum of that employee's due ledger at COMMIT, so
 *     the balance shown on every screen can never drift from the ledger.
 * Nothing existing is rewritten: posted rows stay exactly as they are.
 */
export class InvoiceSettlement1791775223382 implements MigrationInterface {
  name = 'InvoiceSettlement1791775223382';

  public async up(q: QueryRunner): Promise<void> {
    // Refuse to install the guards over data that already breaks them, rather than hide it.
    const drift: { employee_code: string }[] = await q.query(
      `SELECT e.employee_code FROM employee_credit_accounts ca JOIN employees e ON e.id = ca.employee_id
        WHERE ca.current_due <> (SELECT COALESCE(SUM(t.amount), 0) FROM employee_due_transactions t WHERE t.employee_id = ca.employee_id)`,
    );
    if (drift.length) {
      throw new Error(`Employee balances differ from the due ledger for: ${drift.map((d) => d.employee_code).join(', ')}. Resolve before migrating.`);
    }

    await q.query(`ALTER TABLE "sales_invoices" ADD "change_amount" numeric(14,2) NOT NULL DEFAULT '0'`);
    await q.query(
      `ALTER TABLE "sales_invoices" ADD CONSTRAINT "chk_sales_invoices_change" CHECK (change_amount >= 0 AND (change_amount = 0 OR due_amount = 0))`,
    );
    await q.query(`ALTER TABLE "sales_payments" ADD "tendered" numeric(14,2)`);
    await q.query(`ALTER TABLE "sales_payments" ADD CONSTRAINT "chk_sales_payments_tendered" CHECK (tendered IS NULL OR tendered >= amount)`);

    await q.query(
      `CREATE UNIQUE INDEX "uq_edt_reference" ON "employee_due_transactions" ("reference_type", "reference_id", "employee_id")
        WHERE reference_id IS NOT NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "uq_journal_entries_document" ON "journal_entries" ("reference_type", "reference_id", "branch_id")
        WHERE reference_id IS NOT NULL AND reference_type IN ('SALE','SALE_RETURN','DUE_COLLECTION','DUE_ADJUSTMENT','SALARY_DEDUCTION')`,
    );

    await q.query(`
      CREATE FUNCTION afps_check_due_balance() RETURNS trigger LANGUAGE plpgsql AS $$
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
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_employee_due_transactions_balance AFTER INSERT ON employee_due_transactions
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_due_balance()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_employee_credit_accounts_balance AFTER INSERT OR UPDATE ON employee_credit_accounts
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_due_balance()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER IF EXISTS trg_employee_credit_accounts_balance ON employee_credit_accounts`);
    await q.query(`DROP TRIGGER IF EXISTS trg_employee_due_transactions_balance ON employee_due_transactions`);
    await q.query(`DROP FUNCTION IF EXISTS afps_check_due_balance()`);
    await q.query(`DROP INDEX IF EXISTS "uq_journal_entries_document"`);
    await q.query(`DROP INDEX IF EXISTS "uq_edt_reference"`);
    await q.query(`ALTER TABLE "sales_payments" DROP CONSTRAINT "chk_sales_payments_tendered"`);
    await q.query(`ALTER TABLE "sales_payments" DROP COLUMN "tendered"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP CONSTRAINT "chk_sales_invoices_change"`);
    await q.query(`ALTER TABLE "sales_invoices" DROP COLUMN "change_amount"`);
  }
}
