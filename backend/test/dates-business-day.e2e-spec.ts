import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, businessDateIn, setClockForTests } from '../src/common/business-date.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, ok, purchase, setupShop, Shop } from './scenario.js';

/**
 * Dates and times. Every transaction must carry the business date of the moment it is
 * posted — the calendar date in Asia/Dhaka — and never the date of a day somebody forgot
 * to close. The test clock is moved forward one step at a time; D0 is the real current date.
 */
describe('Business dates, timestamps and date-wise figures', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let admin: ReturnType<TestCtx['api']>;
  let sales: ReturnType<TestCtx['api']>;
  let manager: ReturnType<TestCtx['api']>;
  let D: string[]; // D[0] = the real current date, D[n] = n days later
  let historical: Record<string, unknown[]>;
  const invoices: Record<string, { id: string; invoiceNo: string; businessDate: string; createdAt: string; items: { id: string; sku: string }[] }> = {};

  /** Moves the clock to a wall-clock time in Dhaka (UTC+06:00, no daylight saving). */
  const at = (date: string, time: string) => setClockForTests(() => new Date(`${date}T${time}+06:00`));
  const rice = (quantity: string) => ({ productId: shop.rice.id, quantity }); // 80.00 / KG
  const oil = (quantity: string) => ({ productId: shop.oil.id, quantity }); // 180.00 each
  const sell = async (items: unknown[], payments: unknown[], api = sales) =>
    ok(await api.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items, payments }), 201).body;
  const status = async (branchId = shop.b1) => ok(await sales.get(`/business-day?branchId=${branchId}`)).body;
  const day = async (date: string) =>
    (await ctx.ds.query(`SELECT business_date::text AS "businessDate", status, opening_cash AS "openingCash", expected_cash AS "expectedCash", actual_cash AS "actualCash",
                                auto_opened AS "autoOpened", auto_closed AS "autoClosed", backdated, opened_by AS "openedBy", closed_by AS "closedBy"
                           FROM daily_closings WHERE branch_id = $1 AND business_date = $2`, [shop.b1, date]))[0];
  const cashbook = async (query = '') => ok(await manager.get(`/cashbook?branchId=${shop.b1}${query}`)).body;
  const dashboard = async (query = '') => ok(await admin.get(`/dashboard?branchId=${shop.b1}${query}`)).body;
  const report = async (key: string, query = '') => ok(await admin.get(`/reports/${key}${query}`)).body as { rows: Record<string, string>[]; columns: { key: string; type: string }[] };
  const list = async (path: string, query: string) => ok(await admin.get(`${path}?branchId=${shop.b1}&pageSize=200${query}`)).body as { data: Record<string, string>[]; total: number };
  /** Every table that stores both a business date and the instant the row was written. */
  const datedTables = async () => (await ctx.ds.query(
    `SELECT c.table_name AS name FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.column_name = 'business_date' AND c.table_name <> 'daily_closings'
        AND EXISTS (SELECT 1 FROM information_schema.columns x WHERE x.table_schema = 'public' AND x.table_name = c.table_name AND x.column_name = 'created_at') ORDER BY 1`,
  ) as { name: string }[]).map((t) => t.name);
  /** Business dates of the rows written since `since`, per table. */
  const datesWrittenSince = async (since: Date) => {
    const out: Record<string, string[]> = {};
    for (const t of await datedTables()) {
      const rows: { d: string }[] = await ctx.ds.query(`SELECT DISTINCT business_date::text AS d FROM ${t} WHERE created_at >= $1 AND business_date IS NOT NULL ORDER BY 1`, [since]);
      if (rows.length) out[t] = rows.map((r) => r.d);
    }
    return out;
  };
  const dbNow = async () => (await ctx.ds.query('SELECT clock_timestamp() AS t'))[0].t as Date;

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    admin = ctx.api(shop.admin);
    sales = ctx.api(await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] }));
    manager = ctx.api(await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] }));
    const today = businessDateIn(ctx.branches.B01.timezone);
    D = [0, 1, 2, 3, 4, 5, 6].map((n) => addDays(today, n));
  });
  afterAll(async () => {
    setClockForTests(null);
    await ctx.close();
  });

  // ------------------------------------------------------------------ 1. the real clock

  it('with the real clock a transaction is dated today in Asia/Dhaka and time-stamped now; the day opens by itself', async () => {
    expect(await status()).toEqual({ branchId: shop.b1, today: D[0], state: 'WILL_OPEN', open: true, businessDate: D[0], backdated: false, pendingDate: null, message: null });
    const before = Date.now();
    // Nobody opened a business day or a cash session: the first transaction of the date does.
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '100', unitCost: '70' }, { productId: shop.oil.id, quantity: '20', unitCost: '160' }]);
    const inv = await sell([rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    invoices.real = inv;
    expect(inv.businessDate).toBe(D[0]);
    // The timestamp is the actual moment of posting — not a fixed or seeded value.
    expect(new Date(inv.createdAt).getTime()).toBeGreaterThanOrEqual(before - 5_000);
    expect(new Date(inv.createdAt).getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(await day(D[0])).toMatchObject({ status: 'OPEN', autoOpened: true, openedBy: null, backdated: false, openingCash: '0.00' });
    const [audit]: { user_id: string | null; after_json: { automatic: boolean } }[] = await ctx.ds.query(
      `SELECT user_id, after_json FROM audit_logs WHERE action = 'DAY_OPENED' AND reference = $1 AND branch_id = $2`, [D[0], shop.b1]);
    expect(audit).toMatchObject({ user_id: null, after_json: { automatic: true } });
    // In every ledger the business date is the Dhaka calendar date of the stored timestamp, and the columns are timestamptz.
    for (const t of await datedTables()) {
      const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM ${t} WHERE business_date <> (created_at AT TIME ZONE 'Asia/Dhaka')::date`);
      expect(Number(n), t).toBe(0);
    }
    const loose: unknown[] = await ctx.ds.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`);
    expect(loose).toHaveLength(0);
    expect((await ctx.ds.query(`SELECT current_setting('TimeZone') AS tz`))[0].tz).toBe('Asia/Dhaka');
  });

  // ------------------------------------------------------------------ 2. the date boundary

  it('the business date changes at midnight in Dhaka, not at midnight UTC, and the day rolls over by itself', async () => {
    at(D[0], '23:59:30');
    invoices.lateD0 = await sell([rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    expect(invoices.lateD0.businessDate).toBe(D[0]);
    expect(await status()).toMatchObject({ state: 'OPEN', businessDate: D[0], today: D[0] });

    // Thirty seconds past midnight in Dhaka. In UTC it is still the previous date.
    at(D[1], '00:00:30');
    expect(new Date(`${D[1]}T00:00:30+06:00`).toISOString().slice(0, 10)).toBe(D[0]);
    expect(await status()).toMatchObject({ state: 'ROLLOVER', open: true, businessDate: D[1], today: D[1], pendingDate: D[0] });
    expect((await day(D[0])).status).toBe('OPEN'); // asking changes nothing
    invoices.firstD1 = await sell([rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    expect(invoices.firstD1.businessDate).toBe(D[1]); // not stuck on the day that was left open
    expect(invoices.firstD1.invoiceNo).not.toBe(invoices.lateD0.invoiceNo);

    // Yesterday was ended at its book balance, flagged as not counted, and locked.
    expect(await day(D[0])).toMatchObject({ status: 'CLOSED', autoClosed: true, actualCash: null, closedBy: null, expectedCash: '160.00' });
    expect(await day(D[1])).toMatchObject({ status: 'OPEN', autoOpened: true, openingCash: '160.00', backdated: false });
    const actions: { action: string; reference: string; user_id: string | null }[] = await ctx.ds.query(
      `SELECT action, reference, user_id FROM audit_logs WHERE action IN ('DAY_AUTO_CLOSED', 'DAY_OPENED') AND branch_id = $1 ORDER BY created_at, action`, [shop.b1]);
    expect(actions.map((a) => `${a.action}:${a.reference}`)).toEqual([`DAY_OPENED:${D[0]}`, `DAY_AUTO_CLOSED:${D[0]}`, `DAY_OPENED:${D[1]}`]);
    await expect(ctx.ds.query(
      `INSERT INTO cash_transactions (branch_id, business_date, direction, amount, source_type) VALUES ($1, $2, 'IN', 5, 'TEST')`, [shop.b1, D[0]])).rejects.toThrow(/closed/);

    const book = await cashbook();
    expect(book.day).toMatchObject({ businessDate: D[1], status: 'OPEN', openingBalance: '160.00', openingSource: 'CARRIED_FORWARD', carriedFrom: D[0], openingVerified: false, autoOpened: true });
    const yesterday = await cashbook(`&date=${D[0]}`);
    expect(yesterday.day).toMatchObject({ status: 'CLOSED', autoClosed: true, countedCash: null, closingBalance: '160.00', nextDate: D[1] });
    expect(yesterday.reconciliation.reconciled).toBe(true);

    // The records of the first date, as they stand now (compared again at the very end).
    historical = {};
    for (const t of ['sales_invoices', 'purchase_invoices', 'journal_entries', 'stock_movements', 'cash_transactions']) {
      historical[t] = await ctx.ds.query(`SELECT id, business_date::text, created_at FROM ${t} WHERE business_date = $1 ORDER BY id`, [D[0]]);
      expect(historical[t].length, t).toBeGreaterThan(0);
    }
  });

  // ------------------------------------------------------------------ 3. every kind of transaction

  it('purchases, payments, expenses, returns, collections, stock and journal postings all carry the date they are made on', async () => {
    at(D[1], '11:00:00');
    const since = await dbNow();
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '10', unitCost: '70' }]);
    const payment = ok(await admin.post(`/vendors/${shop.vendor.id}/payments`, { branchId: shop.b1, amount: '1000.00', paymentMethodCode: 'BANK', reference: 'CHQ-9' }), 201).body;
    expect(payment.businessDate).toBe(D[1]);
    const categories = ok(await admin.get('/expense-categories')).body.data as { id: string; name: string }[];
    const expense = ok(await admin.post('/expenses', { branchId: shop.b1, categoryId: categories[0].id, amount: '50.00', paymentMethodCode: 'CASH', description: 'Tea' }), 201).body;
    expect(expense).toMatchObject({ status: 'APPROVED', expenseDate: D[1] });
    invoices.dueD1 = await sell([oil('2')], []); // 360 on employee due
    const receipt = ok(await sales.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '100.00', paymentMethodCode: 'CASH' }), 201).body;
    expect(receipt.businessDate ?? receipt.collection?.businessDate).toBe(D[1]);
    const ret = ok(await admin.post('/sales-returns', { invoiceId: invoices.firstD1.id, items: [{ invoiceItemId: invoices.firstD1.items[0].id, quantity: '1' }], reason: 'Torn bag' }), 201).body;
    expect(ret.businessDate).toBe(D[1]);
    const adj = ok(await admin.post('/stock-adjustments', { branchId: shop.b1, reason: 'LOSS', items: [{ productId: shop.rice.id, quantityDelta: '-1' }] }), 201).body;
    if (adj.status !== 'APPROVED') ok(await admin.post(`/stock-adjustments/${adj.id}/approve`, { note: 'Counted' }));
    const transfer = ok(await admin.post('/stock-transfers', { fromBranchId: shop.b1, toBranchId: shop.b2, items: [rice('5')] }), 201).body;
    ok(await admin.post(`/stock-transfers/${transfer.id}/approve`));
    ok(await admin.post(`/stock-transfers/${transfer.id}/dispatch`));
    ok(await admin.post(`/stock-transfers/${transfer.id}/receive`)); // the receiving branch gets its own day for the date
    const accounts = ok(await admin.get('/accounting/accounts')).body as { id: string; code: string }[];
    const acc = (code: string) => accounts.find((a) => a.code === code)!.id;
    const journal = ok(await admin.post('/accounting/journals', { branchId: shop.b1, description: 'Bank funding', lines: [
      { accountId: acc('1020'), debit: '5000.00' }, { accountId: acc('3010'), credit: '5000.00' }] }), 201).body;
    expect(journal.businessDate).toBe(D[1]);

    const written = await datesWrittenSince(since);
    for (const t of ['purchase_invoices', 'vendor_payments', 'vendor_transactions', 'sales_invoices', 'sales_returns', 'due_collections',
      'employee_due_transactions', 'cash_transactions', 'stock_movements', 'journal_entries']) {
      expect(written[t], t).toEqual([D[1]]);
    }
    // Nothing at all was written under another date.
    expect([...new Set(Object.values(written).flat())]).toEqual([D[1]]);
    const [b2]: { business_date: string; auto_opened: boolean }[] = await ctx.ds.query(
      `SELECT business_date::text, auto_opened FROM daily_closings WHERE branch_id = $1`, [shop.b2]);
    expect(b2).toEqual({ business_date: D[1], auto_opened: true });
  });

  // ------------------------------------------------------------------ 4. dashboard

  it('the dashboard shows today, follows new transactions, and can be asked for any other date', async () => {
    let d = await dashboard();
    expect(d).toMatchObject({ calendarDate: D[1], businessDate: D[1], asOf: D[1] });
    expect(d.today).toMatchObject({ invoices: 2, grossSales: '440.00', salesReturns: '80.00', netSales: '360.00', dueCollections: '100.00', purchases: '700.00', expenses: '50.00' });
    // A new sale is in the figures the next time they are read.
    invoices.bankD1 = await sell([oil('1')], [{ paymentMethodCode: 'BANK', amount: '180.00' }]);
    d = await dashboard();
    expect(d.today).toMatchObject({ invoices: 3, grossSales: '620.00', netSales: '540.00' });
    expect(d.salesTrend[d.salesTrend.length - 1]).toEqual({ date: D[1], sales: '540.00' });
    expect(d.businessDays[0]).toMatchObject({ code: 'B01', businessDate: D[1], status: 'OPEN', canPost: true });

    // Yesterday's figures are yesterday's only.
    const y = await dashboard(`&date=${D[0]}`);
    expect(y).toMatchObject({ businessDate: D[0], asOf: D[0] });
    expect(y.today).toMatchObject({ invoices: 2, grossSales: '160.00', salesReturns: '0.00', netSales: '160.00', dueCollections: '0.00', purchases: '10200.00', expenses: '0.00' });
    expect(y.businessDays[0]).toMatchObject({ businessDate: D[0], status: 'CLOSED', counted: false });
    expect(y.cashInHand).toBe('160.00');
    expect((await admin.get(`/dashboard?date=12-10-2026`)).status).toBe(400);
    // A date with no transactions is simply empty — nothing leaks in from neighbouring dates.
    expect((await dashboard(`&date=${D[3]}`)).today).toMatchObject({ invoices: 0, grossSales: '0.00', netSales: '0.00', purchases: '0.00' });
  });

  // ------------------------------------------------------------------ 5. filters

  it('a specific date and a date range return exactly the records of those business dates', async () => {
    const on = (d: string) => `&from=${d}&to=${d}`;
    const d0 = await list('/sales', on(D[0]));
    expect(d0.total).toBe(2);
    expect(d0.data.every((r) => r.businessDate === D[0])).toBe(true);
    const d1 = await list('/sales', on(D[1]));
    expect(d1.data.map((r) => r.invoiceNo).sort()).toEqual([invoices.firstD1, invoices.dueD1, invoices.bankD1].map((i) => i.invoiceNo).sort());
    expect((await list('/sales', `&from=${D[0]}&to=${D[1]}`)).total).toBe(5);
    expect((await list('/sales', `&from=${D[2]}`)).total).toBe(0);
    expect((await list('/sales', `&to=${addDays(D[0], -1)}`)).total).toBe(0);
    // Each row also says when it was actually posted.
    expect(d1.data.every((r) => !Number.isNaN(new Date(r.createdAt).getTime()))).toBe(true);

    expect((await list('/purchases', on(D[0]))).total).toBe(1);
    expect((await list('/purchases', on(D[1]))).total).toBe(1);
    expect((await list('/purchases', `&from=${D[0]}&to=${D[1]}`)).total).toBe(2);
    expect((await list('/vendor-payments', on(D[0]))).total).toBe(0);
    expect((await list('/vendor-payments', on(D[1]))).total).toBe(1);
    expect((await list('/expenses', on(D[1]))).total).toBe(1);
    expect((await list('/expenses', on(D[0]))).total).toBe(0);
    const moves = await list('/inventory/movements', on(D[1]));
    expect(moves.total).toBeGreaterThan(0);
    expect(moves.data.every((r) => r.businessDate === D[1])).toBe(true);
    for (const d of [D[0], D[1]]) {
      const [{ n }]: { n: string }[] = await ctx.ds.query('SELECT COUNT(*) AS n FROM journal_entries WHERE branch_id = $1 AND business_date = $2', [shop.b1, d]);
      expect((await list('/accounting/journals', on(d))).total, d).toBe(Number(n));
    }

    // Reports: dates come back exactly as stored, and the registers also carry the posting time.
    const register = await report('invoice-register', `?branchId=${shop.b1}${on(D[0])}`);
    expect(register.rows.map((r) => r.business_date)).toEqual([D[0], D[0]]);
    expect(register.columns.find((c) => c.key === 'posted_at')).toMatchObject({ type: 'datetime' });
    const daily = await report('daily-sales', `?branchId=${shop.b1}&from=${D[0]}&to=${D[1]}`);
    expect(daily.rows.map((r) => [r.period, r.sales, r.returns, r.net_sales])).toEqual([[D[1], '620.00', '80.00', '540.00'], [D[0], '160.00', '0.00', '160.00']]);
    // Exports print the same business date — not the day before (a date is not an instant in UTC).
    const csv = (await admin.get(`/reports/invoice-register/export?format=csv&branchId=${shop.b1}${on(D[0])}`)).text.trim().split(/\r?\n/);
    expect(csv).toHaveLength(4); // header, two invoices, totals
    for (const line of csv.slice(1, 3)) expect(line.startsWith(`${D[0]},`), line).toBe(true);
    expect(csv.join('\n')).not.toContain(addDays(D[0], -1));
    const movementCsv = (await admin.get(`/reports/stock-movement/export?format=csv&branchId=${shop.b1}${on(D[1])}`)).text;
    expect(movementCsv).toContain(D[1]);
    expect(movementCsv).not.toContain(`\n${D[0]},`);
  });

  // ------------------------------------------------------------------ 6. returns and collections

  it('a return and a due collection belong to the date they happen on, not to the date of the invoice', async () => {
    at(D[2], '10:00:00');
    const before = await dashboard(`&date=${D[1]}`);
    const ret = ok(await admin.post('/sales-returns', { invoiceId: invoices.dueD1.id, items: [{ invoiceItemId: invoices.dueD1.items[0].id, quantity: '1' }], reason: 'Leaking bottle' }), 201).body;
    expect(ret.businessDate).toBe(D[2]);
    ok(await sales.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '50.00', paymentMethodCode: 'CASH' }), 201);

    const today = await dashboard();
    expect(today).toMatchObject({ businessDate: D[2] });
    expect(today.today).toMatchObject({ invoices: 0, grossSales: '0.00', salesReturns: '180.00', returnCount: 1, netSales: '-180.00', dueCollections: '50.00', dueCollectionReceipts: 1 });
    // The invoice date's own figures did not move.
    expect((await dashboard(`&date=${D[1]}`)).today).toEqual(before.today);
    expect((await list('/sales-returns', `&from=${D[2]}&to=${D[2]}`)).data.map((r) => r.returnNo)).toEqual([ret.returnNo]);
    expect((await list('/sales-returns', `&from=${D[1]}&to=${D[1]}`)).total).toBe(1);
    const collected = await list('/due-collections', `&from=${D[2]}&to=${D[2]}`);
    expect(collected.data.map((r) => [r.businessDate, r.amount])).toEqual([[D[2], '50.00']]);
    expect((await list('/due-collections', `&from=${D[1]}&to=${D[1]}`)).data.map((r) => r.amount)).toEqual(['100.00']);
    // The invoice keeps its own date and shows what happened to it since.
    const inv = ok(await admin.get(`/sales/${invoices.dueD1.id}`)).body;
    expect(inv).toMatchObject({ businessDate: D[1], returnedTotal: '180.00' });
    expect(inv.createdAt).toBe(invoices.dueD1.createdAt);
    const returnsReport = await report('sales-returns', `?branchId=${shop.b1}&from=${D[0]}&to=${D[2]}`);
    expect(returnsReport.rows.map((r) => r.business_date).sort()).toEqual([D[1], D[2]]);
    // The day left open yesterday was ended on the way.
    expect(await day(D[1])).toMatchObject({ status: 'CLOSED', autoClosed: true, actualCash: null });
  });

  // ------------------------------------------------------------------ 7. cashbook, closing, closed days

  it('a counted close carries the counted cash forward; an uncounted rollover carries the book balance and says so', async () => {
    at(D[2], '20:00:00');
    const book = await cashbook();
    expect(book.day).toMatchObject({ businessDate: D[2], openingVerified: false, carriedFrom: D[1] });
    const counted = (Number(book.day.closingBalance) - 5).toFixed(2);
    const closed = ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: counted, differenceNote: 'Five short' })).body;
    expect(closed).toMatchObject({ businessDate: D[2], status: 'CLOSED', actualCash: counted, difference: '-5.00', autoClosed: false });
    // Closed for the rest of the date.
    expect(await status()).toMatchObject({ state: 'CLOSED', open: false, businessDate: null });
    const refused = await sales.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items: [rice('1')], payments: [] });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('DAY_CLOSED');

    at(D[3], '09:00:00');
    expect(await status()).toMatchObject({ state: 'WILL_OPEN', open: true, businessDate: D[3], pendingDate: null });
    invoices.d3 = await sell([rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    expect(invoices.d3.businessDate).toBe(D[3]);
    const next = await cashbook();
    expect(next.day).toMatchObject({ businessDate: D[3], openingBalance: counted, openingSource: 'CARRIED_FORWARD', carriedFrom: D[2], openingVerified: true });
    const days = ok(await manager.get(`/cashbook/days?branchId=${shop.b1}`)).body.data as { businessDate: string; status: string; autoClosed: boolean; actualCash: string | null }[];
    expect(days.map((d) => [d.businessDate, d.status, d.autoClosed, d.actualCash])).toEqual([
      [D[3], 'OPEN', false, null], [D[2], 'CLOSED', false, counted], [D[1], 'CLOSED', true, null], [D[0], 'CLOSED', true, null]]);
    // Every day's closing balance is the next day's opening balance, and every day agrees with the general ledger.
    const books = [];
    for (const d of [D[0], D[1], D[2], D[3]]) books.push((await cashbook(`&date=${d}`)));
    for (const b of books) expect(b.reconciliation.reconciled, b.day.businessDate).toBe(true);
    expect(books[1].day.openingBalance).toBe(books[0].day.closingBalance);
    expect(books[2].day.openingBalance).toBe(books[1].day.closingBalance);
    expect(books[3].day.openingBalance).toBe(books[2].day.countedCash);
    const summary = await report('cash-summary', `?branchId=${shop.b1}&from=${D[0]}&to=${D[3]}`);
    expect(summary.rows.map((r) => [r.business_date, r.status])).toEqual([[D[3], 'OPEN'], [D[2], 'CLOSED'], [D[1], 'CLOSED - NOT COUNTED'], [D[0], 'CLOSED - NOT COUNTED']]);
    // Closed dates stay closed: by API there is no way to choose them, and the database refuses them.
    for (const d of [D[0], D[1], D[2]]) {
      await expect(ctx.ds.query(
        `INSERT INTO journal_entries (entry_no, branch_id, business_date, description, source) VALUES ('X-' || $2::text, $1, $2::date, 'late', 'MANUAL')`, [shop.b1, d])).rejects.toThrow(/closed/);
    }
  });

  it('with automatic rollover switched off, yesterday must be counted and closed before today can be used', async () => {
    ok(await admin.put('/settings/day.auto_rollover', { value: false }));
    at(D[4], '09:00:00');
    expect(await status()).toMatchObject({ state: 'PREVIOUS_DAY_OPEN', open: false, businessDate: null, pendingDate: D[3], today: D[4] });
    const [{ before }]: { before: string }[] = await ctx.ds.query('SELECT COUNT(*) AS before FROM sales_invoices');
    const refused = await sales.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items: [rice('1')], payments: [{ paymentMethodCode: 'CASH', amount: '80.00' }] });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PREVIOUS_DAY_OPEN');
    // Nothing was posted — neither to today nor, silently, to yesterday.
    expect((await ctx.ds.query('SELECT COUNT(*) AS n FROM sales_invoices'))[0].n).toBe(before);
    expect((await day(D[3])).status).toBe('OPEN');
    const expected = (await cashbook()).day.closingBalance;
    ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: expected }));
    invoices.d4 = await sell([rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    expect(invoices.d4.businessDate).toBe(D[4]);
    expect(await day(D[4])).toMatchObject({ openingCash: expected, autoOpened: true });
    ok(await admin.put('/settings/day.auto_rollover', { value: true }));
  });

  it('posting into a past date takes an authorised reopen, is flagged while it lasts, and ends when the day is closed again', async () => {
    at(D[4], '20:00:00');
    const expected = (await cashbook()).day.closingBalance;
    const closed = ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: expected })).body;
    at(D[5], '09:00:00');
    // Salesmen cannot reopen; only the most recent day can be reopened.
    expect((await sales.post(`/day-close/${closed.id}/reopen`, { reason: 'let me in' })).status).toBe(403);
    const [older]: { id: string }[] = await ctx.ds.query('SELECT id FROM daily_closings WHERE branch_id = $1 AND business_date = $2', [shop.b1, D[2]]);
    expect((await admin.post(`/day-close/${older.id}/reopen`, { reason: 'Old correction' })).body.code).toBe('NOT_LATEST_DAY');
    const reopened = ok(await admin.post(`/day-close/${closed.id}/reopen`, { reason: 'Invoice missed yesterday' })).body;
    expect(reopened).toMatchObject({ businessDate: D[4], status: 'OPEN', backdated: true });
    const s = await status();
    expect(s).toMatchObject({ state: 'OPEN', open: true, businessDate: D[4], today: D[5], backdated: true });
    expect(s.message).toContain('Backdated');
    const late = await sell([rice('1')], [{ paymentMethodCode: 'BANK', amount: '80.00' }]);
    expect(late.businessDate).toBe(D[4]); // deliberately, and visibly
    ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: expected }));
    const current = await sell([rice('1')], [{ paymentMethodCode: 'BANK', amount: '80.00' }]);
    expect(current.businessDate).toBe(D[5]);
    expect(await status()).toMatchObject({ state: 'OPEN', businessDate: D[5], backdated: false });
    const [audit]: { after_json: { backdated: boolean }; username: string }[] = await ctx.ds.query(
      `SELECT after_json, username FROM audit_logs WHERE action = 'DAY_REOPENED' AND entity_id = $1`, [closed.id]);
    expect(audit.after_json.backdated).toBe(true);
    expect(audit.username).toBeTruthy();
  });

  it('transactions racing across midnight end the old day once and open the new day once', async () => {
    at(D[6], '00:00:05'); // the previous day is still open
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      sales.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items: [rice('1')], payments: [{ paymentMethodCode: 'BANK', amount: '80.00' }] })));
    for (const r of results) {
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.businessDate).toBe(D[6]);
    }
    expect(new Set(results.map((r) => r.body.invoiceNo)).size).toBe(6);
    const days: { d: string; status: string; auto_closed: boolean }[] = await ctx.ds.query(
      `SELECT business_date::text AS d, status, auto_closed FROM daily_closings WHERE branch_id = $1 AND business_date >= $2 ORDER BY 1`, [shop.b1, D[5]]);
    expect(days).toEqual([{ d: D[5], status: 'CLOSED', auto_closed: true }, { d: D[6], status: 'OPEN', auto_closed: false }]);
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'DAY_AUTO_CLOSED' AND reference = $1 AND branch_id = $2`, [D[5], shop.b1]);
    expect(Number(n)).toBe(1);
  });

  // ------------------------------------------------------------------ 8. accounting

  it('the accounts agree with the dated transactions, date by date', async () => {
    const range = `?branchId=${shop.b1}&from=${D[0]}&to=${D[6]}`;
    const revenue: { d: string; v: string }[] = await ctx.ds.query(
      `SELECT j.business_date::text AS d, SUM(l.credit - l.debit)::numeric(14,2) AS v
         FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
         JOIN account_mappings am ON am.account_id = l.account_id AND am.key IN ('SALES_REVENUE', 'SALES_RETURNS')
        WHERE j.branch_id = $1 GROUP BY 1 ORDER BY 1 DESC`, [shop.b1]);
    const daily = await report('daily-sales', range);
    expect(daily.rows.map((r) => [r.period, r.net_sales])).toEqual(revenue.map((r) => [r.d, r.v]));
    // Cash per date: the cashbook and the cash account moved by the same amounts on the same dates.
    const cashGl: { d: string; v: string }[] = await ctx.ds.query(
      `SELECT j.business_date::text AS d, SUM(l.debit - l.credit)::numeric(14,2) AS v
         FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
         JOIN account_mappings am ON am.account_id = l.account_id AND am.key = 'CASH_IN_HAND'
        WHERE j.branch_id = $1 AND j.reference_type <> 'DAY_CLOSE_VARIANCE' GROUP BY 1 ORDER BY 1`, [shop.b1]);
    const cashLedger: { d: string; v: string }[] = await ctx.ds.query(
      `SELECT business_date::text AS d, SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END)::numeric(14,2) AS v
         FROM cash_transactions WHERE branch_id = $1 GROUP BY 1 ORDER BY 1`, [shop.b1]);
    expect(cashGl).toEqual(cashLedger);
    // The general ledger report for one date lists exactly that date's entries.
    const gl = await report('general-ledger', `?branchId=${shop.b1}&from=${D[1]}&to=${D[1]}`);
    expect(gl.rows.filter((r) => r.entry_no).every((r) => r.business_date === D[1])).toBe(true);
    const tb = ok(await admin.get(`/reports/trial-balance${range}`)).body;
    expect(tb.totals.debit).toBe(tb.totals.credit);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 9. history

  it('records keep the business date and timestamp they were given', async () => {
    for (const [t, rows] of Object.entries(historical)) {
      const now = await ctx.ds.query(`SELECT id, business_date::text, created_at FROM ${t} WHERE business_date = $1 ORDER BY id`, [D[0]]);
      expect(now, t).toEqual(rows);
    }
    // Posted documents cannot be re-dated at all.
    await expect(ctx.ds.query('UPDATE sales_invoices SET business_date = $1 WHERE id = $2', [D[5], invoices.real.id])).rejects.toThrow();
    await expect(ctx.ds.query('UPDATE journal_entries SET business_date = $1 WHERE branch_id = $2', [D[5], shop.b1])).rejects.toThrow();
    const kept = ok(await admin.get(`/sales/${invoices.real.id}`)).body;
    expect(kept).toMatchObject({ businessDate: D[0], createdAt: invoices.real.createdAt });
  });
});
