import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser, branchScope } from '../auth/auth-user.js';
import { businessDateIn, dateTimeIn } from '../common/business-date.js';
import { D, Decimal, money, Num } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { env } from '../config/env.js';
import type { TableData } from '../exports/export.util.js';
import {
  Employee,
  SalaryCreditCycle,
  SalaryCreditUsage,
  SalaryCreditUsageType,
} from '../employees/entities.js';

/**
 * The Salary Credit cycle runs every month from the 5th through the 4th of the next
 * month, in the business timezone (Asia/Dhaka). Pure function.
 */
export function cycleWindow(businessDate: string): { cycleStart: string; cycleEnd: string } {
  // Parse YYYY-MM-DD without ever going through UTC.
  const [y, m, d] = businessDate.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`Invalid business date: ${businessDate}`);
  let startY = y, startM = m;
  if (d < 5) {
    startM -= 1;
    if (startM === 0) { startM = 12; startY -= 1; }
  }
  // Cycle end is the 4th of the following month.
  let endY = startY, endM = startM + 1;
  if (endM === 13) { endM = 1; endY += 1; }
  const pad = (n: number) => String(n).padStart(2, '0');
  return { cycleStart: `${startY}-${pad(startM)}-05`, cycleEnd: `${endY}-${pad(endM)}-04` };
}

/** Next cycle after `cycleStart` (`YYYY-MM-05` → one month later). Pure function. */
export function nextCycleStart(cycleStart: string): string {
  const [y, m] = cycleStart.split('-').map(Number);
  const nm = m === 12 ? 1 : m + 1;
  const ny = m === 12 ? y + 1 : y;
  return `${ny}-${String(nm).padStart(2, '0')}-05`;
}

export function computeAllowance(salary: Num, pct: Num): string {
  return money(D(salary).times(D(pct)).dividedBy(100));
}

@Injectable()
export class SalaryCreditService {
  constructor(private readonly dataSource: DataSource) {}

  /** Branch timezone business date; same clock as every other business-day decision. */
  private today(): string {
    return businessDateIn(env().defaultTimezone);
  }

  /**
   * Opens the current cycle for every eligible employee. Called by the scheduler on the
   * 5th of every month (and defensively on boot) so new allowances become available even
   * if nobody has visited an employee's page or made a sale yet. Idempotent: `ensureCurrentCycle`
   * guards against duplicates with a unique partial index and a row lock, so this method is
   * safe to invoke repeatedly or concurrently.
   */
  async openCurrentCycleForAll(forDate?: string): Promise<{ eligible: number; opened: number; alreadyOpen: number; errors: number }> {
    const target = forDate ?? this.today();
    const eligible: { id: string }[] = await this.dataSource.query(
      `SELECT id FROM employees
        WHERE status = 'ACTIVE' AND salary_credit_enabled = true AND salary_credit_percentage > 0
        ORDER BY id`,
    );
    let opened = 0, alreadyOpen = 0, errors = 0;
    for (const row of eligible) {
      try {
        const result = await this.dataSource.transaction(async (m) => {
          const beforeCount: { n: string }[] = await m.query(
            `SELECT COUNT(*)::text AS n FROM salary_credit_cycles WHERE employee_id = $1`,
            [row.id],
          );
          await this.ensureCurrentCycle(m, row.id, target);
          const afterCount: { n: string }[] = await m.query(
            `SELECT COUNT(*)::text AS n FROM salary_credit_cycles WHERE employee_id = $1`,
            [row.id],
          );
          return Number(afterCount[0].n) > Number(beforeCount[0].n);
        });
        if (result) opened++; else alreadyOpen++;
      } catch {
        errors++;
      }
    }
    return { eligible: eligible.length, opened, alreadyOpen, errors };
  }

  /** Row-locks the current OPEN cycle (or null if none exists). */
  async lockOpenCycle(m: EntityManager, employeeId: string): Promise<SalaryCreditCycle | null> {
    return (await m
      .createQueryBuilder(SalaryCreditCycle, 'c')
      .setLock('pessimistic_write')
      .where('c.employee_id = :employeeId AND c.status = :s', { employeeId, s: 'OPEN' })
      .getOne()) ?? null;
  }

  /**
   * Returns the employee's current applicable cycle, creating any missing cycles up to
   * the target business date (today unless given). Idempotent and safe to call
   * concurrently: a unique index on (employee_id, cycle_start) and the partial index on
   * (employee_id) WHERE status = 'OPEN' prevent duplicates. Previous cycles are closed in
   * order; each new cycle snapshots the employee's salary and salary-credit percentage.
   * If the employee is not eligible (`salary_credit_enabled = false` or
   * `salary_credit_percentage = 0`), no cycle is created and `null` is returned.
   */
  async ensureCurrentCycle(m: EntityManager, employeeId: string, forDate?: string): Promise<SalaryCreditCycle | null> {
    const target = forDate ?? this.today();
    const { cycleStart: targetStart, cycleEnd: targetEnd } = cycleWindow(target);
    const emp = await m.findOne(Employee, { where: { id: employeeId } });
    if (!emp) throw notFound('Employee');
    if (emp.status !== 'ACTIVE' || !emp.salaryCreditEnabled || D(emp.salaryCreditPercentage).lessThanOrEqualTo(0)) {
      return null;
    }

    // Lock the employee row for the duration of cycle creation so concurrent callers
    // serialise. (Employee rows are never updated in the sales hot path, so this does not
    // interfere with normal sales.)
    await m.query(`SELECT 1 FROM employees WHERE id = $1 FOR UPDATE`, [employeeId]);

    const existingTarget = await m.findOne(SalaryCreditCycle, { where: { employeeId, cycleStart: targetStart } });
    if (existingTarget && existingTarget.status === 'OPEN') return existingTarget;

    // Catch up any missing cycles: close every OPEN earlier cycle in chronological order,
    // then create new ones up to and including the target.
    const openCycles = await m.find(SalaryCreditCycle, {
      where: { employeeId, status: 'OPEN' as const },
      order: { cycleStart: 'ASC' },
    });
    for (const open of openCycles) {
      if (open.cycleStart >= targetStart) continue;
      await m.update(SalaryCreditCycle, open.id, {
        status: 'CLOSED', closedAt: new Date(), pendingDeduction: open.used,
      });
    }

    // Find the latest known cycle_start for this employee; create forward from there.
    const [latest]: { cycle_start: string }[] = await m.query(
      `SELECT cycle_start::text FROM salary_credit_cycles WHERE employee_id = $1 ORDER BY cycle_start DESC LIMIT 1`,
      [employeeId],
    );
    let cursor = latest ? nextCycleStart(latest.cycle_start) : targetStart;
    while (cursor <= targetStart) {
      const { cycleEnd } = cycleWindow(cursor);
      const existing = await m.findOne(SalaryCreditCycle, { where: { employeeId, cycleStart: cursor } });
      if (!existing) {
        const allowance = computeAllowance(emp.salaryAmount, emp.salaryCreditPercentage);
        const isTarget = cursor === targetStart;
        await m.insert(SalaryCreditCycle, {
          id: randomUUID(),
          employeeId,
          cycleStart: cursor,
          cycleEnd,
          salaryAmount: emp.salaryAmount,
          creditPercentage: emp.salaryCreditPercentage,
          allowance,
          used: '0',
          pendingDeduction: '0',
          status: isTarget ? 'OPEN' : 'CLOSED',
          closedAt: isTarget ? null : new Date(),
        });
      }
      cursor = nextCycleStart(cursor);
    }

    return (await m.findOneOrFail(SalaryCreditCycle, { where: { employeeId, cycleStart: targetStart } }));
  }

  /** Available Salary Credit = allowance − used; 0 if the cycle is closed or missing. */
  availableInCycle(cycle: SalaryCreditCycle | null): string {
    if (!cycle || cycle.status !== 'OPEN') return '0.00';
    return money(Decimal.max(D(cycle.allowance).minus(D(cycle.used)), 0));
  }

  /**
   * Records a Salary Credit purchase against the employee's current cycle. Called from
   * the sales service in the SAME transaction that created the invoice. Validates the
   * amount against the available allowance; the invoice is rolled back if not enough.
   * Returns the usage row for audit linking.
   */
  async applyPurchase(
    m: EntityManager,
    input: {
      employeeId: string;
      branchId: string;
      invoiceId: string;
      amount: Num;
      businessDate: string;
      userId?: string | null;
    },
  ): Promise<{ usageId: string; cycleId: string; allowance: string; used: string; available: string }> {
    const amount = D(input.amount).toDecimalPlaces(2);
    if (amount.lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Salary Credit amount must be greater than zero');
    const cycle = await this.ensureCurrentCycle(m, input.employeeId, input.businessDate);
    if (!cycle) {
      throw conflict('SALARY_CREDIT_NOT_AVAILABLE', 'This employee is not eligible for Salary Credit', { employeeId: input.employeeId });
    }
    // Row-lock the exact cycle we just created / loaded so concurrent purchases serialise.
    const locked = await m.createQueryBuilder(SalaryCreditCycle, 'c')
      .setLock('pessimistic_write').where('c.id = :id', { id: cycle.id }).getOneOrFail();
    const used = D(locked.used);
    const allowance = D(locked.allowance);
    const available = allowance.minus(used);
    if (amount.greaterThan(available)) {
      throw conflict('SALARY_CREDIT_EXHAUSTED', 'The amount exceeds the available Salary Credit', {
        allowance: money(allowance),
        used: money(used),
        available: money(available),
        requested: money(amount),
        cycleStart: locked.cycleStart,
        cycleEnd: locked.cycleEnd,
      });
    }
    const newUsed = used.plus(amount);
    await m.update(SalaryCreditCycle, locked.id, { used: money(newUsed) });
    const usageId = randomUUID();
    await m.insert(SalaryCreditUsage, {
      id: usageId,
      cycleId: locked.id,
      employeeId: input.employeeId,
      branchId: input.branchId,
      invoiceId: input.invoiceId,
      returnId: null,
      type: 'PURCHASE' as SalaryCreditUsageType,
      amount: money(amount),
      balanceAfter: money(newUsed),
      businessDate: input.businessDate,
      createdBy: input.userId ?? null,
    });
    return {
      usageId,
      cycleId: locked.id,
      allowance: money(allowance),
      used: money(newUsed),
      available: money(available.minus(amount)),
    };
  }

  /**
   * Reverses a Salary Credit purchase on a return. Must be called in the sales-return
   * transaction. Returns the amount actually reversed against the cycle.
   *
   * Returns are always posted against the cycle the purchase was in — OPEN or CLOSED —
   * so available credit is restored and the cycle's pending-deduction snapshot (used by
   * the monthly report) decreases in lock-step with the usage ledger.
   */
  async reverseForReturn(
    m: EntityManager,
    input: {
      invoiceId: string;
      returnId: string;
      requested: Num;
      businessDate: string;
      employeeId: string;
      branchId: string;
      userId?: string | null;
    },
  ): Promise<{ reversed: string; refundable: string; cycleId: string | null; alreadyConfirmed: boolean }> {
    const requested = D(input.requested).toDecimalPlaces(2);
    if (requested.lessThanOrEqualTo(0)) {
      return { reversed: '0.00', refundable: '0.00', cycleId: null, alreadyConfirmed: false };
    }
    const [purchase]: { id: string; cycle_id: string; amount: string; reversed: string }[] = await m.query(
      `SELECT u.id, u.cycle_id, u.amount::text,
              COALESCE((SELECT SUM(-r.amount) FROM salary_credit_usages r
                         WHERE r.cycle_id = u.cycle_id AND r.invoice_id = u.invoice_id AND r.type = 'RETURN_REVERSAL'), 0)::text AS reversed
         FROM salary_credit_usages u
        WHERE u.invoice_id = $1 AND u.type = 'PURCHASE' LIMIT 1`,
      [input.invoiceId],
    );
    if (!purchase) return { reversed: '0.00', refundable: '0.00', cycleId: null, alreadyConfirmed: false };
    const remaining = D(purchase.amount).minus(D(purchase.reversed));
    const target = Decimal.min(requested, remaining);
    if (target.lessThanOrEqualTo(0)) {
      return { reversed: '0.00', refundable: '0.00', cycleId: purchase.cycle_id, alreadyConfirmed: false };
    }
    const cycle = await m.createQueryBuilder(SalaryCreditCycle, 'c')
      .setLock('pessimistic_write').where('c.id = :id', { id: purchase.cycle_id }).getOneOrFail();
    const newUsed = Decimal.max(D(cycle.used).minus(target), 0);
    const update: Partial<SalaryCreditCycle> = { used: money(newUsed) };
    // A closed cycle's pending deduction follows the usage down (minimum 0): the next
    // batch export will see the reduced amount.
    if (cycle.status === 'CLOSED') {
      update.pendingDeduction = money(Decimal.max(D(cycle.pendingDeduction).minus(target), 0));
    }
    await m.update(SalaryCreditCycle, cycle.id, update);
    await m.insert(SalaryCreditUsage, {
      id: randomUUID(),
      cycleId: cycle.id,
      employeeId: input.employeeId,
      branchId: input.branchId,
      invoiceId: input.invoiceId,
      returnId: input.returnId,
      type: 'RETURN_REVERSAL',
      amount: money(target.negated()),
      balanceAfter: money(newUsed),
      businessDate: input.businessDate,
      createdBy: input.userId ?? null,
    });
    return { reversed: money(target), refundable: '0.00', cycleId: cycle.id, alreadyConfirmed: false };
  }

  /**
   * Current cycle view for the UI: allowance, used, available, pending deductions and
   * historical cycles. Non-eligible employees return an empty summary.
   */
  async summary(employeeId: string) {
    const emp = await this.dataSource.getRepository(Employee).findOne({ where: { id: employeeId } });
    if (!emp) throw notFound('Employee');
    const today = this.today();
    // Create cycles if due; it is safe for a plain GET to do so (idempotent).
    let currentCycle: SalaryCreditCycle | null = null;
    if (emp.salaryCreditEnabled && D(emp.salaryCreditPercentage).greaterThan(0)) {
      currentCycle = await this.dataSource.transaction((m) => this.ensureCurrentCycle(m, employeeId, today));
    }
    const cycles = await this.dataSource.getRepository(SalaryCreditCycle).find({
      where: { employeeId }, order: { cycleStart: 'DESC' }, take: 24,
    });
    const [{ pending }]: { pending: string }[] = await this.dataSource.query(
      `SELECT COALESCE(SUM(pending_deduction), 0)::numeric(14,2) AS pending
         FROM salary_credit_cycles WHERE employee_id = $1 AND status = 'CLOSED' AND pending_deduction > 0`,
      [employeeId],
    );
    return {
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      name: emp.name,
      salaryAmount: emp.salaryAmount,
      salaryCreditEnabled: emp.salaryCreditEnabled,
      salaryCreditPercentage: emp.salaryCreditPercentage,
      currentCycle: currentCycle
        ? {
            id: currentCycle.id,
            cycleStart: currentCycle.cycleStart,
            cycleEnd: currentCycle.cycleEnd,
            allowance: money(currentCycle.allowance),
            used: money(currentCycle.used),
            available: this.availableInCycle(currentCycle),
            status: currentCycle.status,
          }
        : null,
      pendingDeduction: money(pending),
      history: cycles.map((c) => ({
        id: c.id, cycleStart: c.cycleStart, cycleEnd: c.cycleEnd,
        allowance: money(c.allowance), used: money(c.used),
        pendingDeduction: money(c.pendingDeduction), status: c.status, closedAt: c.closedAt,
      })),
    };
  }

  async usageLedger(employeeId: string, limit = 100) {
    const rows: {
      id: string; cycle_id: string; cycle_start: string; branch_id: string; branch_code: string; branch_name: string;
      invoice_id: string; invoice_no: string; return_id: string | null; return_no: string | null;
      type: string; amount: string; balance_after: string; business_date: string; created_at: Date;
    }[] = await this.dataSource.query(
      `SELECT u.id, u.cycle_id, c.cycle_start::text, u.branch_id, b.code AS branch_code, b.name AS branch_name,
              u.invoice_id, i.invoice_no, u.return_id, r.return_no,
              u.type, u.amount, u.balance_after, u.business_date::text, u.created_at
         FROM salary_credit_usages u
         JOIN salary_credit_cycles c ON c.id = u.cycle_id
         JOIN branches b ON b.id = u.branch_id
         JOIN sales_invoices i ON i.id = u.invoice_id
         LEFT JOIN sales_returns r ON r.id = u.return_id
        WHERE u.employee_id = $1 ORDER BY u.created_at DESC, u.id DESC LIMIT $2`,
      [employeeId, limit],
    );
    return rows.map((r) => ({
      id: r.id, cycleId: r.cycle_id, cycleStart: r.cycle_start,
      branchId: r.branch_id, branchCode: r.branch_code, branchName: r.branch_name,
      invoiceId: r.invoice_id, invoiceNo: r.invoice_no,
      returnId: r.return_id, returnNo: r.return_no,
      type: r.type, amount: money(r.amount), balanceAfter: money(r.balance_after),
      businessDate: r.business_date, createdAt: r.created_at,
    }));
  }

  /**
   * Monthly salary-deduction report — one row per employee per cycle, read directly
   * from `salary_credit_cycles` + `salary_credit_usages`. The report is read-only: it
   * posts no journal and inserts no "batch" row, so running it any number of times
   * produces the same result and never duplicates deductions.
   *
   *  - `cycleStartInput` may be any date in the target cycle; the service normalises it
   *    to that cycle's 5th-of-month start.
   *  - `branchId` filters to employees whose home branch is this one; omit for all.
   */
  async monthlyReport(user: AuthUser, cycleStartInput: string, branchId?: string): Promise<{
    cycleStart: string; cycleEnd: string;
    rows: {
      employeeId: string; employeeCode: string; employeeName: string;
      department: string | null; homeBranchCode: string; homeBranchName: string;
      salaryAmount: string; salaryCreditPercentage: string;
      allowance: string; used: string; amountToDeduct: string; remaining: string;
      cycleStatus: 'OPEN' | 'CLOSED';
    }[];
    totals: { allowance: string; used: string; amountToDeduct: string; remaining: string };
    table: TableData;
  }> {
    const { cycleStart, cycleEnd } = cycleWindow(cycleStartInput);
    const scope = branchScope(user, branchId);
    // Pull every cycle for this exact start; a non-eligible employee has no cycle row,
    // so they are naturally excluded.
    const rows: {
      employee_id: string; employee_code: string; name: string; department: string | null;
      branch_id: string; branch_code: string; branch_name: string;
      salary_amount: string; sc_percentage: string;
      allowance: string; used: string; status: 'OPEN' | 'CLOSED';
    }[] = await this.dataSource.query(
      `SELECT e.id AS employee_id, e.employee_code, e.name, e.department,
              e.branch_id, b.code AS branch_code, b.name AS branch_name,
              c.salary_amount::text AS salary_amount, c.credit_percentage::text AS sc_percentage,
              c.allowance::text AS allowance, c.used::text AS used, c.status
         FROM salary_credit_cycles c
         JOIN employees e ON e.id = c.employee_id
         JOIN branches b ON b.id = e.branch_id
        WHERE c.cycle_start = $1::date
          AND ($2::uuid[] IS NULL OR e.branch_id = ANY($2::uuid[]))
        ORDER BY b.code, e.employee_code`,
      [cycleStart, scope ?? null],
    );
    const reportRows = rows.map((r) => {
      const used = D(r.used);
      // `used` is the net cycle usage (purchases − return reversals) and is also what
      // the salary deduction for that cycle should be.
      return {
        employeeId: r.employee_id,
        employeeCode: r.employee_code,
        employeeName: r.name,
        department: r.department,
        homeBranchCode: r.branch_code,
        homeBranchName: r.branch_name,
        salaryAmount: money(r.salary_amount),
        salaryCreditPercentage: r.sc_percentage,
        allowance: money(r.allowance),
        used: money(used),
        amountToDeduct: money(used),
        remaining: money(Decimal.max(D(r.allowance).minus(used), 0)),
        cycleStatus: r.status,
      };
    });
    const totals = {
      allowance: money(reportRows.reduce((s, r) => s.plus(D(r.allowance)), D(0))),
      used: money(reportRows.reduce((s, r) => s.plus(D(r.used)), D(0))),
      amountToDeduct: money(reportRows.reduce((s, r) => s.plus(D(r.amountToDeduct)), D(0))),
      remaining: money(reportRows.reduce((s, r) => s.plus(D(r.remaining)), D(0))),
    };
    const table: TableData = {
      title: 'Salary Credit — monthly deduction report',
      subtitle: `Cycle ${cycleStart} to ${cycleEnd}${branchId ? ` · one branch` : ' · all branches'}`,
      generatedAt: dateTimeIn(env().defaultTimezone),
      columns: [
        { key: 'homeBranchCode', label: 'Branch' },
        { key: 'employeeCode', label: 'Employee ID' },
        { key: 'employeeName', label: 'Employee name' },
        { key: 'department', label: 'Department' },
        { key: 'cycleWindow', label: 'Cycle' },
        { key: 'salaryAmount', label: 'Salary', type: 'money' },
        { key: 'salaryCreditPercentage', label: 'SC %', type: 'number' },
        { key: 'allowance', label: 'Allowance', type: 'money' },
        { key: 'used', label: 'Used', type: 'money' },
        { key: 'amountToDeduct', label: 'Amount to deduct', type: 'money' },
        { key: 'remaining', label: 'Remaining allowance', type: 'money' },
        { key: 'cycleStatus', label: 'Cycle status' },
      ],
      rows: reportRows.map((r) => ({ ...r, cycleWindow: `${cycleStart} to ${cycleEnd}` })),
      totals: { homeBranchCode: 'Total', ...totals },
    };
    return { cycleStart, cycleEnd, rows: reportRows, totals, table };
  }
}
