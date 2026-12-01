import { Controller, Get, Injectable, Param, Query, Res } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { AnyPermission, assertPermission, AuthUser, branchScope, CurrentUser, Permissions } from '../auth/auth-user.js';
import { addDays, businessDateIn } from '../common/business-date.js';
import { D, Decimal, money } from '../common/decimal.js';
import { badRequest, forbidden, notFound } from '../common/errors.js';
import { IsDateOnly } from '../common/validators.js';
import { env } from '../config/env.js';
import { DayCloseService } from '../day-close/day-close.service.js';
import { DayService } from '../day-close/day.service.js';
import { DailyClosing } from '../day-close/entities.js';
import { outstandingTotals } from '../employee-credit/credit.service.js';
import { EXPORT_FORMATS, renderTable, sendFile, TableData } from '../exports/export.util.js';
import { Branch } from '../organizations/entities.js';
import { FINANCIAL_REPORTS, profitAndLoss } from './financial.reports.js';
import { OPERATIONAL_REPORTS } from './operational.reports.js';
import { col, Q, ReportDef, ReportFilters, Row, table } from './report-kit.js';

class ReportQueryDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsOptional() @IsDateOnly() from?: string;
  @IsOptional() @IsDateOnly() to?: string;
  @IsOptional() @IsUUID() productId?: string;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsUUID() employeeId?: string;
  @IsOptional() @IsUUID() vendorId?: string;
  @IsOptional() @IsUUID() accountId?: string;
  @IsOptional() @IsString() @MaxLength(20) groupBy?: string;
  @IsOptional() @IsIn(EXPORT_FORMATS) format?: string;
}

class SalesSummaryQueryDto {
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) view?: 'daily' | 'monthly' | 'yearly';
  @IsOptional() @IsUUID() branchId?: string;
  /** Daily view: an inclusive range of business dates. */
  @IsOptional() @IsDateOnly() from?: string;
  @IsOptional() @IsDateOnly() to?: string;
  /** Monthly and yearly views. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(2000) @Max(2100) year?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(12) month?: number;
}

/** Sales figures of one period (a business date or a month). Every amount is by posting date. */
export interface PeriodSales {
  period: string;
  /** Invoices issued in the period (including any cancelled later). */
  invoices: number;
  /** Total of the invoices issued in the period. */
  grossSales: string;
  /** Invoices cancelled in the period, and their value. */
  cancelledInvoices: number;
  cancellations: string;
  /** Gross sales − cancellations: sales that stand as completed. */
  completedSales: string;
  /** Goods returned in the period, at the price charged. */
  returnCount: number;
  salesReturns: string;
  /** Gross sales − cancellations − sales returns. */
  netSales: string;
  /** Of the gross sales: paid at checkout, and sold on employee credit. */
  paidAtCheckout: string;
  creditSales: string;
  /** Money received against earlier credit sales. Never part of sales. */
  dueCollections: string;
  dueCollectionReceipts: number;
}

const ZERO_PERIOD = (period: string): PeriodSales => ({
  period, invoices: 0, grossSales: '0.00', cancelledInvoices: 0, cancellations: '0.00', completedSales: '0.00', returnCount: 0, salesReturns: '0.00',
  netSales: '0.00', paidAtCheckout: '0.00', creditSales: '0.00', dueCollections: '0.00', dueCollectionReceipts: 0,
});

/** Adds period rows into one total. Pure function. */
export function totalOfPeriods(rows: PeriodSales[], label = 'TOTAL'): PeriodSales {
  const add = (key: keyof PeriodSales) => money(rows.reduce((t, r) => t.plus(D(r[key] as string)), D(0)));
  const count = (key: keyof PeriodSales) => rows.reduce((t, r) => t + (r[key] as number), 0);
  return {
    period: label, invoices: count('invoices'), grossSales: add('grossSales'), cancelledInvoices: count('cancelledInvoices'), cancellations: add('cancellations'),
    completedSales: add('completedSales'), returnCount: count('returnCount'), salesReturns: add('salesReturns'), netSales: add('netSales'),
    paidAtCheckout: add('paidAtCheckout'), creditSales: add('creditSales'), dueCollections: add('dueCollections'), dueCollectionReceipts: count('dueCollectionReceipts'),
  };
}

/** The period keys of a range: every date (YYYY-MM-DD) or every month (YYYY-MM), in order. Pure function. */
export function periodKeys(from: string, to: string, bucket: 'day' | 'month'): string[] {
  const keys: string[] = [];
  if (bucket === 'day') {
    for (let d = from; d <= to; d = addDays(d, 1)) keys.push(d);
  } else {
    let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
    const last = to.slice(0, 7);
    for (;;) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      if (key > last) break;
      keys.push(key);
      if (++m > 12) { m = 1; y++; }
    }
  }
  return keys;
}

@Injectable()
export class ReportsService {
  private readonly registry: ReportDef[];

  constructor(
    private readonly dataSource: DataSource,
    private readonly dayClose: DayCloseService,
    private readonly day: DayService,
  ) {
    const find = (key: string) => [...OPERATIONAL_REPORTS, ...FINANCIAL_REPORTS].find((r) => r.key === key)!;
    const alias = (key: string, source: string, title: string, description: string): ReportDef => ({
      ...find(source), key, title, description, group: 'management',
      run: async (ds, f) => ({ ...(await find(source).run(ds, f)), title }),
    });
    this.registry = [
      ...OPERATIONAL_REPORTS,
      ...FINANCIAL_REPORTS,
      {
        key: 'sales-performance', title: 'Sales Performance', group: 'management', filters: ['branch', 'dateRange'],
        description: 'Invoices, sales, discounts and returns per salesman',
        run: async (ds, f) => {
          const q = new Q();
          const rows: Row[] = await ds.query(
            `SELECT u.name AS salesman, b.name AS branch, COUNT(*)::int AS invoices, SUM(s.total) AS sales, SUM(s.discount_total) AS discounts,
                    SUM(s.returned_total) AS returned, SUM(s.due_amount) AS on_due, AVG(s.total)::numeric(14,2) AS average_invoice
               FROM sales_invoices s JOIN users u ON u.id = s.salesman_id JOIN branches b ON b.id = s.branch_id
              WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)}
              GROUP BY u.id, b.name, b.code ORDER BY sales DESC`, q.params);
          return table('Sales Performance', f, [
            col('salesman', 'Salesman'), col('branch', 'Branch'), col('invoices', 'Invoices', 'number'), col('sales', 'Sales', 'money'),
            col('discounts', 'Discounts', 'money'), col('returned', 'Returned', 'money'), col('on_due', 'On Due', 'money'),
            col('average_invoice', 'Avg Invoice', 'money'),
          ], rows, { totals: true, skipTotals: ['average_invoice'] });
        },
      },
      alias('profitability', 'cogs', 'Profitability', 'Revenue, COGS, gross profit and margin by a chosen dimension'),
      alias('inventory-value', 'inventory-valuation', 'Inventory Value', 'Stock value per branch and category'),
      alias('outstanding-due', 'employee-due', 'Outstanding Due', 'Employee due movement and closing balance'),
      alias('vendor-outstanding', 'vendor-payable', 'Vendor Outstanding', 'Vendor payable movement and closing balance'),
      alias('cashbook-daily', 'cash-summary', 'Cashbook — Daily Balances', 'Opening balance, receipts, payments, closing balance and counted cash per business day'),
      {
        key: 'daily-summary', title: 'Daily Business Summary', group: 'management', filters: ['branch', 'asOf'], requires: 'cash.view',
        description: 'Sales, employee due, purchasing, expenses, inventory and cash for one business date',
        run: (_ds, f) => this.dailySummary(f),
      },
    ];
  }

  catalog(user: AuthUser) {
    return this.registry
      .filter((r) => user.can(`reports.${r.group}`) && (!r.requires || user.can(r.requires)))
      .map(({ key, title, group, description, filters, groupByOptions }) => ({ key, title, group, description, filters, groupByOptions }));
  }

  async run(user: AuthUser, key: string, query: ReportQueryDto): Promise<TableData> {
    const def = this.registry.find((r) => r.key === key);
    if (!def) throw notFound('Report');
    assertPermission(user, `reports.${def.group}`);
    if (def.requires) assertPermission(user, def.requires);
    const today = businessDateIn(env().defaultTimezone);
    const to = query.to ?? today;
    const from = query.from ?? `${to.slice(0, 8)}01`;
    if (from > to) throw badRequest('INVALID_PERIOD', '"from" must not be after "to"');
    // Reports can only ever read the branches the caller has been granted.
    const filters: ReportFilters = {
      branchIds: branchScope(user, query.branchId), from, to, productId: query.productId, categoryId: query.categoryId,
      employeeId: query.employeeId, vendorId: query.vendorId, accountId: query.accountId, groupBy: query.groupBy,
    };
    return def.run(this.dataSource, filters);
  }

  private async dailySummary(f: ReportFilters): Promise<TableData> {
    const m = this.dataSource.manager;
    const branches = await m.getRepository(Branch).createQueryBuilder('b')
      .where(f.branchIds ? 'b.id IN (:...ids)' : 'TRUE', { ids: f.branchIds?.length ? f.branchIds : ['00000000-0000-0000-0000-000000000000'] })
      .andWhere(`b.status = 'ACTIVE'`).orderBy('b.code').getMany();
    const rows: Row[] = [];
    for (const b of branches) {
      const day = await m.findOne(DailyClosing, { where: { branchId: b.id, businessDate: f.to } });
      const s = await this.dayClose.buildSummary(m, b.id, f.to, { openingCash: day?.openingCash ?? '0', actualCash: day?.actualCash ?? undefined });
      const add = (section: string, measure: string, value: unknown, type: 'money' | 'count' = 'money') =>
        rows.push({ branch: b.name, day_status: day?.status ?? 'NOT OPENED', section, measure, value: type === 'money' ? money(value as string) : String(value) });
      add('Sales', 'Total invoices', s.sales.invoices, 'count');
      add('Sales', 'Total sales', s.sales.totalSales);
      for (const pm of s.sales.byPaymentMethod) add('Sales', `${pm.name} sales`, pm.amount);
      add('Sales', 'Sales returns', s.sales.returns);
      add('Sales', 'Total collected amount', s.sales.collected);
      add('Employee Due', 'Opening due', s.employeeDue.openingDue);
      add('Employee Due', 'New due', s.employeeDue.newDue);
      add('Employee Due', 'Due collection', s.employeeDue.dueCollection);
      add('Employee Due', 'Salary settlement', s.employeeDue.salarySettlement);
      add('Employee Due', 'Returns and adjustments', s.employeeDue.returnsAndAdjustments);
      add('Employee Due', 'Closing due', s.employeeDue.closingDue);
      add('Purchasing', 'Purchase amount', s.purchasing.purchaseAmount);
      add('Purchasing', 'Purchase payment', s.purchasing.purchasePayment);
      add('Purchasing', 'Vendor due', s.purchasing.vendorDue);
      add('Expenses', 'Total expenses', s.expenses.total);
      for (const e of s.expenses.byCategory) add('Expenses', `  ${e.category}`, e.amount);
      add('Inventory', 'Opening stock', s.inventory.openingStock);
      add('Inventory', 'Stock received', s.inventory.stockReceived);
      add('Inventory', 'Stock transferred in', s.inventory.transferIn);
      add('Inventory', 'Stock transferred out', s.inventory.transferOut);
      add('Inventory', 'Stock sold (at cost)', s.inventory.stockSold);
      add('Inventory', 'Sales returns (at cost)', s.inventory.saleReturns);
      add('Inventory', 'Purchase returns', s.inventory.purchaseReturns);
      add('Inventory', 'Adjustments', s.inventory.adjustments);
      add('Inventory', 'Closing stock', s.inventory.closingStock);
      add('Cash', 'Opening cash', s.cash.openingCash);
      add('Cash', 'Cash inflow', s.cash.cashInflow);
      add('Cash', 'Cash outflow', s.cash.cashOutflow);
      add('Cash', 'Expected closing cash', s.cash.expectedClosingCash);
      if (s.cash.actualClosingCash !== null) {
        add('Cash', 'Actual closing cash', s.cash.actualClosingCash);
        add('Cash', 'Difference', s.cash.difference);
      }
    }
    return table('Daily Business Summary', f, [
      // Values are pre-formatted because the column mixes counts and amounts.
      col('branch', 'Branch'), col('day_status', 'Day Status'), col('section', 'Section'), col('measure', 'Measure'), col('value', 'Value'),
    ], rows, { subtitle: `Business date ${f.to}` });
  }

  /**
   * Dashboard (SRS §45), limited to the caller's branch scope. Definitions:
   *  - The "today" figures cover one business date per branch: the date chosen with `date`,
   *    otherwise the date a transaction posted right now would carry — the calendar date in the
   *    branch timezone (or a backdated day while an authorised user has one open).
   *  - Gross sales = invoice totals posted on the day. Returns and cancellations are counted on
   *    the day they are posted. Net sales = gross sales − returns − cancellations.
   *  - Due collections are money received against earlier credit sales; they are never sales.
   *  - Payment-method figures: sales receipts − refunds + due collections = net received.
   *  - Outstanding employee due: across all branches, the sum of the employees' one balance each;
   *    for a branch scope, the due still open on the invoices those branches issued.
   *  - branchBreakdown: the same figures per branch; its rows add up to the consolidated figures.
   *  - Profit figures come from the general ledger for the month to date.
   */
  async dashboard(user: AuthUser, branchId?: string, date?: string) {
    const ds = this.dataSource;
    const calendarDate = businessDateIn(env().defaultTimezone);
    // Other dates, the month to date and trends are history: only with dashboard.history.
    const history = user.can('dashboard.history');
    if (date && date !== calendarDate && !history) {
      throw forbidden('PERMISSION_DENIED', 'Missing permission: dashboard.history — only today can be viewed');
    }
    const scope = branchScope(user, branchId);
    const inScope = (column: string, q: Q) => (scope ? ` AND ${column} = ANY(${q.p(scope)}::uuid[])` : '');
    const rows = async <T = Record<string, string>>(build: (q: Q) => string): Promise<T[]> => {
      const q = new Q();
      return ds.query(build(q), q.params);
    };
    const one = async (build: (q: Q) => string) => (await rows(build))[0] ?? {};

    const branches = await ds.getRepository(Branch).createQueryBuilder('b')
      .where(`b.status = 'ACTIVE'`).andWhere(scope ? 'b.id IN (:...ids)' : 'TRUE', { ids: scope?.length ? scope : ['00000000-0000-0000-0000-000000000000'] })
      .orderBy('b.code').getMany();
    const businessDays: {
      branchId: string; code: string; name: string; branchType: string; businessDate: string; status: string;
      counted: boolean | null; backdated: boolean; pendingDate: string | null; canPost: boolean; message: string | null;
    }[] = [];
    for (const b of branches) {
      const status = await this.day.status(ds.manager, b);
      const businessDate = date ?? status.businessDate ?? status.today;
      const row = await ds.manager.findOne(DailyClosing, { where: { branchId: b.id, businessDate } });
      businessDays.push({
        branchId: b.id, code: b.code, name: b.name, branchType: b.branchType, businessDate,
        status: row?.status ?? 'NOT OPENED',
        // Whether a closed day was verified by a cash count (false = ended by the date rollover).
        counted: row?.status === 'CLOSED' ? row.actualCash !== null : null,
        backdated: status.backdated, pendingDate: status.pendingDate, canPost: status.open, message: status.message,
      });
    }
    const current = businessDays;
    const dates = [...new Set(current.map((d) => d.businessDate))].sort();
    const asOf = dates.length ? dates[dates.length - 1] : date ?? calendarDate;
    const monthStart = `${asOf.slice(0, 8)}01`;
    const f: ReportFilters = { branchIds: scope, from: monthStart, to: asOf };
    // (branch, date) pairs of the current business days, joined to every "today" figure.
    const cur = (q: Q, alias: string, dateColumn = 'business_date') =>
      `JOIN unnest(${q.p(current.map((d) => d.branchId))}::uuid[], ${q.p(current.map((d) => d.businessDate))}::date[]) AS cur(branch_id, business_date)
         ON cur.branch_id = ${alias}.branch_id AND cur.business_date = ${alias}.${dateColumn}`;
    const month = (q: Q, alias: string, dateColumn = 'business_date') =>
      `WHERE TRUE ${q.branches(`${alias}.branch_id`, f)} ${q.dates(`${alias}.${dateColumn}`, f)}`;

    const salesSql = (from: string) =>
      `SELECT COUNT(*) AS invoices, COALESCE(SUM(s.total), 0) AS gross, COALESCE(SUM(s.total - s.tax_total), 0) AS net_of_tax,
              COALESCE(SUM(s.paid_amount), 0) AS paid, COALESCE(SUM(s.due_amount), 0) AS credit, COALESCE(SUM(s.cogs_total), 0) AS cogs
         FROM sales_invoices s ${from}`;
    const returnsSql = (from: string) =>
      `SELECT COUNT(*) FILTER (WHERE r.kind = 'RETURN') AS return_count, COUNT(*) FILTER (WHERE r.kind = 'CANCELLATION') AS cancel_count,
              COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'RETURN'), 0) AS returns,
              COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'CANCELLATION'), 0) AS cancellations,
              COALESCE(SUM(r.net_total), 0) AS net_of_tax, COALESCE(SUM(r.cost_total), 0) AS cost
         FROM sales_returns r ${from}`;
    const collectionsSql = (from: string) => `SELECT COUNT(*) AS receipts, COALESCE(SUM(c.amount), 0) AS amount FROM due_collections c ${from}`;
    const purchasesSql = (from: string, and: string) =>
      `SELECT COUNT(*) AS purchases, COALESCE(SUM(p.total), 0) AS amount FROM purchase_invoices p ${from} ${and} p.status <> 'CANCELLED'`;
    const expensesSql = (from: string, and: string) =>
      `SELECT COUNT(*) AS expenses, COALESCE(SUM(e.amount), 0) AS amount FROM expenses e ${from} ${and} e.status = 'APPROVED'`;

    const figures = async (range: 'day' | 'month') => {
      const from = (alias: string, dateColumn?: string) => (q: Q) => (range === 'day' ? cur(q, alias, dateColumn) : month(q, alias, dateColumn));
      const and = range === 'day' ? 'WHERE' : 'AND';
      const sales = await one((q) => salesSql(from('s')(q)));
      const returns = await one((q) => returnsSql(from('r')(q)));
      const collections = await one((q) => collectionsSql(from('c')(q)));
      const purchases = await one((q) => purchasesSql(from('p')(q), and));
      const expenses = await one((q) => expensesSql(from('e', 'expense_date')(q), and));
      const reversed = D(returns.returns).plus(D(returns.cancellations));
      const netSales = D(sales.gross).minus(reversed);
      const revenue = D(sales.net_of_tax).minus(D(returns.net_of_tax));
      const costOfSales = D(sales.cogs).minus(D(returns.cost));
      return {
        invoices: Number(sales.invoices ?? 0), grossSales: money(sales.gross),
        salesReturns: money(returns.returns), returnCount: Number(returns.return_count ?? 0),
        cancellations: money(returns.cancellations), cancelledInvoices: Number(returns.cancel_count ?? 0),
        netSales: money(netSales),
        // Of the gross sales: paid at checkout versus sold on employee credit.
        paidAtCheckout: money(sales.paid), creditSales: money(sales.credit),
        dueCollections: money(collections.amount), dueCollectionReceipts: Number(collections.receipts ?? 0),
        purchases: money(purchases.amount), purchaseCount: Number(purchases.purchases ?? 0),
        expenses: money(expenses.amount), expenseCount: Number(expenses.expenses ?? 0),
        // Trading margin from the sale-time cost snapshots (ex-VAT revenue − cost of goods).
        costOfSales: money(costOfSales), grossProfit: money(revenue.minus(costOfSales)),
      };
    };
    const empty = !current.length;
    const today = empty
      ? { invoices: 0, grossSales: '0.00', salesReturns: '0.00', returnCount: 0, cancellations: '0.00', cancelledInvoices: 0, netSales: '0.00',
          paidAtCheckout: '0.00', creditSales: '0.00', dueCollections: '0.00', dueCollectionReceipts: 0, purchases: '0.00', purchaseCount: 0,
          expenses: '0.00', expenseCount: 0, costOfSales: '0.00', grossProfit: '0.00' }
      : await figures('day');
    const monthToDate = history ? await figures('month') : null;

    // Money by payment method on the current business day.
    const methodRows = empty ? [] : await rows<{ code: string; name: string; type: string; sales: string; refunds: string; collections: string }>((q) =>
      `SELECT pm.code, pm.name, pm.type,
              COALESCE((SELECT SUM(sp.amount) FROM sales_payments sp JOIN sales_invoices s ON s.id = sp.invoice_id ${cur(q, 's')}
                         WHERE sp.payment_method_id = pm.id), 0) AS sales,
              COALESCE((SELECT SUM(rr.amount) FROM sales_return_refunds rr JOIN sales_returns r ON r.id = rr.return_id ${cur(q, 'r')}
                         WHERE rr.payment_method_id = pm.id), 0) AS refunds,
              COALESCE((SELECT SUM(c.amount) FROM due_collections c ${cur(q, 'c')} WHERE c.payment_method_id = pm.id), 0) AS collections
         FROM payment_methods pm ORDER BY pm.created_at`);
    const paymentMethods = methodRows
      .map((r) => ({
        code: r.code, name: r.name, type: r.type, sales: money(r.sales), refunds: money(r.refunds), dueCollections: money(r.collections),
        net: money(D(r.sales).minus(D(r.refunds)).plus(D(r.collections))),
      }))
      .filter((r) => r.type !== 'EMPLOYEE_DUE' ? true : !D(r.sales).isZero() || !D(r.refunds).isZero());
    const received = (types: string[]) => money(paymentMethods.filter((r) => types.includes(r.type)).reduce((sum, r) => sum.plus(D(r.net)), D(0)));

    const outstanding = await outstandingTotals(ds.manager, scope);

    // Branch-wise breakdown of the same figures. Every document belongs to exactly one branch
    // (the branch that posted it), so the branch rows add up to the consolidated figures with
    // nothing counted twice. A non-shop branch (the central warehouse) is listed only if it
    // actually has figures. Employee due per branch is what is open on that branch's invoices.
    const breakdownBranches = await ds.getRepository(Branch).createQueryBuilder('b')
      .where(scope ? 'b.id IN (:...ids)' : 'TRUE', { ids: scope?.length ? scope : ['00000000-0000-0000-0000-000000000000'] })
      .orderBy('b.code').getMany();
    const breakdown = async (range: 'day' | 'month') => {
      const from = (alias: string, dateColumn?: string) => (q: Q) => (range === 'day' ? cur(q, alias, dateColumn) : month(q, alias, dateColumn));
      const and = range === 'day' ? 'WHERE' : 'AND';
      const by = async (build: (q: Q) => string) => {
        const found = await rows<Record<string, string>>(build);
        return (branchId: string, key: string) => D(found.find((r) => r.branch_id === branchId)?.[key]);
      };
      const none = range === 'day' && empty;
      const sales = none ? null : await by((q) => `SELECT s.branch_id, COUNT(*) AS invoices, SUM(s.total) AS gross, SUM(s.paid_amount) AS paid, SUM(s.due_amount) AS credit
          FROM sales_invoices s ${from('s')(q)} GROUP BY s.branch_id`);
      const returns = none ? null : await by((q) => `SELECT r.branch_id, COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'RETURN'), 0) AS returns,
          COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'CANCELLATION'), 0) AS cancellations FROM sales_returns r ${from('r')(q)} GROUP BY r.branch_id`);
      const collections = none ? null : await by((q) => `SELECT c.branch_id, COUNT(*) AS receipts, SUM(c.amount) AS amount FROM due_collections c ${from('c')(q)} GROUP BY c.branch_id`);
      // Net money received per tender type: sales receipts − refunds + due collections.
      const received = none ? null : await by((q) => `SELECT branch_id,
            COALESCE(SUM(amount) FILTER (WHERE type = 'CASH'), 0) AS cash, COALESCE(SUM(amount) FILTER (WHERE type = 'BANK'), 0) AS bank,
            COALESCE(SUM(amount) FILTER (WHERE type = 'OTHER'), 0) AS other
          FROM (SELECT s.branch_id, pm.type, sp.amount FROM sales_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
                  JOIN sales_invoices s ON s.id = sp.invoice_id ${from('s')(q)}
                UNION ALL
                SELECT r.branch_id, pm.type, -rr.amount FROM sales_return_refunds rr JOIN payment_methods pm ON pm.id = rr.payment_method_id
                  JOIN sales_returns r ON r.id = rr.return_id ${from('r')(q)}
                UNION ALL
                SELECT c.branch_id, pm.type, c.amount FROM due_collections c JOIN payment_methods pm ON pm.id = c.payment_method_id ${from('c')(q)}) x
         GROUP BY branch_id`);
      const purchases = none ? null : await by((q) => `SELECT p.branch_id, COUNT(*) AS purchases, SUM(p.total) AS amount FROM purchase_invoices p ${from('p')(q)} ${and} p.status <> 'CANCELLED' GROUP BY p.branch_id`);
      // Balances (not period figures): vendor payable and employee due open on each branch's invoices.
      const payables = await by((q) => `SELECT t.branch_id, SUM(t.amount) AS outstanding FROM vendor_transactions t WHERE TRUE ${q.branches('t.branch_id', f)} GROUP BY t.branch_id`);
      const dues = await by((q) => `SELECT i.branch_id, SUM(i.due_amount - i.due_reversed - i.due_settled) AS due, COUNT(DISTINCT i.employee_id) AS employees
          FROM sales_invoices i WHERE i.due_amount - i.due_reversed - i.due_settled > 0 ${q.branches('i.branch_id', f)} GROUP BY i.branch_id`);
      const zero = () => D(0);
      const v = (get: Awaited<ReturnType<typeof by>> | null, id: string, key: string) => (get ? get(id, key) : zero());
      const list = breakdownBranches.map((b) => {
        const gross = v(sales, b.id, 'gross');
        const returnsTotal = v(returns, b.id, 'returns');
        const cancellations = v(returns, b.id, 'cancellations');
        return {
          branchId: b.id, code: b.code, name: b.name, branchType: b.branchType, status: b.status,
          invoices: v(sales, b.id, 'invoices').toNumber(), grossSales: gross, salesReturns: returnsTotal, cancellations,
          netSales: gross.minus(returnsTotal).minus(cancellations), creditSales: v(sales, b.id, 'credit'),
          dueCollections: v(collections, b.id, 'amount'), dueCollectionReceipts: v(collections, b.id, 'receipts').toNumber(),
          cashReceived: v(received, b.id, 'cash'), bankReceived: v(received, b.id, 'bank'), otherReceived: v(received, b.id, 'other'),
          purchases: v(purchases, b.id, 'amount'), purchaseCount: v(purchases, b.id, 'purchases').toNumber(),
          vendorPayable: payables(b.id, 'outstanding'), employeeDue: dues(b.id, 'due'), employeesWithDue: dues(b.id, 'employees').toNumber(),
        };
      }).filter((r) => (r.branchType === 'SHOP' && r.status === 'ACTIVE') || [
        r.grossSales, r.salesReturns, r.cancellations, r.dueCollections, r.cashReceived, r.bankReceived, r.otherReceived, r.purchases, r.vendorPayable, r.employeeDue,
      ].some((x) => !x.isZero()));
      const moneyKeys = ['grossSales', 'salesReturns', 'cancellations', 'netSales', 'creditSales', 'dueCollections', 'cashReceived', 'bankReceived',
        'otherReceived', 'purchases', 'vendorPayable', 'employeeDue'] as const;
      const countKeys = ['invoices', 'dueCollectionReceipts', 'purchaseCount'] as const;
      const out = (r: (typeof list)[number]) => ({
        ...r, ...Object.fromEntries(moneyKeys.map((k) => [k, money(r[k])])),
      });
      const totals = {
        ...Object.fromEntries(moneyKeys.map((k) => [k, money(list.reduce((t, r) => t.plus(r[k]), D(0)))])),
        ...Object.fromEntries(countKeys.map((k) => [k, list.reduce((t, r) => t + r[k], 0)])),
      };
      return { range, rows: list.map(out), totals };
    };
    const branchBreakdown = {
      /** Consolidated (all branches) or the selected scope. */
      scope: scope ? 'BRANCHES' : 'ALL',
      today: await breakdown('day'),
      month: history ? await breakdown('month') : null,
      /** Company-wide only: employee due with no invoice behind it, which no branch is credited with. */
      employeeDueNotLinkedToInvoice: outstanding.notLinkedToInvoice,
    };
    const payable = await one((q) => `SELECT COALESCE(SUM(amount), 0) AS outstanding FROM vendor_transactions t WHERE TRUE ${q.branches('t.branch_id', f)}`);
    const stock = await one((q) => `SELECT COALESCE(SUM(total_cost), 0) AS value FROM branch_stocks bs WHERE TRUE ${q.branches('bs.branch_id', f)}`);
    // Physical cash per the cashbook as at each branch's date: the latest business day up to it —
    // counted cash of a counted close, the book balance of an uncounted one, or opening + receipts − payments while open.
    const cashbook = !user.can('cash.view') || empty ? null : await one((q) =>
      `SELECT COALESCE(SUM(x.balance), 0) AS balance
         FROM unnest(${q.p(current.map((d) => d.branchId))}::uuid[], ${q.p(current.map((d) => d.businessDate))}::date[]) AS cur(branch_id, business_date)
         JOIN LATERAL (SELECT CASE WHEN d.status = 'CLOSED' THEN COALESCE(d.actual_cash, d.expected_cash) ELSE d.opening_cash + COALESCE(
                               (SELECT SUM(CASE c.direction WHEN 'IN' THEN c.amount ELSE -c.amount END) FROM cash_transactions c
                                 WHERE c.branch_id = d.branch_id AND c.business_date = d.business_date), 0) END AS balance
                         FROM daily_closings d WHERE d.branch_id = cur.branch_id AND d.business_date <= cur.business_date
                        ORDER BY d.business_date DESC LIMIT 1) x ON TRUE`);

    const lowStockQuery = (select: string, tail: string) => (q: Q) =>
      `SELECT ${select} FROM products p CROSS JOIN branches b LEFT JOIN branch_stocks bs ON bs.product_id = p.id AND bs.branch_id = b.id
        WHERE p.status = 'ACTIVE' AND b.status = 'ACTIVE' AND b.branch_type = 'SHOP' AND p.reorder_level > 0
          AND COALESCE(bs.quantity, 0) <= p.reorder_level ${q.branches('b.id', f)} ${tail}`;
    const lowCount = await one(lowStockQuery('COUNT(*) AS n', ''));
    const lowStock = await rows(lowStockQuery(`b.code AS "branchCode", p.sku, p.name, COALESCE(bs.quantity, 0) AS quantity, p.reorder_level AS "reorderLevel"`,
      'ORDER BY (p.reorder_level - COALESCE(bs.quantity, 0)) DESC LIMIT 8'));
    const pl = history ? await profitAndLoss(ds, f) : null;

    // Month to date per shop, net of returns.
    const branchPerformance = !history ? [] : (await rows((q) =>
      `SELECT b.id AS "branchId", b.code, b.name,
              COALESCE(s.invoices, 0)::int AS invoices, COALESCE(s.gross, 0) AS gross, COALESCE(r.returned, 0) AS returned,
              COALESCE(s.net_of_tax, 0) - COALESCE(r.net_of_tax, 0) - (COALESCE(s.cogs, 0) - COALESCE(r.cost, 0)) AS profit
         FROM branches b
         LEFT JOIN (SELECT branch_id, COUNT(*) AS invoices, SUM(total) AS gross, SUM(total - tax_total) AS net_of_tax, SUM(cogs_total) AS cogs
                      FROM sales_invoices s WHERE TRUE ${q.dates('s.business_date', f)} GROUP BY branch_id) s ON s.branch_id = b.id
         LEFT JOIN (SELECT branch_id, SUM(total) AS returned, SUM(net_total) AS net_of_tax, SUM(cost_total) AS cost
                      FROM sales_returns r WHERE TRUE ${q.dates('r.business_date', f)} GROUP BY branch_id) r ON r.branch_id = b.id
        WHERE b.status = 'ACTIVE' AND b.branch_type = 'SHOP' ${q.branches('b.id', f)} ORDER BY b.code`)).map((b) => ({
      branchId: b.branchId, code: b.code, name: b.name, invoices: Number(b.invoices), grossSales: money(b.gross), salesReturns: money(b.returned),
      sales: money(D(b.gross).minus(D(b.returned))), grossProfit: money(b.profit),
    }));
    // Net sales (gross − returns) per business date for the last 14 days.
    const salesTrend = !history ? [] : (await rows((q) =>
      `SELECT d::date::text AS date,
              COALESCE((SELECT SUM(total) FROM sales_invoices s WHERE s.business_date = d::date ${q.branches('s.branch_id', f)}), 0)
              - COALESCE((SELECT SUM(total) FROM sales_returns r WHERE r.business_date = d::date ${q.branches('r.branch_id', f)}), 0) AS sales
         FROM generate_series(${q.p(addDays(asOf, -13))}::date, ${q.p(asOf)}::date, '1 day') d ORDER BY d`)).map((t) => ({ date: t.date, sales: money(t.sales) }));

    return {
      calendarDate, asOf, monthStart,
      /** False: the caller may see today only — month-to-date figures, trends and other dates are withheld. */
      history,
      /** The single business date the "today" figures cover, or null when the branches in scope are on different dates. */
      businessDate: dates.length === 1 ? dates[0] : null,
      businessDays,
      today, month: monthToDate, paymentMethods,
      cashReceived: received(['CASH']), bankReceived: received(['BANK']), otherReceived: received(['OTHER']),
      cashInHand: cashbook ? money(cashbook.balance) : null,
      // Flat figures kept for existing consumers.
      todaySales: today.netSales, todayInvoices: today.invoices, monthSales: monthToDate?.netSales ?? null, monthInvoices: monthToDate?.invoices ?? null,
      // All branches: the company-wide total of employee balances. A branch scope: the due open on
      // that scope's invoices (what is attributable to, and collectable at, those branches).
      employeeDue: outstanding.totalOutstanding, employeesWithDue: outstanding.employeesWithDue,
      employeeDueScope: outstanding.scope, employeeDueNotLinkedToInvoice: outstanding.notLinkedToInvoice,
      branchBreakdown,
      dueCollectionToday: today.dueCollections, dueCollectionMonth: monthToDate?.dueCollections ?? null,
      vendorPayable: money(payable.outstanding), inventoryValue: money(stock.value),
      monthRevenue: pl ? money(pl.revenue) : null, monthCogs: pl ? money(pl.cogs) : null, monthGrossProfit: pl ? money(pl.grossProfit) : null,
      monthExpenses: pl ? money(pl.expenses) : null, monthNetProfit: pl ? money(pl.netProfit) : null,
      lowStockCount: Number(lowCount.n ?? 0), lowStock, branchPerformance, salesTrend,
    };
  }

  /**
   * Sales by period from the posted documents, for a set of branches and an inclusive range of
   * business dates. One definition for every dashboard view:
   *   gross sales   = invoices issued in the period
   *   cancellations = invoices cancelled in the period (counted when cancelled)
   *   sales returns = goods returned in the period (counted when returned)
   *   net sales     = gross − cancellations − returns
   * Due collections are receipts against earlier credit sales and are reported beside the
   * sales, never inside them. Periods without transactions are returned as zero rows.
   */
  async periodSales(branchIds: string[] | null, from: string, to: string, bucket: 'day' | 'month'): Promise<PeriodSales[]> {
    const q = new Q();
    const f: ReportFilters = { branchIds, from, to };
    const key = (column: string) => (bucket === 'day' ? `${column}::text` : `to_char(${column}, 'YYYY-MM')`);
    const found: Record<string, string>[] = await this.dataSource.query(
      `SELECT k AS period, SUM(invoices)::int AS invoices, SUM(gross) AS gross, SUM(paid) AS paid, SUM(credit) AS credit,
              SUM(return_count)::int AS return_count, SUM(cancel_count)::int AS cancel_count, SUM(returns) AS returns, SUM(cancellations) AS cancellations,
              SUM(receipts)::int AS receipts, SUM(collected) AS collected
         FROM (
           SELECT ${key('s.business_date')} AS k, COUNT(*) AS invoices, SUM(s.total) AS gross, SUM(s.paid_amount) AS paid, SUM(s.due_amount) AS credit,
                  0 AS return_count, 0 AS cancel_count, 0::numeric AS returns, 0::numeric AS cancellations, 0 AS receipts, 0::numeric AS collected
             FROM sales_invoices s WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)} GROUP BY 1
           UNION ALL
           SELECT ${key('r.business_date')}, 0, 0, 0, 0,
                  COUNT(*) FILTER (WHERE r.kind = 'RETURN'), COUNT(*) FILTER (WHERE r.kind = 'CANCELLATION'),
                  COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'RETURN'), 0), COALESCE(SUM(r.total) FILTER (WHERE r.kind = 'CANCELLATION'), 0), 0, 0
             FROM sales_returns r WHERE TRUE ${q.branches('r.branch_id', f)} ${q.dates('r.business_date', f)} GROUP BY 1
           UNION ALL
           SELECT ${key('c.business_date')}, 0, 0, 0, 0, 0, 0, 0, 0, COUNT(*), SUM(c.amount)
             FROM due_collections c WHERE TRUE ${q.branches('c.branch_id', f)} ${q.dates('c.business_date', f)} GROUP BY 1
         ) x GROUP BY 1`, q.params);
    const byKey = new Map(found.map((r) => [r.period, r]));
    return periodKeys(from, to, bucket).map((period) => {
      const r = byKey.get(period);
      if (!r) return ZERO_PERIOD(period);
      const completed = D(r.gross).minus(D(r.cancellations));
      return {
        period, invoices: Number(r.invoices), grossSales: money(r.gross), cancelledInvoices: Number(r.cancel_count), cancellations: money(r.cancellations),
        completedSales: money(completed), returnCount: Number(r.return_count), salesReturns: money(r.returns), netSales: money(completed.minus(D(r.returns))),
        paidAtCheckout: money(r.paid), creditSales: money(r.credit), dueCollections: money(r.collected), dueCollectionReceipts: Number(r.receipts),
      };
    });
  }

  /**
   * Dashboard history: day-wise figures for a date range or a chosen month, or month-wise
   * figures for a chosen year — always limited to the branches the caller may read.
   */
  async salesSummary(user: AuthUser, query: SalesSummaryQueryDto) {
    const scope = branchScope(user, query.branchId);
    const calendarDate = businessDateIn(env().defaultTimezone);
    const view = query.view ?? 'daily';
    const year = query.year ?? Number(calendarDate.slice(0, 4));
    const month = query.month ?? Number(calendarDate.slice(5, 7));
    let from: string;
    let to: string;
    if (view === 'yearly') {
      from = `${year}-01-01`;
      to = `${year}-12-31`;
    } else if (view === 'monthly') {
      from = `${year}-${String(month).padStart(2, '0')}-01`;
      // The day before the first of the next month.
      to = addDays(month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`, -1);
    } else {
      to = query.to ?? calendarDate;
      from = query.from ?? addDays(to, -6);
      if (from > to) throw badRequest('INVALID_PERIOD', '"from" must not be after "to"');
      if (addDays(from, 366) < to) throw badRequest('INVALID_PERIOD', 'A daily summary covers at most 366 days; use the yearly view for longer periods');
    }
    const bucket = view === 'yearly' ? 'month' : 'day';
    const rows = await this.periodSales(scope, from, to, bucket);
    const branches = await this.dataSource.getRepository(Branch).createQueryBuilder('b')
      .where(scope ? 'b.id IN (:...ids)' : 'TRUE', { ids: scope?.length ? scope : ['00000000-0000-0000-0000-000000000000'] })
      .orderBy('b.code').getMany();
    return {
      view, bucket, from, to, year, month: view === 'monthly' ? month : null, calendarDate,
      branches: branches.map((b) => ({ id: b.id, code: b.code, name: b.name })),
      rows, totals: totalOfPeriods(rows),
    };
  }

  /**
   * Today's sales summary — and only today's — for the branches the caller is assigned to.
   * This is all a Salesman sees of the dashboard: no other date can be asked for, and no
   * cost, profit, stock value, payable or cash position is included.
   */
  async todaySummary(user: AuthUser, branchId?: string) {
    const scope = branchScope(user, branchId);
    const m = this.dataSource.manager;
    const branches = await m.getRepository(Branch).createQueryBuilder('b')
      .where(`b.status = 'ACTIVE'`).andWhere(scope ? 'b.id IN (:...ids)' : 'TRUE', { ids: scope?.length ? scope : ['00000000-0000-0000-0000-000000000000'] })
      .orderBy('b.code').getMany();
    const days: { branchId: string; code: string; name: string; businessDate: string; canPost: boolean; message: string | null }[] = [];
    for (const b of branches) {
      const status = await this.day.status(m, b);
      days.push({ branchId: b.id, code: b.code, name: b.name, businessDate: status.businessDate ?? status.today, canPost: status.open, message: status.message });
    }
    // Normally every branch is on the same date; each contributes the date it is posting to.
    const dates = [...new Set(days.map((d) => d.businessDate))].sort();
    const parts: PeriodSales[] = [];
    for (const date of dates) {
      parts.push(...await this.periodSales(days.filter((d) => d.businessDate === date).map((d) => d.branchId), date, date, 'day'));
    }
    const today = totalOfPeriods(parts, dates.length === 1 ? dates[0] : 'TODAY');
    const methods: Record<string, string>[] = [];
    for (const date of dates) {
      const ids = days.filter((d) => d.businessDate === date).map((d) => d.branchId);
      methods.push(...await this.dataSource.query(
        `SELECT pm.code, pm.name, pm.type,
                COALESCE((SELECT SUM(sp.amount) FROM sales_payments sp JOIN sales_invoices s ON s.id = sp.invoice_id
                           WHERE sp.payment_method_id = pm.id AND s.business_date = $1 AND s.branch_id = ANY($2::uuid[])), 0) AS sales,
                COALESCE((SELECT SUM(rr.amount) FROM sales_return_refunds rr JOIN sales_returns r ON r.id = rr.return_id
                           WHERE rr.payment_method_id = pm.id AND r.business_date = $1 AND r.branch_id = ANY($2::uuid[])), 0) AS refunds,
                COALESCE((SELECT SUM(c.amount) FROM due_collections c
                           WHERE c.payment_method_id = pm.id AND c.business_date = $1 AND c.branch_id = ANY($2::uuid[])), 0) AS collections
           FROM payment_methods pm ORDER BY pm.created_at`, [date, ids]));
    }
    const byCode = new Map<string, { code: string; name: string; type: string; sales: Decimal; refunds: Decimal; collections: Decimal }>();
    for (const r of methods) {
      const x = byCode.get(r.code) ?? { code: r.code, name: r.name, type: r.type, sales: D(0), refunds: D(0), collections: D(0) };
      x.sales = x.sales.plus(D(r.sales));
      x.refunds = x.refunds.plus(D(r.refunds));
      x.collections = x.collections.plus(D(r.collections));
      byCode.set(r.code, x);
    }
    return {
      calendarDate: businessDateIn(env().defaultTimezone),
      businessDate: dates.length === 1 ? dates[0] : null,
      branches: days,
      today,
      paymentMethods: [...byCode.values()]
        .filter((x) => x.type !== 'EMPLOYEE_DUE' || !x.sales.isZero() || !x.refunds.isZero())
        .map((x) => ({ code: x.code, name: x.name, type: x.type, sales: money(x.sales), refunds: money(x.refunds), dueCollections: money(x.collections), net: money(x.sales.minus(x.refunds).plus(x.collections)) })),
    };
  }
}

@Controller()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('dashboard') @Permissions('dashboard.view')
  dashboard(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string, @Query('date') date?: string) {
    if (branchId && !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'Invalid branchId');
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest('VALIDATION_ERROR', 'date must be YYYY-MM-DD');
    return this.reports.dashboard(user, branchId, date);
  }

  /** Today only, sales figures only: what a Salesman may see. No date can be chosen. */
  @Get('dashboard/today') @AnyPermission('dashboard.view', 'sales.create', 'sales.view')
  today(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string, @Query('date') date?: string, @Query('from') from?: string, @Query('to') to?: string) {
    if (branchId !== undefined && !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId must be a UUID');
    if (date !== undefined || from !== undefined || to !== undefined) throw forbidden('PERMISSION_DENIED', 'This summary is for today only');
    return this.reports.todaySummary(user, branchId);
  }

  /** Daily, monthly and yearly sales summaries (dashboard history). */
  @Get('dashboard/sales-summary') @Permissions('dashboard.view', 'dashboard.history')
  salesSummary(@CurrentUser() user: AuthUser, @Query() query: SalesSummaryQueryDto) {
    return this.reports.salesSummary(user, query);
  }

  /** Reports the caller is allowed to run. */
  @Get('reports')
  catalog(@CurrentUser() user: AuthUser) {
    return this.reports.catalog(user);
  }

  @Get('reports/:key')
  run(@CurrentUser() user: AuthUser, @Param('key') key: string, @Query() query: ReportQueryDto) {
    return this.reports.run(user, key, query);
  }

  @Get('reports/:key/export') @Permissions('reports.export')
  async export(@CurrentUser() user: AuthUser, @Param('key') key: string, @Query() query: ReportQueryDto, @Res() res: Response) {
    const data = await this.reports.run(user, key, query);
    sendFile(res, await renderTable(data, query.format ?? 'xlsx'), `${key}_${query.from ?? ''}_${query.to ?? ''}`);
  }
}

/** Financial statement endpoints named in TDS §10, served by the same report engine. */
@Controller('accounting')
export class AccountingReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('ledger')
  ledger(@CurrentUser() user: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.run(user, 'general-ledger', query);
  }
  @Get('trial-balance')
  trialBalance(@CurrentUser() user: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.run(user, 'trial-balance', query);
  }
  @Get('profit-loss')
  profitLoss(@CurrentUser() user: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.run(user, 'profit-loss', query);
  }
  @Get('balance-sheet')
  balanceSheet(@CurrentUser() user: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.run(user, 'balance-sheet', query);
  }
  @Get('cash-flow')
  cashFlow(@CurrentUser() user: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.run(user, 'cash-flow', query);
  }
}
