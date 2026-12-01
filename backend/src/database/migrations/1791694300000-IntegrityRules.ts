import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database-level integrity rules that hold even if application code has a bug:
 *  1. Ledgers and posted documents are append-only (no UPDATE/DELETE).
 *  2. Posted documents may only change a small whitelist of status/progress columns.
 *  3. Every journal entry must balance (checked at COMMIT) and cannot gain lines later.
 *  4. Nothing can be posted into a branch business date that has been closed.
 */

/** Fully immutable tables. */
const IMMUTABLE = [
  'journal_entries',
  'journal_entry_lines',
  'stock_movements',
  'employee_due_transactions',
  'vendor_transactions',
  'cash_transactions',
  'audit_logs',
  'sales_payments',
  'sales_returns',
  'sales_return_items',
  'sales_return_refunds',
  'purchase_returns',
  'purchase_return_items',
  'due_collections',
  'vendor_payments',
  'cash_movements',
];

/** Posted documents: only these columns may change after insert; rows can never be deleted. */
const RESTRICTED: Record<string, string[]> = {
  sales_invoices: ['status', 'returned_total', 'due_reversed'],
  sales_invoice_items: ['returned_quantity'],
  purchase_invoices: ['status', 'returned_total'],
  purchase_invoice_items: ['returned_quantity'],
};

/** Tables carrying (branch_id, business_date) that must respect the day lock. */
const DAY_LOCKED = [
  'journal_entries',
  'stock_movements',
  'employee_due_transactions',
  'vendor_transactions',
  'cash_transactions',
];

export class IntegrityRules1791694300000 implements MigrationInterface {
  name = 'IntegrityRules1791694300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE FUNCTION afps_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Rows in % are immutable (% rejected). Post a reversal or adjustment instead.',
          TG_TABLE_NAME, TG_OP USING ERRCODE = 'P0001';
      END $$`);

    await q.query(`
      CREATE FUNCTION afps_restrict_update() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE allowed text[] := TG_ARGV::text[];
      BEGIN
        IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
          RAISE EXCEPTION 'Posted % rows cannot be edited; only % may change.',
            TG_TABLE_NAME, array_to_string(allowed, ', ') USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $$`);

    await q.query(`
      CREATE FUNCTION afps_check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE d numeric; c numeric;
      BEGIN
        SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0) INTO d, c
          FROM journal_entry_lines WHERE journal_entry_id = NEW.journal_entry_id;
        IF d <> c OR d = 0 THEN
          RAISE EXCEPTION 'Journal entry % is not balanced (debit % / credit %).', NEW.journal_entry_id, d, c
            USING ERRCODE = 'P0001';
        END IF;
        RETURN NULL;
      END $$`);

    // Lines can only be written in the transaction that creates their header:
    // created_at defaults to now(), which is constant for the whole transaction.
    await q.query(`
      CREATE FUNCTION afps_journal_lines_same_txn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.journal_entry_id AND created_at = now()) THEN
          RAISE EXCEPTION 'Lines cannot be added to an already posted journal entry.' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $$`);

    await q.query(`
      CREATE FUNCTION afps_check_day_open() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM daily_closings
                    WHERE branch_id = NEW.branch_id AND business_date = NEW.business_date AND status = 'CLOSED') THEN
          RAISE EXCEPTION 'Business date % is closed for this branch; transactions cannot be posted to it.',
            NEW.business_date USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $$`);

    for (const table of IMMUTABLE) {
      await q.query(
        `CREATE TRIGGER trg_${table}_immutable BEFORE UPDATE OR DELETE ON "${table}"
           FOR EACH ROW EXECUTE FUNCTION afps_forbid_mutation()`,
      );
    }
    for (const [table, columns] of Object.entries(RESTRICTED)) {
      await q.query(
        `CREATE TRIGGER trg_${table}_restrict BEFORE UPDATE ON "${table}"
           FOR EACH ROW EXECUTE FUNCTION afps_restrict_update(${columns.map((c) => `'${c}'`).join(', ')})`,
      );
      await q.query(
        `CREATE TRIGGER trg_${table}_nodelete BEFORE DELETE ON "${table}"
           FOR EACH ROW EXECUTE FUNCTION afps_forbid_mutation()`,
      );
    }
    await q.query(
      `CREATE TRIGGER trg_journal_lines_same_txn BEFORE INSERT ON journal_entry_lines
         FOR EACH ROW EXECUTE FUNCTION afps_journal_lines_same_txn()`,
    );
    await q.query(
      `CREATE CONSTRAINT TRIGGER trg_journal_balanced AFTER INSERT ON journal_entry_lines
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION afps_check_journal_balanced()`,
    );
    for (const table of DAY_LOCKED) {
      await q.query(
        `CREATE TRIGGER trg_${table}_day_open BEFORE INSERT ON "${table}"
           FOR EACH ROW EXECUTE FUNCTION afps_check_day_open()`,
      );
    }
    // Search support for POS lookups.
    await q.query(`CREATE INDEX idx_products_name_lower ON products (LOWER(name) text_pattern_ops)`);
    await q.query(`CREATE INDEX idx_employees_name_lower ON employees (LOWER(name) text_pattern_ops)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS idx_employees_name_lower`);
    await q.query(`DROP INDEX IF EXISTS idx_products_name_lower`);
    for (const table of DAY_LOCKED) await q.query(`DROP TRIGGER IF EXISTS trg_${table}_day_open ON "${table}"`);
    await q.query(`DROP TRIGGER IF EXISTS trg_journal_balanced ON journal_entry_lines`);
    await q.query(`DROP TRIGGER IF EXISTS trg_journal_lines_same_txn ON journal_entry_lines`);
    for (const table of Object.keys(RESTRICTED)) {
      await q.query(`DROP TRIGGER IF EXISTS trg_${table}_nodelete ON "${table}"`);
      await q.query(`DROP TRIGGER IF EXISTS trg_${table}_restrict ON "${table}"`);
    }
    for (const table of IMMUTABLE) await q.query(`DROP TRIGGER IF EXISTS trg_${table}_immutable ON "${table}"`);
    for (const fn of [
      'afps_check_day_open',
      'afps_journal_lines_same_txn',
      'afps_check_journal_balanced',
      'afps_restrict_update',
      'afps_forbid_mutation',
    ]) {
      await q.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  }
}
