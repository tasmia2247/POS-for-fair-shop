import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Branch attribution of the one company-wide employee due.
 *  1. A salary deduction confirmed in one batch reduces the employee's invoices at several
 *     branches. It is recorded as one due-ledger entry per branch it reduced, so every ledger
 *     entry carries the branch whose receivable it changed. The duplicate guard therefore
 *     becomes one entry per source document, employee AND branch. Every existing row already
 *     satisfies the narrower rule, so the wider one is built over unchanged data.
 *  2. A confirmed salary deduction can carry the payroll reference it was deducted under; a
 *     payroll reference can be used by one batch only, so the same deduction is never applied twice.
 * Nothing existing is rewritten: no balance, invoice or ledger row changes.
 */
export class BranchDueAttribution1792100000000 implements MigrationInterface {
  name = 'BranchDueAttribution1792100000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "uq_edt_reference"`);
    await q.query(
      `CREATE UNIQUE INDEX "uq_edt_reference" ON "employee_due_transactions" ("reference_type", "reference_id", "employee_id", "branch_id")
        WHERE reference_id IS NOT NULL`,
    );
    await q.query(`ALTER TABLE "salary_deduction_batches" ADD "payroll_reference" character varying(60)`);
    await q.query(
      `CREATE UNIQUE INDEX "uq_sdb_payroll_reference" ON "salary_deduction_batches" (UPPER("payroll_reference"))
        WHERE payroll_reference IS NOT NULL`,
    );
    // Open-due lookups per employee and branch (collections, the due breakdown, the dashboard).
    await q.query(`CREATE INDEX "idx_sales_invoices_employee_branch" ON "sales_invoices" ("employee_id", "branch_id")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Refuse to narrow the guard over rows that need the wider one (multi-branch salary deductions).
    const split: { n: string }[] = await q.query(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM employee_due_transactions WHERE reference_id IS NOT NULL
         GROUP BY reference_type, reference_id, employee_id HAVING COUNT(*) > 1) x`,
    );
    if (Number(split[0]?.n ?? 0) > 0) {
      throw new Error('Salary deductions split across branches exist; the per-branch due-ledger guard cannot be narrowed back.');
    }
    await q.query(`DROP INDEX IF EXISTS "idx_sales_invoices_employee_branch"`);
    await q.query(`DROP INDEX IF EXISTS "uq_sdb_payroll_reference"`);
    await q.query(`ALTER TABLE "salary_deduction_batches" DROP COLUMN "payroll_reference"`);
    await q.query(`DROP INDEX IF EXISTS "uq_edt_reference"`);
    await q.query(
      `CREATE UNIQUE INDEX "uq_edt_reference" ON "employee_due_transactions" ("reference_type", "reference_id", "employee_id")
        WHERE reference_id IS NOT NULL`,
    );
  }
}
