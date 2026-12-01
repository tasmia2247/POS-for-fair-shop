import { bootTestApp, TestCtx } from './helpers.js';
import { ok, openDay, openSession, purchase, setupShop, Shop } from './scenario.js';

/** Reports, financial statements, dashboard and exports over a small known data set. */
describe('Reports, accounting statements and exports', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  let today: string;

  const rowsOf = async (key: string, query = '') => ok(await api.get(`/reports/${key}${query}`)).body as {
    title: string; columns: { key: string }[]; rows: Record<string, string>[]; totals?: Record<string, string>; subtitle: string;
  };

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    const day = await openDay(ctx, shop.admin, shop.b1, '500.00');
    today = day.businessDate;
    await openSession(ctx, shop.admin, shop.b1);
    // Purchase 100 KG rice @70 and 20 oil @160  → inventory 10,200, payable 10,200.
    await purchase(ctx, shop.admin, shop, shop.b1, [
      { productId: shop.rice.id, quantity: '100', unitCost: '70' }, { productId: shop.oil.id, quantity: '20', unitCost: '160' },
    ]);
    const sale = (items: unknown[], payments: unknown[]) =>
      api.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items, payments }).then((r) => ok(r, 201).body);
    // Sale 1: 10 KG rice (800) cash. COGS 700.
    await sale([{ productId: shop.rice.id, quantity: '10' }], [{ paymentMethodCode: 'CASH', amount: '800.00' }]);
    // Sale 2: 5 oil (900): 400 bank + 500 due. COGS 800.
    const s2 = await sale([{ productId: shop.oil.id, quantity: '5' }], [{ paymentMethodCode: 'BANK', amount: '400.00' }, { paymentMethodCode: 'EMPLOYEE_DUE', amount: '500.00' }]);
    // Return 1 oil from sale 2 (180, cost 160) → reverses due.
    ok(await api.post('/sales-returns', { invoiceId: s2.id, items: [{ invoiceItemId: s2.items[0].id, quantity: '1' }], reason: 'Dented' }), 201);
    // Due collection 100 cash; expense 150 cash; vendor payment 2,000 bank.
    ok(await api.post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '100.00', paymentMethodCode: 'CASH' }), 201);
    const transport = (ok(await api.get('/expense-categories')).body.data as { id: string; name: string }[]).find((c) => c.name === 'Transport')!;
    ok(await api.post('/expenses', { branchId: shop.b1, categoryId: transport.id, amount: '150.00', paymentMethodCode: 'CASH' }), 201);
    ok(await api.post(`/vendors/${shop.vendor.id}/payments`, { branchId: shop.b1, amount: '2000.00', paymentMethodCode: 'BANK' }), 201);
  });
  afterAll(() => ctx.close());

  it('lists the report catalog and runs every report without error', async () => {
    const catalog = ok(await api.get('/reports')).body as { key: string; group: string; title: string }[];
    expect(catalog.length).toBeGreaterThanOrEqual(40);
    for (const group of ['sales', 'employee', 'inventory', 'purchasing', 'financial', 'management']) {
      expect(catalog.some((r) => r.group === group), `group ${group}`).toBe(true);
    }
    for (const r of catalog) {
      const res = await api.get(`/reports/${r.key}`);
      expect(res.status, `report ${r.key}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
      expect(Array.isArray(res.body.rows), r.key).toBe(true);
      expect(res.body.columns.length, r.key).toBeGreaterThan(0);
    }
    expect((await api.get('/reports/no-such-report')).status).toBe(404);
  });

  it('daily sales shows invoices, returns and the tender split', async () => {
    const r = await rowsOf('daily-sales');
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ period: today, invoices: 2, sales: '1700.00', returns: '180.00', net_sales: '1520.00', cash: '800.00', bank_other: '400.00', due: '500.00' });
    expect(r.totals).toMatchObject({ sales: '1700.00', net_sales: '1520.00' });
  });

  it('Profit & Loss = sales − COGS − operating expenses', async () => {
    const r = await rowsOf('profit-loss');
    const amount = (item: string) => r.rows.find((x) => x.item === item)?.amount;
    expect(amount('NET SALES REVENUE')).toBe('1520.00'); // 1700 − 180 returned
    expect(amount('TOTAL COST OF GOODS SOLD')).toBe('1340.00'); // 700 + 800 − 160 returned
    expect(amount('GROSS PROFIT')).toBe('180.00');
    expect(amount('TOTAL OPERATING EXPENSES')).toBe('150.00');
    expect(amount('NET PROFIT')).toBe('30.00');
    const viaAccounting = ok(await api.get('/accounting/profit-loss')).body;
    expect(viaAccounting.rows).toEqual(r.rows);
  });

  it('trial balance balances and the balance sheet equation holds', async () => {
    const tb = await rowsOf('trial-balance');
    expect(tb.totals!.debit).toBe(tb.totals!.credit);
    expect(tb.totals!.name).toBe('Balanced');
    const bs = await rowsOf('balance-sheet');
    const amount = (item: string) => bs.rows.find((x) => x.item === item)?.amount;
    expect(amount('TOTAL ASSETS')).toBe(amount('TOTAL LIABILITIES + EQUITY'));
    expect(bs.rows.some((x) => x.item === 'Balanced')).toBe(true);
    expect(amount('TOTAL LIABILITIES')).toBe('8200.00'); // payable 10,200 − 2,000
    expect(amount('Accumulated profit / (loss) to date')).toBe('30.00');
  });

  it('receivable and payable subledgers reconcile to their GL control accounts', async () => {
    const ar = await rowsOf('accounts-receivable');
    expect(ar.totals!.outstanding).toBe('220.00'); // 500 − 180 − 100
    expect(ar.subtitle).toContain('reconciled');
    const ap = await rowsOf('accounts-payable');
    expect(ap.totals!.outstanding).toBe('8200.00');
    expect(ap.subtitle).toContain('reconciled');
  });

  it('inventory valuation equals the GL inventory and COGS is reproducible from snapshots', async () => {
    const valuation = await rowsOf('inventory-valuation');
    expect(valuation.totals!.stock_value).toBe('8860.00'); // 10,200 − 1,500 + 160
    const tb = await rowsOf('trial-balance');
    expect(tb.rows.find((x) => x.code === '1200')!.debit).toBe('8860.00');
    const cogs = await rowsOf('cogs', '?groupBy=product');
    expect(cogs.rows.find((x) => x.dimension.startsWith('RICE-KG'))).toMatchObject({ revenue: '800.00', cogs: '700.00', gross_profit: '100.00', margin: '12.50' });
    expect(cogs.rows.find((x) => x.dimension.startsWith('OIL-1L'))).toMatchObject({ revenue: '720.00', cogs: '640.00', gross_profit: '80.00' });
    expect(cogs.totals).toMatchObject({ revenue: '1520.00', cogs: '1340.00', gross_profit: '180.00' });
    for (const groupBy of ['day', 'month', 'branch', 'category', 'consolidated']) {
      const g = await rowsOf('cogs', `?groupBy=${groupBy}`);
      expect(g.totals!.cogs, groupBy).toBe('1340.00');
    }
  });

  it('employee due report shows the movement of the employee-level balance', async () => {
    const r = await rowsOf('employee-due');
    expect(r.rows[0]).toMatchObject({ employee_code: 'E100', credit_limit: '9000.00', opening_due: '0.00', new_due: '500.00', collections: '100.00', other: '-180.00', closing_due: '220.00' });
    const limits = await rowsOf('credit-limits');
    expect(limits.rows[0]).toMatchObject({ credit_limit: '9000.00', current_due: '220.00', available_credit: '8780.00' });
    const aging = await rowsOf('receivable-aging');
    expect(aging.rows[0]).toMatchObject({ d0_30: '220.00', total: '220.00' });
  });

  it('cash flow ties opening to closing cash and bank', async () => {
    const r = await rowsOf('cash-flow');
    const net = (item: string) => r.rows.find((x) => x.item === item)?.net;
    expect(net('Receipts from sales')).toBe('1200.00'); // 800 cash + 400 bank
    expect(net('Employee due collections')).toBe('100.00');
    expect(net('Operating expenses paid')).toBe('-150.00');
    expect(net('Payments to vendors')).toBe('-2000.00');
    expect(net('Opening cash balances')).toBe('500.00');
    expect(net('Cash and bank at end of period')).toBe('-350.00'); // bank overdrawn: no opening bank balance was posted
  });

  it('daily business summary and dashboard reflect the same figures', async () => {
    const summary = await rowsOf('daily-summary', `?branchId=${shop.b1}`);
    const value = (measure: string) => summary.rows.find((x) => x.measure === measure)?.value;
    expect(value('Total invoices')).toBe('2');
    expect(value('Total sales')).toBe('1700.00');
    expect(value('Closing due')).toBe('220.00');
    expect(value('Total expenses')).toBe('150.00');
    expect(value('Closing stock')).toBe('8860.00');
    expect(value('Expected closing cash')).toBe('1250.00'); // 500 + 800 + 100 − 150
    const dash = ok(await api.get('/dashboard')).body;
    expect(dash).toMatchObject({
      todaySales: '1520.00', todayInvoices: 2, employeeDue: '220.00', vendorPayable: '8200.00', inventoryValue: '8860.00',
      monthGrossProfit: '180.00', monthExpenses: '150.00', monthNetProfit: '30.00',
    });
    expect(dash.branchPerformance.find((b: { code: string }) => b.code === 'B01').invoices).toBe(2);
  });

  it('exports reports to CSV, Excel and PDF', async () => {
    const csv = await api.get('/reports/invoice-register/export?format=csv');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="invoice-register.*\.csv"/);
    expect(csv.text).toContain('Invoice No');
    expect(csv.text).toContain('SI-B01-');
    const xlsx = await api.get('/reports/current-stock/export?format=xlsx').buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(xlsx.status).toBe(200);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK'); // xlsx is a zip container
    const pdf = await api.get('/reports/profit-loss/export?format=pdf').buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await api.get('/reports/profit-loss/export?format=exe')).status).toBe(400);
  });

  it('neutralises spreadsheet formula injection in exported text', async () => {
    const units = ok(await api.get('/units?pageSize=100')).body.data as { id: string; name: string }[];
    const categories = ok(await api.get('/categories?pageSize=100')).body.data as { id: string }[];
    ok(await api.post('/products', { sku: 'INJ-1', name: '=HYPERLINK("http://evil","x")', categoryId: categories[0].id, unitId: units[0].id, mrp: '1', sellingPrice: '1', purchaseCost: '1' }), 201);
    ok(await api.post('/stock-adjustments', { branchId: shop.b1, reason: 'OPENING_STOCK', items: [{ productId: (ok(await api.get('/products?code=INJ-1')).body.data[0] as { id: string }).id, quantityDelta: '1', unitCost: '1' }] }), 201);
    const csv = await api.get(`/reports/current-stock/export?format=csv&branchId=${shop.b1}`);
    expect(csv.text).toContain(`"'=HYPERLINK`);
    expect(csv.text).not.toMatch(/,=HYPERLINK/);
  });
});
