import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, glBalance, ok, openDay, purchase, setupShop, Shop, stockOf } from './scenario.js';

/** Purchasing, weighted-average costing, transfers, adjustments, counts and purchase returns. */
describe('Inventory and purchasing workflows', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    await openDay(ctx, shop.admin, shop.b1);
    await openDay(ctx, shop.admin, shop.b2);
    await openDay(ctx, shop.admin, shop.central);
  });
  afterAll(() => ctx.close());

  it('recalculates the weighted-average cost across purchases, including landed cost', async () => {
    await purchase(ctx, shop.admin, shop, shop.central, [{ productId: shop.rice.id, quantity: '100', unitCost: '70.00' }]);
    expect(await stockOf(ctx, shop.central, shop.rice.id)).toMatchObject({ quantity: '100.000', average_cost: '70.000000' });
    // Second lot: 50 KG at 76 plus 200 freight billed by the vendor → landed 80/KG.
    const p = await purchase(ctx, shop.admin, shop, shop.central, [{ productId: shop.rice.id, quantity: '50', unitCost: '76.00' }], { additionalCost: '200.00' });
    expect(p).toMatchObject({ subtotal: '3800.00', additionalCost: '200.00', total: '4000.00', vendorAmount: '4000.00', purchaseType: 'CENTRAL' });
    expect(p.items[0]).toMatchObject({ allocatedLandedCost: '200.00', totalCost: '4000.00', unitLandedCost: '80.000000' });
    // (100×70 + 50×80) / 150 = 73.333333
    expect(await stockOf(ctx, shop.central, shop.rice.id)).toMatchObject({ quantity: '150.000', average_cost: '73.333333', total_cost: '11000.00' });
    await assertBooksReconcile(ctx);
  });

  it('supports cash purchases with part payment, leaving the rest as vendor payable', async () => {
    const before = Number(ok(await api.get(`/vendors/${shop.vendor.id}`)).body.payableBalance);
    const p = await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.oil.id, quantity: '10', unitCost: '160.00' }], {
      payments: [{ paymentMethodCode: 'BANK', amount: '600.00' }], vendorInvoiceNo: 'VINV-77',
    });
    expect(p).toMatchObject({ total: '1600.00', paidAmount: '600.00' });
    expect(p.payments).toHaveLength(1);
    expect(Number(ok(await api.get(`/vendors/${shop.vendor.id}`)).body.payableBalance)).toBe(before + 1000);
    const over = await api.post('/purchases', {
      branchId: shop.b1, vendorId: shop.vendor.id, items: [{ productId: shop.oil.id, quantity: '1', unitCost: '160' }],
      payments: [{ paymentMethodCode: 'BANK', amount: '500.00' }],
    });
    expect(over.body.code).toBe('PAYMENT_EXCEEDS_TOTAL');
    const ledger = ok(await api.get(`/vendors/${shop.vendor.id}/ledger`)).body;
    expect(ledger.data.slice(0, 2).map((t: { type: string }) => t.type).sort()).toEqual(['PAYMENT', 'PURCHASE']);
    await assertBooksReconcile(ctx);
  });

  let transferId: string;
  it('transfers stock: nothing moves until dispatch, destination grows only at receipt', async () => {
    const t = ok(await api.post('/stock-transfers', {
      fromBranchId: shop.central, toBranchId: shop.b1, items: [{ productId: shop.rice.id, quantity: '60' }], remarks: 'Weekly distribution',
    }), 201).body;
    transferId = t.id;
    expect(t.status).toBe('REQUESTED');
    expect(t.transferNo).toMatch(/^ST-CW-/);
    expect((await stockOf(ctx, shop.central, shop.rice.id)).quantity).toBe('150.000');

    // Dispatch is refused before approval.
    expect((await api.post(`/stock-transfers/${t.id}/dispatch`)).body.code).toBe('INVALID_STATUS');
    ok(await api.post(`/stock-transfers/${t.id}/approve`));

    const dispatched = ok(await api.post(`/stock-transfers/${t.id}/dispatch`)).body;
    expect(dispatched).toMatchObject({ status: 'DISPATCHED', totalCost: '4400.00' }); // 60 × 73.333333
    expect((await stockOf(ctx, shop.central, shop.rice.id)).quantity).toBe('90.000');
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('0.000');
    expect(await glBalance(ctx, 'INVENTORY_IN_TRANSIT')).toBe('4400.00');
    await assertBooksReconcile(ctx); // in-transit stock is out of both branches and out of GL inventory

    const received = ok(await api.post(`/stock-transfers/${t.id}/receive`)).body;
    expect(received.status).toBe('RECEIVED');
    // Source cost basis is carried into the destination.
    expect(await stockOf(ctx, shop.b1, shop.rice.id)).toMatchObject({ quantity: '60.000', total_cost: '4400.00', average_cost: '73.333333' });
    expect(await glBalance(ctx, 'INVENTORY_IN_TRANSIT')).toBe('0.00');
    expect((await api.post(`/stock-transfers/${t.id}/receive`)).status).toBe(409);
    await assertBooksReconcile(ctx);
  });

  it('keeps an auditable transfer history and enforces branch roles in the lifecycle', async () => {
    const movements = ok(await api.get(`/inventory/movements?productId=${shop.rice.id}&type=TRANSFER_OUT`)).body;
    expect(movements.data[0]).toMatchObject({ quantity: '-60.000', referenceType: 'TRANSFER' });
    const actions = (await ctx.ds.query(`SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`, [transferId])) as { action: string }[];
    expect(actions.map((a) => a.action)).toEqual(['TRANSFER_REQUESTED', 'TRANSFER_APPROVED', 'TRANSFER_DISPATCHED', 'TRANSFER_RECEIVED']);

    // A B02 manager may request stock from central, but cannot approve/dispatch for central or receive for B01.
    const b2Manager = await ctx.createUser({ username: 'mgr_b2', role: 'MANAGER', branches: ['B02'] });
    const m = ctx.api(b2Manager);
    const req = ok(await m.post('/stock-transfers', { fromBranchId: shop.central, toBranchId: shop.b2, items: [{ productId: shop.rice.id, quantity: '10' }] }), 201).body;
    expect((await m.post(`/stock-transfers/${req.id}/approve`)).status).toBe(403);
    ok(await api.post(`/stock-transfers/${req.id}/approve`));
    expect((await m.post(`/stock-transfers/${req.id}/dispatch`)).status).toBe(403);
    ok(await api.post(`/stock-transfers/${req.id}/dispatch`));
    ok(await m.post(`/stock-transfers/${req.id}/receive`));
    expect((await stockOf(ctx, shop.b2, shop.rice.id)).quantity).toBe('10.000');
    expect((await m.post('/stock-transfers', { fromBranchId: shop.central, toBranchId: shop.b1, items: [{ productId: shop.rice.id, quantity: '1' }] })).status).toBe(403);
    // Cannot dispatch more than the source holds.
    const big = ok(await api.post('/stock-transfers', { fromBranchId: shop.central, toBranchId: shop.b2, items: [{ productId: shop.rice.id, quantity: '5000' }] }), 201).body;
    ok(await api.post(`/stock-transfers/${big.id}/approve`));
    expect((await api.post(`/stock-transfers/${big.id}/dispatch`)).body.code).toBe('INSUFFICIENT_STOCK');
    ok(await api.post(`/stock-transfers/${big.id}/cancel`, { reason: 'Quantity entered wrongly' }));
    await assertBooksReconcile(ctx);
  });

  it('stock adjustments need approval, then write off at average cost', async () => {
    const manager = await ctx.createUser({ username: 'adj_mgr', role: 'MANAGER', branches: ['B01'] });
    await ctx.setRolePermissions('MANAGER', ['stock_adjustments.view', 'stock_adjustments.create', 'stock_counts.view', 'stock_counts.create', 'stock_counts.approve']);
    const adj = ok(await ctx.api(manager).post('/stock-adjustments', {
      branchId: shop.b1, reason: 'DAMAGE', items: [{ productId: shop.rice.id, quantityDelta: '-3' }], remarks: 'Torn bags',
    }), 201).body;
    expect(adj.status).toBe('PENDING');
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('60.000'); // nothing changes while pending
    expect((await ctx.api(manager).post(`/stock-adjustments/${adj.id}/approve`, {})).status).toBe(403);
    const approved = ok(await api.post(`/stock-adjustments/${adj.id}/approve`, { note: 'Verified' })).body;
    expect(approved.status).toBe('APPROVED');
    expect(approved.totalCost).toBe('-220.00'); // 3 × 73.333333
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('57.000');
    expect(await glBalance(ctx, 'INVENTORY_LOSS')).toBe('220.00');
    // Cannot write off more than exists; a rejected adjustment never touches stock.
    const tooMuch = ok(await ctx.api(manager).post('/stock-adjustments', { branchId: shop.b1, reason: 'LOSS', items: [{ productId: shop.rice.id, quantityDelta: '-999' }] }), 201).body;
    expect((await api.post(`/stock-adjustments/${tooMuch.id}/approve`, {})).body.code).toBe('INSUFFICIENT_STOCK');
    ok(await api.post(`/stock-adjustments/${tooMuch.id}/reject`, { note: 'Wrong quantity' }));
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('57.000');
    await assertBooksReconcile(ctx);
  });

  it('physical stock count posts the differences as an audited adjustment', async () => {
    const count = ok(await api.post('/stock-counts', { branchId: shop.b1 }), 201).body;
    expect(count.status).toBe('DRAFT');
    const line = (id: string) => count.items.find((i: { productId: string }) => i.productId === id);
    expect(line(shop.rice.id).systemQuantity).toBe('57.000');
    expect(line(shop.oil.id).systemQuantity).toBe('10.000');
    // Counted: rice 55 (2 short), oil 11 (1 extra).
    ok(await api.patch(`/stock-counts/${count.id}/items`, { items: [
      { productId: shop.rice.id, countedQuantity: '55' }, { productId: shop.oil.id, countedQuantity: '11' },
    ] }));
    const posted = ok(await api.post(`/stock-counts/${count.id}/post`)).body;
    expect(posted.status).toBe('POSTED');
    expect(posted.adjustmentId).toBeTruthy();
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('55.000');
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe('11.000');
    const adj = ok(await api.get(`/stock-adjustments/${posted.adjustmentId}`)).body;
    expect(adj).toMatchObject({ reason: 'COUNT_DIFFERENCE', status: 'APPROVED' });
    expect(adj.items).toHaveLength(2);
    expect((await api.post(`/stock-counts/${count.id}/post`)).status).toBe(409);
    await assertBooksReconcile(ctx);
  });

  it('purchase return reduces stock and vendor payable, posting any cost variance', async () => {
    const p = await purchase(ctx, shop.admin, shop, shop.b2, [{ productId: shop.oil.id, quantity: '20', unitCost: '150.00' }]);
    const payable = Number(ok(await api.get(`/vendors/${shop.vendor.id}`)).body.payableBalance);
    const ret = ok(await api.post('/purchase-returns', {
      purchaseInvoiceId: p.id, items: [{ purchaseItemId: p.items[0].id, quantity: '5' }], reason: 'Leaking bottles',
    }), 201).body;
    expect(ret).toMatchObject({ total: '750.00', costTotal: '750.00', kind: 'RETURN' });
    expect((await stockOf(ctx, shop.b2, shop.oil.id)).quantity).toBe('15.000');
    expect(Number(ok(await api.get(`/vendors/${shop.vendor.id}`)).body.payableBalance)).toBe(payable - 750);
    expect(ok(await api.get(`/purchases/${p.id}`)).body.status).toBe('PARTIALLY_RETURNED');
    const tooMany = await api.post('/purchase-returns', { purchaseInvoiceId: p.id, items: [{ purchaseItemId: p.items[0].id, quantity: '16' }] });
    expect(tooMany.body.code).toBe('RETURN_EXCEEDS_PURCHASE');
    // A partly returned purchase cannot be cancelled; an untouched one can.
    expect((await api.post(`/purchases/${p.id}/cancel`, { reason: 'Wrong vendor' })).body.code).toBe('HAS_RETURNS');
    const p2 = await purchase(ctx, shop.admin, shop, shop.b2, [{ productId: shop.rice.id, quantity: '5', unitCost: '90.00' }]);
    const cancelled = ok(await api.post(`/purchases/${p2.id}/cancel`, { reason: 'Entered twice' })).body;
    expect(cancelled.kind).toBe('CANCELLATION');
    expect(ok(await api.get(`/purchases/${p2.id}`)).body.status).toBe('CANCELLED');
    await assertBooksReconcile(ctx);
  });

  it('each branch keeps independent stock while the consolidated view sums them', async () => {
    const b1 = ok(await api.get(`/inventory/stock?branchId=${shop.b1}&search=RICE-KG`)).body.data[0];
    const b2 = ok(await api.get(`/inventory/stock?branchId=${shop.b2}&search=RICE-KG`)).body.data[0];
    const cw = ok(await api.get(`/inventory/stock?branchId=${shop.central}&search=RICE-KG`)).body.data[0];
    const all = ok(await api.get('/inventory/stock?consolidated=true&search=RICE-KG')).body.data[0];
    expect(Number(all.quantity)).toBe(Number(b1.quantity) + Number(b2.quantity) + Number(cw.quantity));
    expect(all.branches).toHaveLength(3);
    const low = ok(await api.get(`/inventory/stock?branchId=${shop.b2}&lowStock=true`)).body;
    expect(low.data.every((r: { lowStock: boolean }) => r.lowStock)).toBe(true);
  });

  it('expense approval workflow and reversal by cancellation', async () => {
    ok(await api.put('/settings/expenses.require_approval', { value: true }));
    const clerk = await ctx.createUser({ username: 'clerk', role: 'MANAGER', branches: ['B01'] });
    await ctx.setRolePermissions('MANAGER', ['expenses.view', 'expenses.create', 'expenses.edit']);
    const category = (ok(await api.get('/expense-categories')).body.data as { id: string; name: string }[]).find((c) => c.name === 'Electricity')!;
    const e = ok(await ctx.api(clerk).post('/expenses', { branchId: shop.b1, categoryId: category.id, amount: '900.00', paymentMethodCode: 'BANK', description: 'October bill' }), 201).body;
    expect(e.status).toBe('PENDING');
    const edited = ok(await ctx.api(clerk).patch(`/expenses/${e.id}`, { amount: '950.00' })).body;
    expect(edited.amount).toBe('950.00');
    expect((await ctx.api(clerk).post(`/expenses/${e.id}/approve`)).status).toBe(403);
    const approved = ok(await api.post(`/expenses/${e.id}/approve`)).body;
    expect(approved.status).toBe('APPROVED');
    expect((await ctx.api(clerk).patch(`/expenses/${e.id}`, { amount: '1.00' })).status).toBe(409); // posted → no edits
    const before = (await ctx.ds.query(`SELECT COUNT(*) AS n FROM journal_entries WHERE reference_type = 'EXPENSE'`)) as { n: string }[];
    const cancelled = ok(await api.post(`/expenses/${e.id}/cancel`, { reason: 'Paid by head office' })).body;
    expect(cancelled.status).toBe('CANCELLED');
    // The original journal is untouched; a reversal was added.
    const after = (await ctx.ds.query(`SELECT COUNT(*) AS n FROM journal_entries WHERE reference_type = 'EXPENSE'`)) as { n: string }[];
    expect(after[0].n).toBe(before[0].n);
    const [rev]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM journal_entries WHERE reference_type = 'EXPENSE_REVERSAL'`);
    expect(Number(rev.n)).toBe(1);
    const actions = (await ctx.ds.query(`SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`, [e.id])) as { action: string }[];
    expect(actions.map((a) => a.action)).toEqual(['EXPENSE_CREATED', 'EXPENSE_MODIFIED', 'EXPENSE_POSTED', 'EXPENSE_CANCELLED']);
    await assertBooksReconcile(ctx);
  });

  it('manual journals must balance and are corrected only by reversal', async () => {
    const accounts = ok(await api.get('/accounting/accounts')).body as { id: string; code: string }[];
    const acc = (code: string) => accounts.find((a) => a.code === code)!.id;
    const unbalanced = await api.post('/accounting/journals', { branchId: shop.b1, description: 'Opening bank balance', lines: [
      { accountId: acc('1020'), debit: '5000.00' }, { accountId: acc('3010'), credit: '4000.00' },
    ] });
    expect(unbalanced.status).toBe(409);
    expect(unbalanced.body.code).toBe('JOURNAL_UNBALANCED');
    const group = await api.post('/accounting/journals', { branchId: shop.b1, description: 'To a group account', lines: [
      { accountId: acc('1000'), debit: '10.00' }, { accountId: acc('3010'), credit: '10.00' },
    ] });
    expect(group.body.code).toBe('ACCOUNT_NOT_POSTABLE');
    const entry = ok(await api.post('/accounting/journals', { branchId: shop.b1, description: 'Opening bank balance', lines: [
      { accountId: acc('1020'), debit: '5000.00' }, { accountId: acc('3010'), credit: '5000.00' },
    ] }), 201).body;
    expect(entry.source).toBe('MANUAL');
    const reversal = ok(await api.post(`/accounting/journals/${entry.id}/reverse`, { reason: 'Wrong amount' })).body;
    expect(reversal.reversesEntryId).toBe(entry.id);
    expect((await api.post(`/accounting/journals/${entry.id}/reverse`, { reason: 'Again' })).body.code).toBe('ALREADY_REVERSED');
    const [system]: { id: string }[] = await ctx.ds.query(`SELECT id FROM journal_entries WHERE source = 'SYSTEM' LIMIT 1`);
    expect((await api.post(`/accounting/journals/${system.id}/reverse`, { reason: 'Try' })).body.code).toBe('NOT_REVERSIBLE');
    await assertBooksReconcile(ctx);
  });
});
