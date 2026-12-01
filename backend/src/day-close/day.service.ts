import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import type { AuthUser } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { D, money, Num } from '../common/decimal.js';
import { conflict, notFound } from '../common/errors.js';
import { AuditService, SettingsService } from '../core/core.services.js';
import { Branch } from '../organizations/entities.js';
import { CashSession, CashTransaction, DailyClosing } from './entities.js';

/**
 * Where a branch stands against the calendar right now:
 *  OPEN              — a day is open and takes postings (the current date, or a backdated one opened on purpose)
 *  WILL_OPEN         — nothing is open; the day opens by itself with the first transaction
 *  ROLLOVER          — an earlier day is still open; the first transaction now ends it and opens the current date
 *  PREVIOUS_DAY_OPEN — as ROLLOVER, but automatic rollover is switched off: it must be closed by hand
 *  CLOSED            — the current date has already been closed; an authorised reopen is needed
 */
export type DayState = 'OPEN' | 'WILL_OPEN' | 'ROLLOVER' | 'PREVIOUS_DAY_OPEN' | 'CLOSED';

export interface DayStatus {
  branchId: string;
  /** Calendar date in the branch timezone. */
  today: string;
  state: DayState;
  /** Whether a transaction can be posted right now. */
  open: boolean;
  /** The business date a transaction posted right now would carry (null when it would be refused). */
  businessDate: string | null;
  /** True when postings are going to a past date because an authorised user opened or reopened it. */
  backdated: boolean;
  /** An earlier day that is still open and has not been counted. */
  pendingDate: string | null;
  message: string | null;
}

@Injectable()
export class DayService {
  constructor(private readonly settings: SettingsService, private readonly audit: AuditService) {}

  /** The open day that postings belong to: the current date (or later), or one deliberately opened for a past date. */
  private currentOpenDay(m: EntityManager, branchId: string, today: string) {
    return m
      .createQueryBuilder(DailyClosing, 'd')
      .setLock('pessimistic_read')
      .where(`d.branch_id = :branchId AND d.status = 'OPEN' AND (d.business_date >= :today OR d.backdated)`, { branchId, today })
      .getOne();
  }

  /**
   * Returns the business day a transaction posted now belongs to, taking a shared row lock so
   * the day cannot be closed while the calling transaction is still posting to it (BR-011).
   *
   * The business date follows the calendar of the branch timezone and is never left behind:
   *  - no day open → the day is opened automatically, carrying the previous closing balance;
   *  - an earlier day still open → it is ended at its book balance (flagged "not counted") and
   *    the current date is opened — or, with day.auto_rollover off, the posting is refused until
   *    an authorised user has counted and closed it;
   *  - current date already closed → refused (an authorised reopen is required).
   * The only way to post into a past date is a day an authorised user opened or reopened for it.
   */
  async requireOpenDay(m: EntityManager, branchId: string): Promise<DailyClosing> {
    const branch = await m.findOne(Branch, { where: { id: branchId } });
    if (!branch) throw notFound('Branch');
    const today = businessDateIn(branch.timezone);
    const current = await this.currentOpenDay(m, branchId, today);
    if (current) return current;

    // Opening / rolling the day is serialised per branch (same lock as a manual open).
    await m.query('SELECT id FROM branches WHERE id = $1 FOR UPDATE', [branchId]);
    const raced = await this.currentOpenDay(m, branchId, today);
    if (raced) return raced;
    const stale = await m.createQueryBuilder(DailyClosing, 'd').setLock('pessimistic_write')
      .where(`d.branch_id = :branchId AND d.status = 'OPEN'`, { branchId }).getOne();
    if (stale) {
      if (!(await this.settings.get('day.auto_rollover'))) {
        throw conflict('PREVIOUS_DAY_OPEN', `Business day ${stale.businessDate} is still open. Count the cash and close it before posting transactions for ${today}.`, {
          pendingDate: stale.businessDate, today,
        });
      }
      await this.autoClose(m, branch, stale, today);
    }
    const last = await m.findOne(DailyClosing, { where: { branchId }, order: { businessDate: 'DESC' } });
    if (last && last.businessDate >= today) {
      throw conflict('DAY_CLOSED', `Business day ${last.businessDate} has been closed for ${branch.name}. Transactions can be posted again from the next date, or after an authorised reopen.`, {
        businessDate: last.businessDate, today,
      });
    }
    // Counted cash when the previous day was counted; its book balance when it rolled over uncounted.
    const openingCash = last ? money(last.actualCash ?? last.expectedCash) : '0.00';
    const opened = await m.save(m.create(DailyClosing, {
      branchId, businessDate: today, status: 'OPEN', openingCash, expectedCash: openingCash, openedBy: null, autoOpened: true,
    }));
    await this.audit.log(m, null, {
      action: 'DAY_OPENED', module: 'day_close', branchId, entityType: 'daily_closing', entityId: opened.id, reference: today,
      after: {
        openingCash, automatic: true, carriedFrom: last?.businessDate ?? null,
        source: !last ? 'NONE' : last.actualCash === null ? 'CARRIED_FORWARD_BOOK_BALANCE' : 'CARRIED_FORWARD',
      },
      remarks: 'Opened automatically by the first transaction of the business date',
    });
    return (await this.currentOpenDay(m, branchId, today))!;
  }

  /**
   * Ends a day whose calendar date has passed, at its book balance. No cash count is recorded
   * (actual_cash stays null and the day is flagged) so the missing count remains visible; the
   * date is locked exactly like a counted close.
   */
  private async autoClose(m: EntityManager, branch: Branch, day: DailyClosing, today: string) {
    const rows: { direction: string; total: string }[] = await m.query(
      `SELECT direction, COALESCE(SUM(amount), 0) AS total FROM cash_transactions WHERE branch_id = $1 AND business_date = $2 GROUP BY direction`,
      [branch.id, day.businessDate]);
    const cashIn = money(rows.find((r) => r.direction === 'IN')?.total);
    const cashOut = money(rows.find((r) => r.direction === 'OUT')?.total);
    const expected = expectedCash(day.openingCash, cashIn, cashOut);
    await m.update(DailyClosing, day.id, {
      status: 'CLOSED', cashIn, cashOut, expectedCash: expected, actualCash: null, difference: null, autoClosed: true, closedBy: null, closedAt: new Date(),
    });
    await this.audit.log(m, null, {
      action: 'DAY_AUTO_CLOSED', module: 'day_close', branchId: branch.id, entityType: 'daily_closing', entityId: day.id, reference: day.businessDate,
      after: { expectedCash: expected, actualCash: null, counted: false, rolledOverTo: today },
      remarks: `The date changed to ${today} while business day ${day.businessDate} was still open; it was ended at its book balance without a cash count`,
    });
  }

  /** Where the branch stands right now. Read-only: nothing is opened or closed by asking. */
  async status(m: EntityManager, branch: Branch): Promise<DayStatus> {
    const today = businessDateIn(branch.timezone);
    const head = { branchId: branch.id, today };
    const open = await m.findOne(DailyClosing, { where: { branchId: branch.id, status: 'OPEN' } });
    if (open && (open.businessDate >= today || open.backdated)) {
      const backdated = open.businessDate < today;
      return {
        ...head, state: 'OPEN', open: true, businessDate: open.businessDate, backdated, pendingDate: null,
        message: backdated ? `Backdated business day ${open.businessDate} is open: everything posted now is dated ${open.businessDate}, not ${today}. Close it to return to the current date.` : null,
      };
    }
    if (open) {
      const auto = await this.settings.get('day.auto_rollover');
      return auto
        ? { ...head, state: 'ROLLOVER', open: true, businessDate: today, backdated: false, pendingDate: open.businessDate,
            message: `Business day ${open.businessDate} has not been counted and closed. It will be ended at its book balance when the first transaction of ${today} is posted.` }
        : { ...head, state: 'PREVIOUS_DAY_OPEN', open: false, businessDate: null, backdated: false, pendingDate: open.businessDate,
            message: `Business day ${open.businessDate} is still open. It must be counted and closed before transactions can be posted for ${today}.` };
    }
    const last = await m.findOne(DailyClosing, { where: { branchId: branch.id }, order: { businessDate: 'DESC' } });
    if (last && last.businessDate >= today) {
      return { ...head, state: 'CLOSED', open: false, businessDate: null, backdated: false, pendingDate: null,
        message: `Business day ${last.businessDate} has been closed. Transactions can be posted again from the next date, or after an authorised reopen.` };
    }
    return { ...head, state: 'WILL_OPEN', open: true, businessDate: today, backdated: false, pendingDate: null, message: null };
  }

  /**
   * The date to use for date-dependent reads (expiry checks, "as of" figures): the business
   * date a posting would carry right now, or the calendar date when postings are refused.
   */
  async effectiveDate(m: EntityManager, branch: Branch): Promise<string> {
    const s = await this.status(m, branch);
    return s.businessDate ?? s.today;
  }

  /**
   * Date for accounting postings made outside the shop floor (salary settlements, manual
   * journals, due adjustments): exactly the business day any other transaction would use.
   */
  async postingDate(m: EntityManager, branch: Branch): Promise<string> {
    return (await this.requireOpenDay(m, branch.id)).businessDate;
  }

  async loadBranch(m: EntityManager, branchId: string, opts: { activeOnly?: boolean } = { activeOnly: true }): Promise<Branch> {
    const branch = await m.findOne(Branch, { where: { id: branchId } });
    if (!branch) throw notFound('Branch');
    if (opts.activeOnly !== false && branch.status !== 'ACTIVE') throw conflict('BRANCH_INACTIVE', 'Branch is inactive');
    return branch;
  }
}

export interface CashRecordInput {
  branchId: string;
  businessDate: string;
  direction: 'IN' | 'OUT';
  amount: Num;
  sourceType: string;
  sourceId?: string | null;
  referenceNo?: string | null;
  description?: string;
  /**
   * Till to use when the acting user has no open session of their own — e.g. a supervisor
   * refunding a sale: the cash leaves the original cashier's till if it is still open.
   */
  fallbackSessionId?: string | null;
}

/** Pure cash reconciliation formula (SRS §32); exported for unit tests. */
export function expectedCash(openingCash: Num, cashIn: Num, cashOut: Num): string {
  return money(D(openingCash).plus(D(cashIn)).minus(D(cashOut)));
}

@Injectable()
export class CashService {

  async openSessionFor(m: EntityManager, branchId: string, userId: string, lock = false): Promise<CashSession | null> {
    const qb = m
      .createQueryBuilder(CashSession, 's')
      .where(`s.branch_id = :branchId AND s.user_id = :userId AND s.status = 'OPEN'`, { branchId, userId });
    if (lock) qb.setLock('pessimistic_write');
    return qb.getOne();
  }

  /**
   * Records physical cash moving in or out of the branch cashbook for the business date.
   * No cashier session is needed: selling never depends on someone opening a till. If the
   * acting user happens to run an optional till session, the entry is tagged to it.
   * Returns the session id used, if any.
   */
  async record(m: EntityManager, user: AuthUser, input: CashRecordInput): Promise<string | null> {
    const amount = D(input.amount);
    if (amount.lessThanOrEqualTo(0)) return null;
    let session = await this.openSessionFor(m, input.branchId, user.id, true);
    if (!session && input.fallbackSessionId) {
      session = await m
        .createQueryBuilder(CashSession, 's')
        .setLock('pessimistic_write')
        .where(`s.id = :id AND s.branch_id = :branchId AND s.status = 'OPEN'`, { id: input.fallbackSessionId, branchId: input.branchId })
        .getOne();
    }
    await m.insert(CashTransaction, {
      branchId: input.branchId,
      businessDate: input.businessDate,
      cashSessionId: session?.id ?? null,
      direction: input.direction,
      amount: money(amount),
      sourceType: input.sourceType,
      sourceId: input.sourceId ?? null,
      referenceNo: input.referenceNo ?? null,
      description: input.description ?? null,
      createdBy: user.id,
    });
    if (session) {
      const cashIn = input.direction === 'IN' ? D(session.cashIn).plus(amount) : D(session.cashIn);
      const cashOut = input.direction === 'OUT' ? D(session.cashOut).plus(amount) : D(session.cashOut);
      await m.update(CashSession, session.id, {
        cashIn: money(cashIn),
        cashOut: money(cashOut),
        expectedCash: expectedCash(session.openingCash, cashIn, cashOut),
      });
    }
    return session?.id ?? null;
  }

  /** Branch cash in/out totals for a business date, straight from the cash ledger. */
  async dayTotals(m: EntityManager, branchId: string, businessDate: string) {
    const rows: { direction: string; total: string }[] = await m.query(
      `SELECT direction, COALESCE(SUM(amount), 0) AS total FROM cash_transactions
        WHERE branch_id = $1 AND business_date = $2 GROUP BY direction`,
      [branchId, businessDate],
    );
    const cashIn = money(rows.find((r) => r.direction === 'IN')?.total);
    const cashOut = money(rows.find((r) => r.direction === 'OUT')?.total);
    return { cashIn, cashOut };
  }
}
