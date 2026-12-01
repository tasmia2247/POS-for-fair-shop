import { addDays, businessDateIn } from '../src/common/business-date.js';
import { ean13CheckDigit } from '../src/products/products.controller.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, glBalance, ok, openDay, purchase, setupShop, Shop, stockOf } from './scenario.js';

type Api = ReturnType<TestCtx['api']>;
interface Lot { lotId: string; lotNo: string; expiryDate: string | null; quantity: string; expired: boolean; isDefault: boolean; unitCost?: string }

/**
 * Product master (Product ID, MRP / Sale Price / Cost Price, optional tax), barcodes
 * (existing, additional, generated), scanner lookup, lot-wise stock with expiry, MRP savings
 * and invoice comments — with the accounting kept in step.
 */
describe('Products, barcodes, lots, savings and invoice comments', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let admin: Api;
  let sales: Api;
  let manager: Api;
  let today: string;
  let categoryId: string;
  let pieceId: string;
  let n = 0;

  const newProduct = async (over: Record<string, unknown> = {}) => {
    n += 1;
    const body = { sku: `T-${n}`, name: `Test product ${n}`, categoryId, unitId: pieceId, mrp: '120.00', sellingPrice: '100.00', purchaseCost: '80.00', ...over };
    return { ...(ok(await admin.post('/products', body), 201).body as { id: string; productCode: string; barcode: string | null }), sku: body.sku };
  };
  const get = async (api: Api, url: string) => ok(await api.get(url)).body;
  const sale = (api: Api, items: unknown[], payments: unknown[] = [], extra: Record<string, unknown> = {}) =>
    api.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, items, payments, ...extra });
  const receive = (productId: string, quantity: string, unitCost: string, lot: Record<string, unknown> = {}, branchId = shop.b1) =>
    purchase(ctx, shop.admin, shop, branchId, [{ productId, quantity, unitCost, ...lot } as never]);
  const lotQty = async (branchId: string, productId: string): Promise<Record<string, string>> => {
    const rows: { lot_no: string; quantity: string }[] = await ctx.ds.query(
      `SELECT l.lot_no, ls.quantity FROM lot_stocks ls JOIN product_lots l ON l.id = ls.lot_id WHERE ls.branch_id = $1 AND ls.product_id = $2 AND ls.quantity > 0 ORDER BY l.lot_no`,
      [branchId, productId]);
    return Object.fromEntries(rows.map((r) => [r.lot_no, r.quantity]));
  };
  const lookup = (api: Api, code: string, branchId = shop.b1) => api.get(`/products/lookup?code=${encodeURIComponent(code)}&branchId=${branchId}`);
  const lotsAddUp = async () => {
    const [{ bad }]: { bad: string }[] = await ctx.ds.query(
      `SELECT COUNT(*) AS bad FROM branch_stocks bs
        WHERE bs.quantity <> COALESCE((SELECT SUM(quantity) FROM lot_stocks ls WHERE ls.branch_id = bs.branch_id AND ls.product_id = bs.product_id), 0)`);
    expect(bad, 'lots add up to branch stock everywhere').toBe('0');
  };
  const journalOf = (referenceType: string, referenceId: string) => ctx.ds.query(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id WHERE j.reference_type = $1 AND j.reference_id = $2 ORDER BY l.line_no`,
    [referenceType, referenceId]) as Promise<{ code: string; debit: string; credit: string }[]>;

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    admin = ctx.api(shop.admin);
    sales = ctx.api(await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] }));
    manager = ctx.api(await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] }));
    today = businessDateIn(ctx.branches.B01.timezone);
    categoryId = (ok(await admin.get('/categories?pageSize=100')).body.data as { id: string; name: string }[]).find((c) => c.name === 'Other')!.id;
    pieceId = (ok(await admin.get('/units?pageSize=100')).body.data as { id: string; name: string }[]).find((u) => u.name === 'Piece')!.id;
    await openDay(ctx, shop.admin, shop.b1);
    await openDay(ctx, shop.admin, shop.b2);
    await receive(shop.rice.id, '100', '70');
    await receive(shop.oil.id, '20', '160');
  });
  afterAll(() => ctx.close());

  // ------------------------------------------------------------------ 1. product master and prices

  it('a product needs MRP, Sale Price and Cost Price — all positive, sale price never above MRP', async () => {
    const base = { sku: 'PRICE-1', name: 'Price test', categoryId, unitId: pieceId };
    const missing = await admin.post('/products', { ...base, sellingPrice: '100', purchaseCost: '80' });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body.details)).toContain('mrp');
    expect((await admin.post('/products', { ...base, mrp: '120', sellingPrice: '100' })).status).toBe(400); // cost price missing
    for (const [body, code] of [
      [{ mrp: '120', sellingPrice: '100', purchaseCost: '0' }, 'INVALID_PRICE'],
      [{ mrp: '0', sellingPrice: '0', purchaseCost: '80' }, 'INVALID_PRICE'],
      [{ mrp: '100', sellingPrice: '100.01', purchaseCost: '80' }, 'SALE_PRICE_ABOVE_MRP'],
    ] as const) {
      const res = await admin.post('/products', { ...base, ...body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.code).toBe(code);
    }
    expect((await admin.post('/products', { ...base, mrp: '-5', sellingPrice: '100', purchaseCost: '80' })).status).toBe(400);

    const created = ok(await admin.post('/products', { ...base, mrp: '120.00', sellingPrice: '100.00', purchaseCost: '80.00', reorderLevel: '5' }), 201).body;
    expect(created.productCode).toMatch(/^P\d{6}$/);
    const p = await get(admin, `/products/${created.id}`);
    // The three prices are stored independently.
    expect(p).toMatchObject({ productCode: created.productCode, sku: 'PRICE-1', mrp: '120.00', sellingPrice: '100.00', purchaseCost: '80.00', status: 'ACTIVE', taxType: null, trackLots: false });
    const second = await newProduct();
    expect(second.productCode).not.toBe(created.productCode);

    // Editing one price leaves the others alone, and is audited with before and after.
    ok(await admin.patch(`/products/${created.id}`, { mrp: '130.00' }));
    expect(await get(admin, `/products/${created.id}`)).toMatchObject({ mrp: '130.00', sellingPrice: '100.00', purchaseCost: '80.00' });
    expect((await admin.patch(`/products/${created.id}`, { sellingPrice: '131.00' })).body.code).toBe('SALE_PRICE_ABOVE_MRP');
    const [audit]: { before_json: Record<string, string>; after_json: Record<string, string> }[] = await ctx.ds.query(
      `SELECT before_json, after_json FROM audit_logs WHERE action = 'PRICE_CHANGED' AND entity_id = $1`, [created.id]);
    expect(audit).toMatchObject({ before_json: { mrp: '120.00' }, after_json: { mrp: '130.00' } });
    // The database itself refuses a sale price above MRP or a negative price.
    await expect(ctx.ds.query(`UPDATE products SET selling_price = mrp + 1 WHERE id = $1`, [created.id])).rejects.toThrow(/chk_products_mrp/);
    await expect(ctx.ds.query(`UPDATE products SET purchase_cost = -1 WHERE id = $1`, [created.id])).rejects.toThrow(/chk_products_prices/);
  });

  it('products can be found by Product ID, SKU, name or barcode, filtered, and deactivated only with permission', async () => {
    const p = await newProduct({ sku: 'FIND-ME', name: 'Findable Biscuit', barcode: '8901234500011' });
    for (const term of [p.productCode, 'find-me', 'Findable', '8901234500011']) {
      const found = await get(admin, `/products?search=${encodeURIComponent(term)}`);
      expect(found.data.map((x: { id: string }) => x.id), term).toContain(p.id);
    }
    expect((await get(admin, `/products?code=${p.productCode}`)).data).toHaveLength(1);
    expect((await get(admin, `/products?categoryId=${categoryId}&status=ACTIVE&pageSize=200`)).data.some((x: { id: string }) => x.id === p.id)).toBe(true);
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.edit']);
    expect((await manager.patch(`/products/${p.id}`, { status: 'INACTIVE' })).status).toBe(403);
    ok(await manager.patch(`/products/${p.id}`, { name: 'Findable Biscuit 100 g' }));
    ok(await admin.patch(`/products/${p.id}`, { status: 'INACTIVE' }));
    expect((await get(admin, `/products?status=INACTIVE&search=FIND-ME`)).data[0]).toMatchObject({ name: 'Findable Biscuit 100 g', status: 'INACTIVE' });
    expect((await get(admin, `/products?status=ACTIVE&search=FIND-ME`)).data).toHaveLength(0);
  });

  // ------------------------------------------------------------------ 2 & 3. tax

  it('tax is optional: no rate is invented, and a configured tax needs both a type and a valid rate', async () => {
    const plain = await newProduct();
    expect(await get(admin, `/products/${plain.id}`)).toMatchObject({ taxType: null, vatRate: '0.0000' });
    const base = { name: 'Tax test', categoryId, unitId: pieceId, mrp: '120', sellingPrice: '100', purchaseCost: '80' };
    expect((await admin.post('/products', { ...base, sku: 'TAX-A', vatRate: '5' })).body.code).toBe('TAX_TYPE_REQUIRED');
    expect((await admin.post('/products', { ...base, sku: 'TAX-A', taxType: 'VAT' })).body.code).toBe('INVALID_TAX_RATE');
    expect((await admin.post('/products', { ...base, sku: 'TAX-A', taxType: 'VAT', vatRate: '100.5' })).body.code).toBe('INVALID_TAX_RATE');
    expect((await admin.post('/products', { ...base, sku: 'TAX-A', taxType: 'GST', vatRate: '5' })).status).toBe(400);
    // Configuring tax is a separate permission.
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.create', 'products.edit', 'products.price_edit', 'products.cost_view']);
    expect((await manager.post('/products', { ...base, sku: 'TAX-M', taxType: 'VAT', vatRate: '5' })).status).toBe(403);
    ok(await manager.post('/products', { ...base, sku: 'TAX-M' }), 201);
    expect((await manager.patch(`/products/${plain.id}`, { taxType: 'VAT', vatRate: '5' })).status).toBe(403);
    // Enable, change and disable.
    ok(await admin.patch(`/products/${plain.id}`, { taxType: 'VAT', vatRate: '5' }));
    expect(await get(admin, `/products/${plain.id}`)).toMatchObject({ taxType: 'VAT', vatRate: '5.0000' });
    ok(await admin.patch(`/products/${plain.id}`, { taxType: null }));
    expect(await get(admin, `/products/${plain.id}`)).toMatchObject({ taxType: null, vatRate: '0.0000' });
    await expect(ctx.ds.query(`UPDATE products SET vat_rate = 5 WHERE id = $1`, [plain.id])).rejects.toThrow(/chk_products_tax/);
  });

  it('tax is calculated on the server, shown separately, posted to the tax liability and frozen on the invoice line', async () => {
    const p = await newProduct({ mrp: '120.00', sellingPrice: '100.00', purchaseCost: '60.00', taxType: 'VAT', vatRate: '7.5' });
    await receive(p.id, '10', '60');
    const inv = ok(await sale(admin, [{ productId: p.id, quantity: '2', discount: '10.00' }], [{ paymentMethodCode: 'CASH', amount: '204.25' }], { expectedTotal: '204.25' }), 201).body;
    // Tax-exclusive: 2 × 100 − 10 = 190 net; 7.5% of 190 = 14.25 on top.
    expect(inv).toMatchObject({ subtotal: '200.00', discountTotal: '10.00', taxTotal: '14.25', total: '204.25', paidAmount: '204.25', dueAmount: '0.00' });
    expect(inv.items[0]).toMatchObject({ taxType: 'VAT', taxRate: '7.5000', taxAmount: '14.25', netAmount: '190.00', lineTotal: '204.25', unitPrice: '100.00', mrp: '120.00' });
    expect(await journalOf('SALE', inv.id)).toEqual([
      { code: '1010', debit: '204.25', credit: '0.00' },
      { code: '4010', debit: '0.00', credit: '190.00' },
      { code: '2020', debit: '0.00', credit: '14.25' },
      { code: '5010', debit: '120.00', credit: '0.00' },
      { code: '1200', debit: '0.00', credit: '120.00' },
    ]);
    // A wrong client total is refused rather than silently corrected.
    expect((await sale(admin, [{ productId: p.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '100.00' }], { expectedTotal: '100.00' })).body.code).toBe('TOTAL_CHANGED');

    // Changing the product afterwards never changes the invoice already issued.
    ok(await admin.patch(`/products/${p.id}`, { taxType: 'SD', vatRate: '10', mrp: '150.00', sellingPrice: '130.00' }));
    const again = await get(admin, `/sales/${inv.id}`);
    expect(again.items[0]).toMatchObject({ taxType: 'VAT', taxRate: '7.5000', taxAmount: '14.25', unitPrice: '100.00', mrp: '120.00', mrpSavings: '50.00' });
    expect(again).toMatchObject({ taxTotal: '14.25', total: '204.25', savingsTotal: '50.00' });
    const next = ok(await sale(admin, [{ productId: p.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '143.00' }]), 201).body;
    expect(next.items[0]).toMatchObject({ taxType: 'SD', taxRate: '10.0000', taxAmount: '13.00', unitPrice: '130.00', mrp: '150.00' });

    // Returns reverse the tax at the rate the line was sold at, to the paisa.
    const first = ok(await admin.post('/sales-returns', { invoiceId: inv.id, items: [{ invoiceItemId: inv.items[0].id, quantity: '1' }] }), 201).body;
    expect(first).toMatchObject({ netTotal: '95.00', taxTotal: '7.13', total: '102.13' });
    const rest = ok(await admin.post('/sales-returns', { invoiceId: inv.id, items: [{ invoiceItemId: inv.items[0].id, quantity: '1' }] }), 201).body;
    expect(rest).toMatchObject({ netTotal: '95.00', taxTotal: '7.12', total: '102.12' });
    expect(await glBalance(ctx, 'VAT_PAYABLE')).toBe('-13.00'); // only the second invoice's tax remains owed
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 4–7. barcodes and lookup

  it('a scanned barcode, a typed SKU or a Product ID resolves to the product with its stock at the branch', async () => {
    const byBarcode = ok(await lookup(sales, '8900000000024')).body;
    expect(byBarcode).toMatchObject({ matchedBy: 'BARCODE', stockQuantity: '20.000', sellableQuantity: '20.000' });
    expect(byBarcode.product).toMatchObject({ id: shop.oil.id, sku: 'OIL-1L', sellingPrice: '180.00', mrp: '180.00', trackLots: false });
    expect(byBarcode.matchedBarcode).toMatchObject({ barcode: '8900000000024', kind: 'MANUFACTURER' });
    expect(ok(await lookup(sales, 'oil-1l')).body).toMatchObject({ matchedBy: 'SKU', product: { id: shop.oil.id } });
    expect(ok(await lookup(sales, byBarcode.product.productCode)).body).toMatchObject({ matchedBy: 'PRODUCT_ID', product: { id: shop.oil.id } });
    // What the scan identified is what gets sold.
    const inv = ok(await sale(sales, [{ productId: byBarcode.product.id, quantity: '1', unitPrice: byBarcode.product.sellingPrice }], [{ paymentMethodCode: 'CASH', amount: '180.00' }]), 201).body;
    expect(inv.items[0]).toMatchObject({ sku: 'OIL-1L', quantity: '1.000' });
    expect((await stockOf(ctx, shop.b1, shop.oil.id)).quantity).toBe('19.000');
  });

  it('additional barcodes for the same product, flavour or variant all resolve to that product', async () => {
    const p = await newProduct({ sku: 'JUICE-200', name: 'Fruit Juice 200 ml', barcode: '8901234500028', additionalBarcodes: [{ barcode: '8901234500035', label: 'Mango' }] });
    const added = ok(await admin.post(`/products/${p.id}/barcodes`, { barcode: '8901234500042', label: 'Orange' }), 201).body;
    expect(added).toMatchObject({ barcode: '8901234500042', kind: 'ADDITIONAL', label: 'Orange', isPrimary: false });
    const list = await get(admin, `/products/${p.id}/barcodes`);
    expect(list.map((b: { barcode: string; isPrimary: boolean; label: string | null }) => [b.barcode, b.isPrimary, b.label])).toEqual([
      ['8901234500028', true, null], ['8901234500035', false, 'Mango'], ['8901234500042', false, 'Orange'],
    ]);
    for (const [code, label] of [['8901234500028', null], ['8901234500035', 'Mango'], ['8901234500042', 'Orange']] as const) {
      const hit = ok(await lookup(sales, code)).body;
      expect(hit.product.id, code).toBe(p.id);
      expect(hit.matchedBarcode.label).toBe(label);
    }
    expect((await get(admin, `/products?search=8901234500042`)).data.map((x: { id: string }) => x.id)).toEqual([p.id]);
    expect((await get(admin, `/products?code=8901234500035`)).data[0].barcodes).toHaveLength(3);
    // Another barcode can become the primary one; the product row follows.
    ok(await admin.patch(`/product-barcodes/${added.id}`, { isPrimary: true, label: 'Orange 200 ml' }));
    expect(await get(admin, `/products/${p.id}`)).toMatchObject({ barcode: '8901234500042' });
    // Removing a barcode makes it unknown again; removing the primary promotes the oldest remaining one.
    ok(await admin.delete(`/product-barcodes/${added.id}`));
    expect((await lookup(sales, '8901234500042')).status).toBe(404);
    expect(await get(admin, `/products/${p.id}`)).toMatchObject({ barcode: '8901234500028' });
  });

  it('generates unique in-house barcodes and refuses duplicates and invalid codes, also at database level', async () => {
    const p = await newProduct({ name: 'Local Pickle Jar' });
    expect(p.barcode).toBeNull();
    const g1 = ok(await admin.post(`/products/${p.id}/barcodes/generate`, {}), 201).body;
    const g2 = ok(await admin.post(`/products/${p.id}/barcodes/generate`, { label: 'Large jar' }), 201).body;
    for (const g of [g1, g2]) {
      expect(g.barcode).toMatch(/^20\d{11}$/); // EAN-13 in the in-store range
      expect(g.barcode[12]).toBe(ean13CheckDigit(g.barcode.slice(0, 12)));
      expect(g.kind).toBe('INTERNAL');
    }
    expect(g1.barcode).not.toBe(g2.barcode);
    expect(g1.isPrimary).toBe(true); // the first barcode of a product becomes its primary one
    expect(ok(await lookup(sales, g1.barcode)).body.product.id).toBe(p.id);
    const auto = await newProduct({ generateBarcode: true });
    expect(auto.barcode).toMatch(/^20\d{11}$/);

    const other = await newProduct();
    const dup = await admin.post(`/products/${other.id}/barcodes`, { barcode: g1.barcode });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: 'DUPLICATE_BARCODE', message: expect.stringContaining('Local Pickle Jar') });
    expect((await admin.post(`/products/${other.id}/barcodes`, { barcode: 'OIL-1L' })).body.code).toBe('DUPLICATE_BARCODE'); // another product's SKU
    expect((await admin.post('/products', { sku: 'DUP-BC', name: 'Dup', categoryId, unitId: pieceId, mrp: '10', sellingPrice: '10', purchaseCost: '8', barcode: '8900000000017' })).body.code).toBe('DUPLICATE_BARCODE');
    expect((await admin.post('/products', { sku: g2.barcode, name: 'Sku clash', categoryId, unitId: pieceId, mrp: '10', sellingPrice: '10', purchaseCost: '8' })).body.code).toBe('DUPLICATE_SKU');
    expect((await admin.patch(`/products/${other.id}`, { barcode: g2.barcode })).body.code).toBe('DUPLICATE_BARCODE');
    for (const bad of ['ab', 'has space', 'bad!code', 'x'.repeat(61)]) {
      expect((await admin.post(`/products/${other.id}/barcodes`, { barcode: bad })).status, bad).toBe(400);
    }
    await expect(ctx.ds.query(`INSERT INTO product_barcodes (product_id, barcode) VALUES ($1, $2)`, [other.id, g1.barcode])).rejects.toThrow(/uq_product_barcodes_barcode/);
    // Managing barcodes is its own permission.
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.edit']);
    expect((await manager.post(`/products/${other.id}/barcodes`, { barcode: '8901234500059' })).status).toBe(403);
    expect((await manager.post(`/products/${other.id}/barcodes/generate`, {})).status).toBe(403);
    expect((await manager.patch(`/products/${other.id}`, { barcode: '8901234500059' })).status).toBe(403);
    expect((await manager.delete(`/product-barcodes/${g2.id}`)).status).toBe(403);
    // Product IDs and generated barcodes stay unique when products are created at the same moment.
    const many = await Promise.all(Array.from({ length: 6 }, (_, i) => admin.post('/products', {
      sku: `RACE-${i}`, name: `Race ${i}`, categoryId, unitId: pieceId, mrp: '10', sellingPrice: '10', purchaseCost: '8', generateBarcode: true,
    })));
    expect(many.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(new Set(many.map((r) => r.body.productCode)).size).toBe(6);
    expect(new Set(many.map((r) => r.body.barcode)).size).toBe(6);
  });

  it('unknown barcodes, inactive products and products without stock at the branch are reported clearly', async () => {
    const unknown = await lookup(sales, '0000000000000');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ code: 'UNKNOWN_BARCODE', message: expect.stringContaining('0000000000000') });
    const inactive = await newProduct({ barcode: '8901234500066' });
    ok(await admin.patch(`/products/${inactive.id}`, { status: 'INACTIVE' }));
    const off = await lookup(sales, '8901234500066');
    expect(off.status).toBe(409);
    expect(off.body.code).toBe('PRODUCT_INACTIVE');
    expect((await sale(sales, [{ productId: inactive.id, quantity: '1' }])).body.code).toBe('PRODUCT_INACTIVE');
    // Known and active, but stocked only at the other branch.
    const elsewhere = await newProduct({ barcode: '8901234500073' });
    await receive(elsewhere.id, '5', '80', {}, shop.b2);
    expect(ok(await lookup(sales, '8901234500073')).body).toMatchObject({ stockQuantity: '0.000', sellableQuantity: '0.000', lots: [] });
    const noStock = await sale(sales, [{ productId: elsewhere.id, quantity: '1' }]);
    expect(noStock.status).toBe(409);
    expect(noStock.body).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { available: '0.000', requested: '1.000' } });
    // The other branch's stock is not this user's to see.
    expect((await lookup(sales, '8901234500073', shop.b2)).status).toBe(403);
    expect(ok(await lookup(admin, '8901234500073', shop.b2)).body.stockQuantity).toBe('5.000');
  });

  it('repeated and rapid scans of one barcode always resolve the same product, and the scanned quantity is what is sold', async () => {
    const hits = await Promise.all(Array.from({ length: 25 }, () => lookup(sales, '8900000000017')));
    expect(hits.every((h) => h.status === 200 && h.body.product.id === shop.rice.id)).toBe(true);
    const before = Number((await stockOf(ctx, shop.b1, shop.rice.id)).quantity);
    // Three scans of the same item are one cart line of quantity 3.
    const inv = ok(await sale(sales, [{ productId: shop.rice.id, quantity: '3', unitPrice: '80.00' }], [{ paymentMethodCode: 'CASH', amount: '240.00' }]), 201).body;
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0].quantity).toBe('3.000');
    expect(Number((await stockOf(ctx, shop.b1, shop.rice.id)).quantity)).toBe(before - 3);
    // The same product on two lines without lots is refused rather than guessed.
    expect((await sale(sales, [{ productId: shop.rice.id, quantity: '1' }, { productId: shop.rice.id, quantity: '2' }])).body.code).toBe('DUPLICATE_LINES');
  });

  // ------------------------------------------------------------------ 9. lots

  let lotted: { id: string; sku: string };
  let purchaseA: { id: string; items: { id: string; lotNo: string | null; expiryDate: string | null }[] };
  let purchaseB: typeof purchaseA;
  const lots = async (api: Api = sales) => (ok(await lookup(api, lotted.sku)).body.lots as Lot[]);
  const lot = async (lotNo: string) => (await lots(admin)).find((l) => l.lotNo === lotNo)!;

  it('lot-tracked products are received into named lots with an expiry date that is never guessed', async () => {
    lotted = await newProduct({ sku: 'YOG-200', name: 'Yoghurt 200 g', mrp: '60.00', sellingPrice: '55.00', purchaseCost: '40.00', trackLots: true, trackExpiry: true });
    expect(await get(admin, `/products/${lotted.id}`)).toMatchObject({ trackLots: true, trackExpiry: true });
    const noExpiry = await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items: [{ productId: lotted.id, quantity: '5', unitCost: '40', lotNo: 'A1' }] });
    expect(noExpiry.body.code).toBe('EXPIRY_REQUIRED');
    const expired = await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items: [{ productId: lotted.id, quantity: '5', unitCost: '40', lotNo: 'A1', expiryDate: addDays(today, -1) }] });
    expect(expired.body.code).toBe('LOT_EXPIRED');
    const notTracked = await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items: [{ productId: shop.rice.id, quantity: '5', unitCost: '70', lotNo: 'A1' }] });
    expect(notTracked.body.code).toBe('LOT_NOT_TRACKED');
    expect(await lotQty(shop.b1, lotted.id)).toEqual({});

    purchaseA = await receive(lotted.id, '5', '40', { lotNo: 'a1', expiryDate: addDays(today, 10) });
    purchaseB = await receive(lotted.id, '5', '42', { lotNo: 'B2', expiryDate: addDays(today, 40) });
    expect(purchaseA.items[0]).toMatchObject({ lotNo: 'A1', expiryDate: addDays(today, 10) });
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ A1: '5.000', B2: '5.000' });
    // Receiving more into an existing lot cannot change its expiry.
    const clash = await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items: [{ productId: lotted.id, quantity: '1', unitCost: '40', lotNo: 'A1', expiryDate: addDays(today, 99) }] });
    expect(clash.body.code).toBe('LOT_EXPIRY_MISMATCH');
    // Stock that is not lot-tracked sits in the product's default lot, with no expiry.
    expect(await lotQty(shop.b1, shop.rice.id)).toEqual({ DEFAULT: (await stockOf(ctx, shop.b1, shop.rice.id)).quantity });
    await lotsAddUp();
    await assertBooksReconcile(ctx);
  });

  it('the invoice asks for the lot, sells from exactly that lot and never lets a lot go negative', async () => {
    const offered = await lots();
    // First expiry first; lot number, branch stock and expiry are shown. Cost is not shown to a salesman.
    expect(offered.map((l) => [l.lotNo, l.quantity, l.expiryDate, l.expired])).toEqual([
      ['A1', '5.000', addDays(today, 10), false], ['B2', '5.000', addDays(today, 40), false],
    ]);
    expect(offered[0].unitCost).toBeUndefined();
    expect((await lots(admin))[0].unitCost).toBe('40.000000');

    const ambiguous = await sale(sales, [{ productId: lotted.id, quantity: '1' }]);
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.code).toBe('LOT_SELECTION_REQUIRED');
    expect(ambiguous.body.details.lots.map((l: { lotNo: string }) => l.lotNo)).toEqual(['A1', 'B2']);

    const b2 = offered[1];
    const inv = ok(await sale(sales, [{ productId: lotted.id, quantity: '2', lotId: b2.lotId }], [{ paymentMethodCode: 'CASH', amount: '110.00' }]), 201).body;
    expect(inv.items[0]).toMatchObject({ lotId: b2.lotId, lotNo: 'B2', lotExpiry: addDays(today, 40), quantity: '2.000' });
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ A1: '5.000', B2: '3.000' });
    const [move]: { lot_id: string; quantity: string; total_cost: string }[] = await ctx.ds.query(
      `SELECT lot_id, quantity, total_cost FROM stock_movements WHERE reference_id = $1`, [inv.id]);
    // COGS is the branch weighted-average cost (5 × 40 + 5 × 42) / 10 = 41, whichever lot is sold.
    expect(move).toEqual({ lot_id: b2.lotId, quantity: '-2.000', total_cost: '-82.00' });

    // More than the lot holds is refused even though the branch has enough in total.
    const tooMany = await sale(sales, [{ productId: lotted.id, quantity: '6', lotId: offered[0].lotId }]);
    expect(tooMany.status).toBe(409);
    expect(tooMany.body).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { available: '5.000', requested: '6.000' } });
    // One line per lot is fine; the same lot twice is not.
    const split = ok(await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: offered[0].lotId }, { productId: lotted.id, quantity: '1', lotId: b2.lotId }], [{ paymentMethodCode: 'CASH', amount: '110.00' }]), 201).body;
    expect(split.items.map((i: { lotNo: string }) => i.lotNo)).toEqual(['A1', 'B2']);
    expect((await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: b2.lotId }, { productId: lotted.id, quantity: '1', lotId: b2.lotId }])).body.code).toBe('DUPLICATE_LINES');
    const foreign = (ok(await lookup(admin, 'RICE-KG')).body.lots as Lot[])[0];
    expect((await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: foreign.lotId }])).body.code).toBe('INSUFFICIENT_STOCK'); // a lot of another product
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ A1: '4.000', B2: '2.000' });
    // A return puts the goods back into the lot they came from.
    ok(await admin.post('/sales-returns', { invoiceId: inv.id, items: [{ invoiceItemId: inv.items[0].id, quantity: '1' }] }), 201);
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ A1: '4.000', B2: '3.000' });
    await lotsAddUp();
    await assertBooksReconcile(ctx);
  });

  it('an expired lot cannot be sold while expiry control is on', async () => {
    const a1 = await lot('A1');
    // Correcting a lot's expiry needs its own permission and is audited.
    expect((await sales.patch(`/inventory/lots/${a1.lotId}`, { expiryDate: addDays(today, -1) })).status).toBe(403);
    ok(await admin.patch(`/inventory/lots/${a1.lotId}`, { expiryDate: addDays(today, -1), note: 'Date misread at receipt' }));
    const [{ n: audited }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'LOT_UPDATED' AND entity_id = $1`, [a1.lotId]);
    expect(audited).toBe('1');

    const seen = ok(await lookup(sales, lotted.sku)).body;
    expect(seen).toMatchObject({ stockQuantity: '7.000', sellableQuantity: '3.000', blockExpired: true });
    expect(seen.lots.map((l: Lot) => [l.lotNo, l.expired])).toEqual([['A1', true], ['B2', false]]);
    const blocked = await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: a1.lotId }]);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('LOT_EXPIRED');
    // With one sellable lot left there is nothing to choose: it is taken automatically.
    const auto = ok(await sale(sales, [{ productId: lotted.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '55.00' }]), 201).body;
    expect(auto.items[0].lotNo).toBe('B2');
    expect((await sale(sales, [{ productId: lotted.id, quantity: '3' }])).body).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { available: '2.000' } });
    // Expiry control is a setting; switching it off allows the sale, switching it back on blocks it again.
    ok(await admin.put('/settings/inventory.block_expired_sales', { value: false }));
    ok(await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: a1.lotId }], [{ paymentMethodCode: 'CASH', amount: '55.00' }]), 201);
    ok(await admin.put('/settings/inventory.block_expired_sales', { value: true }));
    expect((await sale(sales, [{ productId: lotted.id, quantity: '1', lotId: a1.lotId }])).body.code).toBe('LOT_EXPIRED');
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ A1: '3.000', B2: '2.000' });
  });

  it('transfers, purchase returns, adjustments and stock counts keep lot stock and valuation consistent', async () => {
    // Transfer 4: the earliest-expiring lot leaves first, and the same lots arrive.
    const t = ok(await admin.post('/stock-transfers', { fromBranchId: shop.b1, toBranchId: shop.b2, items: [{ productId: lotted.id, quantity: '4' }] }), 201).body;
    ok(await admin.post(`/stock-transfers/${t.id}/approve`));
    ok(await admin.post(`/stock-transfers/${t.id}/dispatch`));
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ B2: '1.000' });
    ok(await admin.post(`/stock-transfers/${t.id}/receive`));
    expect(await lotQty(shop.b2, lotted.id)).toEqual({ A1: '3.000', B2: '1.000' });
    expect((await stockOf(ctx, shop.b2, lotted.id)).quantity).toBe('4.000');

    // A purchase return leaves from the lot it was received into — and only if that lot still has it.
    const gone = await admin.post('/purchase-returns', { purchaseInvoiceId: purchaseA.id, items: [{ purchaseItemId: purchaseA.items[0].id, quantity: '1' }] });
    expect(gone.body.code).toBe('INSUFFICIENT_STOCK'); // lot A1 is no longer at this branch
    ok(await admin.post('/purchase-returns', { purchaseInvoiceId: purchaseB.id, items: [{ purchaseItemId: purchaseB.items[0].id, quantity: '1' }] }), 201);
    expect(await lotQty(shop.b1, lotted.id)).toEqual({});

    // Write off the expired lot at B02 by lot; add stock at B01 into a new named lot.
    const a1AtB2 = (ok(await lookup(admin, lotted.sku, shop.b2)).body.lots as Lot[]).find((l) => l.lotNo === 'A1')!;
    ok(await admin.post('/stock-adjustments', { branchId: shop.b2, reason: 'EXPIRY', items: [{ productId: lotted.id, quantityDelta: '-3', lotId: a1AtB2.lotId }] }), 201);
    expect(await lotQty(shop.b2, lotted.id)).toEqual({ B2: '1.000' });
    const needsExpiry = await admin.post('/stock-adjustments', { branchId: shop.b1, reason: 'OPENING_STOCK', items: [{ productId: lotted.id, quantityDelta: '4', unitCost: '40', lotNo: 'C3' }] });
    expect(needsExpiry.body.code).toBe('EXPIRY_REQUIRED');
    ok(await admin.post('/stock-adjustments', { branchId: shop.b1, reason: 'OPENING_STOCK', items: [{ productId: lotted.id, quantityDelta: '4', unitCost: '40', lotNo: 'C3', expiryDate: addDays(today, 60) }] }), 201);
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ C3: '4.000' });
    expect((await admin.post('/stock-adjustments', { branchId: shop.b1, reason: 'OTHER', items: [{ productId: shop.rice.id, quantityDelta: '1', lotNo: 'X1' }] })).body.code).toBe('LOT_NOT_TRACKED');

    // A stock count finds 2 more than the system: nothing is known about their lot, so no lot or expiry is invented.
    const count = ok(await admin.post('/stock-counts', { branchId: shop.b1, productIds: [lotted.id] }), 201).body;
    ok(await admin.patch(`/stock-counts/${count.id}/items`, { items: [{ productId: lotted.id, countedQuantity: '6' }] }));
    ok(await admin.post(`/stock-counts/${count.id}/post`));
    expect(await lotQty(shop.b1, lotted.id)).toEqual({ C3: '4.000', DEFAULT: '2.000' });
    const listed = (await get(admin, `/inventory/lots?branchId=${shop.b1}&productId=${lotted.id}`)).data as { lotNo: string | null; quantity: string; expiryDate: string | null; expiryStatus: string; isDefault: boolean }[];
    expect(listed.map((l) => [l.lotNo, l.quantity, l.expiryDate, l.expiryStatus, l.isDefault])).toEqual([
      ['C3', '4.000', addDays(today, 60), 'OK', false], [null, '2.000', null, 'NO_EXPIRY', true],
    ]);
    // The database refuses lot stock that does not add up to the branch stock.
    await expect(ctx.ds.query(`UPDATE lot_stocks SET quantity = quantity + 1 WHERE branch_id = $1 AND product_id = $2`, [shop.b1, lotted.id])).rejects.toThrow(/does not add up/);
    await expect(ctx.ds.query(`UPDATE branch_stocks SET quantity = quantity + 1 WHERE branch_id = $1 AND product_id = $2`, [shop.b1, lotted.id])).rejects.toThrow(/does not add up/);
    await lotsAddUp();
    // Inventory value in the ledger still equals the stock value, and the valuation report agrees.
    const valuation = await get(admin, '/reports/inventory-valuation');
    expect(valuation.totals.stock_value).toBe(await glBalance(ctx, 'INVENTORY'));
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 10. MRP and savings

  it('MRP savings count a price below MRP and a discount exactly once; discounts need permission', async () => {
    const p = await newProduct({ name: 'Savings test', mrp: '120.00', sellingPrice: '100.00', purchaseCost: '80.00' });
    await receive(p.id, '20', '80');
    const listed = (await get(sales, `/products?search=${p.sku}&branchId=${shop.b1}`)).data[0];
    expect(listed).toMatchObject({ mrp: '120.00', sellingPrice: '100.00', stockQuantity: '20.000' });
    const denied = await sale(sales, [{ productId: p.id, quantity: '3', discount: '15.00' }]);
    expect(denied.status).toBe(403); // a salesman has no discount permission by default
    const inv = ok(await sale(admin, [{ productId: p.id, quantity: '3', discount: '15.00' }, { productId: shop.rice.id, quantity: '2' }], [{ paymentMethodCode: 'CASH', amount: '445.00' }]), 201).body;
    // 3 × MRP 120 = 360 against 3 × 100 − 15 = 285 actually charged → saved 75. Rice sells at its MRP → 0.
    expect(inv.items[0]).toMatchObject({ mrp: '120.00', unitPrice: '100.00', discount: '15.00', netAmount: '285.00', mrpSavings: '75.00' });
    expect(inv.items[1]).toMatchObject({ mrp: '80.00', unitPrice: '80.00', discount: '0.00', mrpSavings: '0.00' });
    expect(inv).toMatchObject({ subtotal: '460.00', discountTotal: '15.00', total: '445.00', savingsTotal: '75.00' });
    // The cost price never reaches the invoice.
    expect(JSON.stringify(inv)).not.toMatch(/purchaseCost|unitCost|cogs/i);
    // A stale client price is refused.
    expect((await sale(admin, [{ productId: p.id, quantity: '1', unitPrice: '90.00' }])).body.code).toBe('PRICE_CHANGED');
    // Receiving at a different cost does not overwrite the product's Cost Price.
    await receive(p.id, '10', '95');
    expect(await get(admin, `/products/${p.id}`)).toMatchObject({ purchaseCost: '80.00', mrp: '120.00', sellingPrice: '100.00' });
    expect((await stockOf(ctx, shop.b1, p.id)).average_cost).toBe('85.555556'); // (17 × 80 + 10 × 95) / 27
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 11. comments

  it('invoice comments are saved and shown in Sales History, the invoice and exports', async () => {
    const comment = 'Deliver to gate 3 — <b>call first</b> & keep receipt';
    const inv = ok(await sale(sales, [{ productId: shop.rice.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '80.00' }], { remarks: comment }), 201).body;
    expect(inv.remarks).toBe(comment);
    expect((await get(sales, `/sales/${inv.id}`)).remarks).toBe(comment); // persists after reload, stored as plain text
    const row = (await get(sales, `/sales?branchId=${shop.b1}&search=${inv.invoiceNo}`)).data[0];
    expect(row.remarks).toBe(comment);
    const register = await get(admin, '/reports/invoice-register');
    expect(register.columns.map((c: { key: string }) => c.key)).toEqual(expect.arrayContaining(['remarks', 'savings_total']));
    expect(register.rows.find((r: { invoice_no: string }) => r.invoice_no === inv.invoiceNo).remarks).toBe(comment);
    // In a spreadsheet export a comment can never run as a formula.
    const risky = ok(await sale(sales, [{ productId: shop.rice.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '80.00' }], { remarks: '=HYPERLINK("http://evil","x")' }), 201).body;
    const csv = await admin.get('/reports/invoice-register/export?format=csv');
    expect(csv.text).toContain('Deliver to gate 3');
    expect(csv.text).toContain(`'=HYPERLINK`);
    expect(csv.text).not.toMatch(/,=HYPERLINK/);
    expect((await get(sales, `/sales/${risky.id}`)).remarks).toBe('=HYPERLINK("http://evil","x")');
    expect((await sale(sales, [{ productId: shop.rice.id, quantity: '1' }], [], { remarks: 'x'.repeat(501) })).status).toBe(400);
    const blank = ok(await sale(sales, [{ productId: shop.rice.id, quantity: '1' }], [{ paymentMethodCode: 'CASH', amount: '80.00' }], { remarks: '   ' }), 201).body;
    expect(blank.remarks).toBeNull();
  });

  // ------------------------------------------------------------------ 13. permissions and branch isolation

  it('Cost Price, stock value and lot cost are visible only to authorised users; branches stay isolated', async () => {
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.edit', 'products.cost_view', 'inventory.view']);
    const forSalesman = (await get(sales, `/products?search=RICE-KG&branchId=${shop.b1}`)).data[0];
    expect(forSalesman).not.toHaveProperty('purchaseCost');
    expect(forSalesman).toMatchObject({ mrp: '80.00', sellingPrice: '80.00' });
    expect((await get(manager, `/products?search=RICE-KG`)).data[0].purchaseCost).toBe('70.00');
    expect(await get(sales, `/products/${shop.rice.id}`)).not.toHaveProperty('purchaseCost');
    const stock = (await get(sales, `/inventory/stock?branchId=${shop.b1}&search=RICE-KG`)).data[0];
    expect(stock).not.toHaveProperty('averageCost');
    expect(stock).not.toHaveProperty('totalCost');
    expect(JSON.stringify(stock)).not.toMatch(/Cost/);
    expect((await get(manager, `/inventory/stock?branchId=${shop.b1}&search=RICE-KG`)).data[0]).toHaveProperty('averageCost');
    const moves = (await get(sales, `/inventory/movements?branchId=${shop.b1}&pageSize=5`)).data;
    expect(JSON.stringify(moves)).not.toMatch(/unitCost|totalCost|balanceValue/);
    expect((await get(sales, `/inventory/lots?branchId=${shop.b1}`)).data.every((l: Record<string, unknown>) => !('unitCost' in l))).toBe(true);
    expect((await get(manager, `/inventory/lots?branchId=${shop.b1}`)).data[0]).toHaveProperty('unitCost');

    // Restricted changes are refused by the API, not just hidden.
    expect((await sales.patch(`/products/${shop.rice.id}`, { name: 'Hacked' })).status).toBe(403);
    expect((await sales.post('/products', {})).status).toBe(403);
    expect((await manager.patch(`/products/${shop.rice.id}`, { mrp: '95.00' })).status).toBe(403); // no price permission
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.edit', 'products.price_edit']);
    expect((await manager.patch(`/products/${shop.rice.id}`, { purchaseCost: '1.00' })).status).toBe(403); // cannot set a cost they cannot see
    ok(await manager.patch(`/products/${shop.rice.id}`, { mrp: '95.00' }));
    expect(await get(admin, `/products/${shop.rice.id}`)).toMatchObject({ mrp: '95.00', sellingPrice: '80.00', purchaseCost: '70.00' });

    // Branch isolation: another branch's lots, stock and scans are refused.
    for (const url of [`/inventory/lots?branchId=${shop.b2}`, `/products/${lotted.id}/lots?branchId=${shop.b2}`, `/inventory/stock?branchId=${shop.b2}`, `/products?branchId=${shop.b2}`, `/products/${lotted.id}?branchId=${shop.b2}`]) {
      const res = await sales.get(url);
      expect(res.status, url).toBe(403);
      expect(res.body.code).toBe('BRANCH_ACCESS_DENIED');
    }
    expect((await sales.post('/sales', { branchId: shop.b2, employeeId: shop.employee.id, items: [{ productId: lotted.id, quantity: '1' }], payments: [] })).status).toBe(403);
  });

  // ------------------------------------------------------------------ 14. concurrency

  it('concurrent sales from one lot never oversell it, and a duplicate submission sells once', async () => {
    const p = await newProduct({ name: 'Race soap', mrp: '50.00', sellingPrice: '50.00', purchaseCost: '30.00', trackLots: true });
    await receive(p.id, '4', '30', { lotNo: 'K1' });
    const k1 = (ok(await lookup(admin, p.sku)).body.lots as Lot[])[0];
    const results = await Promise.all(Array.from({ length: 7 }, () =>
      sale(admin, [{ productId: p.id, quantity: '1', lotId: k1.lotId }], [{ paymentMethodCode: 'BANK', amount: '50.00' }])));
    expect(results.filter((r) => r.status === 201)).toHaveLength(4);
    const rejected = results.filter((r) => r.status !== 201);
    expect(rejected).toHaveLength(3);
    expect(rejected.every((r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK')).toBe(true);
    expect(await lotQty(shop.b1, p.id)).toEqual({});
    expect(await stockOf(ctx, shop.b1, p.id)).toMatchObject({ quantity: '0.000', total_cost: '0.00' });

    await receive(p.id, '3', '30', { lotNo: 'K2' });
    const k2 = (ok(await lookup(admin, p.sku)).body.lots as Lot[])[0];
    const body = { items: [{ productId: p.id, quantity: '1', lotId: k2.lotId }], payments: [{ paymentMethodCode: 'BANK', amount: '50.00' }], idempotencyKey: 'lot-retry-0001' };
    const retries = await Promise.all(Array.from({ length: 6 }, () => admin.post('/sales', { branchId: shop.b1, employeeId: shop.employee.id, ...body })));
    expect(retries.every((r) => r.status === 201)).toBe(true);
    expect(new Set(retries.map((r) => r.body.id)).size).toBe(1);
    expect(await lotQty(shop.b1, p.id)).toEqual({ K2: '2.000' });
    // A sale racing a transfer of the same lot: stock is never used twice.
    const t = ok(await admin.post('/stock-transfers', { fromBranchId: shop.b1, toBranchId: shop.b2, items: [{ productId: p.id, quantity: '2' }] }), 201).body;
    ok(await admin.post(`/stock-transfers/${t.id}/approve`));
    const [dispatch, racing] = await Promise.all([
      admin.post(`/stock-transfers/${t.id}/dispatch`),
      sale(admin, [{ productId: p.id, quantity: '1', lotId: k2.lotId }], [{ paymentMethodCode: 'BANK', amount: '50.00' }]),
    ]);
    expect(Number(dispatch.status === 200) + Number(racing.status === 201)).toBe(1); // exactly one of them got the stock
    expect([dispatch, racing].find((r) => r.status >= 400)!.body.code).toBe('INSUFFICIENT_STOCK');
    await lotsAddUp();
    await assertBooksReconcile(ctx);
  });

  it('every ledger still reconciles: stock, lots, tax, receivables and the trial balance', async () => {
    await lotsAddUp();
    const tb = await get(admin, '/reports/trial-balance');
    expect(tb.totals.debit).toBe(tb.totals.credit);
    const [{ loose }]: { loose: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS loose FROM stock_movements WHERE lot_id IS NULL`);
    expect(loose).toBe('0'); // every movement names its lot
    const [{ negative }]: { negative: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS negative FROM lot_stocks WHERE quantity < 0`);
    expect(negative).toBe('0');
    const lotReport = await get(admin, `/reports/lot-stock?branchId=${shop.b1}`);
    expect(lotReport.rows.length).toBeGreaterThan(0);
    await assertBooksReconcile(ctx);
  });
});
