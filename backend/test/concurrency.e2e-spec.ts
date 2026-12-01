import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, ok, openDay, purchase, setupShop, Shop, stockOf } from './scenario.js';

/** Concurrency tests (TDS §16): real parallel requests against real row locks. */
describe('Concurrent transactions', () => {
  let ctx: TestCtx;
  let shop: Shop;

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    await openDay(ctx, shop.admin, shop.b1);
  });
  afterAll(() => ctx.close());

  const sale = (body: Record<string, unknown>) => ctx.api(shop.admin).post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, ...body });

  it('two sales competing for the last units: exactly the available quantity is sold', async () => {
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.oil.id, quantity: '5', unitCost: '160' }]);
    // 8 parallel sales of 1 unit each against 5 in stock.
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      sale({ items: [{ productId: shop.oil.id, quantity: '1' }], payments: [{ paymentMethodCode: 'BANK', amount: '180.00' }] })));
    const succeeded = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409);
    expect(succeeded).toHaveLength(5);
    expect(rejected).toHaveLength(3);
    expect(rejected.every((r) => r.body.code === 'INSUFFICIENT_STOCK')).toBe(true);
    expect((await stockOf(ctx, shop.b1, shop.oil.id))).toMatchObject({ quantity: '0.000', total_cost: '0.00' });
    // Invoice numbers are unique and gap-free for the committed sales.
    const numbers = succeeded.map((r) => r.body.invoiceNo as string).sort();
    expect(new Set(numbers).size).toBe(5);
    expect(numbers.map((n) => Number(n.slice(-6)))).toEqual([1, 2, 3, 4, 5]);
    await assertBooksReconcile(ctx);
  });

  it('concurrent due sales near the credit limit never exceed it', async () => {
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '1000', unitCost: '70' }]);
    // Limit 9,000. Six parallel due sales of 25 KG × 80 = 2,000 each → only four can fit.
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      sale({ items: [{ productId: shop.rice.id, quantity: '25' }], payments: [{ paymentMethodCode: 'EMPLOYEE_DUE', amount: '2000.00' }] })));
    const succeeded = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409);
    expect(succeeded).toHaveLength(4);
    expect(rejected.every((r) => r.body.code === 'CREDIT_LIMIT_EXCEEDED')).toBe(true);
    expect(await dueOf(ctx, shop.employee.id)).toBe('8000.00');
    // Rejected sales released their stock: only 4 × 25 KG left the shelf.
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('900.000');
    await assertBooksReconcile(ctx);
  });

  it('duplicate request retries with one idempotency key create a single invoice', async () => {
    const body = {
      items: [{ productId: shop.rice.id, quantity: '2' }], payments: [{ paymentMethodCode: 'BANK', amount: '160.00' }],
      idempotencyKey: 'retry-storm-0001',
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => sale(body)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM sales_invoices WHERE idempotency_key = 'retry-storm-0001'`);
    expect(Number(n)).toBe(1);
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('898.000');
  });

  it('concurrent due collections cannot collect more than is owed', async () => {
    const pay = () => ctx.api(shop.admin).post(`/employees/${shop.employee.id}/due-payments`, { branchId: shop.b1, amount: '3000.00', paymentMethodCode: 'BANK' });
    const results = await Promise.all([pay(), pay(), pay(), pay()]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(2); // 8,000 owed → two × 3,000 fit
    expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'DUE_OVERPAYMENT')).toBe(true);
    expect(await dueOf(ctx, shop.employee.id)).toBe('2000.00');
    const receipts: { receipt_no: string }[] = await ctx.ds.query('SELECT receipt_no FROM due_collections');
    expect(new Set(receipts.map((r) => r.receipt_no)).size).toBe(receipts.length);
    await assertBooksReconcile(ctx);
  });

  it('a day close racing with sales leaves no transaction in the closed day unaccounted', async () => {
    const sales = Array.from({ length: 5 }, () =>
      sale({ items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'BANK', amount: '80.00' }] }));
    const close = ctx.api(shop.admin).post('/day-close/close', { branchId: shop.b1, actualCash: '0.00' });
    const [closed, ...results] = await Promise.all([close, ...sales]);
    ok(closed);
    for (const r of results) expect([201, 409]).toContain(r.status);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.code).toBe('DAY_CLOSED');
    // Whatever committed is inside the stored closing summary.
    const [{ n }]: { n: string }[] = await ctx.ds.query('SELECT COUNT(*) AS n FROM sales_invoices WHERE branch_id = $1', [shop.b1]);
    expect(closed.body.summary.sales.invoices).toBe(Number(n));
    await assertBooksReconcile(ctx);
  });
});
