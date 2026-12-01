import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openDay, openSession, purchase, setupShop, Shop, stockOf } from './scenario.js';

/**
 * End-to-end POS workflow against a real PostgreSQL database, following the critical
 * acceptance scenarios in TDS §16.1 and the acceptance criteria in SRS §56.
 */
describe('POS, employee credit, returns and day close', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let salesman: string;
  let api: ReturnType<TestCtx['api']>;
  let pos: ReturnType<TestCtx['api']>;
  let dayId: string;

  const sale = (body: Record<string, unknown>) => pos.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, ...body });

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    salesman = await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] });
    pos = ctx.api(salesman);
  });
  afterAll(() => ctx.close());

  it('before anything is posted the branch has no business day: the first transaction of the date would open it', async () => {
    const status = ok(await pos.get(`/business-day?branchId=${shop.b1}`)).body;
    expect(status).toMatchObject({ state: 'WILL_OPEN', open: true, businessDate: status.today, backdated: false, pendingDate: null });
    const [{ n }]: { n: string }[] = await ctx.ds.query('SELECT COUNT(*) AS n FROM daily_closings');
    expect(Number(n)).toBe(0); // asking does not open anything
  });

  it('opens the day with opening cash posted as an opening balance', async () => {
    const day = await openDay(ctx, shop.admin, shop.b1, '1000.00');
    dayId = day.id;
    expect(day.status).toBe('OPEN');
    expect(await glBalance(ctx, 'CASH_IN_HAND')).toBe('1000.00');
    const dup = await api.post('/day-close/open', { branchId: shop.b1 });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DAY_ALREADY_OPEN');
  });

  it('receives a purchase: stock up, weighted-average cost, vendor payable, balanced journal', async () => {
    const p = await purchase(ctx, shop.admin, shop, shop.b1, [
      { productId: shop.rice.id, quantity: '100', unitCost: '70.00' },
      { productId: shop.oil.id, quantity: '20', unitCost: '160.00' },
    ]);
    expect(p.purchaseNo).toMatch(/^PI-B01-\d{4}-000001$/);
    expect(p.total).toBe('10200.00');
    expect(await stockOf(ctx, shop.b1, shop.rice.id)).toMatchObject({ quantity: '100.000', average_cost: '70.000000', total_cost: '7000.00' });
    const vendor = ok(await api.get(`/vendors/${shop.vendor.id}`)).body;
    expect(vendor.payableBalance).toBe('10200.00');
    await assertBooksReconcile(ctx);
  });

  it('a salesman has no cash session and cannot open one — and does not need one to sell for cash', async () => {
    const open = await pos.post('/cash-sessions/open', { branchId: shop.b1, openingCash: '200.00' });
    expect(open.status).toBe(403);
    expect((await pos.get(`/cash-sessions/current?branchId=${shop.b1}`)).status).toBe(403);
    const [{ n }]: { n: string }[] = await ctx.ds.query('SELECT COUNT(*) AS n FROM cash_sessions');
    expect(Number(n)).toBe(0); // the cash sales below are made without any session
  });

  let invoiceId: string;
  it('posts a cash + employee-due sale atomically (stock, payments, due, journals)', async () => {
    const res = ok(await sale({
      items: [{ productId: shop.rice.id, quantity: '10', unitPrice: '80.00' }, { productId: shop.oil.id, quantity: '2' }],
      payments: [{ paymentMethodCode: 'CASH', amount: '160.00' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '1000.00' }],
      idempotencyKey: 'sale-key-0001',
    }), 201);
    const inv = res.body;
    invoiceId = inv.id;
    expect(inv.invoiceNo).toMatch(/^SI-B01-\d{4}-000001$/);
    expect(inv).toMatchObject({ total: '1160.00', paidAmount: '160.00', dueAmount: '1000.00', status: 'COMPLETED' });
    expect(inv.items).toHaveLength(2);
    expect(inv.payments.map((p: { paymentMethodCode: string }) => p.paymentMethodCode).sort()).toEqual(['CASH', 'EMPLOYEE_DUE']);
    expect(inv.salesman.name).toBe('sam');

    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('90.000');
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe('18.000');
    expect(await dueOf(ctx, shop.employee.id)).toBe('1000.00');

    // COGS uses the sale-time weighted-average cost snapshot: 10×70 + 2×160 = 1020.
    const [cogs]: { cogs_total: string }[] = await ctx.ds.query('SELECT cogs_total FROM sales_invoices WHERE id = $1', [inv.id]);
    expect(cogs.cogs_total).toBe('1020.00');
    expect(await glBalance(ctx, 'COGS')).toBe('1020.00');
    expect(await glBalance(ctx, 'SALES_REVENUE')).toBe('-1160.00');
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE')).toBe('1000.00');
    await assertBooksReconcile(ctx);
  });

  it('returns the original invoice for a retried request instead of selling twice', async () => {
    const retry = ok(await sale({
      items: [{ productId: shop.rice.id, quantity: '10' }, { productId: shop.oil.id, quantity: '2' }],
      payments: [{ paymentMethodCode: 'CASH', amount: '160.00' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '1000.00' }],
      idempotencyKey: 'sale-key-0001',
    }), 201);
    expect(retry.body.id).toBe(invoiceId);
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('90.000');
    expect(await dueOf(ctx, shop.employee.id)).toBe('1000.00');
  });

  it('blocks a due sale that would exceed the credit limit without any partial effect', async () => {
    const before = await ctx.ds.query('SELECT (SELECT COUNT(*) FROM sales_invoices) AS inv, (SELECT COUNT(*) FROM journal_entries) AS je, (SELECT COUNT(*) FROM stock_movements) AS sm');
    // Limit 9,000, due 1,000 → available 8,000. 50 × 180 = 9,000 on due would make 10,000.
    const pre = await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.oil.id, quantity: '60', unitCost: '160.00' }]);
    expect(pre.id).toBeTruthy();
    const stockBefore = (await stockOf(ctx, shop.b1, shop.oil.id)).quantity;
    const res = await sale({ items: [{ productId: shop.oil.id, quantity: '50' }], payments: [{ paymentMethodCode: 'EMPLOYEE_DUE', amount: '9000.00' }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(res.body.details).toMatchObject({ creditLimit: '9000.00', currentDue: '1000.00', availableCredit: '8000.00', requestedDue: '9000.00' });
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe(stockBefore);
    expect(await dueOf(ctx, shop.employee.id)).toBe('1000.00');
    const after = await ctx.ds.query('SELECT (SELECT COUNT(*) FROM sales_invoices) AS inv');
    expect(after[0].inv).toBe(before[0].inv);
    // Exactly at the limit is allowed (New Outstanding Due <= Credit Limit): 44×180 + 1×80 = 8,000.
    ok(await sale({
      items: [{ productId: shop.oil.id, quantity: '44' }, { productId: shop.rice.id, quantity: '1' }],
      payments: [{ paymentMethodCode: 'EMPLOYEE_DUE', amount: '8000.00' }],
    }), 201);
    expect(await dueOf(ctx, shop.employee.id)).toBe('9000.00');
    const onePaisaMore = await sale({ items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'CASH', amount: '79.99' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '0.01' }] });
    expect(onePaisaMore.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
  });

  it('a cash purchase does not consume employee credit (BR-004)', async () => {
    const due = await dueOf(ctx, shop.employee.id);
    ok(await sale({ items: [{ productId: shop.rice.id, quantity: '1.5' }], payments: [{ paymentMethodCode: 'CASH', amount: '120.00' }] }), 201);
    expect(await dueOf(ctx, shop.employee.id)).toBe(due);
  });

  it('collects employee due at employee level, reducing due and increasing available credit', async () => {
    const before = ok(await pos.get(`/employees/${shop.employee.id}/credit`)).body;
    expect(before).toMatchObject({ creditLimit: '9000.00', currentDue: '9000.00', availableCredit: '0.00' });
    const receipt = ok(await pos.post(`/employees/${shop.employee.id}/due-payments`, {
      branchId: shop.b1, amount: '2000.00', paymentMethodCode: 'CASH', idempotencyKey: 'collect-key-01',
    }), 201).body;
    expect(receipt.receiptNo).toMatch(/^DC-B01-/);
    const after = ok(await pos.get(`/employees/${shop.employee.id}/credit`)).body;
    expect(after).toMatchObject({ currentDue: '7000.00', availableCredit: '2000.00' });
    const replay = ok(await pos.post(`/employees/${shop.employee.id}/due-payments`, {
      branchId: shop.b1, amount: '2000.00', paymentMethodCode: 'CASH', idempotencyKey: 'collect-key-01',
    }), 201).body;
    expect(replay.id).toBe(receipt.id);
    expect(await dueOf(ctx, shop.employee.id)).toBe('7000.00');
    const over = await pos.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '999999.00', paymentMethodCode: 'CASH' });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('DUE_OVERPAYMENT');
    const ledger = ok(await api.get(`/employees/${shop.employee.id}/due-ledger`)).body;
    expect(ledger.data[0]).toMatchObject({ type: 'COLLECTION', amount: '-2000.00', balanceAfter: '7000.00' });
    await assertBooksReconcile(ctx);
  });

  it('rejects a sale exceeding branch stock even though another branch has stock', async () => {
    await openDay(ctx, shop.admin, shop.b2);
    await purchase(ctx, shop.admin, shop, shop.b2, [{ productId: shop.rice.id, quantity: '500', unitCost: '70.00' }]);
    const available = (await stockOf(ctx, shop.b1, shop.rice.id)).quantity;
    const res = await sale({ items: [{ productId: shop.rice.id, quantity: '200' }], payments: [{ paymentMethodCode: 'CASH', amount: '16000.00' }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect(res.body.details).toMatchObject({ available, requested: '200.000' });
    expect((await stockOf(ctx, shop.b2, shop.rice.id)).quantity).toBe('500.000');
  });

  it('validates that mixed payments reconcile to the invoice total', async () => {
    // A stated due that disagrees with the unpaid balance (160 − 150 = 10) is refused.
    const res = await sale({
      items: [{ productId: shop.rice.id, quantity: '2' }],
      payments: [{ paymentMethodCode: 'CASH', amount: '100.00' }, { paymentMethodCode: 'BANK', amount: '50.00' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '5.00' }],
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PAYMENT_MISMATCH');
    expect(res.body.details).toEqual({ invoiceTotal: '160.00', paidAmount: '150.00', dueAmount: '10.00', declaredDue: '5.00' });
    const mixed = ok(await sale({
      items: [{ productId: shop.rice.id, quantity: '2' }],
      payments: [{ paymentMethodCode: 'CASH', amount: '100.00' }, { paymentMethodCode: 'BANK', amount: '50.00', reference: 'TXN-1' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '10.00' }],
    }), 201);
    expect(mixed.body.payments).toHaveLength(3);
  });

  it('never trusts client prices, and enforces discount permission and whole-unit quantities', async () => {
    const stale = await sale({ items: [{ productId: shop.rice.id, quantity: '1', unitPrice: '1.00' }], payments: [{ paymentMethodCode: 'CASH', amount: '1.00' }] });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('PRICE_CHANGED');
    const discount = await sale({ items: [{ productId: shop.rice.id, quantity: '1', discount: '10' }], payments: [{ paymentMethodCode: 'CASH', amount: '70.00' }] });
    expect(discount.status).toBe(403);
    const fractional = await sale({ items: [{ productId: shop.oil.id, quantity: '1.5' }], payments: [{ paymentMethodCode: 'CASH', amount: '270.00' }] });
    expect(fractional.status).toBe(400);
    const totals = await sale({ items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'CASH', amount: '80.00' }], total: '1.00' });
    expect(totals.status).toBe(400); // unknown property rejected by the whitelist
  });

  it('returns goods: stock back at original cost, due reversed first, journals reversed', async () => {
    const inv = ok(await api.get(`/sales/${invoiceId}`)).body;
    const riceLine = inv.items.find((i: { sku: string }) => i.sku === 'RICE-KG');
    const dueBefore = await dueOf(ctx, shop.employee.id);
    const stockBefore = (await stockOf(ctx, shop.b1, shop.rice.id)).quantity;
    const ret = ok(await api.post('/sales-returns', { invoiceId, items: [{ invoiceItemId: riceLine.id, quantity: '4' }], reason: 'Damaged bag' }), 201).body;
    expect(ret.total).toBe('320.00');
    expect(ret.costTotal).toBe('280.00');
    expect(ret.refunds).toHaveLength(1);
    expect(ret.refunds[0].paymentMethod.code).toBe('EMPLOYEE_DUE');
    expect(Number(await dueOf(ctx, shop.employee.id))).toBe(Number(dueBefore) - 320);
    expect(Number((await stockOf(ctx, shop.b1, shop.rice.id)).quantity)).toBe(Number(stockBefore) + 4);
    const after = ok(await api.get(`/sales/${invoiceId}`)).body;
    expect(after.status).toBe('PARTIALLY_RETURNED');
    expect(after.returns[0].returnNo).toBe(ret.returnNo);
    const tooMany = await api.post('/sales-returns', { invoiceId, items: [{ invoiceItemId: riceLine.id, quantity: '7' }] });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.code).toBe('RETURN_EXCEEDS_SOLD');
    await assertBooksReconcile(ctx);
  });

  it('cancels a same-day invoice with a full reversal and refunds the cash portion', async () => {
    const res = ok(await sale({ items: [{ productId: shop.oil.id, quantity: '1' }], payments: [{ paymentMethodCode: 'CASH', amount: '180.00' }] }), 201).body;
    const stock = (await stockOf(ctx, shop.b1, shop.oil.id)).quantity;
    const denied = await pos.post(`/sales/${res.id}/cancel`, { reason: 'Customer changed mind' });
    expect(denied.status).toBe(403); // salesman has no sales.cancel permission by default
    const cancelled = ok(await api.post(`/sales/${res.id}/cancel`, { reason: 'Customer changed mind' })).body;
    expect(cancelled.kind).toBe('CANCELLATION');
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe((Number(stock) + 1).toFixed(3));
    expect(ok(await api.get(`/sales/${res.id}`)).body.status).toBe('CANCELLED');
    const again = await api.post(`/sales/${res.id}/cancel`, { reason: 'Second attempt' });
    expect(again.status).toBe(409);
    await assertBooksReconcile(ctx);
  });

  it('HR export proposes deductions but does not settle the balance; confirmation does', async () => {
    const dueBefore = await dueOf(ctx, shop.employee.id);
    const file = await api.post('/exports/hr-due', { periodStart: '2026-10-01', periodEnd: '2026-10-31', format: 'csv' });
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('text/csv');
    expect(file.text).toContain('Employee ID');
    expect(file.text).toContain('E100');
    expect(file.text).toContain('Proposed Deduction');
    expect(await dueOf(ctx, shop.employee.id)).toBe(dueBefore); // exporting changes nothing

    const batchId = file.headers['x-batch-id'] as string;
    const batch = ok(await api.get(`/salary-deductions/${batchId}`)).body;
    expect(batch.status).toBe('EXPORTED');
    expect(batch.items[0].proposedDeduction).toBe(dueBefore);

    const tooMuch = await api.post(`/salary-deductions/${batchId}/confirm`, { items: [{ employeeId: shop.employee.id, confirmedAmount: '99999.00' }] });
    expect(tooMuch.status).toBe(409);
    expect(await dueOf(ctx, shop.employee.id)).toBe(dueBefore);

    // HR actually deducted 1,500 of the proposed amount.
    const confirmed = ok(await api.post(`/salary-deductions/${batchId}/confirm`, { items: [{ employeeId: shop.employee.id, confirmedAmount: '1500.00' }] })).body;
    expect(confirmed).toMatchObject({ status: 'CONFIRMED', totalConfirmed: '1500.00' });
    expect(Number(await dueOf(ctx, shop.employee.id))).toBe(Number(dueBefore) - 1500);
    expect(await glBalance(ctx, 'SALARY_DEDUCTION_CLEARING')).toBe('1500.00');
    expect((await api.post(`/salary-deductions/${batchId}/confirm`, {})).status).toBe(409);
    await assertBooksReconcile(ctx);
  });

  it('records an expense and a partial vendor payment', async () => {
    const categories = ok(await api.get('/expense-categories')).body.data as { id: string; name: string }[];
    const expense = ok(await api.post('/expenses', {
      branchId: shop.b1, categoryId: categories.find((c) => c.name === 'Transport')!.id, amount: '250.00', paymentMethodCode: 'CASH', description: 'Van hire',
    }), 201).body;
    expect(expense.status).toBe('APPROVED');
    const payment = ok(await api.post(`/vendors/${shop.vendor.id}/payments`, { branchId: shop.b1, amount: '4000.00', paymentMethodCode: 'BANK', reference: 'CHQ-1' }), 201).body;
    expect(payment.paymentNo).toMatch(/^VP-B01-/);
    const vendor = ok(await api.get(`/vendors/${shop.vendor.id}`)).body;
    expect(Number(vendor.payableBalance)).toBe(10200 + 9600 + 35000 - 4000);
    const over = await api.post(`/vendors/${shop.vendor.id}/payments`, { branchId: shop.b1, amount: '9999999.00', paymentMethodCode: 'BANK' });
    expect(over.body.code).toBe('PAYMENT_EXCEEDS_PAYABLE');
    await assertBooksReconcile(ctx);
  });

  it('closes the day only after cashier sessions are reconciled, and posts the cash variance', async () => {
    // A manager may run an optional till; if one is open it must be counted before the day closes.
    await openSession(ctx, shop.admin, shop.b1);
    const blocked = await api.post('/day-close/close', { branchId: shop.b1, actualCash: '0' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('OPEN_CASH_SESSIONS');

    const session = ok(await api.get(`/cash-sessions/current?branchId=${shop.b1}`)).body.session;
    const needNote = await api.post(`/cash-sessions/${session.id}/close`, { actualCash: '1.00' });
    expect(needNote.status).toBe(400);
    ok(await api.post(`/cash-sessions/${session.id}/close`, { actualCash: session.expectedCash }));

    const current = ok(await api.get(`/day-close/current?branchId=${shop.b1}`)).body;
    const expected = current.openDay.summary.cash.expectedClosingCash;
    // Cash ledger: opening 1000 + sales/collections − refunds − expense.
    const [cashLedger]: { net: string }[] = await ctx.ds.query(
      `SELECT (1000 + COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0))::numeric(14,2) AS net FROM cash_transactions WHERE branch_id = $1`, [shop.b1]);
    expect(expected).toBe(cashLedger.net);
    expect(await glBalance(ctx, 'CASH_IN_HAND', shop.b1)).toBe(expected);

    const short = (Number(expected) - 20).toFixed(2);
    const noNote = await api.post('/day-close/close', { branchId: shop.b1, actualCash: short });
    expect(noNote.status).toBe(400);
    expect(noNote.body.code).toBe('DIFFERENCE_NOTE_REQUIRED');
    const closed = ok(await api.post('/day-close/close', { branchId: shop.b1, actualCash: short, differenceNote: 'Short by 20 — under review' })).body;
    expect(closed).toMatchObject({ status: 'CLOSED', expectedCash: expected, actualCash: short, difference: '-20.00' });
    expect(closed.summary.sales.invoices).toBeGreaterThan(3);
    // After the variance journal the GL cash equals the counted cash.
    expect(await glBalance(ctx, 'CASH_IN_HAND', shop.b1)).toBe(short);
    expect(await glBalance(ctx, 'CASH_OVER_SHORT')).toBe('20.00');
    await assertBooksReconcile(ctx);
  });

  it('a closed business date rejects normal transactions', async () => {
    const res = await sale({ items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'BANK', amount: '80.00' }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DAY_CLOSED');
    const expense = await api.post(`/vendors/${shop.vendor.id}/payments`, { branchId: shop.b1, amount: '10.00', paymentMethodCode: 'BANK' });
    expect(expense.body.code).toBe('DAY_CLOSED');
    expect(ok(await pos.get(`/business-day?branchId=${shop.b1}`)).body).toMatchObject({ state: 'CLOSED', open: false, businessDate: null });
    // The same calendar date cannot simply be opened again.
    const reopenByOpen = await api.post('/day-close/open', { branchId: shop.b1 });
    expect(reopenByOpen.status).toBe(409);
    expect(reopenByOpen.body.code).toBe('DATE_NOT_AFTER_LAST_CLOSE');
  });

  it('the database itself refuses postings into a closed date and edits to posted records', async () => {
    const [day]: { business_date: string }[] = await ctx.ds.query('SELECT business_date::text FROM daily_closings WHERE id = $1', [dayId]);
    await expect(ctx.ds.query(
      `INSERT INTO cash_transactions (branch_id, business_date, direction, amount, source_type) VALUES ($1, $2, 'IN', 5, 'TEST')`, [shop.b1, day.business_date],
    )).rejects.toThrow(/closed/);
    await expect(ctx.ds.query(`UPDATE journal_entry_lines SET debit = debit + 1 WHERE debit > 0`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`DELETE FROM stock_movements`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`UPDATE sales_invoices SET total = 1, paid_amount = 1, due_amount = 0`)).rejects.toThrow(/cannot be edited/);
    await expect(ctx.ds.query(`DELETE FROM sales_invoices`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`UPDATE employee_due_transactions SET amount = 1`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`DELETE FROM audit_logs`)).rejects.toThrow(/immutable/);
  });

  it('rejects an unbalanced journal at the database level', async () => {
    const [acc]: { id: string }[] = await ctx.ds.query(`SELECT id FROM chart_of_accounts WHERE code = '1010'`);
    await expect(ctx.ds.transaction(async (m) => {
      const [je]: { id: string }[] = await m.query(
        `INSERT INTO journal_entries (entry_no, branch_id, business_date, reference_type) VALUES ('JE-TEST-1', $1, '2020-01-01', 'TEST') RETURNING id`, [shop.b2]);
      await m.query(`INSERT INTO journal_entry_lines (journal_entry_id, line_no, account_id, debit, credit) VALUES ($1, 1, $2, 100, 0)`, [je.id, acc.id]);
    })).rejects.toThrow(/not balanced/);
  });

  it('reopening needs the dedicated permission and a reason, is audited, and reverses the variance', async () => {
    const manager = await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] });
    const denied = await ctx.api(manager).post(`/day-close/${dayId}/reopen`, { reason: 'Need to fix a sale' });
    expect(denied.status).toBe(403);
    expect((await api.post(`/day-close/${dayId}/reopen`, { reason: 'x' })).status).toBe(400);
    const reopened = ok(await api.post(`/day-close/${dayId}/reopen`, { reason: 'Recount after till error' })).body;
    expect(reopened).toMatchObject({ status: 'OPEN', reopenCount: 1 });
    expect(await glBalance(ctx, 'CASH_OVER_SHORT')).toBe('0.00');
    const audit = ok(await api.get('/audit-logs?action=DAY_REOPENED')).body;
    expect(audit.data[0]).toMatchObject({ action: 'DAY_REOPENED', username: 'root', remarks: 'Recount after till error' });
    // Transactions are accepted again, then the day is re-closed with the correct count.
    ok(await sale({ items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'BANK', amount: '80.00' }] }), 201);
    const expected = ok(await api.get(`/day-close/current?branchId=${shop.b1}`)).body.openDay.summary.cash.expectedClosingCash;
    ok(await api.post('/day-close/close', { branchId: shop.b1, actualCash: expected }));
    await assertBooksReconcile(ctx);
  });

  it('critical actions are present in the audit trail with user, role and branch', async () => {
    const rows: { action: string }[] = await ctx.ds.query('SELECT DISTINCT action FROM audit_logs');
    const actions = rows.map((r) => r.action);
    for (const a of ['SALE_CREATED', 'SALE_RETURNED', 'SALE_CANCELLED', 'PURCHASE_CREATED', 'DUE_COLLECTED', 'HR_DUE_EXPORTED',
      'SALARY_DEDUCTION_CONFIRMED', 'EXPENSE_POSTED', 'VENDOR_PAID', 'DAY_OPENED', 'DAY_CLOSED', 'DAY_REOPENED', 'LOGIN']) {
      expect(actions, `audit action ${a}`).toContain(a);
    }
    const [row]: { username: string; role: string; branch_id: string }[] = await ctx.ds.query(`SELECT username, role, branch_id FROM audit_logs WHERE action = 'SALE_CREATED' LIMIT 1`);
    expect(row).toMatchObject({ username: 'sam', role: 'SALESMAN', branch_id: shop.b1 });
  });
});
