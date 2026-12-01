import { addDays, businessDateIn, setClockForTests } from '../src/common/business-date.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openSession, purchase, setupShop, Shop, stockOf } from './scenario.js';

interface Row { id: string; invoiceNo: string; total: string; paidAmount: string; dueAmount: string; dueReversed: string; dueSettled: string; dueOutstanding: string; status: string }

/**
 * Due collections and returns reflected per invoice in Sales History, the dashboard's
 * definitions, the cashbook (automatic opening balances, no cashier session needed to sell)
 * and the rule that Salesmen never reach the cashbook.
 */
describe('Sales History dues, dashboard, cashbook and cashbook access', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let admin: ReturnType<TestCtx['api']>;
  let sales: ReturnType<TestCtx['api']>;
  let manager: ReturnType<TestCtx['api']>;
  let day1: string;
  let day2: string;
  let today: string;
  let day1Id: string;
  let invA: { id: string; invoiceNo: string; items: { id: string; sku: string }[] };
  let invB: typeof invA;

  const rice = (quantity: string) => ({ productId: shop.rice.id, quantity }); // 80.00 / KG, cost 70
  const oil = (quantity: string) => ({ productId: shop.oil.id, quantity }); // 180.00 each, cost 160
  const sell = async (api: ReturnType<TestCtx['api']>, items: unknown[], payments: unknown[]) =>
    ok(await api.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items, payments }), 201).body;
  const collect = (api: ReturnType<TestCtx['api']>, amount: string, paymentMethodCode: string, idempotencyKey?: string) =>
    api.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount, paymentMethodCode, idempotencyKey });
  const history = async (query = '') => ok(await sales.get(`/sales?branchId=${shop.b1}&pageSize=100${query}`)).body as { data: Row[]; total: number; totals: Record<string, string> };
  const row = async (id: string) => (await history()).data.find((r) => r.id === id)!;
  const cashbook = async (api = manager, query = '') => ok(await api.get(`/cashbook?branchId=${shop.b1}${query}`)).body;
  const dashboard = async (api = admin, query = '') => ok(await api.get(`/dashboard${query}`)).body;
  const report = async (key: string, query = '') => ok(await admin.get(`/reports/${key}${query}`)).body as { rows: Record<string, string>[]; totals?: Record<string, string> };

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    admin = ctx.api(shop.admin);
    sales = ctx.api(await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] }));
    manager = ctx.api(await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] }));
    today = businessDateIn(ctx.branches.B01.timezone);
    // Two consecutive business days: the calendar date, and the next one (the test clock is moved forward).
    day1 = today;
    day2 = addDays(today, 1);
  });
  afterAll(async () => {
    setClockForTests(null);
    await ctx.close();
  });

  // ------------------------------------------------------------------ opening the first day

  it('a branch\'s first day has nothing to carry forward: an initial balance needs authority and an explanation', async () => {
    await ctx.setRolePermissions('MANAGER', ['day_close.view', 'day_close.open']);
    const noAuthority = await manager.post('/day-close/open', { branchId: shop.b1, businessDate: day1, openingCash: '1000.00', openingNote: 'Float from head office' });
    expect(noAuthority.status).toBe(403);
    expect(noAuthority.body.message).toContain('cash.movement');
    const noNote = await admin.post('/day-close/open', { branchId: shop.b1, businessDate: day1, openingCash: '1000.00' });
    expect(noNote.status).toBe(400);
    expect(noNote.body.code).toBe('OPENING_NOTE_REQUIRED');
    const opened = ok(await admin.post('/day-close/open', { branchId: shop.b1, businessDate: day1, openingCash: '1000.00', openingNote: 'Float from head office' })).body;
    day1Id = opened.id;
    expect(opened).toMatchObject({ businessDate: day1, status: 'OPEN', openingCash: '1000.00' });
    expect(await glBalance(ctx, 'CASH_IN_HAND', shop.b1)).toBe('1000.00');
    // Without an amount the first day simply opens at zero — no balance is invented.
    const zero = ok(await manager.post('/day-close/open', { branchId: shop.b1 }), [409]).body;
    expect(zero.code).toBe('DAY_ALREADY_OPEN');
    const b2 = ok(await admin.post('/day-close/open', { branchId: shop.b2, businessDate: day1 })).body;
    expect(b2.openingCash).toBe('0.00');
    expect(ok(await admin.get(`/cashbook?branchId=${shop.b2}`)).body.day).toMatchObject({ openingBalance: '0.00', openingSource: 'NONE', carriedFrom: null });
    // Restore the Manager role to its default grants for the rest of the file.
    const roles = ok(await admin.get('/roles')).body as { id: string; code: string }[];
    const defaults = (await import('../src/roles-permissions/permission-catalog.js')).DEFAULT_ROLE_PERMISSIONS.MANAGER;
    ok(await admin.put(`/roles/${roles.find((r) => r.code === 'MANAGER')!.id}/permissions`, { permissionCodes: defaults }));
    await purchase(ctx, shop.admin, shop, shop.b1, [
      { productId: shop.rice.id, quantity: '100', unitCost: '70' }, { productId: shop.oil.id, quantity: '20', unitCost: '160' },
    ]);
  });

  // ------------------------------------------------------------------ invoice without a cash session

  it('a salesman sells for cash without opening a cash session or entering a float', async () => {
    const status = ok(await sales.get(`/business-day?branchId=${shop.b1}`)).body;
    // All the Invoice screen learns about the day: whether it can post and under which date. No cash figures.
    expect(status).toEqual({ branchId: shop.b1, today, state: 'OPEN', open: true, businessDate: day1, backdated: false, pendingDate: null, message: null });
    const inv = await sell(sales, [rice('1')], [{ paymentMethodCode: 'CASH', amount: '100.00' }]);
    expect(inv).toMatchObject({ total: '80.00', paidAmount: '80.00', changeAmount: '20.00', dueAmount: '0.00', businessDate: day1 });
    const [{ sessions }]: { sessions: string }[] = await ctx.ds.query('SELECT COUNT(*) AS sessions FROM cash_sessions');
    expect(Number(sessions)).toBe(0);
    // The cash is nevertheless recorded: in the cashbook and in the cash account.
    const [entry]: { amount: string; direction: string; cash_session_id: string | null; business_date: string }[] = await ctx.ds.query(
      `SELECT amount, direction, cash_session_id, business_date::text FROM cash_transactions WHERE source_type = 'SALE' AND source_id = $1`, [inv.id]);
    expect(entry).toEqual({ amount: '80.00', direction: 'IN', cash_session_id: null, business_date: day1 });
    expect(await glBalance(ctx, 'CASH_IN_HAND', shop.b1)).toBe('1080.00');
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ collections in Sales History

  it('partial and multiple due collections update each invoice in Sales History without closing it early', async () => {
    invA = await sell(sales, [rice('10')], [{ paymentMethodCode: 'CASH', amount: '300.00' }]); // 800: 300 paid, 500 due
    invB = await sell(sales, [oil('2')], []); // 360 on due
    expect(await row(invA.id)).toMatchObject({ total: '800.00', paidAmount: '300.00', dueAmount: '500.00', dueSettled: '0.00', dueOutstanding: '500.00' });

    const first = ok(await collect(sales, '200.00', 'CASH', 'collect-key-a1'), 201).body;
    expect(first.allocations).toEqual([{ invoiceId: invA.id, invoiceNo: invA.invoiceNo, amount: '200.00', invoiceOutstanding: '300.00' }]);
    // Partly settled: still open, and the amount paid at checkout is unchanged.
    expect(await row(invA.id)).toMatchObject({ paidAmount: '300.00', dueAmount: '500.00', dueSettled: '200.00', dueOutstanding: '300.00', status: 'COMPLETED' });
    expect(await row(invB.id)).toMatchObject({ dueSettled: '0.00', dueOutstanding: '360.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('660.00');

    // The same request again (double click / retry) is the same receipt, not a second payment.
    expect(ok(await collect(sales, '200.00', 'CASH', 'collect-key-a1'), 201).body.id).toBe(first.id);
    expect(await row(invA.id)).toMatchObject({ dueSettled: '200.00', dueOutstanding: '300.00' });

    // A second collection finishes the oldest invoice and starts on the next one.
    const second = ok(await collect(sales, '400.00', 'BANK'), 201).body;
    expect(second.allocations.map((a: { invoiceNo: string; amount: string }) => [a.invoiceNo, a.amount])).toEqual([[invA.invoiceNo, '300.00'], [invB.invoiceNo, '100.00']]);
    expect(await row(invA.id)).toMatchObject({ dueSettled: '500.00', dueOutstanding: '0.00' });
    expect(await row(invB.id)).toMatchObject({ dueAmount: '360.00', dueSettled: '100.00', dueOutstanding: '260.00' });

    const list = await history();
    expect(list.totals).toMatchObject({ total: '1240.00', paidAmount: '380.00', dueAmount: '860.00', dueSettled: '600.00', dueOutstanding: '260.00' });
    const open = await history('&outstanding=true');
    expect(open.data.map((r) => r.invoiceNo)).toEqual([invB.invoiceNo]);

    const detail = ok(await sales.get(`/sales/${invA.id}`)).body;
    expect(detail).toMatchObject({ total: '800.00', paidAmount: '300.00', dueAmount: '500.00', dueSettled: '500.00', dueOutstanding: '0.00' });
    expect(detail.settlements.map((s: { type: string; referenceNo: string; amount: string }) => [s.type, s.referenceNo, s.amount]))
      .toEqual([['COLLECTION', first.receiptNo, '200.00'], ['COLLECTION', second.receiptNo, '300.00']]);
  });

  it('the employee\'s total due agrees with the invoices everywhere', async () => {
    const expected = '260.00';
    expect(await dueOf(ctx, shop.employee.id)).toBe(expected);
    expect(ok(await sales.get(`/employees/${shop.employee.id}`)).body.currentDue).toBe(expected);
    const overview = ok(await sales.get('/employee-due?search=E100')).body;
    expect(overview.data[0].currentDue).toBe(expected);
    expect(overview.reconciliation.reconciled).toBe(true);
    expect((await report('employee-due', `?from=${day1}&to=${today}`)).rows.find((r) => r.employee_code === 'E100')!.closing_due).toBe(expected);
    expect((await report('accounts-receivable')).totals!.outstanding).toBe(expected);
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE')).toBe(expected);
    expect((await report('invoice-register', `?from=${day1}&to=${today}`)).totals).toMatchObject({ due_amount: '860.00', due_outstanding: expected });
    const [{ open }]: { open: string }[] = await ctx.ds.query(
      `SELECT SUM(due_amount - due_reversed - due_settled)::numeric(14,2) AS open FROM sales_invoices WHERE employee_id = $1`, [shop.employee.id]);
    expect(open).toBe(expected);
  });

  // ------------------------------------------------------------------ returns

  it('a return reduces the due of its invoice by the return value', async () => {
    const stock = Number((await stockOf(ctx, shop.b1, shop.oil.id)).quantity);
    const ret = ok(await admin.post('/sales-returns', { invoiceId: invB.id, items: [{ invoiceItemId: invB.items[0].id, quantity: '1' }], reason: 'Leaking bottle' }), 201).body;
    expect(ret.total).toBe('180.00');
    expect(ret.refunds.map((r: { paymentMethod: { code: string }; amount: string }) => [r.paymentMethod.code, r.amount])).toEqual([['EMPLOYEE_DUE', '180.00']]);
    expect(await row(invB.id)).toMatchObject({ dueAmount: '360.00', dueReversed: '180.00', dueSettled: '100.00', dueOutstanding: '80.00', status: 'PARTIALLY_RETURNED' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('80.00');
    expect(Number((await stockOf(ctx, shop.b1, shop.oil.id)).quantity)).toBe(stock + 1);
    const detail = ok(await sales.get(`/sales/${invB.id}`)).body;
    expect(detail.returns[0]).toMatchObject({ returnNo: ret.returnNo, total: '180.00', dueReversed: '180.00', refunded: '0.00' });
    await assertBooksReconcile(ctx);
  });

  it('a return on an invoice already paid off follows the refund policy: due first, the rest refunded, never a negative due', async () => {
    // Invoice A: 800 = 300 cash at checkout + 500 due, fully collected. The employee still owes 80 (on B).
    const first = ok(await admin.post('/sales-returns', { invoiceId: invA.id, items: [{ invoiceItemId: invA.items[0].id, quantity: '5' }], reason: 'Wrong grade' }), 201).body;
    expect(first.total).toBe('400.00');
    const settled = Object.fromEntries(first.refunds.map((r: { paymentMethod: { code: string }; amount: string }) => [r.paymentMethod.code, r.amount]));
    // 80 comes off what the employee still owes; the other 320 was really paid, so it is refunded.
    expect(settled).toEqual({ EMPLOYEE_DUE: '80.00', CASH: '320.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('0.00');
    // The 80 of collection money that had paid for the returned goods now settles invoice B instead.
    expect(await row(invA.id)).toMatchObject({ dueAmount: '500.00', dueReversed: '80.00', dueSettled: '420.00', dueOutstanding: '0.00' });
    expect(await row(invB.id)).toMatchObject({ dueReversed: '180.00', dueSettled: '180.00', dueOutstanding: '0.00' });
    const a = ok(await sales.get(`/sales/${invA.id}`)).body;
    expect(a.settlements.map((s: { type: string; amount: string }) => [s.type, s.amount])).toEqual([['COLLECTION', '200.00'], ['COLLECTION', '300.00'], ['SALE_RETURN', '-80.00']]);
    const b = ok(await sales.get(`/sales/${invB.id}`)).body;
    expect(b.settlements.map((s: { type: string; amount: string }) => [s.type, s.amount])).toEqual([['COLLECTION', '100.00'], ['SALE_RETURN', '80.00']]);

    // Nothing is owed any more: the rest of the invoice is refunded in full, and the due stays at zero.
    const second = ok(await admin.post('/sales-returns', { invoiceId: invA.id, items: [{ invoiceItemId: invA.items[0].id, quantity: '5' }], reason: 'Wrong grade' }), 201).body;
    expect(second.refunds.map((r: { paymentMethod: { code: string }; amount: string }) => [r.paymentMethod.code, r.amount])).toEqual([['CASH', '400.00']]);
    expect(await dueOf(ctx, shop.employee.id)).toBe('0.00');
    expect(await row(invA.id)).toMatchObject({ status: 'RETURNED', dueOutstanding: '0.00' });
    const over = await admin.post('/sales-returns', { invoiceId: invA.id, items: [{ invoiceItemId: invA.items[0].id, quantity: '1' }] });
    expect(over.status).toBe(409);
    // What the employee paid (300 + 200 + 400) less the refunds (320 + 400) is exactly the goods kept (1 oil).
    expect((await history()).totals).toMatchObject({ dueOutstanding: '0.00', dueReversed: '260.00', dueSettled: '600.00' });
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM employee_credit_accounts WHERE current_due < 0`);
    expect(Number(n)).toBe(0);
    await assertBooksReconcile(ctx);
  });

  it('a cancelled invoice, an expense and a bank sale complete the day', async () => {
    const c = await sell(sales, [rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    ok(await admin.post(`/sales/${c.id}/cancel`, { reason: 'Rung up twice' }));
    expect(await row(c.id)).toMatchObject({ status: 'CANCELLED', dueOutstanding: '0.00' });
    const transport = (ok(await admin.get('/expense-categories')).body.data as { id: string; name: string }[]).find((x) => x.name === 'Transport')!;
    ok(await admin.post('/expenses', { branchId: shop.b1, categoryId: transport.id, amount: '150.00', paymentMethodCode: 'CASH', description: 'Van hire' }), 201);
    await sell(sales, [oil('1')], [{ paymentMethodCode: 'BANK', amount: '180.00', reference: 'TXN-9' }]);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ dashboard

  it('dashboard: gross sales, returns and net sales follow the business date; collections are not sales', async () => {
    const d = await dashboard();
    // The figures are for the business date transactions are being posted to.
    expect(d).toMatchObject({ calendarDate: today, businessDate: day1, asOf: day1 });
    expect(d.businessDays.find((x: { code: string }) => x.code === 'B01')).toMatchObject({ businessDate: day1, status: 'OPEN' });
    expect(d.today).toMatchObject({
      invoices: 5, grossSales: '1500.00', // 80 + 800 + 360 + 80 + 180
      salesReturns: '980.00', returnCount: 3, cancellations: '80.00', cancelledInvoices: 1,
      netSales: '440.00', // the goods actually kept: 1 KG rice, 1 oil, 1 oil
      paidAtCheckout: '640.00', creditSales: '860.00',
      dueCollections: '600.00', dueCollectionReceipts: 2,
      purchases: '10200.00', expenses: '150.00',
      costOfSales: '390.00', grossProfit: '50.00',
    });
    expect(d).toMatchObject({ todaySales: '440.00', todayInvoices: 5, dueCollectionToday: '600.00', employeeDue: '0.00', employeesWithDue: 0 });
    const method = (code: string) => d.paymentMethods.find((m: { code: string }) => m.code === code);
    expect(method('CASH')).toMatchObject({ sales: '460.00', refunds: '800.00', dueCollections: '200.00', net: '-140.00' });
    expect(method('BANK')).toMatchObject({ sales: '180.00', refunds: '0.00', dueCollections: '400.00', net: '580.00' });
    expect(method('EMPLOYEE_DUE')).toMatchObject({ sales: '860.00', refunds: '260.00' });
    expect(d).toMatchObject({ cashReceived: '-140.00', bankReceived: '580.00' });
    // Stock, payables, profit and cash come from their ledgers.
    expect(d).toMatchObject({ inventoryValue: '9810.00', vendorPayable: '10200.00', monthGrossProfit: '50.00', monthExpenses: '150.00', monthNetProfit: '-100.00', cashInHand: '710.00' });
    expect(d.month).toMatchObject({ grossSales: '1500.00', netSales: '440.00', invoices: 5, dueCollections: '600.00' });
    expect(d.salesTrend[d.salesTrend.length - 1]).toEqual({ date: day1, sales: '440.00' });
    expect(d.branchPerformance.find((b: { code: string }) => b.code === 'B01')).toMatchObject({ invoices: 5, grossSales: '1500.00', salesReturns: '1060.00', sales: '440.00', grossProfit: '50.00' });
    // The same day's figures agree with the reports and the general ledger.
    const daily = (await report('daily-sales', `?from=${day1}&to=${day1}`)).rows[0];
    expect(daily).toMatchObject({ sales: '1500.00', returns: '1060.00', net_sales: '440.00' });
    expect((-Number(await glBalance(ctx, 'SALES_REVENUE')) - Number(await glBalance(ctx, 'SALES_RETURNS'))).toFixed(2)).toBe('440.00');
  });

  it('dashboard: branch filters and consolidated scope use the same definitions', async () => {
    const b1 = await dashboard(admin, `?branchId=${shop.b1}`);
    expect(b1.today).toMatchObject({ grossSales: '1500.00', netSales: '440.00', dueCollections: '600.00' });
    const b2 = await dashboard(admin, `?branchId=${shop.b2}`);
    expect(b2.today).toMatchObject({ invoices: 0, grossSales: '0.00', netSales: '0.00', dueCollections: '0.00' });
    expect(b2).toMatchObject({ employeeDue: '0.00', cashInHand: '0.00', inventoryValue: '0.00' });
    // A manager of B01 sees exactly B01; another branch is refused, not silently merged.
    const mine = await dashboard(manager);
    expect(mine.today).toEqual(b1.today);
    expect(mine.businessDays.map((x: { code: string }) => x.code)).toEqual(['B01']);
    expect((await manager.get(`/dashboard?branchId=${shop.b2}`)).status).toBe(403);
  });

  // ------------------------------------------------------------------ cashbook

  it('cashbook: cash sales, cash collections, refunds and expenses are entries; bank payments are not', async () => {
    const book = await cashbook();
    expect(book.day).toMatchObject({
      businessDate: day1, status: 'OPEN', openingBalance: '1000.00', openingSource: 'INITIAL_BALANCE', carriedFrom: null,
      receipts: '660.00', payments: '950.00', closingBalance: '710.00', countedCash: null,
    });
    const source = (type: string, direction: string) => book.bySource.find((s: { sourceType: string; direction: string }) => s.sourceType === type && s.direction === direction)?.amount;
    expect(source('SALE', 'IN')).toBe('460.00'); // 80 + 300 + 80: cash kept, change excluded
    expect(source('DUE_COLLECTION', 'IN')).toBe('200.00'); // the 400 collected by bank is not cash
    expect(source('SALE_REFUND', 'OUT')).toBe('800.00');
    expect(source('EXPENSE', 'OUT')).toBe('150.00');
    expect(book.entries).toHaveLength(8);
    expect(book.entries[book.entries.length - 1].balance).toBe('710.00');
    // The running balance is opening + receipts − payments at every line.
    let running = 1000;
    for (const e of book.entries as { receipt: string | null; payment: string | null; balance: string }[]) {
      running += Number(e.receipt ?? 0) - Number(e.payment ?? 0);
      expect(e.balance).toBe(running.toFixed(2));
    }
    expect(book.reconciliation).toEqual({ cashbookBalance: '710.00', generalLedger: '710.00', reconciled: true });
    // The bank account moved by the bank sale and the bank collection only.
    const [bank]: { balance: string }[] = await ctx.ds.query(
      `SELECT SUM(l.debit - l.credit)::numeric(14,2) AS balance FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id WHERE a.code = '1020'`);
    expect(bank.balance).toBe('580.00');
  });

  it('the counted closing balance becomes the next day\'s opening balance automatically', async () => {
    const needsNote = await manager.post('/day-close/close', { branchId: shop.b1, actualCash: '700.00' });
    expect(needsNote.body.code).toBe('DIFFERENCE_NOTE_REQUIRED');
    const closed = ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: '700.00', differenceNote: 'Ten short, under review' })).body;
    expect(closed).toMatchObject({ status: 'CLOSED', expectedCash: '710.00', actualCash: '700.00', difference: '-10.00' });
    expect((await sales.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items: [rice('1')], payments: [] })).body.code).toBe('DAY_CLOSED');

    // The next calendar day.
    setClockForTests(() => new Date(Date.now() + 24 * 3600 * 1000));

    // No opening amount is typed: a different figure is refused, and none is invented.
    const tampered = await manager.post('/day-close/open', { branchId: shop.b1, businessDate: day2, openingCash: '710.00' });
    expect(tampered.status).toBe(409);
    expect(tampered.body.code).toBe('OPENING_CASH_MISMATCH');
    const opened = ok(await manager.post('/day-close/open', { branchId: shop.b1, businessDate: day2 })).body;
    expect(opened).toMatchObject({ businessDate: day2, status: 'OPEN', openingCash: '700.00' });
    expect((await manager.post('/day-close/open', { branchId: shop.b1, businessDate: day2 })).body.code).toBe('DAY_ALREADY_OPEN');

    const book = await cashbook();
    expect(book.day).toMatchObject({
      businessDate: day2, openingBalance: '700.00', openingSource: 'CARRIED_FORWARD', carriedFrom: day1, receipts: '0.00', payments: '0.00', closingBalance: '700.00',
    });
    expect(book.reconciliation).toEqual({ cashbookBalance: '700.00', generalLedger: '700.00', reconciled: true });
    // No second opening entry was posted: the ledger simply continues from the counted cash.
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM journal_entries WHERE reference_type = 'OPENING_CASH' AND branch_id = $1`, [shop.b1]);
    expect(Number(n)).toBe(1);
    // The closed day keeps its own figures and can still be read, but not posted to.
    const previous = await cashbook(manager, `&date=${day1}`);
    expect(previous.day).toMatchObject({ status: 'CLOSED', closingBalance: '710.00', countedCash: '700.00', difference: '-10.00', nextDate: day2 });
    expect(previous.reconciliation.reconciled).toBe(true);
    await expect(ctx.ds.query(
      `INSERT INTO cash_transactions (branch_id, business_date, direction, amount, source_type) VALUES ($1, $2, 'IN', 5, 'TEST')`, [shop.b1, day1])).rejects.toThrow(/closed/);
    const days = ok(await manager.get(`/cashbook/days?branchId=${shop.b1}`)).body.data as { businessDate: string; openingCash: string; actualCash: string | null }[];
    expect(days.map((d) => [d.businessDate, d.openingCash, d.actualCash])).toEqual([[day2, '700.00', null], [day1, '1000.00', '700.00']]);
    await assertBooksReconcile(ctx);
  });

  it('the next day\'s cashbook and dashboard start from the carried balance', async () => {
    await sell(sales, [rice('1')], [{ paymentMethodCode: 'CASH', amount: '80.00' }]);
    await sell(sales, [oil('2')], []); // 360 on due
    ok(await collect(sales, '100.00', 'CASH'), 201);
    await sell(sales, [oil('1')], [{ paymentMethodCode: 'BANK', amount: '180.00' }]);
    const book = await cashbook();
    expect(book.day).toMatchObject({ openingBalance: '700.00', receipts: '180.00', payments: '0.00', closingBalance: '880.00' });
    expect(book.reconciliation.reconciled).toBe(true);

    const d = await dashboard(admin, `?branchId=${shop.b1}`);
    expect(d).toMatchObject({ businessDate: day2, employeeDue: '260.00', employeesWithDue: 1, cashInHand: '880.00' });
    // Consolidated: every branch is on the new date — also B02, whose previous day nobody closed.
    const all = await dashboard();
    expect(all).toMatchObject({ calendarDate: day2, businessDate: day2, asOf: day2 });
    expect(all.businessDays.find((x: { code: string }) => x.code === 'B02')).toMatchObject({ businessDate: day2, status: 'NOT OPENED', pendingDate: day1, canPost: true });
    expect(all.today).toMatchObject({ grossSales: '620.00', netSales: '620.00' });
    expect(d.today).toMatchObject({ invoices: 3, grossSales: '620.00', salesReturns: '0.00', cancellations: '0.00', netSales: '620.00', dueCollections: '100.00', expenses: '0.00' });
    expect(d.paymentMethods.find((m: { code: string }) => m.code === 'CASH')).toMatchObject({ sales: '80.00', dueCollections: '100.00', net: '180.00' });
    // Month to date adds the two business days; yesterday's collections and returns stay where they were posted.
    if (day1.slice(0, 7) === day2.slice(0, 7)) {
      expect(d.month).toMatchObject({ invoices: 8, grossSales: '2120.00', salesReturns: '980.00', cancellations: '80.00', netSales: '1060.00', dueCollections: '700.00', expenses: '150.00', grossProfit: '120.00' });
      expect(d.monthGrossProfit).toBe('120.00');
    }
    expect(d.salesTrend.slice(-2)).toEqual([{ date: day1, sales: '440.00' }, { date: day2, sales: '620.00' }]);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ concurrency

  it('collections racing a return on the same invoice leave consistent invoice and employee balances', async () => {
    const open = (await history('&outstanding=true')).data[0];
    const detail = ok(await sales.get(`/sales/${open.id}`)).body;
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => collect(sales, '40.00', 'CASH')),
      admin.post('/sales-returns', { invoiceId: open.id, items: [{ invoiceItemId: detail.items[0].id, quantity: '1' }], reason: 'Dented' }),
    ]);
    for (const r of results) {
      expect([201, 409], JSON.stringify(r.body)).toContain(r.status);
      if (r.status === 409) expect(r.body.code).toBe('DUE_OVERPAYMENT');
    }
    const due = await dueOf(ctx, shop.employee.id);
    expect(Number(due)).toBeGreaterThanOrEqual(0);
    const [state]: { open: string; negative: string; mismatched: string }[] = await ctx.ds.query(
      `SELECT (SELECT COALESCE(SUM(due_amount - due_reversed - due_settled), 0) FROM sales_invoices WHERE employee_id = $1)::numeric(14,2) AS open,
              (SELECT COUNT(*) FROM sales_invoices WHERE due_amount - due_reversed - due_settled < 0) AS negative,
              (SELECT COUNT(*) FROM sales_invoices i WHERE i.due_settled <> COALESCE((SELECT SUM(amount) FROM invoice_due_settlements s WHERE s.invoice_id = i.id), 0)) AS mismatched`,
      [shop.employee.id]);
    expect(state).toEqual({ open: due, negative: '0', mismatched: '0' });
    expect((await history()).totals.dueOutstanding).toBe(due);
    expect((await cashbook()).reconciliation.reconciled).toBe(true);
    await assertBooksReconcile(ctx);
  });

  it('the database refuses an invoice settlement that has no ledger entry behind it', async () => {
    const [inv]: { id: string }[] = await ctx.ds.query(`SELECT id FROM sales_invoices WHERE due_settled > 0 LIMIT 1`);
    await expect(ctx.ds.query(`UPDATE sales_invoices SET due_settled = due_settled - 1 WHERE id = $1`, [inv.id])).rejects.toThrow(/does not match its settlement entries/);
    await expect(ctx.ds.query(`UPDATE sales_invoices SET due_settled = due_amount + 1 WHERE id = $1`, [inv.id])).rejects.toThrow();
    await expect(ctx.ds.query(`UPDATE invoice_due_settlements SET amount = amount + 1`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`DELETE FROM invoice_due_settlements`)).rejects.toThrow(/immutable/);
  });

  // ------------------------------------------------------------------ cashbook access

  it('salesmen cannot reach the cashbook, balances, cash reports or reconciliation — by API or by direct request', async () => {
    const me = ok(await sales.get('/auth/me')).body;
    expect(me.permissions.filter((p: string) => p.startsWith('cash.') || p.startsWith('day_close.'))).toEqual([]);
    const gets = [`/cashbook?branchId=${shop.b1}`, `/cashbook?branchId=${shop.b1}&date=${day1}`, `/cashbook/days?branchId=${shop.b1}`, '/cash-sessions',
      `/cash-sessions/current?branchId=${shop.b1}`, '/cash-movements', '/day-close', `/day-close/current?branchId=${shop.b1}`, `/day-close/${day1Id}`,
      '/reports/cash-summary', '/reports/cashbook-daily', '/reports/daily-summary', '/reports/cash-flow', '/reports/cash-summary/export?format=csv', '/dashboard'];
    for (const url of gets) {
      const res = await sales.get(url);
      expect(res.status, url).toBe(403);
      expect(JSON.stringify(res.body), url).not.toMatch(/openingCash|openingBalance|closingBalance|expectedCash/);
    }
    const posts: [string, unknown][] = [['/cash-sessions/open', { branchId: shop.b1, openingCash: '0' }], ['/cash-movements', {}], ['/day-close/open', { branchId: shop.b1 }],
      ['/day-close/close', { branchId: shop.b1, actualCash: '0' }], [`/day-close/${day1Id}/reopen`, { reason: 'let me in' }]];
    for (const [url, body] of posts) expect((await sales.post(url, body)).status, url).toBe(403);
    // What a salesman may see carries no cash position.
    expect(Object.keys(ok(await sales.get(`/business-day?branchId=${shop.b1}`)).body).sort()).toEqual(['backdated', 'branchId', 'businessDate', 'message', 'open', 'pendingDate', 'state', 'today']);
    expect((ok(await sales.get('/reports')).body as { key: string }[]).map((r) => r.key)).not.toEqual(expect.arrayContaining(['cash-summary']));
  });

  it('the Salesman restriction cannot be undone through the permission matrix or the database', async () => {
    const roles = ok(await admin.get('/roles')).body as { id: string; code: string; permissionCodes: string[]; deniedCodes: string[] }[];
    const salesman = roles.find((r) => r.code === 'SALESMAN')!;
    expect(salesman.deniedCodes).toEqual(expect.arrayContaining(['cash.view', 'cash.session', 'cash.movement', 'day_close.view', 'day_close.open', 'day_close.close', 'day_close.reopen']));
    expect(roles.find((r) => r.code === 'MANAGER')!.deniedCodes).toEqual([]);
    const grant = await admin.put(`/roles/${salesman.id}/permissions`, { permissionCodes: [...salesman.permissionCodes, 'cash.view'] });
    expect(grant.status).toBe(409);
    expect(grant.body.code).toBe('PERMISSION_NOT_ALLOWED');
    // Even a grant written straight into the database is ignored.
    await ctx.ds.query(
      `INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE code IN ('cash.view', 'day_close.view', 'day_close.close')`, [salesman.id]);
    expect((await sales.get(`/cashbook?branchId=${shop.b1}`)).status).toBe(403);
    expect((await sales.get('/day-close')).status).toBe(403);
    expect(ok(await sales.get('/auth/me')).body.permissions).not.toEqual(expect.arrayContaining(['cash.view']));
    // Other permissions stay configurable: report groups can be granted, cash reports still cannot.
    ok(await admin.put(`/roles/${salesman.id}/permissions`, { permissionCodes: [...salesman.permissionCodes, 'reports.financial', 'reports.management', 'dashboard.view'] }));
    expect((await sales.get('/reports/profit-loss')).status).toBe(200);
    for (const key of ['cash-summary', 'cashbook-daily', 'daily-summary', 'cash-flow']) expect((await sales.get(`/reports/${key}`)).status, key).toBe(403);
    const dash = ok(await sales.get('/dashboard')).body;
    expect(dash.cashInHand).toBeNull(); // the sales figures, without the cash position
    expect(dash.today.grossSales).toBe('620.00');
    ok(await admin.put(`/roles/${salesman.id}/permissions`, { permissionCodes: salesman.permissionCodes }));
  });

  it('Manager and Super Admin access to the cashbook follows the permission matrix and branch grants', async () => {
    expect((await manager.get(`/cashbook?branchId=${shop.b1}`)).status).toBe(200);
    expect((await manager.get('/reports/cashbook-daily')).status).toBe(200);
    // Branch isolation is unchanged.
    const other = await manager.get(`/cashbook?branchId=${shop.b2}`);
    expect(other.status).toBe(403);
    expect(other.body.code).toBe('BRANCH_ACCESS_DENIED');
    const roles = ok(await admin.get('/roles')).body as { id: string; code: string; permissionCodes: string[] }[];
    const role = roles.find((r) => r.code === 'MANAGER')!;
    ok(await admin.put(`/roles/${role.id}/permissions`, { permissionCodes: role.permissionCodes.filter((c) => !c.startsWith('cash.')) }));
    expect((await manager.get(`/cashbook?branchId=${shop.b1}`)).status).toBe(403);
    expect((await manager.get('/reports/cashbook-daily')).status).toBe(403);
    expect(ok(await manager.get('/dashboard')).body.cashInHand).toBeNull();
    expect((await manager.get('/day-close')).status).toBe(200); // a separate permission, still granted
    ok(await admin.put(`/roles/${role.id}/permissions`, { permissionCodes: role.permissionCodes }));
    expect((await manager.get(`/cashbook?branchId=${shop.b1}`)).status).toBe(200);
    expect((await admin.get(`/cashbook?branchId=${shop.b2}`)).status).toBe(200);
  });

  // ------------------------------------------------------------------ closing

  it('after the day is closed the dashboard keeps showing that business day, and every ledger reconciles', async () => {
    // An optional manager till does not change the cashbook; it only has to be counted before closing.
    const till = await openSession(ctx, shop.admin, shop.b1);
    ok(await admin.post(`/cash-sessions/${till.id}/close`, { actualCash: '0.00' }));
    const expected = (await cashbook()).day.closingBalance;
    ok(await manager.post('/day-close/close', { branchId: shop.b1, actualCash: expected }));
    const d = await dashboard(admin, `?branchId=${shop.b1}`);
    expect(d).toMatchObject({ businessDate: day2, cashInHand: expected });
    expect(d.businessDays.find((x: { code: string }) => x.code === 'B01')).toMatchObject({ businessDate: day2, status: 'CLOSED' });
    expect(d.today.grossSales).toBe('620.00');
    const tb = await report('trial-balance');
    expect(tb.totals!.debit).toBe(tb.totals!.credit);
    expect(tb.rows.find((r) => r.code === '1010')!.debit).toBe(expected);
    expect(tb.rows.find((r) => r.code === '1100')?.debit ?? '0.00').toBe(await dueOf(ctx, shop.employee.id));
    expect((await cashbook()).reconciliation).toMatchObject({ cashbookBalance: expected, generalLedger: expected, reconciled: true });
    const daily = await report("cashbook-daily", `?branchId=${shop.b1}&from=${day1}&to=${day2}`);
    expect(daily.rows.map((r) => [r.business_date, r.opening_cash, r.actual_cash])).toEqual([[day2, "700.00", expected], [day1, "1000.00", "700.00"]]);
    const unbalanced: unknown[] = await ctx.ds.query('SELECT journal_entry_id FROM journal_entry_lines GROUP BY journal_entry_id HAVING SUM(debit) <> SUM(credit)');
    expect(unbalanced).toHaveLength(0);
    await assertBooksReconcile(ctx);
  });
});
