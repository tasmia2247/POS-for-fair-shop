import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openDay, openSession, purchase, setupShop, Shop, stockOf } from './scenario.js';

interface InvoiceBody {
  id: string; invoiceNo: string; subtotal: string; discountTotal: string; total: string; paidAmount: string; dueAmount: string;
  changeAmount: string; cashReceived: string;
  items: { id: string; sku: string }[];
  payments: { paymentMethodCode: string; type: string; amount: string; tendered: string | null; reference: string | null }[];
}

/**
 * Invoice payment settlement, the employee-wise due ledger and their accounting postings.
 * The cashier sends what the customer actually paid; the server derives the payable
 * amount, the change and the outstanding due, and every screen reads one balance.
 */
describe('Invoice payments, employee due and accounting synchronisation', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  let today: string;

  const sale = (body: Record<string, unknown>, employeeId = shop.employee.id) =>
    api.post('/sales', { branchId: shop.b1, employeeId, ...body });
  const invoice = async (body: Record<string, unknown>, employeeId?: string) => ok(await sale(body, employeeId), 201).body as InvoiceBody;
  const rice = (quantity: string, extra: Record<string, unknown> = {}) => ({ productId: shop.rice.id, quantity, ...extra }); // 80.00 / KG
  const oil = (quantity: string) => ({ productId: shop.oil.id, quantity }); // 180.00 each
  const cash = (amount: string) => ({ paymentMethodCode: 'CASH', amount });
  const bank = (amount: string, reference?: string) => ({ paymentMethodCode: 'BANK', amount, reference });
  const count = async (table: string) => Number((await ctx.ds.query(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
  const journalOf = (referenceType: string, referenceId: string) => ctx.ds.query(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id WHERE j.reference_type = $1 AND j.reference_id = $2 ORDER BY l.line_no`,
    [referenceType, referenceId]) as Promise<{ code: string; debit: string; credit: string }[]>;
  const report = async (key: string, query = '') => ok(await api.get(`/reports/${key}${query}`)).body as {
    rows: Record<string, string>[]; totals?: Record<string, string>; subtitle: string;
  };

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    today = (await openDay(ctx, shop.admin, shop.b1, '500.00')).businessDate;
    await openSession(ctx, shop.admin, shop.b1);
    await purchase(ctx, shop.admin, shop, shop.b1, [
      { productId: shop.rice.id, quantity: '5000', unitCost: '70' }, { productId: shop.oil.id, quantity: '500', unitCost: '160' },
    ]);
  });
  afterAll(() => ctx.close());

  // ------------------------------------------------------------------ payment calculation

  it('full payment: payable is settled, due is zero and there is no change', async () => {
    const inv = await invoice({ items: [rice('5')], payments: [cash('400.00')] });
    expect(inv).toMatchObject({ total: '400.00', paidAmount: '400.00', dueAmount: '0.00', changeAmount: '0.00', cashReceived: '400.00' });
    expect(inv.payments).toHaveLength(1);
    expect(await dueOf(ctx, shop.employee.id)).toBe('0.00');
  });

  it('cash above the payable amount is returned as change and never counted as a payment', async () => {
    const cashBefore = await glBalance(ctx, 'CASH_IN_HAND');
    const inv = await invoice({ items: [rice('5')], payments: [cash('500.00')] });
    expect(inv).toMatchObject({ total: '400.00', paidAmount: '400.00', dueAmount: '0.00', changeAmount: '100.00', cashReceived: '500.00' });
    expect(inv.payments).toEqual([expect.objectContaining({ paymentMethodCode: 'CASH', amount: '400.00', tendered: '500.00' })]);
    // Only the amount kept reaches the till and the cash account.
    const [till]: { amount: string }[] = await ctx.ds.query(`SELECT amount FROM cash_transactions WHERE source_type = 'SALE' AND source_id = $1`, [inv.id]);
    expect(till.amount).toBe('400.00');
    expect((Number(await glBalance(ctx, 'CASH_IN_HAND')) - Number(cashBefore)).toFixed(2)).toBe('400.00');
    expect(await dueOf(ctx, shop.employee.id)).toBe('0.00');
    await assertBooksReconcile(ctx);
  });

  it('a payment below the payable amount puts the unpaid balance on the employee due automatically', async () => {
    const inv = await invoice({ items: [rice('5')], payments: [cash('150.00')] });
    expect(inv).toMatchObject({ total: '400.00', paidAmount: '150.00', dueAmount: '250.00', changeAmount: '0.00' });
    expect(inv.payments.map((p) => [p.type, p.amount])).toEqual([['CASH', '150.00'], ['EMPLOYEE_DUE', '250.00']]);
    expect(await dueOf(ctx, shop.employee.id)).toBe('250.00');
    const ledger = ok(await api.get(`/employees/${shop.employee.id}/due-ledger`)).body;
    expect(ledger.data[0]).toMatchObject({ type: 'DUE_SALE', amount: '250.00', balanceAfter: '250.00', referenceNo: inv.invoiceNo });
    // One balanced journal: tenders and receivable against revenue, COGS against inventory.
    expect(await journalOf('SALE', inv.id)).toEqual([
      { code: '1010', debit: '150.00', credit: '0.00' },
      { code: '1100', debit: '250.00', credit: '0.00' },
      { code: '4010', debit: '0.00', credit: '400.00' },
      { code: '5010', debit: '350.00', credit: '0.00' },
      { code: '1200', debit: '0.00', credit: '350.00' },
    ]);
    await assertBooksReconcile(ctx);
  });

  it('zero payment is allowed when the employee has credit: the whole invoice becomes due', async () => {
    const inv = await invoice({ items: [oil('1')], payments: [] });
    expect(inv).toMatchObject({ total: '180.00', paidAmount: '0.00', dueAmount: '180.00', changeAmount: '0.00', cashReceived: '0.00' });
    expect(inv.payments).toEqual([expect.objectContaining({ type: 'EMPLOYEE_DUE', amount: '180.00' })]);
    expect(await dueOf(ctx, shop.employee.id)).toBe('430.00');
  });

  it('mixed payments: non-cash is applied first, cash covers the rest, change comes only from cash', async () => {
    const part = await invoice({ items: [rice('5'), oil('1')], payments: [bank('200.00', 'TXN-77'), cash('300.00')] });
    expect(part).toMatchObject({ total: '580.00', paidAmount: '500.00', dueAmount: '80.00', changeAmount: '0.00' });
    expect(part.payments.find((p) => p.paymentMethodCode === 'BANK')).toMatchObject({ amount: '200.00', reference: 'TXN-77' });
    const over = await invoice({ items: [rice('5'), oil('1')], payments: [cash('500.00'), bank('200.00')] });
    expect(over).toMatchObject({ total: '580.00', paidAmount: '580.00', dueAmount: '0.00', changeAmount: '120.00', cashReceived: '500.00' });
    expect(over.payments.find((p) => p.paymentMethodCode === 'CASH')).toMatchObject({ amount: '380.00', tendered: '500.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('510.00');
    await assertBooksReconcile(ctx);
  });

  it('rejects overpayment by a non-cash method and cash that is not needed, leaving nothing behind', async () => {
    const before = [await count('sales_invoices'), await count('journal_entries'), await count('stock_movements')];
    const card = await sale({ items: [rice('5')], payments: [bank('400.01')] });
    expect(card.status).toBe(409);
    expect(card.body.code).toBe('OVERPAYMENT');
    const extraCash = await sale({ items: [rice('5')], payments: [bank('400.00'), cash('50.00')] });
    expect(extraCash.status).toBe(409);
    expect(extraCash.body.code).toBe('OVERPAYMENT');
    for (const amount of ['0', '0.00', '-5.00', '1.234', 'abc']) {
      expect((await sale({ items: [rice('5')], payments: [{ paymentMethodCode: 'CASH', amount }] })).status, `amount ${amount}`).toBe(400);
    }
    expect((await sale({ items: [rice('5')], payments: [{ paymentMethodCode: 'NOPE', amount: '10.00' }] })).body.code).toBe('UNKNOWN_PAYMENT_METHOD');
    expect([await count('sales_invoices'), await count('journal_entries'), await count('stock_movements')]).toEqual(before);
  });

  it('discounts reduce the payable amount: payable = subtotal − discounts, due = payable − payments', async () => {
    const inv = await invoice({ items: [rice('10', { discount: '50.00' })], payments: [cash('500.00')] });
    expect(inv).toMatchObject({ subtotal: '800.00', discountTotal: '50.00', total: '750.00', paidAmount: '500.00', dueAmount: '250.00', changeAmount: '0.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('760.00');
    const exact = await invoice({ items: [rice('10', { discount: '50.00' })], payments: [cash('1000.00')] });
    expect(exact).toMatchObject({ total: '750.00', paidAmount: '750.00', dueAmount: '0.00', changeAmount: '250.00' });
  });

  it('an explicit due amount or expected total must agree with what the server calculates', async () => {
    const wrongDue = await sale({ items: [rice('5')], payments: [cash('100.00'), { paymentMethodCode: 'EMPLOYEE_DUE', amount: '100.00' }] });
    expect(wrongDue.status).toBe(409);
    expect(wrongDue.body.code).toBe('PAYMENT_MISMATCH');
    expect(wrongDue.body.details).toMatchObject({ invoiceTotal: '400.00', paidAmount: '100.00', dueAmount: '300.00', declaredDue: '100.00' });
    const stale = await sale({ items: [rice('5')], payments: [cash('400.00')], expectedTotal: '399.00' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('TOTAL_CHANGED');
    expect(stale.body.details).toMatchObject({ total: '400.00', expectedTotal: '399.00' });
    const agreed = await invoice({ items: [rice('5')], payments: [cash('100.00'), { paymentMethodCode: 'EMPLOYEE_DUE', amount: '300.00' }], expectedTotal: '400.00' });
    expect(agreed).toMatchObject({ paidAmount: '100.00', dueAmount: '300.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('1060.00');
  });

  it('blocks checkout when the unpaid balance would exceed the available credit, with no partial effect', async () => {
    // Limit 9,000, due 1,060 → available 7,940. 50 oil = 9,000 with 1,000 paid leaves 8,000 unpaid.
    const stock = (await stockOf(ctx, shop.b1, shop.oil.id)).quantity;
    const invoices = await count('sales_invoices');
    const res = await sale({ items: [oil('50')], payments: [cash('1000.00')] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(res.body.details).toMatchObject({ creditLimit: '9000.00', currentDue: '1060.00', availableCredit: '7940.00', requestedDue: '8000.00' });
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe(stock);
    expect(await count('sales_invoices')).toBe(invoices);
    expect(await dueOf(ctx, shop.employee.id)).toBe('1060.00');
    // Paying 60 more brings the unpaid balance exactly to the available credit, which is allowed.
    const fits = await invoice({ items: [oil('50')], payments: [cash('1060.00')] });
    expect(fits.dueAmount).toBe('7940.00');
    expect(await dueOf(ctx, shop.employee.id)).toBe('9000.00');
    const onePaisa = await sale({ items: [rice('1')], payments: [cash('79.99')] });
    expect(onePaisa.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    ok(await sale({ items: [rice('1')], payments: [cash('80.00')] }), 201);
  });

  // ------------------------------------------------------------------ duplicate submission

  it('a duplicate submission creates one invoice and charges the due once', async () => {
    ok(await api.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '8000.00', paymentMethodCode: 'BANK' }), 201);
    expect(await dueOf(ctx, shop.employee.id)).toBe('1000.00');
    const body = { items: [rice('5')], payments: [cash('100.00')], idempotencyKey: 'dup-invoice-0001' };
    const results = await Promise.all(Array.from({ length: 6 }, () => sale(body)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect((await sale(body)).body.id).toBe(results[0].body.id);
    expect(await dueOf(ctx, shop.employee.id)).toBe('1300.00');
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM employee_due_transactions WHERE reference_id = $1`, [results[0].body.id]);
    expect(Number(n)).toBe(1);
    expect(await journalOf('SALE', results[0].body.id)).toHaveLength(5);
  });

  it('refuses to reuse an idempotency key for a different employee', async () => {
    const other = ok(await api.post('/employees', { employeeCode: 'E150', name: 'Other Employee', branchId: shop.b1, salaryAmount: '10000', creditPercentage: '30' }), 201).body;
    const res = await sale({ items: [rice('5')], payments: [cash('100.00')], idempotencyKey: 'dup-invoice-0001' }, other.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await dueOf(ctx, other.id)).toBe('0.00');
  });

  // ------------------------------------------------------------------ one balance everywhere

  it('shows the same outstanding due for an employee on every screen, report and in the general ledger', async () => {
    const expected = await dueOf(ctx, shop.employee.id);
    expect(expected).toBe('1300.00');
    expect(ok(await api.get(`/employees/${shop.employee.id}`)).body.currentDue).toBe(expected); // employee details + invoice screen
    expect(ok(await api.get(`/employees/${shop.employee.id}/credit`)).body.currentDue).toBe(expected);
    expect(ok(await api.get('/employees?search=E100')).body.data[0].currentDue).toBe(expected); // employee picker
    const collection = ok(await api.get('/employee-due?search=E100')).body; // due collection screen
    expect(collection.data[0]).toMatchObject({ employeeCode: 'E100', creditLimit: '9000.00', currentDue: expected, availableCredit: '7700.00' });
    const all = ok(await api.get('/employee-due')).body;
    expect(all.summary).toMatchObject({ totalOutstanding: expected, employeesWithDue: 1 });
    expect(all.reconciliation).toEqual({ employeeBalances: expected, dueLedger: expected, generalLedger: expected, reconciled: true });
    expect(ok(await api.get(`/employees/${shop.employee.id}/due-ledger`)).body.data[0].balanceAfter).toBe(expected);
    expect(ok(await api.get('/dashboard')).body.employeeDue).toBe(expected);
    expect(ok(await api.get(`/dashboard?branchId=${shop.b1}`)).body.employeeDue).toBe(expected);
    expect((await report('employee-due')).rows.find((r) => r.employee_code === 'E100')!.closing_due).toBe(expected);
    expect((await report('credit-limits')).rows.find((r) => r.employee_code === 'E100')!.current_due).toBe(expected);
    const ar = await report('accounts-receivable');
    expect(ar.totals!.outstanding).toBe(expected);
    expect(ar.subtitle).toContain('reconciled');
    expect((await report('trial-balance')).rows.find((r) => r.code === '1100')!.debit).toBe(expected);
    const gl = await report('general-ledger', `?accountId=${(await ctx.ds.query(`SELECT id FROM chart_of_accounts WHERE code = '1100'`))[0].id}`);
    expect(gl.rows[gl.rows.length - 1].balance).toBe(expected);
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE')).toBe(expected);
  });

  // ------------------------------------------------------------------ due collection

  it('collecting due reduces the balance exactly once and posts Dr cash / Cr employee receivable', async () => {
    const pay = (body: Record<string, unknown>, employeeId = shop.employee.id) =>
      api.post(`/employees/${employeeId}/due-payments`, { branchId: shop.b1, paymentMethodCode: 'CASH', ...body });
    const receipt = ok(await pay({ amount: '300.00', idempotencyKey: 'collect-once-0001' }), 201).body;
    expect(receipt).toMatchObject({ amount: '300.00', dueBefore: '1300.00', dueAfter: '1000.00' });
    expect(receipt.employee.employeeCode).toBe('E100');
    expect(await journalOf('DUE_COLLECTION', receipt.id)).toEqual([
      { code: '1010', debit: '300.00', credit: '0.00' },
      { code: '1100', debit: '0.00', credit: '300.00' },
    ]);
    // Retried and double-clicked submissions return the original receipt.
    expect(ok(await pay({ amount: '300.00', idempotencyKey: 'collect-once-0001' }), 201).body.id).toBe(receipt.id);
    const storm = await Promise.all(Array.from({ length: 6 }, () => pay({ amount: '200.00', idempotencyKey: 'collect-once-0002' })));
    expect(storm.every((r) => r.status === 201)).toBe(true);
    expect(new Set(storm.map((r) => r.body.id)).size).toBe(1);
    expect(await dueOf(ctx, shop.employee.id)).toBe('800.00');
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM due_collections WHERE idempotency_key LIKE 'collect-once-%'`);
    expect(Number(n)).toBe(2);
    // The same key cannot be replayed as a different payment.
    const reused = await pay({ amount: '50.00', idempotencyKey: 'collect-once-0001' });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const over = await pay({ amount: '800.01' });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('DUE_OVERPAYMENT');
    expect(await dueOf(ctx, shop.employee.id)).toBe('800.00');
    const history = ok(await api.get(`/due-collections?employeeId=${shop.employee.id}&branchId=${shop.b1}`)).body;
    expect(history.data.map((c: { receiptNo: string }) => c.receiptNo)).toContain(receipt.receiptNo);
    expect(ok(await api.get(`/due-collections/${receipt.id}`)).body).toMatchObject({ receiptNo: receipt.receiptNo, amount: '300.00' });
    await assertBooksReconcile(ctx);
  });

  it('concurrent credit sales and collections leave one correct balance', async () => {
    // Six part-paid invoices (+100 due each) racing four collections (−50 each): 800 + 600 − 200.
    const sales = Array.from({ length: 6 }, () => sale({ items: [rice('5')], payments: [cash('300.00')] }));
    const collections = Array.from({ length: 4 }, () =>
      api.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '50.00', paymentMethodCode: 'BANK' }));
    const results = await Promise.all([...sales, ...collections]);
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(await dueOf(ctx, shop.employee.id)).toBe('1200.00');
    const ledger: { amount: string; balance_after: string }[] = await ctx.ds.query(
      `SELECT amount, balance_after FROM employee_due_transactions WHERE employee_id = $1 ORDER BY created_at, id`, [shop.employee.id]);
    // The running balance is continuous: no lost update anywhere in the history.
    const rebuilt = ledger.reduce((sum, t) => sum + Number(t.amount), 0);
    expect(rebuilt.toFixed(2)).toBe('1200.00');
    const balances = new Set(ledger.map((t) => t.balance_after));
    expect(balances.has('1200.00')).toBe(true);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ returns

  it('a return on a part-paid invoice reverses the due first, refunds the rest and restores stock and COGS', async () => {
    const inv = await invoice({ items: [rice('10')], payments: [cash('300.00')] }); // 800: 300 paid, 500 due
    expect(await dueOf(ctx, shop.employee.id)).toBe('1700.00');
    const stock = Number((await stockOf(ctx, shop.b1, shop.rice.id)).quantity);
    const revenue = Number(await glBalance(ctx, 'SALES_RETURNS'));
    const ret = ok(await api.post('/sales-returns', { invoiceId: inv.id, items: [{ invoiceItemId: inv.items[0].id, quantity: '8' }], reason: 'Wrong grade' }), 201).body;
    expect(ret.total).toBe('640.00');
    const refunds = Object.fromEntries(ret.refunds.map((r: { paymentMethod: { code: string }; amount: string }) => [r.paymentMethod.code, r.amount]));
    expect(refunds).toEqual({ EMPLOYEE_DUE: '500.00', CASH: '140.00' });
    expect(await dueOf(ctx, shop.employee.id)).toBe('1200.00');
    expect(Number((await stockOf(ctx, shop.b1, shop.rice.id)).quantity)).toBe(stock + 8);
    expect((Number(await glBalance(ctx, 'SALES_RETURNS')) - revenue).toFixed(2)).toBe('640.00');
    expect(await journalOf('SALE_RETURN', ret.id)).toEqual([
      { code: '4020', debit: '640.00', credit: '0.00' },
      { code: '1200', debit: '560.00', credit: '0.00' },
      { code: '5010', debit: '0.00', credit: '560.00' },
      { code: '1100', debit: '0.00', credit: '500.00' },
      { code: '1010', debit: '0.00', credit: '140.00' },
    ]);
    const after = ok(await api.get(`/sales/${inv.id}`)).body;
    expect(after).toMatchObject({ status: 'PARTIALLY_RETURNED', returnedTotal: '640.00', dueReversed: '500.00' });
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ branches

  it('an employee buying at another branch still has one balance; branch views are labelled by what they slice', async () => {
    const visitor = ok(await api.post('/employees', { employeeCode: 'E200', name: 'Visiting Employee', branchId: shop.b2, salaryAmount: '20000', creditPercentage: '30' }), 201).body;
    await invoice({ items: [rice('5')], payments: [] }, visitor.id); // 400 on due, sold at B01
    expect(ok(await api.get(`/employees/${visitor.id}`)).body.currentDue).toBe('400.00');
    // Dashboard and the collection screen attribute due to the branch whose invoices it is on
    // (B01 sold both), not to the employee's home branch…
    expect(ok(await api.get('/dashboard')).body.employeeDue).toBe('1600.00');
    expect(ok(await api.get(`/dashboard?branchId=${shop.b1}`)).body.employeeDue).toBe('1600.00');
    expect(ok(await api.get(`/dashboard?branchId=${shop.b2}`)).body.employeeDue).toBe('0.00');
    expect(ok(await api.get(`/employee-due?branchId=${shop.b2}`)).body.summary).toMatchObject({ totalOutstanding: '0.00', employeesWithDue: 0 });
    expect(ok(await api.get(`/employee-due?branchId=${shop.b1}`)).body.summary).toMatchObject({ totalOutstanding: '1600.00', employeesWithDue: 2 });
    expect(ok(await api.get('/employee-due')).body.summary).toMatchObject({ totalOutstanding: '1600.00', employeesWithDue: 2 });
    // …the general ledger records the receivable at the branch that sold, and the totals agree.
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE', shop.b1)).toBe('1600.00');
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE')).toBe('1600.00');
    expect(ok(await api.get('/employee-due')).body.reconciliation.reconciled).toBe(true);
    // A manager of B02 sees B02's employees by default but can still find anyone who comes to pay.
    const manager = await ctx.createUser({ username: 'mgr2', role: 'MANAGER', branches: ['B02'] });
    const mine = ok(await ctx.api(manager).get('/employee-due')).body;
    expect(mine.data.map((e: { employeeCode: string }) => e.employeeCode)).toEqual(['E200']);
    // Nothing is owed on B02's invoices: its company-wide due shows on the row, B02's collectable part is zero.
    expect(mine.summary.totalOutstanding).toBe('0.00');
    expect(mine.data[0]).toMatchObject({ currentDue: '400.00', branchDue: '0.00' });
    expect(ok(await ctx.api(manager).get('/employee-due?search=E100')).body.data[0]).toMatchObject({ employeeCode: 'E100', currentDue: '1200.00' });
    expect((await ctx.api(manager).get(`/employee-due?branchId=${shop.b1}`)).status).toBe(403);
  });

  // ------------------------------------------------------------------ database guards

  it('the database refuses a balance that does not match the ledger, duplicate postings and edits to posted amounts', async () => {
    await expect(ctx.ds.query(`UPDATE employee_credit_accounts SET current_due = current_due + 1 WHERE employee_id = $1`, [shop.employee.id]))
      .rejects.toThrow(/does not match the due ledger/);
    expect(await dueOf(ctx, shop.employee.id)).toBe('1200.00');
    await expect(ctx.ds.query(
      `INSERT INTO employee_due_transactions (employee_id, branch_id, type, amount, balance_after, reference_type, business_date)
       VALUES ($1, $2, 'ADJUSTMENT', 5, 5, 'TEST', $3)`, [shop.employee.id, shop.b1, today])).rejects.toThrow(/does not match the due ledger/);
    const [inv]: { id: string }[] = await ctx.ds.query(`SELECT id FROM sales_invoices WHERE due_amount > 0 ORDER BY created_at LIMIT 1`);
    await expect(ctx.ds.query(
      `INSERT INTO journal_entries (entry_no, branch_id, business_date, reference_type, reference_id) VALUES ('JE-DUP-TEST', $1, $2, 'SALE', $3)`,
      [shop.b1, today, inv.id])).rejects.toThrow(/uq_journal_entries_document/);
    await expect(ctx.ds.query(
      `INSERT INTO employee_due_transactions (employee_id, branch_id, type, amount, balance_after, reference_type, reference_id, business_date)
       SELECT employee_id, branch_id, type, amount, balance_after, reference_type, reference_id, business_date
         FROM employee_due_transactions WHERE reference_id = $1`, [inv.id])).rejects.toThrow(/uq_edt_reference/);
    await expect(ctx.ds.query(`UPDATE sales_invoices SET change_amount = 5 WHERE id = $1`, [inv.id])).rejects.toThrow(/cannot be edited/);
    await expect(ctx.ds.query(`UPDATE sales_payments SET amount = amount + 1`)).rejects.toThrow(/immutable/);
    await expect(ctx.ds.query(`DELETE FROM due_collections`)).rejects.toThrow(/immutable/);
    await assertBooksReconcile(ctx);
  });

  it('statements stay consistent: trial balance balances and the sales figures agree with the invoices', async () => {
    const tb = await report('trial-balance');
    expect(tb.totals!.debit).toBe(tb.totals!.credit);
    const [sums]: { total: string; paid: string; due: string; change: string; tenders: string }[] = await ctx.ds.query(
      `SELECT SUM(total)::numeric(14,2) AS total, SUM(paid_amount)::numeric(14,2) AS paid, SUM(due_amount)::numeric(14,2) AS due,
              SUM(change_amount)::numeric(14,2) AS change, (SELECT SUM(amount) FROM sales_payments)::numeric(14,2) AS tenders FROM sales_invoices`);
    // Every invoice is fully explained by its payment rows; change is outside the invoice value.
    expect(sums.tenders).toBe(sums.total);
    expect((Number(sums.paid) + Number(sums.due)).toFixed(2)).toBe(sums.total);
    expect(Number(sums.change)).toBeGreaterThan(0);
    expect((-Number(await glBalance(ctx, 'SALES_REVENUE'))).toFixed(2)).toBe(sums.total);
    const daily = await report('daily-sales');
    expect(daily.totals).toMatchObject({ sales: sums.total, due: sums.due });
    const pl = await report('profit-loss');
    const amount = (item: string) => pl.rows.find((x) => x.item === item)?.amount;
    expect(amount('NET SALES REVENUE')).toBe((Number(sums.total) - 640).toFixed(2));
  });
});
