import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Business days follow the calendar.
 *
 * Until now a business day stayed open — and went on dating every transaction — until
 * somebody closed it by hand. These columns let the day roll over with the calendar date
 * of the branch timezone while keeping every exception explicit and visible:
 *
 *  - auto_opened  the day was opened by the first transaction of the date (opened_by is null)
 *  - auto_closed  the day was ended by the date rollover at its book balance, without a cash
 *                 count (actual_cash stays null) — so an uncounted day can always be told apart
 *  - backdated    an authorised user opened or reopened the day for a date that had already
 *                 passed; only such a day may take postings after its calendar date
 *
 * No existing row is rewritten: every business day already on file keeps its date, status,
 * balances and timestamps, and no transaction is re-dated.
 */
export class BusinessDayRollover1791806400000 implements MigrationInterface {
  name = 'BusinessDayRollover1791806400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "daily_closings" ADD "auto_opened" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "daily_closings" ADD "backdated" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "daily_closings" ADD "auto_closed" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "daily_closings" ALTER COLUMN "opened_by" DROP NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "daily_closings" DROP COLUMN "auto_closed"`);
    await queryRunner.query(`ALTER TABLE "daily_closings" DROP COLUMN "backdated"`);
    await queryRunner.query(`ALTER TABLE "daily_closings" DROP COLUMN "auto_opened"`);
  }
}
