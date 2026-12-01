import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvidenceRecorder } from './_evidence/recorder.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openDay, purchase, setupShop, Shop, stockOf } from './scenario.js';

/**
 * Financial reconciliation suite — independent expected-results.
 *
 *   • The expected values below are hand-calculated from the business rules and
 *     declared as literal strings. They are NEVER computed by calling the same
 *     application function whose output they are being compared against.
 *   • Each scenario runs in its own throw-away database cloned from the migrated
 *     template; no production data is read, touched or depended on.
 *   • After every scenario we assert the core accounting invariants (balanced
 *     journal, GL inventory = stock value, GL AP = vendor ledger = cached payable,
 *     GL AR = employee due ledger = cached due) via `assertBooksReconcile`.
 *   • Every comparison is also recorded as an Evidence row so a human-readable
 *     JSON + Markdown report is written to backend/test/_evidence/ at the end.
 */

/* -------------------------------------------------------------------------- */
/* The exact worked example from the brief                                     */
/* -------------------------------------------------------------------------- */

describe('Reconciliation A — worked example (opening ৳5,000, buy 100@৳50, sell 20@৳80, settle vendor)', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  const SCENARIO = 'A. Worked example';
  const EXP = {
    openingCash: '5000.00',
    purchaseTotal: '5000.00',
    initialPaymentCash: '3000.00',
    vendorDueAfterPurchase: '2000.00',
    salesRevenue: '1600.00',
    salesCash: '1600.00',
    cogs: '1000.00',
    grossProfit: '600.00',
    unitCost: '50.000000',
    sellingPrice: '80.00',
    stockAfterPurchase: '100.000',
    stockAfterSale: '80.000',
    stockValueAfterSale: '4000.00',
    stockValueAfterPurchase: '5000.00',
    subsequentVendorPayCash: '2000.00',
    totalVendorPayments: '5000.00',
    vendorDueFinal: '0.00',
    closingCash: '1600.00',
    invoices: '1',
    opExpenses: '0.00',
    netProfit: '600.00',
  };
  const ev = new EvidenceRecorder('Reconciliation worked example');

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
  });

  afterAll(async () => {
    const r = ev.write();
    // eslint-disable-next-line no-console
    console.log(`\n[reconciliation] ${r.passes} passed / ${r.failures} failed — ${r.md}`);
    await ctx.close();
  });

  let purchaseId: string;
  let invoiceId: string;

  it('[A1] opens the day with ৳5,000 opening cash — posted as an opening balance', async () => {
    const day = await openDay(ctx, shop.admin, shop.b1, EXP.openingCash);
    expect(day.status).toBe('OPEN');
    const cashGl = await glBalance(ctx, 'CASH_IN_HAND');
    ev.assertEquals(SCENARIO, 'Opening cash in hand (GL)', EXP.openingCash, cashGl);
    const book = ok(await api.get(`/cashbook?branchId=${shop.b1}`)).body;
    ev.assertEquals(SCENARIO, 'Opening cash (cashbook)', EXP.openingCash, book.day.openingBalance);
  });

  it('[A2] purchase 100 units @ ৳50 with ৳3,000 cash paid at the counter', async () => {
    const p = await purchase(ctx, shop.admin, shop, shop.b1, [
      { productId: shop.rice.id, quantity: '100', unitCost: '50.00' },
    ], { payments: [{ paymentMethodCode: 'CASH', amount: EXP.initialPaymentCash }] });
    purchaseId = p.id;

    ev.assertEquals(SCENARIO, 'Purchase total', EXP.purchaseTotal, p.total, { purchaseNo: p.purchaseNo });
    ev.assertEquals(SCENARIO, 'Initial payment at purchase', EXP.initialPaymentCash, p.settlement.initialPayment);
    ev.assertEquals(SCENARIO, 'Vendor due after purchase (settlement)', EXP.vendorDueAfterPurchase, p.settlement.remainingDue);

    const stock = await stockOf(ctx, shop.b1, shop.rice.id);
    ev.assertEquals(SCENARIO, 'Stock qty after purchase', EXP.stockAfterPurchase, stock.quantity);
    ev.assertEquals(SCENARIO, 'Weighted-avg cost after purchase', EXP.unitCost, stock.average_cost);
    ev.assertEquals(SCENARIO, 'Stock value after purchase', EXP.stockValueAfterPurchase, stock.total_cost);

    const vendor = ok(await api.get(`/vendors/${shop.vendor.id}`)).body;
    ev.assertEquals(SCENARIO, 'Vendor payable after purchase (cached)', EXP.vendorDueAfterPurchase, vendor.payableBalance);

    ev.assertEquals(SCENARIO, 'GL Inventory after purchase', EXP.stockValueAfterPurchase, await glBalance(ctx, 'INVENTORY'));
    ev.assertEquals(SCENARIO, 'GL Vendor payable after purchase', `-${EXP.vendorDueAfterPurchase}`, await glBalance(ctx, 'VENDOR_PAYABLE'));
    ev.assertEquals(SCENARIO, 'GL Cash in hand after purchase', '2000.00', await glBalance(ctx, 'CASH_IN_HAND'));

    await assertBooksReconcile(ctx);
  });

  it('[A3] cash sale of 20 units @ ৳80 — revenue, cogs and gross profit', async () => {
    const res = ok(await api.post('/sales', {
      branchId: shop.b1, employeeId: shop.employee.id,
      items: [{ productId: shop.rice.id, quantity: '20', unitPrice: EXP.sellingPrice }],
      payments: [{ paymentMethodCode: 'CASH', amount: EXP.salesCash }],
    }), 201).body;
    invoiceId = res.id;
    ev.assertEquals(SCENARIO, 'Sales invoice total', EXP.salesRevenue, res.total, { invoiceNo: res.invoiceNo });
    ev.assertEquals(SCENARIO, 'Sales invoice paid amount', EXP.salesCash, res.paidAmount);
    ev.assertEquals(SCENARIO, 'Sales invoice due amount', '0.00', res.dueAmount);

    const [cogsRow]: { cogs_total: string }[] = await ctx.ds.query(
      'SELECT cogs_total FROM sales_invoices WHERE id = $1', [res.id]);
    ev.assertEquals(SCENARIO, 'COGS on invoice', EXP.cogs, cogsRow.cogs_total);

    const stock = await stockOf(ctx, shop.b1, shop.rice.id);
    ev.assertEquals(SCENARIO, 'Stock qty after sale', EXP.stockAfterSale, stock.quantity);
    ev.assertEquals(SCENARIO, 'Stock value after sale', EXP.stockValueAfterSale, stock.total_cost);
    ev.assertEquals(SCENARIO, 'Weighted-avg cost after sale (unchanged)', EXP.unitCost, stock.average_cost);

    ev.assertEquals(SCENARIO, 'GL Sales revenue', `-${EXP.salesRevenue}`, await glBalance(ctx, 'SALES_REVENUE'));
    ev.assertEquals(SCENARIO, 'GL COGS', EXP.cogs, await glBalance(ctx, 'COGS'));
    ev.assertEquals(SCENARIO, 'GL Inventory after sale', EXP.stockValueAfterSale, await glBalance(ctx, 'INVENTORY'));
    ev.assertEquals(SCENARIO, 'GL Cash in hand after sale', '3600.00', await glBalance(ctx, 'CASH_IN_HAND'));

    await assertBooksReconcile(ctx);
  });

  it('[A4] settles the remaining vendor due of ৳2,000 by cash', async () => {
    const payment = ok(await api.post(`/vendors/${shop.vendor.id}/payments`, {
      branchId: shop.b1, amount: EXP.subsequentVendorPayCash, paymentMethodCode: 'CASH',
    }), 201).body;
    ev.assertEquals(SCENARIO, 'Vendor payment amount', EXP.subsequentVendorPayCash, payment.amount, { paymentNo: payment.paymentNo });

    const vendor = ok(await api.get(`/vendors/${shop.vendor.id}`)).body;
    ev.assertEquals(SCENARIO, 'Vendor payable after final payment', EXP.vendorDueFinal, vendor.payableBalance);
    ev.assertEquals(SCENARIO, 'Vendor payable (GL)', `-${EXP.vendorDueFinal}`, await glBalance(ctx, 'VENDOR_PAYABLE'));

    const [tot]: { paid: string }[] = await ctx.ds.query(
      'SELECT COALESCE(SUM(amount),0)::numeric(14,2) AS paid FROM vendor_payments');
    ev.assertEquals(SCENARIO, 'Total vendor payments (ledger)', EXP.totalVendorPayments, tot.paid);

    const purchaseAfter = ok(await api.get(`/purchases/${purchaseId}`)).body;
    ev.assertEquals(SCENARIO, 'Purchase settlement status', 'PAID', purchaseAfter.settlement.status);
    ev.assertEquals(SCENARIO, 'Purchase remaining due', EXP.vendorDueFinal, purchaseAfter.settlement.remainingDue);
    await assertBooksReconcile(ctx);
  });

  it('[A5] closing position — cashbook, stock, GL and dashboard all tell the same story', async () => {
    const cashGl = await glBalance(ctx, 'CASH_IN_HAND');
    ev.assertEquals(SCENARIO, 'Closing GL cash in hand', EXP.closingCash, cashGl);

    const book = ok(await api.get(`/cashbook?branchId=${shop.b1}`)).body.day;
    ev.assertEquals(SCENARIO, 'Cashbook: opening balance', EXP.openingCash, book.openingBalance);
    ev.assertEquals(SCENARIO, 'Cashbook: expected closing balance', EXP.closingCash, book.closingBalance);
    // Cash movements: 3,000 purchase + 2,000 vendor pay = 5,000 out; 1,600 sale in.
    ev.assertEquals(SCENARIO, 'Cashbook: payments (out) total', '5000.00', book.payments);
    ev.assertEquals(SCENARIO, 'Cashbook: receipts (in) total', EXP.salesRevenue, book.receipts);

    // The sum of ledger cash movements must match (opening → closing).
    const [net]: { net: string }[] = await ctx.ds.query(
      `SELECT (${EXP.openingCash} + COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0))::numeric(14,2) AS net
         FROM cash_transactions WHERE branch_id = $1`, [shop.b1]);
    ev.assertEquals(SCENARIO, 'Cash movements sum opening→closing', EXP.closingCash, net.net);

    // Dashboard for today
    const dash = ok(await api.get('/dashboard')).body;
    ev.assertEquals(SCENARIO, 'Dashboard — today sales (net)', EXP.salesRevenue, dash.todaySales);
    ev.assertEquals(SCENARIO, 'Dashboard — today invoices', EXP.invoices, String(dash.todayInvoices));
    ev.assertEquals(SCENARIO, 'Dashboard — inventory value', EXP.stockValueAfterSale, dash.inventoryValue);
    ev.assertEquals(SCENARIO, 'Dashboard — vendor payable', EXP.vendorDueFinal, dash.vendorPayable);
    ev.assertEquals(SCENARIO, 'Dashboard — month gross profit', EXP.grossProfit, dash.monthGrossProfit);
    ev.assertEquals(SCENARIO, 'Dashboard — month expenses', EXP.opExpenses, dash.monthExpenses);
    ev.assertEquals(SCENARIO, 'Dashboard — month net profit', EXP.netProfit, dash.monthNetProfit);

    // Profit & Loss report rows
    const pl = ok(await api.get('/reports/profit-loss')).body as { rows: { item: string; amount: string }[] };
    const plAmount = (item: string) => pl.rows.find((r) => r.item === item)?.amount ?? '';
    ev.assertEquals(SCENARIO, 'P&L — NET SALES REVENUE', EXP.salesRevenue, plAmount('NET SALES REVENUE'));
    ev.assertEquals(SCENARIO, 'P&L — TOTAL COST OF GOODS SOLD', EXP.cogs, plAmount('TOTAL COST OF GOODS SOLD'));
    ev.assertEquals(SCENARIO, 'P&L — GROSS PROFIT', EXP.grossProfit, plAmount('GROSS PROFIT'));
    ev.assertEquals(SCENARIO, 'P&L — TOTAL OPERATING EXPENSES', EXP.opExpenses, plAmount('TOTAL OPERATING EXPENSES'));
    ev.assertEquals(SCENARIO, 'P&L — NET PROFIT', EXP.netProfit, plAmount('NET PROFIT'));

    // Inventory valuation report
    const inv = ok(await api.get('/reports/inventory-valuation')).body as { totals?: { stock_value: string } };
    ev.assertEquals(SCENARIO, 'Inventory valuation — total stock value', EXP.stockValueAfterSale, inv.totals!.stock_value);

    // Day close summary
    const current = ok(await api.get(`/day-close/current?branchId=${shop.b1}`)).body;
    ev.assertEquals(SCENARIO, 'Day-close expected closing cash', EXP.closingCash, current.openDay.summary.cash.expectedClosingCash);

    expect(invoiceId).toBeTruthy();
  });

  it('[A6] closing the day matches the counted cash and leaves the books in balance', async () => {
    const closed = ok(await api.post('/day-close/close', {
      branchId: shop.b1, actualCash: EXP.closingCash,
    })).body;
    ev.assertEquals(SCENARIO, 'Day close — actual cash', EXP.closingCash, closed.actualCash);
    ev.assertEquals(SCENARIO, 'Day close — expected cash', EXP.closingCash, closed.expectedCash);
    ev.assertEquals(SCENARIO, 'Day close — difference', '0.00', closed.difference);
    await assertBooksReconcile(ctx);
  });

  it('[A7] a sale posted against the closed business date is refused (no partial state)', async () => {
    const res = await api.post('/sales', {
      branchId: shop.b1, employeeId: shop.employee.id,
      items: [{ productId: shop.rice.id, quantity: '1', unitPrice: EXP.sellingPrice }],
      payments: [{ paymentMethodCode: 'CASH', amount: EXP.sellingPrice }],
    });
    ev.assertEquals(SCENARIO, 'Posting after day-close returns 409 DAY_CLOSED', '409 DAY_CLOSED', `${res.status} ${res.body.code ?? ''}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DAY_CLOSED');
    const [{ n }]: { n: string }[] = await ctx.ds.query(
      `SELECT COUNT(*) AS n FROM sales_invoices WHERE business_date = (SELECT business_date FROM daily_closings WHERE branch_id = $1)`, [shop.b1]);
    ev.assertEquals(SCENARIO, 'Invoice count on closed date (unchanged)', EXP.invoices, n);
  });
});

/* -------------------------------------------------------------------------- */
/* Variations                                                                  */
/* -------------------------------------------------------------------------- */

describe('Reconciliation B — bank-only vendor settlement must not change physical cash', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  const SCENARIO = 'B. Bank vs physical cash isolation';
  const ev = new EvidenceRecorder('Bank vs cash isolation');

  beforeAll(async () => { ctx = await bootTestApp(); shop = await setupShop(ctx); api = ctx.api(shop.admin); await openDay(ctx, shop.admin, shop.b1, '5000.00'); });
  afterAll(async () => { ev.write(); await ctx.close(); });

  it('posts a purchase settled by BANK and asserts physical cashbook is unchanged', async () => {
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '10', unitCost: '100.00' }]);
    const cashBeforeGl = await glBalance(ctx, 'CASH_IN_HAND');
    ok(await api.post(`/vendors/${shop.vendor.id}/payments`, {
      branchId: shop.b1, amount: '400.00', paymentMethodCode: 'BANK', reference: 'CHQ-01',
    }), 201);
    const cashAfterGl = await glBalance(ctx, 'CASH_IN_HAND');
    ev.assertEquals(SCENARIO, 'Physical cash GL after bank payment', cashBeforeGl, cashAfterGl);
    const book = ok(await api.get(`/cashbook?branchId=${shop.b1}`)).body.day;
    ev.assertEquals(SCENARIO, 'Cashbook closing after bank payment', '5000.00', book.closingBalance);
    // Vendor payable reduced regardless of method.
    ev.assertEquals(SCENARIO, 'Vendor payable after bank payment', '600.00', (ok(await api.get(`/vendors/${shop.vendor.id}`)).body).payableBalance);
    await assertBooksReconcile(ctx);
  });
});

describe('Reconciliation C — employee due: sale, partial collection, limit refusal', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  const SCENARIO = 'C. Employee credit';
  const ev = new EvidenceRecorder('Employee credit reconciliation');

  beforeAll(async () => { ctx = await bootTestApp(); shop = await setupShop(ctx); api = ctx.api(shop.admin); await openDay(ctx, shop.admin, shop.b1, '0'); await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '200', unitCost: '50.00' }]); });
  afterAll(async () => { ev.write(); await ctx.close(); });

  it('sale on due: increases employee due, no cash movement, is not counted as a cash receipt', async () => {
    ok(await api.post('/sales', {
      branchId: shop.b1, employeeId: shop.employee.id,
      items: [{ productId: shop.rice.id, quantity: '10', unitPrice: '80.00' }],
      payments: [{ paymentMethodCode: 'EMPLOYEE_DUE', amount: '800.00' }],
    }), 201);
    ev.assertEquals(SCENARIO, 'Employee due after on-credit sale', '800.00', await dueOf(ctx, shop.employee.id));
    ev.assertEquals(SCENARIO, 'GL Employee receivable', '800.00', await glBalance(ctx, 'EMPLOYEE_RECEIVABLE'));
    const dash = ok(await api.get('/dashboard')).body;
    ev.assertEquals(SCENARIO, 'Dashboard today cash received (unaffected)', '0.00', dash.cashReceived);
  });

  it('partial collection reduces the due without being counted as a new sale', async () => {
    const beforeDash = ok(await api.get('/dashboard')).body;
    ok(await api.post(`/employees/${shop.employee.id}/due-payments`, {
      branchId: shop.b1, amount: '300.00', paymentMethodCode: 'CASH',
    }), 201);
    ev.assertEquals(SCENARIO, 'Employee due after partial collection', '500.00', await dueOf(ctx, shop.employee.id));
    const afterDash = ok(await api.get('/dashboard')).body;
    ev.assertEquals(SCENARIO, 'Dashboard today sales unchanged by collection', beforeDash.todaySales, afterDash.todaySales);
    ev.assertEquals(SCENARIO, 'Dashboard due collection today', '300.00', afterDash.dueCollectionToday);
    await assertBooksReconcile(ctx);
  });

  it('a due sale that would exceed the credit limit is refused atomically', async () => {
    const dueBefore = await dueOf(ctx, shop.employee.id); // 500 so far
    // Limit 9,000 − current 500 = 8,500 available. 110 × 80 = 8,800 → would push to 9,300.
    const over = await api.post('/sales', {
      branchId: shop.b1, employeeId: shop.employee.id,
      items: [{ productId: shop.rice.id, quantity: '110', unitPrice: '80.00' }],
      payments: [{ paymentMethodCode: 'EMPLOYEE_DUE', amount: '8800.00' }],
    });
    ev.assertEquals(SCENARIO, 'Over-limit refusal status', '409 CREDIT_LIMIT_EXCEEDED', `${over.status} ${over.body.code ?? ''}`);
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    ev.assertEquals(SCENARIO, 'Employee due unchanged after refusal', dueBefore, await dueOf(ctx, shop.employee.id));
    await assertBooksReconcile(ctx);
  });
});

describe('Reconciliation D — weighted-average with multiple purchase prices', () => {
  let ctx: TestCtx;
  let shop: Shop;
  const SCENARIO = 'D. Weighted-average costing';
  const ev = new EvidenceRecorder('Weighted-average costing');

  beforeAll(async () => { ctx = await bootTestApp(); shop = await setupShop(ctx); await openDay(ctx, shop.admin, shop.b1, '0'); });
  afterAll(async () => { ev.write(); await ctx.close(); });

  it('two lots at ৳50 and ৳60 blend to ৳55; a 50-unit sale carries ৳2,750 COGS', async () => {
    // Lot 1: 50 units @ 50 = 2,500. Lot 2: 50 units @ 60 = 3,000. Total 100 units, 5,500. Weighted avg = 55.
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '50', unitCost: '50.00' }]);
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '50', unitCost: '60.00' }]);
    const api = ctx.api(shop.admin);
    const stock = await stockOf(ctx, shop.b1, shop.rice.id);
    ev.assertEquals(SCENARIO, 'Blended average cost', '55.000000', stock.average_cost);
    ev.assertEquals(SCENARIO, 'Stock value after two lots', '5500.00', stock.total_cost);
    const sale = ok(await api.post('/sales', {
      branchId: shop.b1, employeeId: shop.employee.id,
      items: [{ productId: shop.rice.id, quantity: '50', unitPrice: '80.00' }],
      payments: [{ paymentMethodCode: 'CASH', amount: '4000.00' }],
    }), 201).body;
    const [cogs]: { cogs_total: string }[] = await ctx.ds.query('SELECT cogs_total FROM sales_invoices WHERE id = $1', [sale.id]);
    ev.assertEquals(SCENARIO, 'COGS at blended cost', '2750.00', cogs.cogs_total);
    ev.assertEquals(SCENARIO, 'Gross profit (sale 1)', '1250.00', String(Number(sale.total) - Number(cogs.cogs_total)));
    const afterStock = await stockOf(ctx, shop.b1, shop.rice.id);
    ev.assertEquals(SCENARIO, 'Stock qty after sale', '50.000', afterStock.quantity);
    ev.assertEquals(SCENARIO, 'Stock value after sale', '2750.00', afterStock.total_cost);
    ev.assertEquals(SCENARIO, 'Avg cost unchanged by sale', '55.000000', afterStock.average_cost);
    await assertBooksReconcile(ctx);
  });
});

describe('Reconciliation E — branch isolation', () => {
  let ctx: TestCtx;
  let shop: Shop;
  const SCENARIO = 'E. Branch isolation';
  const ev = new EvidenceRecorder('Branch isolation');

  beforeAll(async () => { ctx = await bootTestApp(); shop = await setupShop(ctx); await openDay(ctx, shop.admin, shop.b1, '0'); await openDay(ctx, shop.admin, shop.b2, '0'); });
  afterAll(async () => { ev.write(); await ctx.close(); });

  it('inventory, payable and dashboard figures scoped to a branch exclude other branches', async () => {
    const api = ctx.api(shop.admin);
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '10', unitCost: '50.00' }]); // 500
    await purchase(ctx, shop.admin, shop, shop.b2, [{ productId: shop.rice.id, quantity: '20', unitCost: '50.00' }]); // 1000
    ok(await api.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items: [{ productId: shop.rice.id, quantity: '2', unitPrice: '80.00' }], payments: [{ paymentMethodCode: 'CASH', amount: '160.00' }] }), 201);
    const b1 = ok(await api.get(`/dashboard?branchId=${shop.b1}`)).body;
    const b2 = ok(await api.get(`/dashboard?branchId=${shop.b2}`)).body;
    ev.assertEquals(SCENARIO, 'B1 today sales', '160.00', b1.todaySales);
    ev.assertEquals(SCENARIO, 'B2 today sales (no sales)', '0.00', b2.todaySales);
    ev.assertEquals(SCENARIO, 'B1 inventory value', '400.00', b1.inventoryValue); // 500 − 100
    ev.assertEquals(SCENARIO, 'B2 inventory value', '1000.00', b2.inventoryValue);
    await assertBooksReconcile(ctx);
  });
});
