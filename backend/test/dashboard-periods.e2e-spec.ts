import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, businessDateIn, setClockForTests } from '../src/common/business-date.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { ok, purchase, setupShop, Shop } from './scenario.js';

interface Row {
  period: string; invoices: number; grossSales: string; cancelledInvoices: number; cancellations: string; completedSales: string; returnCount: number;
  salesReturns: string; netSales: string; paidAtCheckout: string; creditSales: string; dueCollections: string; dueCollectionReceipts: number;
}
interface Summary { view: string; bucket: string; from: string; to: string; rows: Row[]; totals: Row; branches: { code: string }[] }

/**
 * Dashboard by day, month and year. Sales are posted on four dates (two consecutive days,
 * a day in the next month, a day in the next year); every view must show exactly those
 * documents under the dates they were posted on, agree with Sales History, the sales
 * reports and the general ledger, and be open only to the roles that may see history.
 */
describe('Dashboard: daily, monthly and yearly summaries by role', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let admin: ReturnType<TestCtx['api']>;
  let manager: ReturnType<TestCtx['api']>;
  let sales: ReturnType<TestCtx['api']>;
  let d0: string; let d1: string; let m1: string; let y1: string;
  /** What the test itself posted: the source of every expected figure. */
  const posted: { date: string; kind: 'sale' | 'cancel' | 'return' | 'collection'; amount: number; paid?: number }[] = [];

  const at = (date: string, time = '10:00:00') => setClockForTests(() => new Date(`${date}T${time}+06:00`));
  const sell = async (date: string, items: unknown[], payments: { paymentMethodCode: string; amount: string }[]) => {
    const inv = ok(await sales.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items, payments }), 201).body;
    posted.push({ date, kind: 'sale', amount: Number(inv.total), paid: Number(inv.paidAmount) });
    return inv as { id: string; total: string; items: { id: string }[] };
  };
  const rice = (quantity: string) => ({ productId: shop.rice.id, quantity }); // 80.00
  const oil = (quantity: string) => ({ productId: shop.oil.id, quantity }); // 180.00
  const fixed = (n: number) => n.toFixed(2);
  /** The figures a period must show, computed from what was posted. */
  const expected = (period: string, match: (date: string) => boolean): Row => {
    const of = (kind: string) => posted.filter((p) => p.kind === kind && match(p.date));
    const total = (kind: string) => of(kind).reduce((t, p) => t + p.amount, 0);
    const gross = total('sale');
    const paid = of('sale').reduce((t, p) => t + (p.paid ?? 0), 0);
    return {
      period, invoices: of('sale').length, grossSales: fixed(gross), cancelledInvoices: of('cancel').length, cancellations: fixed(total('cancel')),
      completedSales: fixed(gross - total('cancel')), returnCount: of('return').length, salesReturns: fixed(total('return')),
      netSales: fixed(gross - total('cancel') - total('return')), paidAtCheckout: fixed(paid), creditSales: fixed(gross - paid),
      dueCollections: fixed(total('collection')), dueCollectionReceipts: of('collection').length,
    };
  };
  const summary = async (query: string, api = admin) => ok(await api.get(`/dashboard/sales-summary?${query}`)).body as Summary;
  const report = async (key: string, query: string) => ok(await admin.get(`/reports/${key}?${query}`)).body as { rows: Record<string, string>[] };

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    admin = ctx.api(shop.admin);
    manager = ctx.api(await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] }));
    sales = ctx.api(await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] }));
    d0 = businessDateIn(ctx.branches.B01.timezone);
    d1 = addDays(d0, 1);
    const [y, m] = [Number(d1.slice(0, 4)), Number(d1.slice(5, 7))];
    m1 = m === 12 ? `${y + 1}-01-05` : `${y}-${String(m + 1).padStart(2, '0')}-05`;
    y1 = `${Number(m1.slice(0, 4)) + 1}-01-10`;

    // ---- first day: three invoices, one of them cancelled, one item returned, one due collection
    at(d0);
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '100', unitCost: '70' }, { productId: shop.oil.id, quantity: '20', unitCost: '160' }]);
    const a = await sell(d0, [rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    const b = await sell(d0, [oil('2')], []); // 360 on employee credit
    const c = await sell(d0, [oil('1')], [{ paymentMethodCode: 'BANK', amount: '180.00' }]);
    ok(await admin.post(`/sales/${a.id}/cancel`, { reason: 'Rung up twice' }));
    posted.push({ date: d0, kind: 'cancel', amount: 80 });
    ok(await admin.post('/sales-returns', { invoiceId: b.id, items: [{ invoiceItemId: b.items[0].id, quantity: '1' }], reason: 'Leaking' }), 201);
    posted.push({ date: d0, kind: 'return', amount: 180 });
    ok(await sales.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '100.00', paymentMethodCode: 'CASH' }), 201);
    posted.push({ date: d0, kind: 'collection', amount: 100 });
    // ---- next day: one invoice, and a return of goods sold the day before
    at(d1);
    await sell(d1, [rice('2')], [{ paymentMethodCode: 'CASH', amount: '160.00' }]);
    ok(await admin.post('/sales-returns', { invoiceId: c.id, items: [{ invoiceItemId: c.items[0].id, quantity: '1' }], reason: 'Wrong item' }), 201);
    posted.push({ date: d1, kind: 'return', amount: 180 });
    // ---- a day in the next month, and one in the next year
    at(m1);
    await sell(m1, [rice('3')], [{ paymentMethodCode: 'CASH', amount: '240.00' }]);
    at(y1);
    await sell(y1, [rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
  });
  afterAll(async () => {
    setClockForTests(null);
    await ctx.close();
  });

  // ------------------------------------------------------------------ the three views

  it('daily view: each date shows gross sales, cancellations, returns and net sales as posted on that date', async () => {
    const s = await summary(`view=daily&from=${d0}&to=${d1}&branchId=${shop.b1}`);
    expect(s).toMatchObject({ view: 'daily', bucket: 'day', from: d0, to: d1 });
    expect(s.rows).toEqual([expected(d0, (d) => d === d0), expected(d1, (d) => d === d1)]);
    // Spelled out once: three invoices of 620; one of 80 cancelled; goods of 180 returned; 100 collected on due (not a sale).
    expect(s.rows[0]).toEqual({
      period: d0, invoices: 3, grossSales: '620.00', cancelledInvoices: 1, cancellations: '80.00', completedSales: '540.00', returnCount: 1, salesReturns: '180.00',
      netSales: '360.00', paidAtCheckout: '260.00', creditSales: '360.00', dueCollections: '100.00', dueCollectionReceipts: 1,
    });
    // A return counts on the day it happens: the second day sold 160 and took back 180.
    expect(s.rows[1]).toMatchObject({ invoices: 1, grossSales: '160.00', salesReturns: '180.00', netSales: '-20.00', dueCollections: '0.00' });
    expect(s.totals).toEqual(expected('TOTAL', (d) => d === d0 || d === d1));
    expect(s.totals).toMatchObject({ grossSales: '780.00', cancellations: '80.00', salesReturns: '360.00', netSales: '340.00' });

    // Without dates: the seven days up to today. Days without transactions are there, as zeros.
    const week = await summary(`branchId=${shop.b1}`);
    expect(week).toMatchObject({ view: 'daily', from: addDays(y1, -6), to: y1 });
    expect(week.rows.map((r) => r.period)).toEqual([6, 5, 4, 3, 2, 1, 0].map((n) => addDays(y1, -n)));
    expect(week.rows.map((r) => r.grossSales).slice(0, 6)).toEqual(Array(6).fill('0.00'));
    expect(week.rows[6]).toEqual(expected(y1, (d) => d === y1));
  });

  it('monthly view: any month and year, one row per day of that month', async () => {
    for (const day of [d0, m1, y1]) {
      const [year, month] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
      const s = await summary(`view=monthly&year=${year}&month=${month}&branchId=${shop.b1}`);
      const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
      expect(s).toMatchObject({ view: 'monthly', bucket: 'day', from: `${day.slice(0, 8)}01`, to: `${day.slice(0, 8)}${String(days).padStart(2, '0')}` });
      expect(s.rows).toHaveLength(days);
      expect(s.rows).toEqual(s.rows.map((r) => expected(r.period, (d) => d === r.period)));
      expect(s.totals).toEqual(expected('TOTAL', (d) => d.slice(0, 7) === day.slice(0, 7)));
      expect(Number(s.totals.grossSales)).toBeGreaterThan(0);
    }
    // A month with nothing in it is thirty-odd zero rows, not an error.
    const empty = await summary(`view=monthly&year=2019&month=2&branchId=${shop.b1}`);
    expect(empty.rows).toHaveLength(28);
    expect(empty.totals).toMatchObject({ invoices: 0, grossSales: '0.00', netSales: '0.00' });
  });

  it('yearly view: any year, all twelve months', async () => {
    for (const year of [...new Set([d0, m1, y1].map((d) => d.slice(0, 4)))]) {
      const s = await summary(`view=yearly&year=${year}&branchId=${shop.b1}`);
      expect(s).toMatchObject({ view: 'yearly', bucket: 'month', from: `${year}-01-01`, to: `${year}-12-31` });
      expect(s.rows.map((r) => r.period)).toEqual(Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`));
      expect(s.rows).toEqual(s.rows.map((r) => expected(r.period, (d) => d.slice(0, 7) === r.period)));
      expect(s.totals).toEqual(expected('TOTAL', (d) => d.slice(0, 4) === year));
    }
    // Everything posted is in exactly one year.
    const years = await Promise.all([...new Set([d0, y1].map((d) => d.slice(0, 4)))].map((y) => summary(`view=yearly&year=${y}`)));
    expect(fixed(years.reduce((t, s) => t + Number(s.totals.grossSales), 0))).toBe(fixed(posted.filter((p) => p.kind === 'sale').reduce((t, p) => t + p.amount, 0)));
  });

  // ------------------------------------------------------------------ reconciliation

  it('the summaries agree with Sales History, the sales reports, the dashboard of the day and the general ledger', async () => {
    const range = `from=${d0}&to=${m1}`;
    const s = await summary(`view=daily&${range}&branchId=${shop.b1}`);
    // Sales History for the same dates.
    const history = ok(await admin.get(`/sales?branchId=${shop.b1}&${range}&pageSize=200`)).body as { total: number; totals: Record<string, string>; data: { status: string; total: string }[] };
    expect(history.total).toBe(s.totals.invoices);
    expect(history.totals.total).toBe(s.totals.grossSales);
    expect(history.data.filter((r) => r.status === 'CANCELLED')).toHaveLength(s.totals.cancelledInvoices);
    // Daily sales report: its "returns" are returns and cancellations together.
    const daily = await report('daily-sales', `branchId=${shop.b1}&${range}`);
    const reported = (key: string) => fixed(daily.rows.reduce((t, r) => t + Number(r[key]), 0));
    expect(reported('sales')).toBe(s.totals.grossSales);
    expect(reported('returns')).toBe(fixed(Number(s.totals.salesReturns) + Number(s.totals.cancellations)));
    expect(reported('net_sales')).toBe(s.totals.netSales);
    for (const r of daily.rows) expect(r.net_sales, r.period).toBe(s.rows.find((x) => x.period === r.period)!.netSales);
    // Monthly sales report against the yearly view.
    const year = d0.slice(0, 4);
    const yearly = await summary(`view=yearly&year=${year}&branchId=${shop.b1}`);
    const monthly = await report('monthly-sales', `branchId=${shop.b1}&from=${year}-01-01&to=${year}-12-31`);
    for (const r of monthly.rows) expect(r.net_sales, r.period).toBe(yearly.rows.find((x) => x.period === r.period)!.netSales);
    expect(monthly.rows.length).toBe(yearly.rows.filter((x) => x.invoices > 0 || x.returnCount > 0).length);
    // General ledger: revenue less returns posted on those dates (no tax in this data) is the net sales.
    const [gl]: { v: string }[] = await ctx.ds.query(
      `SELECT COALESCE(SUM(l.credit - l.debit), 0)::numeric(14,2) AS v FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
         JOIN account_mappings am ON am.account_id = l.account_id AND am.key IN ('SALES_REVENUE', 'SALES_RETURNS')
        WHERE j.branch_id = $1 AND j.business_date BETWEEN $2 AND $3`, [shop.b1, d0, m1]);
    expect(gl.v).toBe(s.totals.netSales);
    // The dashboard of one day shows that day's row.
    const day = ok(await admin.get(`/dashboard?branchId=${shop.b1}&date=${d0}`)).body;
    expect(day.today).toMatchObject({ invoices: 3, grossSales: s.rows[0].grossSales, salesReturns: s.rows[0].salesReturns, cancellations: s.rows[0].cancellations,
      netSales: s.rows[0].netSales, dueCollections: s.rows[0].dueCollections });
    // Due collections are receipts, never sales: with or without them gross and net are the same.
    expect(Number(s.totals.dueCollections)).toBe(100);
    expect(Number(s.totals.grossSales)).toBe(posted.filter((p) => p.kind === 'sale' && p.date <= m1).reduce((t, p) => t + p.amount, 0));
  });

  it('branch filter: a branch shows only its own figures, and all branches add up', async () => {
    const b1 = await summary(`view=yearly&year=${d0.slice(0, 4)}&branchId=${shop.b1}`);
    const b2 = await summary(`view=yearly&year=${d0.slice(0, 4)}&branchId=${shop.b2}`);
    const all = await summary(`view=yearly&year=${d0.slice(0, 4)}`);
    expect(b2.totals).toMatchObject({ invoices: 0, grossSales: '0.00', netSales: '0.00', dueCollections: '0.00' });
    expect(b2.branches.map((b) => b.code)).toEqual(['B02']);
    expect(all.totals).toEqual(b1.totals);
    expect(all.branches.length).toBeGreaterThan(1);
  });

  // ------------------------------------------------------------------ who may see what

  it('Super Admin sees every period and branch; a Manager sees the same views for their own branches only', async () => {
    const mine = await summary(`view=yearly&year=${d0.slice(0, 4)}`, manager);
    expect(mine.branches.map((b) => b.code)).toEqual(['B01']);
    expect(mine.totals).toEqual((await summary(`view=yearly&year=${d0.slice(0, 4)}&branchId=${shop.b1}`)).totals);
    expect((await manager.get(`/dashboard/sales-summary?view=monthly&branchId=${shop.b2}`)).status).toBe(403);
    expect(ok(await manager.get(`/dashboard?date=${d0}`)).body.today.grossSales).toBe('620.00');
    expect(ok(await manager.get('/dashboard')).body).toMatchObject({ history: true });
    // Taking history away from the Manager role leaves today's dashboard and closes the rest.
    const roles = ok(await admin.get('/roles')).body as { id: string; code: string; permissionCodes: string[] }[];
    const role = roles.find((r) => r.code === 'MANAGER')!;
    expect(role.permissionCodes).toContain('dashboard.history');
    ok(await admin.put(`/roles/${role.id}/permissions`, { permissionCodes: role.permissionCodes.filter((c) => c !== 'dashboard.history') }));
    expect((await manager.get('/dashboard/sales-summary')).status).toBe(403);
    expect((await manager.get(`/dashboard?date=${d0}`)).status).toBe(403);
    const today = ok(await manager.get('/dashboard')).body;
    expect(today).toMatchObject({ history: false, month: null, salesTrend: [], branchPerformance: [], monthNetProfit: null, businessDate: y1 });
    expect(today.today.grossSales).toBe('80.00');
    ok(await admin.put(`/roles/${role.id}/permissions`, { permissionCodes: role.permissionCodes }));
    expect((await manager.get('/dashboard/sales-summary')).status).toBe(200);
  });

  it('a Salesman sees today\'s summary of their own branch and nothing else — enforced by the API', async () => {
    const today = ok(await sales.get('/dashboard/today')).body;
    expect(today).toMatchObject({ calendarDate: y1, businessDate: y1 });
    expect(today.branches.map((b: { code: string }) => b.code)).toEqual(['B01']);
    expect(today.today).toEqual(expected(y1, (d) => d === y1));
    expect(today.paymentMethods.find((m: { code: string }) => m.code === 'CASH')).toMatchObject({ sales: '80.00', net: '80.00' });
    // Only sales figures of today: no history, no cost, profit, stock, payable or cash position.
    expect(Object.keys(today).sort()).toEqual(['branches', 'businessDate', 'calendarDate', 'paymentMethods', 'today']);
    expect(JSON.stringify(today)).not.toMatch(/month|trend|profit|cost|cashInHand|inventory|payable/i);
    // No other date, range or branch can be asked for.
    for (const query of [`date=${d0}`, `from=${d0}&to=${y1}`, `to=${d0}`]) expect((await sales.get(`/dashboard/today?${query}`)).status, query).toBe(403);
    expect((await sales.get(`/dashboard/today?branchId=${shop.b2}`)).status).toBe(403);
    expect(ok(await sales.get(`/dashboard/today?branchId=${shop.b1}`)).body.today).toEqual(today.today);
    // The history endpoints are closed, whatever is asked.
    for (const url of ['/dashboard', `/dashboard?date=${d0}`, '/dashboard/sales-summary', `/dashboard/sales-summary?view=daily&from=${d0}&to=${d0}`,
      `/dashboard/sales-summary?view=monthly&year=${d0.slice(0, 4)}&month=${Number(d0.slice(5, 7))}`, `/dashboard/sales-summary?view=yearly&year=${d0.slice(0, 4)}`]) {
      expect((await sales.get(url)).status, url).toBe(403);
    }
    // History cannot be granted to the Salesman role — not through the matrix, not through the database.
    const roles = ok(await admin.get('/roles')).body as { id: string; code: string; permissionCodes: string[]; deniedCodes: string[] }[];
    const role = roles.find((r) => r.code === 'SALESMAN')!;
    expect(role.deniedCodes).toContain('dashboard.history');
    const grant = await admin.put(`/roles/${role.id}/permissions`, { permissionCodes: [...role.permissionCodes, 'dashboard.history'] });
    expect(grant.status).toBe(409);
    expect(grant.body.code).toBe('PERMISSION_NOT_ALLOWED');
    await ctx.ds.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE code IN ('dashboard.history', 'dashboard.view')`, [role.id]);
    expect((await sales.get('/dashboard/sales-summary')).status).toBe(403);
    expect((await sales.get(`/dashboard?date=${d0}`)).status).toBe(403);
    // Even with the dashboard itself granted, a Salesman gets today only.
    const dash = ok(await sales.get('/dashboard')).body;
    expect(dash).toMatchObject({ history: false, month: null, salesTrend: [], branchPerformance: [], cashInHand: null });
    expect(dash.today.grossSales).toBe('80.00');
    await ctx.ds.query(`DELETE FROM role_permissions rp USING permissions p WHERE rp.permission_id = p.id AND rp.role_id = $1 AND p.code IN ('dashboard.history', 'dashboard.view')`, [role.id]);
  });

  it('requests are validated: a wrong view, an inverted or oversized range, a bad month', async () => {
    for (const query of ['view=weekly', `view=daily&from=${y1}&to=${d0}`, `view=daily&from=2020-01-01&to=2022-01-01`, 'view=monthly&month=13', 'view=yearly&year=1800', 'view=daily&from=13-10-2026']) {
      expect((await admin.get(`/dashboard/sales-summary?${query}`)).status, query).toBe(400);
    }
    expect((await admin.get('/dashboard/today?branchId=nope')).status).toBe(400);
  });

  it('looking at any period changes nothing: the documents keep their dates', async () => {
    const dates: { d: string; n: string }[] = await ctx.ds.query(`SELECT business_date::text AS d, COUNT(*) AS n FROM sales_invoices GROUP BY 1 ORDER BY 1`);
    expect(dates.map((r) => [r.d, Number(r.n)])).toEqual([[d0, 3], [d1, 1], [m1, 1], [y1, 1]]);
  });
});
