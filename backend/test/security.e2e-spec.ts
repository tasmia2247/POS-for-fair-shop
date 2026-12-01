import { bootTestApp, TestCtx } from './helpers.js';
import { ok, openDay, purchase, setupShop, Shop } from './scenario.js';

/** Permission and branch-scope enforcement (SRS §7, §8, BR-015; TDS §16 security tests). */
describe('Authorization: permissions, branch isolation and role escalation', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let b1Sales: string;
  let b2Sales: string;
  let b1Manager: string;

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    b1Sales = await ctx.createUser({ username: 'sales_b1', role: 'SALESMAN', branches: ['B01'] });
    b2Sales = await ctx.createUser({ username: 'sales_b2', role: 'SALESMAN', branches: ['B02'] });
    b1Manager = await ctx.createUser({ username: 'mgr_b1', role: 'MANAGER', branches: ['B01'] });
    await openDay(ctx, shop.admin, shop.b1);
    await openDay(ctx, shop.admin, shop.b2);
    await purchase(ctx, shop.admin, shop, shop.b1, [{ productId: shop.rice.id, quantity: '50', unitCost: '70' }]);
    await purchase(ctx, shop.admin, shop, shop.b2, [{ productId: shop.rice.id, quantity: '50', unitCost: '70' }]);
  });
  afterAll(() => ctx.close());

  const saleBody = (branchId: string) => ({
    branchId, employeeId: shop.employee.id, items: [{ productId: shop.rice.id, quantity: '1' }], payments: [{ paymentMethodCode: 'BANK', amount: '80.00' }],
  });

  it('every protected endpoint rejects anonymous callers', async () => {
    for (const url of ['/sales', '/products', '/employees', '/inventory/stock', '/purchases', '/expenses', '/users', '/roles',
      '/audit-logs', '/reports', '/reports/daily-sales', '/accounting/journals', '/dashboard', '/day-close', '/settings']) {
      const res = await ctx.api().get(url);
      expect(res.status, url).toBe(401);
    }
    expect((await ctx.api('not-a-real-token').get('/sales')).status).toBe(401);
    expect((await ctx.api().get('/health')).status).toBe(200);
  });

  it('a user cannot transact in a branch they are not granted', async () => {
    const res = await ctx.api(b1Sales).post('/sales', saleBody(shop.b2));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('BRANCH_ACCESS_DENIED');
    ok(await ctx.api(b1Sales).post('/sales', saleBody(shop.b1)), 201);
  });

  it('a user cannot read another branch\'s operational data', async () => {
    const invoice = ok(await ctx.api(b1Sales).post('/sales', saleBody(shop.b1)), 201).body;
    // Direct fetch of a foreign-branch invoice is denied…
    const direct = await ctx.api(b2Sales).get(`/sales/${invoice.id}`);
    expect(direct.status).toBe(403);
    // …asking for the foreign branch explicitly is denied…
    expect((await ctx.api(b2Sales).get(`/sales?branchId=${shop.b1}`)).status).toBe(403);
    expect((await ctx.api(b2Sales).get(`/inventory/stock?branchId=${shop.b1}`)).status).toBe(403);
    expect((await ctx.api(b2Sales).get(`/products?branchId=${shop.b1}`)).status).toBe(403);
    expect((await ctx.api(b2Sales).get(`/reports/daily-sales?branchId=${shop.b1}`)).status).toBe(403);
    expect((await ctx.api(b2Sales).get(`/day-close/current?branchId=${shop.b1}`)).status).toBe(403);
    // …and unfiltered lists silently contain only the caller's own branches.
    const list = ok(await ctx.api(b2Sales).get('/sales')).body;
    expect(list.data.every((s: { branchId: string }) => s.branchId === shop.b2)).toBe(true);
    expect(list.total).toBe(0);
    const report = ok(await ctx.api(b2Sales).get('/reports/daily-sales')).body;
    expect(report.rows).toHaveLength(0);
    const branches = ok(await ctx.api(b2Sales).get('/branches')).body;
    expect(branches.map((b: { code: string }) => b.code)).toEqual(['B02']);
  });

  it('consolidated stock requires its own permission; Super Admin sees all branches', async () => {
    const denied = await ctx.api(b1Manager).get('/inventory/stock?consolidated=true');
    expect(denied.status).toBe(403);
    const all = ok(await ctx.api(shop.admin).get('/inventory/stock?consolidated=true&search=RICE-KG')).body;
    expect(all.data[0].quantity).toBe('98.000'); // 48 at B01 + 50 at B02
    expect(all.data[0].branches).toHaveLength(2);
  });

  it('actions outside the role\'s assigned permissions are refused', async () => {
    const s = ctx.api(b1Sales);
    expect((await s.post('/products', {})).status).toBe(403);
    expect((await s.post('/purchases', {})).status).toBe(403);
    expect((await s.post('/expenses', {})).status).toBe(403);
    expect((await s.post('/day-close/close', {})).status).toBe(403);
    expect((await s.get('/users')).status).toBe(403);
    expect((await s.get('/audit-logs')).status).toBe(403);
    expect((await s.get('/accounting/journals')).status).toBe(403);
    expect((await s.get('/reports/profit-loss')).status).toBe(403);
    expect((await s.get('/reports/daily-sales/export?format=csv')).status).toBe(403);
    expect((await s.post('/exports/hr-due', { periodStart: '2026-10-01', periodEnd: '2026-10-31' })).status).toBe(403);
    expect((await s.post(`/employees/${shop.employee.id}/due-adjustments`, { branchId: shop.b1, amount: '-100', reason: 'write off' })).status).toBe(403);
    expect((await ctx.api(b1Manager).get('/reports/profit-loss')).status).toBe(403);
    expect((await ctx.api(b1Manager).put('/settings/sales.max_discount_percent', { value: 50 })).status).toBe(403);
  });

  it('permissions are configurable per role by Super Admin and take effect immediately', async () => {
    const s = ctx.api(b1Sales);
    expect((await s.get('/expenses')).status).toBe(403);
    const roles = ok(await ctx.api(shop.admin).get('/roles')).body as { id: string; code: string; permissionCodes: string[] }[];
    const salesman = roles.find((r) => r.code === 'SALESMAN')!;
    ok(await ctx.api(shop.admin).put(`/roles/${salesman.id}/permissions`, { permissionCodes: [...salesman.permissionCodes, 'expenses.view'] }));
    expect((await s.get('/expenses')).status).toBe(200); // same token, no re-login needed
    ok(await ctx.api(shop.admin).put(`/roles/${salesman.id}/permissions`, { permissionCodes: salesman.permissionCodes.filter((c) => c !== 'sales.create') }));
    expect((await s.post('/sales', saleBody(shop.b1))).status).toBe(403);
    ok(await ctx.api(shop.admin).put(`/roles/${salesman.id}/permissions`, { permissionCodes: salesman.permissionCodes }));
    const bad = await ctx.api(shop.admin).put(`/roles/${salesman.id}/permissions`, { permissionCodes: ['does.not_exist'] });
    expect(bad.status).toBe(400);
    const superAdmin = roles.find((r) => r.code === 'SUPER_ADMIN')!;
    expect((await ctx.api(shop.admin).put(`/roles/${superAdmin.id}/permissions`, { permissionCodes: [] })).status).toBe(409);
    const audit = ok(await ctx.api(shop.admin).get('/audit-logs?action=ROLE_PERMISSIONS_CHANGED')).body;
    expect(audit.total).toBeGreaterThanOrEqual(3);
  });

  it('only a Super Admin can create or modify Super Admin accounts (no role escalation)', async () => {
    await ctx.setRolePermissions('MANAGER', ['users.view', 'users.create', 'users.edit', 'users.delete', 'roles.view', 'roles.manage']);
    const m = ctx.api(b1Manager);
    const escalate = await m.post('/users', { name: 'Evil', username: 'evil', password: 'Passw0rd!x', roleCode: 'SUPER_ADMIN' });
    expect(escalate.status).toBe(403);
    expect(escalate.body.code).toBe('ROLE_ESCALATION');
    const users = ok(await m.get('/users?search=root')).body.data as { id: string; username: string }[];
    const root = users.find((u) => u.username === 'root')!;
    expect((await m.post(`/users/${root.id}/reset-password`, { newPassword: 'Hijack3d!pw' })).status).toBe(403);
    expect((await m.patch(`/users/${root.id}`, { status: 'INACTIVE' })).status).toBe(403);
    const me = ok(await m.get('/users?search=mgr_b1')).body.data[0] as { id: string };
    expect((await m.patch(`/users/${me.id}`, { roleCode: 'SUPER_ADMIN' })).status).toBe(403);
    // A legitimate creation still works and never returns the password hash.
    const created = ok(await m.post('/users', { name: 'New Cashier', username: 'cashier9', password: 'Passw0rd!x', roleCode: 'SALESMAN', branchIds: [shop.b1] }), 201);
    expect(JSON.stringify(created.body)).not.toMatch(/password/i);
    const listed = ok(await m.get('/users')).body;
    expect(JSON.stringify(listed)).not.toMatch(/passwordHash|password_hash/);
  });

  it('deactivating a user or resetting a password ends their sessions at once', async () => {
    const victim = await ctx.createUser({ username: 'temp_user', role: 'SALESMAN', branches: ['B01'] });
    expect((await ctx.api(victim).get('/auth/me')).status).toBe(200);
    const row = ok(await ctx.api(shop.admin).get('/users?search=temp_user')).body.data[0] as { id: string };
    ok(await ctx.api(shop.admin).patch(`/users/${row.id}`, { status: 'INACTIVE' }));
    expect((await ctx.api(victim).get('/auth/me')).status).toBe(401);
    const last = await ctx.api(shop.admin).patch(`/users/${(ok(await ctx.api(shop.admin).get('/users?search=root')).body.data[0] as { id: string }).id}`, { status: 'INACTIVE' });
    expect(last.status).toBe(409); // cannot deactivate yourself / the last Super Admin
  });

  it('central purchasing and branch purchasing are separate permissions', async () => {
    await ctx.setRolePermissions('MANAGER', ['purchases.view', 'purchases.create']);
    const central = await ctx.createUser({ username: 'mgr_cw', role: 'MANAGER', branches: ['CW', 'B01'] });
    await openDay(ctx, shop.admin, shop.central);
    const body = (branchId: string) => ({ branchId, vendorId: shop.vendor.id, items: [{ productId: shop.rice.id, quantity: '10', unitCost: '70' }] });
    const denied = await ctx.api(central).post('/purchases', body(shop.central));
    expect(denied.status).toBe(403);
    expect(denied.body.message).toContain('purchases.create_central');
    ok(await ctx.api(central).post('/purchases', body(shop.b1)), 201);
    await ctx.setRolePermissions('MANAGER', ['purchases.view', 'purchases.create_central']);
    const purchased = ok(await ctx.api(central).post('/purchases', body(shop.central)), 201).body;
    expect(purchased.purchaseType).toBe('CENTRAL');
    expect((await ctx.api(central).post('/purchases', body(shop.b1))).status).toBe(403);
    // A central store holds stock but cannot sell.
    const sale = await ctx.api(shop.admin).post('/sales', saleBody(shop.central));
    expect(sale.body.code).toBe('NOT_A_SHOP');
  });

  it('rejects malformed input and SQL-injection style values', async () => {
    const a = ctx.api(shop.admin);
    expect((await a.get(`/sales/${encodeURIComponent("1' OR '1'='1")}`)).status).toBe(400);
    expect((await a.get(`/sales?branchId=${encodeURIComponent("x'; DROP TABLE users;--")}`)).status).toBe(400);
    const search = ok(await a.get(`/products?search=${encodeURIComponent("%' OR 1=1 --")}`)).body;
    expect(search.total).toBe(0);
    expect((await a.post('/sales', { ...saleBody(shop.b1), items: [{ productId: shop.rice.id, quantity: '-5' }] })).status).toBe(400);
    expect((await a.post('/sales', { ...saleBody(shop.b1), payments: [{ paymentMethodCode: 'BANK', amount: '80.001' }] })).status).toBe(400);
    expect((await a.post('/sales', { ...saleBody(shop.b1), items: [] })).status).toBe(400);
    const users: unknown[] = await ctx.ds.query('SELECT 1 FROM users LIMIT 1');
    expect(users).toHaveLength(1);
  });

  it('enforces unique business identifiers (SKU, barcode, employee ID)', async () => {
    const a = ctx.api(shop.admin);
    const product = ok(await a.get('/products?code=RICE-KG')).body.data[0] as { categoryId: string; unitId: string };
    const base = { name: 'Duplicate', categoryId: product.categoryId, unitId: product.unitId, mrp: '10', sellingPrice: '10', purchaseCost: '8' };
    expect((await a.post('/products', { ...base, sku: 'rice-kg' })).body.code).toBe('DUPLICATE_SKU');
    expect((await a.post('/products', { ...base, sku: 'NEW-1', barcode: '8900000000017' })).body.code).toBe('DUPLICATE_BARCODE');
    const emp = await a.post('/employees', { employeeCode: 'E100', name: 'Clone', branchId: shop.b1, salaryAmount: '1000' });
    expect(emp.status).toBe(409);
    // Barcode scanner lookup finds exactly one product by SKU or barcode.
    expect(ok(await a.get('/products?code=8900000000024')).body.data.map((p: { sku: string }) => p.sku)).toEqual(['OIL-1L']);
  });

  it('price and credit-limit changes need their own permission and are audited', async () => {
    await ctx.setRolePermissions('MANAGER', ['products.view', 'products.edit', 'employees.view', 'employees.edit']);
    const m = ctx.api(b1Manager);
    expect((await m.patch(`/products/${shop.rice.id}`, { sellingPrice: '85.00' })).status).toBe(403);
    expect((await m.patch(`/employees/${shop.employee.id}`, { creditPercentage: '90' })).status).toBe(403);
    ok(await m.patch(`/products/${shop.rice.id}`, { reorderLevel: '15' }));
    ok(await ctx.api(shop.admin).patch(`/products/${shop.rice.id}`, { mrp: '90.00', sellingPrice: '85.00' }));
    ok(await ctx.api(shop.admin).patch(`/employees/${shop.employee.id}`, { salaryAmount: '40000' }));
    const credit = ok(await ctx.api(shop.admin).get(`/employees/${shop.employee.id}/credit`)).body;
    expect(credit.creditLimit).toBe('12000.00');
    const actions = (await ctx.ds.query(`SELECT action, before_json, after_json FROM audit_logs WHERE action IN ('PRICE_CHANGED','CREDIT_LIMIT_CHANGED') ORDER BY action`)) as { action: string; before_json: Record<string, string>; after_json: Record<string, string> }[];
    expect(actions.map((x) => x.action)).toEqual(['CREDIT_LIMIT_CHANGED', 'PRICE_CHANGED']);
    expect(actions[0].before_json.creditLimit).toBe('9000.00');
    expect(actions[0].after_json.creditLimit).toBe('12000.00');
    expect(actions[1].before_json.sellingPrice).toBe('80.00');
  });
});
