import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Removes the HR deduction workflow introduced for Salary Credit:
 *  - `salary_credit_deduction_items` and `salary_credit_deduction_batches` tables
 *    and their indexes
 *  - the permissions `salary_credit.export` and `salary_credit.settle`
 *
 * Everything else from the Salary Credit feature stays in place:
 *  - `salary_credit_cycles` and `salary_credit_usages` (the ledger that drives
 *    the available-balance rule), their constraints and triggers
 *  - account `1105 Salary Credit Receivable` and mapping `SALARY_CREDIT_RECEIVABLE`
 *  - payment method `SALARY_CREDIT`
 *  - the `salary_credit_enabled` / `salary_credit_percentage` columns on `employees`
 *  - the `sales.due` permission
 *
 * Monthly payroll deduction is now a read-only report (xlsx/csv/pdf) that this app
 * generates on demand from the usage ledger — generating it never creates a batch
 * row, posts a journal, or alters historical transactions.
 *
 * Safety: the two tables being dropped only held transient HR workflow state. No
 * production financial history is lost, because the authoritative cycle usage lives
 * in `salary_credit_cycles` and the append-only `salary_credit_usages` ledger — both
 * are preserved. If the HR tables are reinstated later, the `pending_deduction`
 * column on `salary_credit_cycles` still carries the snapshot each cycle closed with.
 */
export class RemoveSalaryCreditHRDeduction1792300000000 implements MigrationInterface {
  name = 'RemoveSalaryCreditHRDeduction1792300000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "idx_scdi_employee"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdi_confirmed_cycle"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdi_batch_cycle"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_deduction_items"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdb_payroll_reference"`);
    await q.query(`DROP INDEX IF EXISTS "uq_scdb_no"`);
    await q.query(`DROP TABLE IF EXISTS "salary_credit_deduction_batches"`);

    await q.query(
      `DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code IN ('salary_credit.export','salary_credit.settle'))`,
    );
    await q.query(`DELETE FROM permissions WHERE code IN ('salary_credit.export','salary_credit.settle')`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT INTO permissions (code, module, action, description) VALUES
         ('salary_credit.export', 'salary_credit', 'export', 'Generate Salary Credit payroll deduction export'),
         ('salary_credit.settle', 'salary_credit', 'settle', 'Confirm Salary Credit salary deductions')
       ON CONFLICT (code) DO NOTHING`,
    );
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
    await q.query(`CREATE UNIQUE INDEX "uq_scdi_batch_cycle" ON "salary_credit_deduction_items" ("batch_id", "cycle_id")`);
    await q.query(
      `CREATE UNIQUE INDEX "uq_scdi_confirmed_cycle" ON "salary_credit_deduction_items" ("cycle_id") WHERE confirmed_amount > 0`,
    );
    await q.query(`CREATE INDEX "idx_scdi_employee" ON "salary_credit_deduction_items" ("employee_id")`);
  }
}
