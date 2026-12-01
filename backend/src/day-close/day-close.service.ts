import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { JournalService } from '../accounting/journal.service.js';
import { Account, JournalEntry, JournalEntryLine } from '../accounting/entities.js';
import { assertBranch, assertPermission, AuthUser, branchScope } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { D, money } from '../common/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { BranchPageQueryDto, paginate } from '../common/pagination.js';
import { AuditService, DOC, SequenceService } from '../core/core.services.js';
import { Branch } from '../organizations/entities.js';
import { CashService, DayService, expectedCash } from './day.service.js';
import { CashMovement, CashSession, DailyClosing } from './entities.js';

const UUID_NONE = '00000000-0000-0000-0000-000000000000';

/** What each kind of cashbook entry is called on screen. */
const CASH_SOURCE_LABELS: Record<string, string> = {
  SALE: 'Cash sales',
  DUE_COLLECTION: 'Due collections (cash)',
  SALE_REFUND: 'Sales refunds',
  EXPENSE: 'Expenses',
  EXPENSE_REVERSAL: 'Expense reversals',
  VENDOR_PAYMENT: 'Vendor payments',
  PURCHASE_COST: 'Purchase costs',
  VENDOR_REFUND: 'Vendor refunds',
  CASH_MOVEMENT: 'Manual cash movements',
};
const num = (v: unknown) => money(v as string);

@Injectable()
export class DayCloseService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly cash: CashService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly audit: AuditService,
  ) {}

  // ---- Business day ----------------------------------------------------------

  /**
   * Opens a business day. Only one day may be open per branch and dates only move forward.
   * The opening cash balance is never typed in: it is the previous business day's verified
   * (counted) closing balance, carried forward automatically. Because a new day cannot be
   * opened until the previous one is counted and closed, there is always a verified figure.
   * The single exception is a branch's very first business day, which has nothing to carry:
   * it opens at zero unless a user holding cash.movement records the initial balance with an
   * explanation — that is posted to the ledger and audited.
   */
  async open(user: AuthUser, dto: { branchId: string; businessDate?: string; openingCash?: string; openingNote?: string | null }) {
    assertBranch(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      // Serialise day opening per branch.
      await m.query('SELECT id FROM branches WHERE id = $1 FOR UPDATE', [branch.id]);
      const openDay = await m.findOne(DailyClosing, { where: { branchId: branch.id, status: 'OPEN' } });
      if (openDay) {
        throw conflict('DAY_ALREADY_OPEN', `Business day ${openDay.businessDate} is still open. Close it before opening another day.`);
      }
      const today = businessDateIn(branch.timezone);
      const businessDate = dto.businessDate ?? today;
      if (businessDate > today) throw conflict('FUTURE_DATE', 'A future business day cannot be opened');
      const last = await m.findOne(DailyClosing, { where: { branchId: branch.id }, order: { businessDate: 'DESC' } });
      if (last && businessDate <= last.businessDate) {
        throw conflict('DATE_NOT_AFTER_LAST_CLOSE', `Business date must be after the last closed day (${last.businessDate}). Reopen that day instead if a correction is needed.`);
      }
      let openingCash: string;
      if (last) {
        if (last.status !== 'CLOSED') {
          throw conflict('PREVIOUS_DAY_NOT_VERIFIED', `Business day ${last.businessDate} has not been closed. Count and close it first.`);
        }
        // The counted cash, or the book balance of a day that rolled over without a count.
        openingCash = money(last.actualCash ?? last.expectedCash);
        if (dto.openingCash !== undefined && !D(dto.openingCash).equals(D(openingCash))) {
          throw conflict('OPENING_CASH_MISMATCH', `Opening cash is carried from the previous close (${openingCash}). Record a cash movement for any deposit or float change.`, { carriedForward: openingCash });
        }
      } else {
        openingCash = money(dto.openingCash);
        if (D(openingCash).greaterThan(0)) {
          assertPermission(user, 'cash.movement');
          if ((dto.openingNote?.trim().length ?? 0) < 3) {
            throw badRequest('OPENING_NOTE_REQUIRED', 'Explain where the initial opening cash balance comes from');
          }
        }
      }
      const dayRow = await m.save(m.create(DailyClosing, {
        branchId: branch.id, businessDate, status: 'OPEN', openingCash, expectedCash: openingCash, openedBy: user.id,
        // A past date was chosen on purpose: this day keeps its date until it is closed.
        backdated: businessDate < today,
      }));
      if (!last && D(openingCash).greaterThan(0)) {
        await this.journal.post(m, {
          branch, businessDate, referenceType: 'OPENING_CASH', referenceId: dayRow.id, createdBy: user.id,
          description: `Initial opening cash balance — ${branch.name}: ${dto.openingNote?.trim()}`,
          lines: [{ key: 'CASH_IN_HAND', debit: openingCash }, { key: 'OPENING_BALANCE_EQUITY', credit: openingCash }],
        });
      }
      await this.audit.log(m, user, {
        action: 'DAY_OPENED', module: 'day_close', branchId: branch.id, entityType: 'daily_closing', entityId: dayRow.id,
        reference: businessDate,
        after: {
          openingCash, backdated: businessDate < today, carriedFrom: last?.businessDate ?? null,
          source: !last ? (D(openingCash).greaterThan(0) ? 'INITIAL_BALANCE' : 'NONE') : last.actualCash === null ? 'CARRIED_FORWARD_BOOK_BALANCE' : 'CARRIED_FORWARD',
        },
        remarks: last ? (businessDate < today ? `Backdated business day opened on ${today}` : null) : dto.openingNote?.trim() || null,
      });
      return dayRow;
    });
  }

  /**
   * Closes and locks the business day (SRS §33, TDS §9). Requires every cashier session
   * to be reconciled, compares counted cash with the cash ledger, posts any variance to
   * Cash Short/Over, stores the daily summary snapshot and locks the date.
   */
  async close(user: AuthUser, dto: { branchId: string; actualCash: string; differenceNote?: string | null }) {
    assertBranch(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId, { activeOnly: false });
      // Exclusive lock: waits for in-flight transactions holding the shared day lock.
      const dayRow = await m.createQueryBuilder(DailyClosing, 'd').setLock('pessimistic_write')
        .where(`d.branch_id = :b AND d.status = 'OPEN'`, { b: branch.id }).getOne();
      if (!dayRow) throw conflict('DAY_NOT_OPEN', 'There is no open business day to close');
      const openSessions: { name: string }[] = await m.query(
        `SELECT u.name FROM cash_sessions s JOIN users u ON u.id = s.user_id WHERE s.branch_id = $1 AND s.status = 'OPEN'`,
        [branch.id],
      );
      if (openSessions.length) {
        throw conflict('OPEN_CASH_SESSIONS', 'All cashier sessions must be closed before the day can be closed', {
          cashiers: openSessions.map((s) => s.name),
        });
      }
      const { cashIn, cashOut } = await this.cash.dayTotals(m, branch.id, dayRow.businessDate);
      const expected = expectedCash(dayRow.openingCash, cashIn, cashOut);
      const actual = D(dto.actualCash);
      const difference = actual.minus(D(expected));
      if (!difference.isZero() && !dto.differenceNote?.trim()) {
        throw badRequest('DIFFERENCE_NOTE_REQUIRED', `Counted cash differs from expected by ${money(difference)}. Enter an explanation.`, {
          expectedCash: expected, actualCash: money(actual), difference: money(difference),
        });
      }
      if (!difference.isZero()) {
        const abs = difference.abs();
        await this.journal.post(m, {
          branch, businessDate: dayRow.businessDate, referenceType: 'DAY_CLOSE_VARIANCE', referenceId: dayRow.id, createdBy: user.id,
          description: `Cash ${difference.lessThan(0) ? 'shortage' : 'overage'} at day close ${dayRow.businessDate}: ${dto.differenceNote}`,
          lines: difference.lessThan(0)
            ? [{ key: 'CASH_OVER_SHORT', debit: abs }, { key: 'CASH_IN_HAND', credit: abs }]
            : [{ key: 'CASH_IN_HAND', debit: abs }, { key: 'CASH_OVER_SHORT', credit: abs }],
        });
      }
      const summary = await this.buildSummary(m, branch.id, dayRow.businessDate, {
        openingCash: dayRow.openingCash, actualCash: money(actual),
      });
      await m.update(DailyClosing, dayRow.id, {
        status: 'CLOSED', cashIn, cashOut, expectedCash: expected, actualCash: money(actual), difference: money(difference),
        differenceNote: dto.differenceNote ?? null, summary: summary as never, closedBy: user.id, closedAt: new Date(), autoClosed: false,
      });
      await this.audit.log(m, user, {
        action: 'DAY_CLOSED', module: 'day_close', branchId: branch.id, entityType: 'daily_closing', entityId: dayRow.id,
        reference: dayRow.businessDate, after: { expectedCash: expected, actualCash: money(actual), difference: money(difference) },
        remarks: dto.differenceNote ?? null,
      });
      return m.findOneOrFail(DailyClosing, { where: { id: dayRow.id } });
    });
  }

  /**
   * Reopens the most recent closed day (special permission, mandatory reason, audited).
   * The variance journal posted at close is reversed so the day can be re-reconciled.
   */
  async reopen(user: AuthUser, id: string, reason: string) {
    return this.dataSource.transaction(async (m) => {
      const dayRow = await m.createQueryBuilder(DailyClosing, 'd').setLock('pessimistic_write').where('d.id = :id', { id }).getOne();
      if (!dayRow) throw notFound('Business day');
      assertBranch(user, dayRow.branchId);
      if (dayRow.status !== 'CLOSED') throw conflict('INVALID_STATUS', 'Only a closed day can be reopened');
      const branch = await m.findOneOrFail(Branch, { where: { id: dayRow.branchId } });
      const later = await m.createQueryBuilder(DailyClosing, 'd')
        .where('d.branch_id = :b AND d.business_date > :date', { b: dayRow.branchId, date: dayRow.businessDate }).getCount();
      if (later > 0) {
        throw conflict('NOT_LATEST_DAY', 'Only the most recent business day can be reopened. Correct older days with a current-period reversal or adjustment.');
      }
      // Lift the lock first so the reversing entry may be posted into this date.
      const backdated = dayRow.businessDate < businessDateIn(branch.timezone);
      await m.update(DailyClosing, id, {
        status: 'OPEN', actualCash: null, difference: null, differenceNote: null, closedBy: null, closedAt: null, autoClosed: false, summary: null as never,
        // Reopening a date that has passed is deliberate: it keeps its date until it is closed again.
        backdated: dayRow.backdated || backdated,
        reopenCount: dayRow.reopenCount + 1, reopenedBy: user.id, reopenedAt: new Date(), reopenReason: reason,
      });
      const variance = await m.createQueryBuilder(JournalEntry, 'j')
        .where(`j.reference_type = 'DAY_CLOSE_VARIANCE' AND j.reference_id = :id`, { id })
        .andWhere('NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = j.id)')
        .getMany();
      for (const entry of variance) {
        const lines = await m.find(JournalEntryLine, { where: { journalEntryId: entry.id } });
        await this.journal.post(m, {
          branch, businessDate: dayRow.businessDate, referenceType: 'DAY_REOPEN', referenceId: id, reversesEntryId: entry.id,
          createdBy: user.id, description: `Reversal of ${entry.entryNo} — day reopened: ${reason}`,
          lines: lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit })),
        });
      }
      await this.audit.log(m, user, {
        action: 'DAY_REOPENED', module: 'day_close', branchId: dayRow.branchId, entityType: 'daily_closing', entityId: id,
        reference: dayRow.businessDate,
        before: { status: 'CLOSED', actualCash: dayRow.actualCash, difference: dayRow.difference },
        after: { status: 'OPEN', reopenCount: dayRow.reopenCount + 1, backdated: dayRow.backdated || backdated }, remarks: reason,
      });
      return m.findOneOrFail(DailyClosing, { where: { id } });
    });
  }

  async list(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(DailyClosing).createQueryBuilder('d').leftJoinAndSelect('d.branch', 'b');
    if (scope) qb.andWhere('d.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.status) qb.andWhere('d.status = :s', { s: q.status });
    if (q.from) qb.andWhere('d.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('d.business_date <= :to', { to: q.to });
    qb.select(['d.id', 'd.branchId', 'd.businessDate', 'd.status', 'd.openingCash', 'd.cashIn', 'd.cashOut', 'd.expectedCash',
      'd.actualCash', 'd.difference', 'd.openedAt', 'd.closedAt', 'd.reopenCount', 'd.autoOpened', 'd.autoClosed', 'd.backdated', 'b.id', 'b.code', 'b.name']);
    return paginate(qb.orderBy('d.businessDate', 'DESC').addOrderBy('b.code', 'ASC'), q);
  }

  /** Whether the branch can transact right now. Carries no cash figures: every signed-in user of the branch may read it. */
  async status(user: AuthUser, branchId: string) {
    assertBranch(user, branchId);
    const m = this.dataSource.manager;
    const branch = await this.day.loadBranch(m, branchId, { activeOnly: false });
    return this.day.status(m, branch);
  }

  /**
   * The branch cashbook for one business date (default: the open day, else the latest):
   * opening balance and where it came from, every cash receipt and payment with a running
   * balance, and the closing balance — reconciled to the general ledger cash accounts.
   */
  async cashbook(user: AuthUser, branchId: string, date?: string) {
    assertBranch(user, branchId);
    const m = this.dataSource.manager;
    const branch = await this.day.loadBranch(m, branchId, { activeOnly: false });
    const day = date
      ? await m.findOne(DailyClosing, { where: { branchId, businessDate: date } })
      : (await m.findOne(DailyClosing, { where: { branchId, status: 'OPEN' } }))
        ?? (await m.findOne(DailyClosing, { where: { branchId }, order: { businessDate: 'DESC' } }));
    const head = { branch: { id: branch.id, code: branch.code, name: branch.name }, today: businessDateIn(branch.timezone), status: await this.day.status(m, branch) };
    if (!day) return { ...head, day: null, entries: [], bySource: [], reconciliation: null };

    const [previous]: { business_date: string; status: string; actual_cash: string | null; auto_closed: boolean }[] = await m.query(
      `SELECT business_date::text, status, actual_cash, auto_closed FROM daily_closings WHERE branch_id = $1 AND business_date < $2 ORDER BY business_date DESC LIMIT 1`,
      [branchId, day.businessDate]);
    const [next]: { business_date: string }[] = await m.query(
      `SELECT business_date::text FROM daily_closings WHERE branch_id = $1 AND business_date > $2 ORDER BY business_date LIMIT 1`, [branchId, day.businessDate]);
    const raw: { id: string; created_at: Date; direction: string; amount: string; source_type: string; reference_no: string | null; description: string | null; user_name: string | null }[] =
      await m.query(
        `SELECT c.id, c.created_at, c.direction, c.amount, c.source_type, c.reference_no, c.description, u.name AS user_name
           FROM cash_transactions c LEFT JOIN users u ON u.id = c.created_by
          WHERE c.branch_id = $1 AND c.business_date = $2 ORDER BY c.created_at, c.id`, [branchId, day.businessDate]);
    let balance = D(day.openingCash);
    let receipts = D(0);
    let payments = D(0);
    const groups = new Map<string, { sourceType: string; label: string; direction: string; count: number; amount: ReturnType<typeof D> }>();
    const entries = raw.map((r) => {
      const amount = D(r.amount);
      if (r.direction === 'IN') { receipts = receipts.plus(amount); balance = balance.plus(amount); } else { payments = payments.plus(amount); balance = balance.minus(amount); }
      const key = `${r.source_type}|${r.direction}`;
      const g = groups.get(key) ?? { sourceType: r.source_type, label: CASH_SOURCE_LABELS[r.source_type] ?? r.source_type, direction: r.direction, count: 0, amount: D(0) };
      g.count += 1;
      g.amount = g.amount.plus(amount);
      groups.set(key, g);
      return {
        id: r.id, createdAt: r.created_at, direction: r.direction, sourceType: r.source_type, label: CASH_SOURCE_LABELS[r.source_type] ?? r.source_type,
        referenceNo: r.reference_no, description: r.description, userName: r.user_name,
        receipt: r.direction === 'IN' ? money(amount) : null, payment: r.direction === 'OUT' ? money(amount) : null, balance: money(balance),
      };
    });
    const closing = expectedCash(day.openingCash, receipts, payments);
    // Physical cash in the general ledger: Cash in Hand plus any account a cash payment method settles into.
    const [gl]: { balance: string }[] = await m.query(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS balance
         FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
        WHERE j.branch_id = $1 AND j.business_date <= $2
          AND l.account_id IN (SELECT account_id FROM account_mappings WHERE key = 'CASH_IN_HAND'
                               UNION SELECT account_id FROM payment_methods WHERE type = 'CASH' AND account_id IS NOT NULL)`,
      [branchId, day.businessDate]);
    const books = day.status === 'CLOSED' && day.actualCash !== null ? money(day.actualCash) : closing;
    return {
      ...head,
      day: {
        id: day.id, businessDate: day.businessDate, status: day.status, openedAt: day.openedAt, closedAt: day.closedAt,
        openingBalance: money(day.openingCash),
        // Where the opening balance came from: the previous day's counted closing, or the branch's initial balance.
        openingSource: previous ? 'CARRIED_FORWARD' : D(day.openingCash).greaterThan(0) ? 'INITIAL_BALANCE' : 'NONE',
        carriedFrom: previous?.business_date ?? null,
        // False when the previous day rolled over without a cash count: the balance carried is its book balance.
        openingVerified: previous ? previous.actual_cash !== null : true,
        autoOpened: day.autoOpened, autoClosed: day.autoClosed, backdated: day.backdated,
        receipts: money(receipts), payments: money(payments), closingBalance: closing,
        countedCash: day.actualCash === null ? null : money(day.actualCash),
        difference: day.difference === null ? null : money(day.difference), differenceNote: day.differenceNote,
        previousDate: previous?.business_date ?? null, nextDate: next?.business_date ?? null,
      },
      entries,
      bySource: [...groups.values()].map((g) => ({ sourceType: g.sourceType, label: g.label, direction: g.direction, count: g.count, amount: money(g.amount) })),
      // After a close the counted cash is the book balance (any variance is posted to Cash Short / Over).
      reconciliation: { cashbookBalance: books, generalLedger: money(gl.balance), reconciled: D(books).equals(D(gl.balance)) },
    };
  }

  /** Current state of a branch: the open day (with live summary) or the last closed day. */
  async current(user: AuthUser, branchId: string) {
    assertBranch(user, branchId);
    const m = this.dataSource.manager;
    const branch = await this.day.loadBranch(m, branchId, { activeOnly: false });
    const open = await m.findOne(DailyClosing, { where: { branchId, status: 'OPEN' } });
    const last = await m.findOne(DailyClosing, { where: { branchId, status: 'CLOSED' }, order: { businessDate: 'DESC' } });
    const sessions = open ? await this.sessionsForDay(m, branchId) : [];
    return {
      branch: { id: branch.id, code: branch.code, name: branch.name },
      today: businessDateIn(branch.timezone),
      status: await this.day.status(m, branch),
      openDay: open ? { ...open, summary: await this.buildSummary(m, branchId, open.businessDate, { openingCash: open.openingCash }) } : null,
      openSessions: sessions,
      lastClosed: last ? { id: last.id, businessDate: last.businessDate, actualCash: last.actualCash, expectedCash: last.expectedCash, autoClosed: last.autoClosed, closedAt: last.closedAt } : null,
      // Carried forward automatically when the next day is opened; null on a branch's first day.
      suggestedOpeningCash: last ? money(last.actualCash ?? last.expectedCash) : null,
    };
  }

  async findOne(user: AuthUser, id: string) {
    const dayRow = await this.dataSource.getRepository(DailyClosing).findOne({ where: { id }, relations: { branch: true } });
    if (!dayRow) throw notFound('Business day');
    assertBranch(user, dayRow.branchId);
    if (dayRow.status === 'OPEN' || !dayRow.summary) {
      dayRow.summary = await this.buildSummary(this.dataSource.manager, dayRow.branchId, dayRow.businessDate, { openingCash: dayRow.openingCash });
    }
    return dayRow;
  }

  /** Daily business summary (SRS §34) computed from the ledgers for one branch and date. */
  async buildSummary(m: EntityManager, branchId: string, date: string, cashInfo: { openingCash: string; actualCash?: string }) {
    const p = [branchId, date];
    const one = async (sql: string) => ((await m.query(sql, p)) as Record<string, string>[])[0] ?? {};
    const many = (sql: string) => m.query(sql, p) as Promise<Record<string, string>[]>;

    const sales = await one(
      `SELECT COUNT(*) AS invoices, COALESCE(SUM(total),0) AS total, COALESCE(SUM(paid_amount),0) AS collected,
              COALESCE(SUM(due_amount),0) AS due, COALESCE(SUM(cogs_total),0) AS cogs
         FROM sales_invoices WHERE branch_id = $1 AND business_date = $2`);
    const byMethod = await many(
      `SELECT pm.code, pm.name, pm.type, COALESCE(SUM(sp.amount),0) AS amount
         FROM sales_payments sp JOIN sales_invoices s ON s.id = sp.invoice_id JOIN payment_methods pm ON pm.id = sp.payment_method_id
        WHERE s.branch_id = $1 AND s.business_date = $2 GROUP BY pm.code, pm.name, pm.type ORDER BY pm.name`);
    const returns = await one(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS total, COALESCE(SUM(cost_total),0) AS cost
         FROM sales_returns WHERE branch_id = $1 AND business_date = $2`);
    const due = await one(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE business_date < $2),0) AS opening,
              COALESCE(SUM(amount) FILTER (WHERE business_date = $2 AND type = 'DUE_SALE'),0) AS new_due,
              COALESCE(-SUM(amount) FILTER (WHERE business_date = $2 AND type = 'COLLECTION'),0) AS collections,
              COALESCE(-SUM(amount) FILTER (WHERE business_date = $2 AND type = 'SALARY_SETTLEMENT'),0) AS salary_settlement,
              COALESCE(SUM(amount) FILTER (WHERE business_date = $2 AND type IN ('SALE_RETURN','ADJUSTMENT')),0) AS other,
              COALESCE(SUM(amount) FILTER (WHERE business_date <= $2),0) AS closing
         FROM employee_due_transactions WHERE branch_id = $1`);
    const purchases = await one(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS total FROM purchase_invoices WHERE branch_id = $1 AND business_date = $2`);
    const vendor = await one(
      `SELECT COALESCE(-SUM(amount) FILTER (WHERE business_date = $2 AND type = 'PAYMENT'),0) AS payments,
              COALESCE(-SUM(amount) FILTER (WHERE business_date = $2 AND type = 'PURCHASE_RETURN'),0) AS returns,
              COALESCE(SUM(amount) FILTER (WHERE business_date <= $2),0) AS closing
         FROM vendor_transactions WHERE branch_id = $1`);
    const expenseRows = await many(
      `SELECT c.name AS category, COALESCE(SUM(e.amount),0) AS amount
         FROM expenses e JOIN expense_categories c ON c.id = e.category_id
        WHERE e.branch_id = $1 AND e.expense_date = $2 AND e.status = 'APPROVED' GROUP BY c.name ORDER BY c.name`);
    const stock = await one(
      `SELECT COALESCE(SUM(total_cost) FILTER (WHERE business_date < $2),0) AS opening,
              COALESCE(SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'PURCHASE'),0) AS received,
              COALESCE(SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'TRANSFER_IN'),0) AS transfer_in,
              COALESCE(-SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'TRANSFER_OUT'),0) AS transfer_out,
              COALESCE(-SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'SALE'),0) AS sold,
              COALESCE(SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'SALE_RETURN'),0) AS sale_returns,
              COALESCE(-SUM(total_cost) FILTER (WHERE business_date = $2 AND type = 'PURCHASE_RETURN'),0) AS purchase_returns,
              COALESCE(SUM(total_cost) FILTER (WHERE business_date = $2 AND type IN ('ADJUSTMENT_IN','ADJUSTMENT_OUT')),0) AS adjustments,
              COALESCE(SUM(total_cost) FILTER (WHERE business_date <= $2),0) AS closing
         FROM stock_movements WHERE branch_id = $1`);
    const cashRows = await many(
      `SELECT source_type, direction, COALESCE(SUM(amount),0) AS amount FROM cash_transactions
        WHERE branch_id = $1 AND business_date = $2 GROUP BY source_type, direction ORDER BY direction, source_type`);
    const pending = await one(
      `SELECT (SELECT COUNT(*) FROM expenses WHERE branch_id = $1 AND status = 'PENDING') AS expenses,
              (SELECT COUNT(*) FROM stock_adjustments WHERE branch_id = $1 AND status = 'PENDING') AS adjustments,
              (SELECT COUNT(*) FROM stock_transfers WHERE to_branch_id = $1 AND status = 'DISPATCHED') AS transfers_to_receive,
              (SELECT COUNT(*) FROM stock_transfers WHERE from_branch_id = $1 AND status IN ('REQUESTED','APPROVED')) AS transfers_to_dispatch,
              $2::date AS d`);

    const cashIn = cashRows.filter((r) => r.direction === 'IN').reduce((s, r) => s.plus(D(r.amount)), D(0));
    const cashOut = cashRows.filter((r) => r.direction === 'OUT').reduce((s, r) => s.plus(D(r.amount)), D(0));
    const expected = expectedCash(cashInfo.openingCash, cashIn, cashOut);
    const expensesTotal = expenseRows.reduce((s, r) => s.plus(D(r.amount)), D(0));
    const netSales = D(sales.total).minus(D(returns.total));
    return {
      businessDate: date,
      sales: {
        invoices: Number(sales.invoices), totalSales: num(sales.total), returns: num(returns.total), returnCount: Number(returns.count),
        netSales: money(netSales), collected: num(sales.collected), employeeDue: num(sales.due),
        byPaymentMethod: byMethod.map((r) => ({ code: r.code, name: r.name, type: r.type, amount: num(r.amount) })),
        cogs: money(D(sales.cogs).minus(D(returns.cost))),
      },
      employeeDue: {
        openingDue: num(due.opening), newDue: num(due.new_due), dueCollection: num(due.collections),
        salarySettlement: num(due.salary_settlement), returnsAndAdjustments: num(due.other), closingDue: num(due.closing),
      },
      purchasing: {
        purchases: Number(purchases.count), purchaseAmount: num(purchases.total), purchasePayment: num(vendor.payments),
        purchaseReturns: num(vendor.returns), vendorDue: num(vendor.closing),
      },
      expenses: { total: money(expensesTotal), byCategory: expenseRows.map((r) => ({ category: r.category, amount: num(r.amount) })) },
      inventory: {
        openingStock: num(stock.opening), stockReceived: num(stock.received), transferIn: num(stock.transfer_in),
        transferOut: num(stock.transfer_out), stockSold: num(stock.sold), saleReturns: num(stock.sale_returns),
        purchaseReturns: num(stock.purchase_returns), adjustments: num(stock.adjustments), closingStock: num(stock.closing),
      },
      cash: {
        openingCash: money(cashInfo.openingCash), cashInflow: money(cashIn), cashOutflow: money(cashOut), expectedClosingCash: expected,
        actualClosingCash: cashInfo.actualCash ?? null,
        difference: cashInfo.actualCash !== undefined ? money(D(cashInfo.actualCash).minus(D(expected))) : null,
        breakdown: cashRows.map((r) => ({ source: r.source_type, direction: r.direction, amount: num(r.amount) })),
      },
      pending: {
        expenses: Number(pending.expenses), adjustments: Number(pending.adjustments),
        transfersToReceive: Number(pending.transfers_to_receive), transfersToDispatch: Number(pending.transfers_to_dispatch),
      },
    };
  }

  // ---- Cashier sessions --------------------------------------------------------

  private sessionsForDay(m: EntityManager, branchId: string) {
    return m.getRepository(CashSession).createQueryBuilder('s').leftJoinAndSelect('s.user', 'u')
      .where(`s.branch_id = :branchId AND s.status = 'OPEN'`, { branchId })
      .select(['s.id', 's.userId', 's.openingCash', 's.cashIn', 's.cashOut', 's.expectedCash', 's.openedAt', 'u.id', 'u.name'])
      .getMany();
  }

  async openSession(user: AuthUser, dto: { branchId: string; openingCash?: string }) {
    assertBranch(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      if (await this.cash.openSessionFor(m, branch.id, user.id)) {
        throw conflict('SESSION_ALREADY_OPEN', 'You already have an open cash session at this branch');
      }
      const openingCash = money(dto.openingCash);
      return m.save(m.create(CashSession, {
        branchId: branch.id, userId: user.id, businessDate: day.businessDate, status: 'OPEN',
        openingCash, expectedCash: openingCash,
      }));
    });
  }

  /** Cashier closing: count the till and record the variance against the expected amount. */
  async closeSession(user: AuthUser, id: string, dto: { actualCash: string; remarks?: string | null }) {
    return this.dataSource.transaction(async (m) => {
      const session = await m.createQueryBuilder(CashSession, 's').setLock('pessimistic_write').where('s.id = :id', { id }).getOne();
      if (!session) throw notFound('Cash session');
      assertBranch(user, session.branchId);
      // A cashier closes their own till; a supervisor needs day-close authority to close someone else's.
      if (session.userId !== user.id && !user.can('day_close.close')) {
        throw forbidden('PERMISSION_DENIED', 'Only the cashier or a user who can close the day may close this session');
      }
      if (session.status !== 'OPEN') throw conflict('INVALID_STATUS', 'Session is already closed');
      const expected = expectedCash(session.openingCash, session.cashIn, session.cashOut);
      const difference = D(dto.actualCash).minus(D(expected));
      if (!difference.isZero() && !dto.remarks?.trim()) {
        throw badRequest('DIFFERENCE_NOTE_REQUIRED', `Counted cash differs from expected by ${money(difference)}. Enter an explanation.`, {
          expectedCash: expected, actualCash: money(dto.actualCash), difference: money(difference),
        });
      }
      await m.update(CashSession, id, {
        status: 'CLOSED', expectedCash: expected, actualCash: money(dto.actualCash), difference: money(difference),
        remarks: dto.remarks ?? null, closedAt: new Date(), closedBy: user.id,
      });
      await this.audit.log(m, user, {
        action: 'CASH_SESSION_CLOSED', module: 'cash', branchId: session.branchId, entityType: 'cash_session', entityId: id,
        reference: session.businessDate, after: { expectedCash: expected, actualCash: money(dto.actualCash), difference: money(difference) },
        remarks: dto.remarks ?? null,
      });
      return m.findOneOrFail(CashSession, { where: { id } });
    });
  }

  async mySession(user: AuthUser, branchId: string) {
    assertBranch(user, branchId);
    return this.cash.openSessionFor(this.dataSource.manager, branchId, user.id);
  }

  async sessions(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(CashSession).createQueryBuilder('s')
      .leftJoinAndSelect('s.branch', 'b').leftJoin('s.user', 'u').addSelect(['u.id', 'u.name', 'u.username']);
    if (scope) qb.andWhere('s.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    // Without supervisory rights a cashier only sees their own sessions.
    if (!user.can('day_close.close') && !user.can('cash.movement')) qb.andWhere('s.user_id = :me', { me: user.id });
    if (q.status) qb.andWhere('s.status = :s', { s: q.status });
    if (q.from) qb.andWhere('s.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('s.business_date <= :to', { to: q.to });
    return paginate(qb.orderBy('s.openedAt', 'DESC'), q);
  }

  // ---- Manual cash movements (other receipts, bank deposits, owner funding…) ---

  async createMovement(user: AuthUser, dto: { branchId: string; direction: 'IN' | 'OUT'; amount: string; contraAccountId: string; description: string }) {
    assertBranch(user, dto.branchId);
    if (D(dto.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Amount must be greater than zero');
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const contra = await m.findOne(Account, { where: { id: dto.contraAccountId } });
      if (!contra || contra.isGroup || contra.status !== 'ACTIVE') throw badRequest('INVALID_ACCOUNT', 'Select an active, postable contra account');
      if (contra.id === (await this.journal.accountIdFor('CASH_IN_HAND', m))) throw badRequest('INVALID_ACCOUNT', 'The contra account cannot be Cash in Hand');
      const id = randomUUID();
      const movementNo = await this.sequences.documentNo(m, DOC.CASH_MOVEMENT, branch.code, day.businessDate);
      await this.cash.record(m, user, {
        branchId: branch.id, businessDate: day.businessDate, direction: dto.direction, amount: dto.amount,
        sourceType: 'CASH_MOVEMENT', sourceId: id, referenceNo: movementNo, description: dto.description,
      });
      await this.journal.post(m, {
        branch, businessDate: day.businessDate, referenceType: 'CASH_MOVEMENT', referenceId: id, referenceNo: movementNo,
        createdBy: user.id, description: dto.description,
        lines: dto.direction === 'IN'
          ? [{ key: 'CASH_IN_HAND', debit: dto.amount }, { accountId: contra.id, credit: dto.amount }]
          : [{ accountId: contra.id, debit: dto.amount }, { key: 'CASH_IN_HAND', credit: dto.amount }],
      });
      await m.insert(CashMovement, {
        id, movementNo, branchId: branch.id, direction: dto.direction, amount: money(dto.amount), contraAccountId: contra.id,
        description: dto.description, businessDate: day.businessDate, createdBy: user.id,
      });
      await this.audit.log(m, user, {
        action: 'CASH_MOVEMENT', module: 'cash', branchId: branch.id, entityType: 'cash_movement', entityId: id, reference: movementNo,
        after: { direction: dto.direction, amount: money(dto.amount), contra: contra.code }, remarks: dto.description,
      });
      return m.findOneOrFail(CashMovement, { where: { id }, relations: { contraAccount: true } });
    });
  }

  async movements(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(CashMovement).createQueryBuilder('c')
      .leftJoinAndSelect('c.branch', 'b').leftJoinAndSelect('c.contraAccount', 'a');
    if (scope) qb.andWhere('c.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.from) qb.andWhere('c.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('c.business_date <= :to', { to: q.to });
    return paginate(qb.orderBy('c.createdAt', 'DESC'), q);
  }
}
