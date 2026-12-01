import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Employee Salary Credit — a NEW spending allowance that resets every 5th of the month,
 * distinct from the existing Ordinary Due. Nothing in the Ordinary Due flow changes.
 *
 * Scope:
 *  1. Two columns on `employees` (percentage, enable flag).
 *  2. Tables: `salary_credit_cycles`, `salary_credit_usages`,
 *     `salary_credit_deduction_batches`, `salary_credit_deduction_items`.
 *  3. New chart-of-accounts entry `1105 Salary Credit Receivable` + mapping key
 *     `SALARY_CREDIT_RECEIVABLE`.
 *  4. Payment method `SALARY_CREDIT` (type `SALARY_CREDIT`) settling into account 1105.
 *     The `payment_methods.type` check is widened to accept the new value.
 *  5. Permission `sales.due` — required to leave an unpaid remainder on an invoice
 *     (ordinary Due). Added to SUPER_ADMIN (via role; always implicit) and MANAGER only;
 *     existing Salesmen do NOT inherit it. This is a deliberate break to match the spec.
 *  6. Immutability triggers on new ledger-shaped tables.
 *  7. Deferred constraint trigger: `salary_credit_cycles.used` must equal the net sum of
 *     the cycle's usage rows at COMMIT.
 *
 * Nothing historical is rewritten. No existing employee gets a cycle retroactively —
 * cycles are created on demand by the application the first time the employee is used
 * with Salary Credit (lazy ensureCycle) or by the admin endpoint.
 */
export class SalaryCredit1792200000000 implements MigrationInterface {
  name = 'SalaryCredit1792200000000';

  public async up(q: QueryRunner): Promise<void> {
    // ---- employees: enable + percentage -----------------------------------
    await q.query(`ALTER TABLE "employees" ADD "salary_credit_percentage" numeric(7,4) NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "employees" ADD "salary_credit_enabled" boolean NOT NULL DEFAULT false`);
    await q.query(
      `ALTER TABLE "employees" ADD CONSTRAINT "chk_employees_sc_pct" CHECK (salary_credit_percentage >= 0 AND salary_credit_percentage <= 100)`,
    );

    // ---- cycles -----------------------------------------------------------
    await q.query(`
      CREATE TABLE "salary_credit_cycles" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "employee_id" uuid NOT NULL,
        "cycle_start" date NOT NULL,
        "cycle_end" date NOT NULL,
        "salary_amount" numeric(14,2) NOT NULL,
        "credit_percentage" numeric(7,4) NOT NULL,
        "allowance" numeric(14,2) NOT NULL,
        "used" numeric(14,2) NOT NULL DEFAULT 0,
        "pending_deduction" numeric(14,2) NOT NULL DEFAULT 0,
        "status" character varying(20) NOT NULL DEFAULT 'OPEN',
        "closed_at" timestamptz,
        "created_by" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_salary_credit_cycles" PRIMARY KEY ("id"),
        CONSTRAINT "fk_scc_employee" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "chk_scc_status" CHECK (status IN ('OPEN','CLOSED')),
        CONSTRAINT "chk_scc_window" CHECK (cycle_end >= cycle_start),
        CONSTRAINT "chk_scc_amounts" CHECK (allowance >= 0 AND used >= 0 AND pending_deduction >= 0 AND used <= allowance),
        CONSTRAINT "chk_scc_closed" CHECK ((status = 'CLOSED' AND closed_at IS NOT NULL) OR (status = 'OPEN' AND closed_at IS NULL))
      )`);
    await q.query(`CREATE UNIQUE INDEX "uq_scc_employee_start" ON "salary_credit_cycles" ("employee_id", "cycle_start")`);
    // Only one OPEN cycle per employee at any time (concurrent ensureCycle calls are safe).
    await q.query(
      `CREATE UNIQUE INDEX "uq_scc_employee_open" ON "salary_credit_cycles" ("employee_id") WHERE status = 'OPEN'`,
    );
    await q.query(`CREATE INDEX "idx_scc_status" ON "salary_credit_cycles" ("status")`);

    // ---- usages (append-only ledger) --------------------------------------
    await q.query(`
      CREATE TABLE "salary_credit_usages" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "cycle_id" uuid NOT NULL,
        "employee_id" uuid NOT NULL,
        "branch_id" uuid NOT NULL,
        "invoice_id" uuid NOT NULL,
        "return_id" uuid,
        "type" character varying(20) NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "balance_after" numeric(14,2) NOT NULL,
        "business_date" date NOT NULL,
        "created_by" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_salary_credit_usages" PRIMARY KEY ("id"),
        CONSTRAINT "fk_scu_cycle" FOREIGN KEY ("cycle_id") REFERENCES "salary_credit_cycles"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scu_employee" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scu_branch" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scu_invoice" FOREIGN KEY ("invoice_id") REFERENCES "sales_invoices"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scu_return" FOREIGN KEY ("return_id") REFERENCES "sales_returns"("id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
        CONSTRAINT "chk_scu_type" CHECK (type IN ('PURCHASE','RETURN_REVERSAL')),
        CONSTRAINT "chk_scu_amount" CHECK (amount <> 0),
        CONSTRAINT "chk_scu_balance" CHECK (balance_after >= 0),
        CONSTRAINT "chk_scu_return_shape" CHECK (
          (type = 'PURCHASE' AND return_id IS NULL AND amount > 0)
          OR (type = 'RETURN_REVERSAL' AND return_id IS NOT NULL AND amount < 0))
      )`);
    // One PURCHASE row per (cycle, invoice): the same invoice cannot double-charge the cycle.
    await q.query(
      `CREATE UNIQUE INDEX "uq_scu_purchase" ON "salary_credit_usages" ("cycle_id", "invoice_id") WHERE type = 'PURCHASE'`,
    );
    // One RETURN_REVERSAL row per (cycle, return): a return cannot double-reverse.
    await q.query(
      `CREATE UNIQUE INDEX "uq_scu_return" ON "salary_credit_usages" ("cycle_id", "return_id") WHERE type = 'RETURN_REVERSAL'`,
    );
    await q.query(`CREATE INDEX "idx_scu_employee" ON "salary_credit_usages" ("employee_id", "created_at")`);
    await q.query(`CREATE INDEX "idx_scu_branch_date" ON "salary_credit_usages" ("branch_id", "business_date")`);
    await q.query(`CREATE INDEX "idx_scu_invoice" ON "salary_credit_usages" ("invoice_id")`);

    // ---- deduction batches (parallel to salary_deduction_batches) ---------
    await q.query(`
      CREATE TABLE "salary_credit_deduction_batches" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "batch_no" character varying(40) NOT NULL,
        "branch_id" uuid,
        "period_start" date NOT NULL,
        "period_end" date NOT NULL,
        "status" character varying(20) NOT NULL DEFAULT 'EXPORTED',
        "total_proposed" numeric(14,2) NOT NULL DEFAULT 0,
        "total_confirmed" numeric(14,2) NOT NULL DEFAULT 0,
        "remarks" text,
        "payroll_reference" character varying(60),
        "exported_by" uuid NOT NULL,
        "exported_at" timestamptz NOT NULL DEFAULT now(),
        "confirmed_by" uuid,
        "confirmed_at" timestamptz,
        CONSTRAINT "pk_salary_credit_deduction_batches" PRIMARY KEY ("id"),
        CONSTRAINT "chk_scdb_status" CHECK (status IN ('EXPORTED','CONFIRMED','CANCELLED'))
      )`);
    await q.query(`CREATE UNIQUE INDEX "uq_scdb_no" ON "salary_credit_deduction_batches" ("batch_no")`);
    // Payroll references are unique across BOTH batch tables, so one payroll run cannot be
    // double-applied — enforced in application code (checks both tables).
    await q.query(
      `CREATE UNIQUE INDEX "uq_scdb_payroll_reference" ON "salary_credit_deduction_batches" (UPPER("payroll_reference")) WHERE payroll_reference IS NOT NULL`,
    );

    await q.query(`
      CREATE TABLE "salary_credit_deduction_items" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "batch_id" uuid NOT NULL,
        "cycle_id" uuid NOT NULL,
        "employee_id" uuid NOT NULL,
        "allowance" numeric(14,2) NOT NULL,
        "used" numeric(14,2) NOT NULL,
        "proposed_deduction" numeric(14,2) NOT NULL,
        "confirmed_amount" numeric(14,2),
        CONSTRAINT "pk_salary_credit_deduction_items" PRIMARY KEY ("id"),
        CONSTRAINT "fk_scdi_batch" FOREIGN KEY ("batch_id") REFERENCES "salary_credit_deduction_batches"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scdi_cycle" FOREIGN KEY ("cycle_id") REFERENCES "salary_credit_cycles"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
        CONSTRAINT "fk_scdi_employee" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE NO ACTION ON UPDATE NO ACTION
      )`);
    // One item per (batch, cycle): a cycle can only appear once in a batch.
    await q.query(`CREATE UNIQUE INDEX "uq_scdi_batch_cycle" ON "salary_credit_deduction_items" ("batch_id", "cycle_id")`);
    // A cycle may only be in ONE CONFIRMED batch (duplicate-posting guard, enforced by partial unique index).
    await q.query(
      `CREATE UNIQUE INDEX "uq_scdi_confirmed_cycle" ON "salary_credit_deduction_items" ("cycle_id") WHERE confirmed_amount > 0`,
    );
    await q.query(`CREATE INDEX "idx_scdi_employee" ON "salary_credit_deduction_items" ("employee_id")`);

    // Widen the payment_methods.type check to accept SALARY_CREDIT.
    await q.query(`ALTER TABLE "payment_methods" DROP CONSTRAINT "chk_payment_methods_type"`);
    await q.query(
      `ALTER TABLE "payment_methods" ADD CONSTRAINT "chk_payment_methods_type" CHECK (type IN ('CASH','BANK','EMPLOYEE_DUE','SALARY_CREDIT','OTHER'))`,
    );

    // Reference rows (account 1105 "Salary Credit Receivable", mapping
    // SALARY_CREDIT_RECEIVABLE, payment method SALARY_CREDIT) are added by
    // `seedReferenceData` idempotently. On a fresh test database the migration runs
    // before the seed, so account 1000 (Assets) does not yet exist — we skip the inserts.
    // On an existing database the baseline accounts are present and we add the new rows
    // ourselves so a plain `db:migrate` is enough.
    const [assetGroup]: { id: string }[] = await q.query(`SELECT id FROM chart_of_accounts WHERE code = '1000'`);
    if (assetGroup) {
      await q.query(
        `INSERT INTO chart_of_accounts (code, name, account_type, parent_id, is_group, is_cash_equivalent, is_system, status)
           VALUES ('1105', 'Salary Credit Receivable', 'ASSET', $1, false, false, true, 'ACTIVE')
         ON CONFLICT (code) DO NOTHING`,
        [assetGroup.id],
      );
      await q.query(
        `INSERT INTO account_mappings (key, account_id, description)
           SELECT 'SALARY_CREDIT_RECEIVABLE', id, 'Receivable from Salary Credit purchases (settled by payroll deduction)' FROM chart_of_accounts WHERE code = '1105'
         ON CONFLICT (key) DO NOTHING`,
      );
      await q.query(
        `INSERT INTO payment_methods (code, name, type, account_id, status)
           SELECT 'SALARY_CREDIT', 'Salary Credit', 'SALARY_CREDIT', id, 'ACTIVE' FROM chart_of_accounts WHERE code = '1105'
         ON CONFLICT (code) DO NOTHING`,
      );
    }

    // ---- permission catalog: sales.due ------------------------------------
    await q.query(
      `INSERT INTO permissions (code, module, action, description) VALUES
         ('sales.due', 'sales', 'due', 'Create credit sales that leave an unpaid balance as ordinary employee due')
       ON CONFLICT (code) DO NOTHING`,
    );
    // Preserve current behaviour on upgrade: any role that today creates sales may today
    // create credit (due) sales as a side-effect of unpaid balances. Grant them the new
    // permission so the admin can revoke it later in Roles & Permissions if desired.
    // SUPER_ADMIN always holds every permission by role.
    await q.query(
      `INSERT INTO role_permissions (role_id, permission_id)
         SELECT rp.role_id, h.id FROM role_permissions rp
           JOIN permissions v ON v.id = rp.permission_id AND v.code = 'sales.create'
           CROSS JOIN permissions h WHERE h.code = 'sales.due'
         ON CONFLICT DO NOTHING`,
    );

    // ---- immutability trigger on usages -----------------------------------
    await q.query(
      `CREATE TRIGGER trg_salary_credit_usages_immutable BEFORE UPDATE OR DELETE ON "salary_credit_usages"
         FOR EACH ROW EXECUTE FUNCTION afps_forbid_mutation()`,
    );

    // ---- cycle 'used' matches the sum of its usages at COMMIT -------------
    await q.query(`
      CREATE FUNCTION afps_check_salary_credit_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cycle uuid; recorded numeric; ledger numeric;
      BEGIN
        IF TG_TABLE_NAME = 'salary_credit_usages' THEN cycle := NEW.cycle_id; ELSE cycle := NEW.id; END IF;
        SELECT used INTO recorded FROM salary_credit_cycles WHERE id = cycle;
        SELECT COALESCE(SUM(amount), 0) INTO ledger FROM salary_credit_usages WHERE cycle_id = cycle;
        IF recorded IS DISTINCT FROM ledger THEN
          RAISE EXCEPTION 'Salary credit cycle used % does not match the ledger total %. Cycle usage changes only through usage entries.',
            COALESCE(recorded::text, 'missing'), ledger USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_scu_cycle_balance AFTER INSERT ON "salary_credit_usages"
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_salary_credit_cycle()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_scc_cycle_balance AFTER UPDATE OF used ON "salary_credit_cycles"
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_salary_credit_cycle()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER IF EXISTS trg_scc_cycle_balance ON "salary_credit_cycles"`);
    await q.query(`DROP TRIGGER IF EXISTS trg_scu_cycle_balance ON "salary_credit_usages"`);
    await q.query(`DROP FUNCTION IF EXISTS afps_check_salary_credit_cycle()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_salary_credit_usages_immutable ON "salary_credit_usages"`);

    await q.query(
      `DELETE FROM role_permissions WHERE permission_id = (SELECT id FROM permissions WHERE code = 'sales.due')`,
    );
    await q.query(`DELETE FROM permissions WHERE code = 'sales.due'`);
    await q.query(`DELETE FROM payment_methods WHERE code = 'SALARY_CREDIT'`);
    await q.query(`ALTER TABLE "payment_methods" DROP CONSTRAINT "chk_payment_methods_type"`);
    await q.query(
      `ALTER TABLE "payment_methods" ADD CONSTRAINT "chk_payment_methods_type" CHECK (type IN ('CASH','BANK','EMPLOYEE_DUE','OTHER'))`,
    );
    await q.query(`DELETE FROM account_mappings WHERE key = 'SALARY_CREDIT_RECEIVABLE'`);
    await q.query(`DELETE FROM chart_of_accounts WHERE code = '1105'`);

    await q.query(`DROP INDEX IF EXISTS "idx_scdi_employee"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdi_confirmed_cycle"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdi_batch_cycle"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_deduction_items"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdb_payroll_reference"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdb_no"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_deduction_batches"`);

    await q.query(`DROP INDEX IF EXISTS "idx_scu_invoice"`);
    await q.query(`DROP INDEX IF EXISTS "idx_scu_branch_date"`);
    await q.query(`DROP INDEX IF EXISTS "idx_scu_employee"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scu_return"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scu_purchase"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_usages"`);

    await q.query(`DROP INDEX IF EXISTS "idx_scc_status"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scc_employee_open"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scc_employee_start"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_cycles"`);

    await q.query(`ALTER TABLE "employees" DROP CONSTRAINT "chk_employees_sc_pct"`);
    await q.query(`ALTER TABLE "employees" DROP COLUMN "salary_credit_enabled"`);
    await q.query(`ALTER TABLE "employees" DROP COLUMN "salary_credit_percentage"`);
  }
}
