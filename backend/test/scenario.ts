import { TestCtx } from './helpers.js';

export interface Shop {
  admin: string;
  rice: { id: string; sku: string };
  oil: { id: string; sku: string };
  employee: { id: string };
  vendor: { id: string };
  b1: string;
  b2: string;
  central: string;
}

/** Fails loudly with the API error body when a call does not return the expected status. */
export function ok<T extends { status: number; body: unknown }>(res: T, status: number | number[] = [200, 201]): T {
  const allowed = Array.isArray(status) ? status : [status];
  if (!allowed.includes(res.status)) {
    throw new Error(`Expected HTTP ${allowed.join('/')} but got ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return res;
}

/** Masters shared by the workflow tests: two products, an employee with a 9,000 limit and a vendor. */
export async function setupShop(ctx: TestCtx): Promise<Shop> {
  const admin = await ctx.createUser({ username: 'root', role: 'SUPER_ADMIN' });
  const api = ctx.api(admin);
  const categories = ok(await api.get('/categories?pageSize=100')).body.data as { id: string; name: string }[];
  const units = ok(await api.get('/units?pageSize=100')).body.data as { id: string; name: string }[];
  const unit = (name: string) => units.find((u) => u.name === name)!.id;
  const category = (name: string) => categories.find((c) => c.name === name)!.id;

  const rice = ok(await api.post('/products', {
    sku: 'RICE-KG', barcode: '8900000000017', name: 'Test Rice (loose)', categoryId: category('Rice'), unitId: unit('KG'), mrp: '80.00', sellingPrice: '80.00', purchaseCost: '70.00', reorderLevel: '10',
  })).body;
  const oil = ok(await api.post('/products', {
    sku: 'OIL-1L', barcode: '8900000000024', name: 'Test Oil 1L', categoryId: category('Oil'), unitId: unit('Piece'), mrp: '180.00', sellingPrice: '180.00', purchaseCost: '160.00', reorderLevel: '5',
  })).body;
  // Salary 30,000 × 30% = credit limit 9,000 (the SRS worked example).
  const employee = ok(await api.post('/employees', {
    employeeCode: 'E100', name: 'Test Employee', department: 'Sewing', branchId: ctx.branches.B01.id, salaryAmount: '30000', creditPercentage: '30',
  })).body;
  const vendor = ok(await api.post('/vendors', { name: 'Test Vendor Ltd' })).body;
  return {
    admin, rice: { id: rice.id, sku: 'RICE-KG' }, oil: { id: oil.id, sku: 'OIL-1L' }, employee, vendor,
    b1: ctx.branches.B01.id, b2: ctx.branches.B02.id, central: ctx.branches.CW.id,
  };
}

/** Opens a branch's business day; a first-day opening balance needs an explanation. */
export const openDay = async (ctx: TestCtx, token: string, branchId: string, openingCash = '0') =>
  ok(await ctx.api(token).post('/day-close/open', {
    branchId, openingCash, ...(Number(openingCash) > 0 ? { openingNote: 'Initial cash counted in the drawer' } : {}),
  })).body;

/** Optional cashier till session (never needed to sell). */
export const openSession = async (ctx: TestCtx, token: string, branchId: string, openingCash = '0') =>
  ok(await ctx.api(token).post('/cash-sessions/open', { branchId, openingCash })).body;

export const purchase = async (
  ctx: TestCtx, token: string, shop: Shop, branchId: string,
  items: { productId: string; quantity: string; unitCost: string }[], extra: Record<string, unknown> = {},
) => ok(await ctx.api(token).post('/purchases', { branchId, vendorId: shop.vendor.id, items, ...extra })).body;

export async function stockOf(ctx: TestCtx, branchId: string, productId: string) {
  const rows: { quantity: string; average_cost: string; total_cost: string }[] = await ctx.ds.query(
    'SELECT quantity, average_cost, total_cost FROM branch_stocks WHERE branch_id = $1 AND product_id = $2', [branchId, productId]);
  return rows[0] ?? { quantity: '0.000', average_cost: '0.000000', total_cost: '0.00' };
}

export async function dueOf(ctx: TestCtx, employeeId: string): Promise<string> {
  const rows: { current_due: string }[] = await ctx.ds.query('SELECT current_due FROM employee_credit_accounts WHERE employee_id = $1', [employeeId]);
  return rows[0].current_due;
}

/** Balance of the account mapped to a business event, as debit − credit. */
export async function glBalance(ctx: TestCtx, mappingKey: string, branchId?: string): Promise<string> {
  const rows: { balance: string }[] = await ctx.ds.query(
    `SELECT COALESCE(SUM(l.debit - l.credit), 0)::numeric(14,2) AS balance
       FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
       JOIN account_mappings am ON am.account_id = l.account_id AND am.key = $1
      WHERE ($2::uuid IS NULL OR j.branch_id = $2)`, [mappingKey, branchId ?? null]);
  return rows[0].balance;
}

/** Core accounting invariants that must hold after ANY sequence of transactions. */
export async function assertBooksReconcile(ctx: TestCtx) {
  const [tb]: { debit: string; credit: string }[] = await ctx.ds.query(
    'SELECT COALESCE(SUM(debit),0)::numeric(14,2) AS debit, COALESCE(SUM(credit),0)::numeric(14,2) AS credit FROM journal_entry_lines');
  expect(tb.debit, 'trial balance: total debits = total credits').toBe(tb.credit);

  const unbalanced: unknown[] = await ctx.ds.query(
    'SELECT journal_entry_id FROM journal_entry_lines GROUP BY journal_entry_id HAVING SUM(debit) <> SUM(credit)');
  expect(unbalanced, 'every journal entry balances').toHaveLength(0);

  const [stock]: { value: string }[] = await ctx.ds.query('SELECT COALESCE(SUM(total_cost),0)::numeric(14,2) AS value FROM branch_stocks');
  expect(await glBalance(ctx, 'INVENTORY'), 'GL inventory = stock value').toBe(stock.value);

  const [ledger]: { value: string }[] = await ctx.ds.query('SELECT COALESCE(SUM(total_cost),0)::numeric(14,2) AS value FROM stock_movements');
  expect(ledger.value, 'stock ledger = stock balances').toBe(stock.value);

  const [due]: { cached: string; ledger: string }[] = await ctx.ds.query(
    `SELECT (SELECT COALESCE(SUM(current_due),0) FROM employee_credit_accounts)::numeric(14,2) AS cached,
            (SELECT COALESCE(SUM(amount),0) FROM employee_due_transactions)::numeric(14,2) AS ledger`);
  expect(due.cached, 'cached employee due = due ledger').toBe(due.ledger);
  expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE'), 'GL receivable = employee due').toBe(due.ledger);

  const [ap]: { cached: string; ledger: string }[] = await ctx.ds.query(
    `SELECT (SELECT COALESCE(SUM(payable_balance),0) FROM vendors)::numeric(14,2) AS cached,
            (SELECT COALESCE(SUM(amount),0) FROM vendor_transactions)::numeric(14,2) AS ledger`);
  expect(ap.cached, 'cached vendor payable = vendor ledger').toBe(ap.ledger);
  const payableGl = await glBalance(ctx, 'VENDOR_PAYABLE');
  expect((-Number(payableGl)).toFixed(2), 'GL payable = vendor payable').toBe(Number(ap.ledger).toFixed(2));
}
