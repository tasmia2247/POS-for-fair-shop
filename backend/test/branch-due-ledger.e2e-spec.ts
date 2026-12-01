import { EvidenceRecorder } from './_evidence/recorder.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openDay, purchase, setupShop, Shop } from './scenario.js';

interface Invoice { id: string; invoiceNo: string; items: { id: string }[] }
interface BranchRow {
  branchId: string | null; branchCode: string; branchName: string; originalDue: string; cashCollected: string; bankCollected: string;
  salaryDeducted: string; returnAdjustment: string; remainingDue: string;
}
interface Breakdown {
  currentDue: string; notLinkedToInvoice: string; branches: BranchRow[];
  companyTotal: { remainingDue: string; totalDue: string; salaryDeducted: string };
  invoices: { invoiceId: string; invoiceNo: string; branchId: string; branchName: string; originalDue: string; collected: string; salaryDeducted: string; returnAdjustment: string; remainingDue: string }[];
  selectedBranch: { eligibleDue: string; eligibleInvoices: { invoiceId: string }[] } | null;
}

/**
 * Central Store (all branches) versus branch views, and the one company-wide employee due
 * with its branch attribution: branch-only collections with invoice allocation, salary
 * deductions as their own transaction type, returns that never settle another branch's
 * invoice, and branch authorization enforced by the API. Branch A = B01, Branch B = B02.
 */
describe('Central store dashboard, branch-wise reporting and the shared employee due', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  let A: string;
  let B: string;
  let other: { id: string };
  let a1: Invoice;
  let b1: Invoice;
  const ev = new EvidenceRecorder('Branch due attribution');

  const rice = (quantity: string) => ({ productId: shop.rice.id, quantity }); // 80.00 / KG
  const oil = (quantity: string) => ({ productId: shop.oil.id, quantity }); // 180.00 each
  const sell = async (branchId: string, items: unknown[], payments: unknown[] = [], employeeId = shop.employee.id) =>
    ok(await api.post('/sales', { branchId, employeeId, items, payments }), 201).body as Invoice;
  const pay = (branchId: string, amount: string, paymentMethodCode = 'CASH', extra: Record<string, unknown> = {}, as = api) =>
    as.post(`/employees/${shop.employee.id}/due-payments`, { branchId, amount, paymentMethodCode, ...extra });
  const breakdown = async (query = '', as = api) => ok(await as.get(`/employees/${shop.employee.id}/due-breakdown${query}`)).body as Breakdown;
  const branchDue = (b: Breakdown, branchId: string) => b.branches.find((r) => r.branchId === branchId)?.remainingDue ?? '0.00';
  const openAt = async (branchId: string | null) => (await ctx.ds.query(
    `SELECT COALESCE(SUM(due_amount - due_reversed - due_settled), 0)::numeric(14,2) AS v FROM sales_invoices
      WHERE employee_id = $1 AND ($2::uuid IS NULL OR branch_id = $2)`, [shop.employee.id, branchId]))[0].v as string;
  const remaining = async (invoiceId: string) => (await ctx.ds.query(
    `SELECT (due_amount - due_reversed - due_settled)::numeric(14,2) AS v FROM sales_invoices WHERE id = $1`, [invoiceId]))[0].v as string;
  const count = async (sql: string, params: unknown[] = []) => Number((await ctx.ds.query(sql, params))[0].n);
  const exportBatch = async (periodStart: string, periodEnd: string) => {
    const res = await api.post('/exports/hr-due', { periodStart, periodEnd, format: 'csv' });
    expect(res.status).toBe(200);
    return res.headers['x-batch-id'] as string;
  };

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    A = shop.b1;
    B = shop.b2;
    await openDay(ctx, shop.admin, A);
    await openDay(ctx, shop.admin, B);
    await purchase(ctx, shop.admin, shop, A, [{ productId: shop.rice.id, quantity: '1000', unitCost: '70' }, { productId: shop.oil.id, quantity: '100', unitCost: '160' }]);
    await purchase(ctx, shop.admin, shop, B, [{ productId: shop.rice.id, quantity: '1000', unitCost: '70' }, { productId: shop.oil.id, quantity: '200', unitCost: '160' }]);
    // A second employee: salary 10,000 × 30% = 3,000 limit.
    other = ok(await api.post('/employees', { employeeCode: 'E300', name: 'Second Employee', branchId: B, salaryAmount: '10000', creditPercentage: '30' }), 201).body;
  });
  afterAll(async () => {
    const r = ev.write();
    // eslint-disable-next-line no-console
    console.log(`\n[branch-due] ${r.passes} passed / ${r.failures} failed — ${r.md}`);
    await ctx.close();
  });

  // ------------------------------------------------------------------ 4. one balance across branches

  it('[4] credit purchases at two branches make one company-wide due, shown the same everywhere', async () => {
    a1 = await sell(A, [rice('10')]); // 800 on due at A
    b1 = await sell(B, [oil('4')]); // 720 on due at B
    await sell(A, [rice('5')], [{ paymentMethodCode: 'CASH', amount: '400.00' }]);
    await sell(B, [oil('1')], [{ paymentMethodCode: 'BANK', amount: '180.00' }]);
    const S = '4. Shared employee due';
    ev.assertEquals(S, 'Company-wide due (balance)', '1520.00', await dueOf(ctx, shop.employee.id));
    ev.assertEquals(S, 'Employee profile', '1520.00', ok(await api.get(`/employees/${shop.employee.id}`)).body.currentDue);
    ev.assertEquals(S, 'Credit check (sales screen)', '1520.00', ok(await api.get(`/employees/${shop.employee.id}/credit`)).body.currentDue);
    ev.assertEquals(S, 'Employee search', '1520.00', ok(await api.get('/employees?search=E100')).body.data[0].currentDue);
    ev.assertEquals(S, 'Due collection search', '1520.00', ok(await api.get('/employee-due?search=E100')).body.data[0].currentDue);
    const b = await breakdown();
    ev.assertEquals(S, 'Ledger: Branch A remaining', '800.00', branchDue(b, A));
    ev.assertEquals(S, 'Ledger: Branch B remaining', '720.00', branchDue(b, B));
    ev.assertEquals(S, 'Ledger: company total', '1520.00', b.companyTotal.totalDue);
    expect(b.invoices.map((i) => [i.invoiceNo, i.branchId, i.remainingDue])).toEqual([[a1.invoiceNo, A, '800.00'], [b1.invoiceNo, B, '720.00']]);
    // One balance: one credit account, no per-branch balances.
    expect(await count(`SELECT COUNT(*) AS n FROM employee_credit_accounts WHERE employee_id = $1`, [shop.employee.id])).toBe(1);
  });

  // ------------------------------------------------------------------ 5. credit limit is company-wide

  it('[5] the credit limit is checked against the company-wide due, also for concurrent sales at different branches', async () => {
    // Limit 9,000; company due 1,520 → 7,480 available. 42 × 180 = 7,560 would fit Branch B's own 720, not the company's 1,520.
    const res = await api.post('/sales', { branchId: B, employeeId: shop.employee.id, items: [oil('42')], payments: [] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    ev.assertEquals('5. Company-wide credit limit', 'Available credit reported', '7480.00', res.body.details.availableCredit);
    ev.assertEquals('5. Company-wide credit limit', 'Due unchanged after refusal', '1520.00', await dueOf(ctx, shop.employee.id));
    // E300 (limit 3,000) buys 2,000 on credit at A and at B at the same moment: only one may succeed.
    const both = await Promise.all([A, B].map((branchId) => api.post('/sales', { branchId, employeeId: other.id, items: [rice('25')], payments: [] })));
    expect(both.map((r) => r.status).sort((x, y) => x - y)).toEqual([201, 409]);
    ev.assertEquals('5. Company-wide credit limit', 'Concurrent cross-branch sales: E300 due', '2000.00', await dueOf(ctx, other.id));
  });

  // ------------------------------------------------------------------ 6 / 7. branch-only collection

  it('[6] Branch A cannot collect or settle Branch B\'s invoice', async () => {
    const mismatch = await pay(A, '100.00', 'CASH', { allocations: [{ invoiceId: b1.id, amount: '100.00' }] });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('BRANCH_DUE_MISMATCH');
    expect(mismatch.body.message).toContain('can only be collected at');
    // More than A's own invoices hold: refused, even though the company-wide due would cover it.
    const tooMuch = await pay(A, '900.00');
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('BRANCH_DUE_EXCEEDED');
    expect(tooMuch.body.details).toMatchObject({ branchOutstanding: '800.00', companyDue: '1520.00' });
    const at = await breakdown(`?branchId=${A}`);
    expect(at.selectedBranch!.eligibleDue).toBe('800.00');
    expect(at.selectedBranch!.eligibleInvoices.map((i) => i.invoiceId)).toEqual([a1.id]);
    ev.assertEquals('6. A cannot collect B', 'Due unchanged', '1520.00', await dueOf(ctx, shop.employee.id));
    ev.assertEquals('6. A cannot collect B', 'Invoice B1 unchanged', '720.00', await remaining(b1.id));
  });

  it('[7] Branch B cannot collect or settle Branch A\'s invoice', async () => {
    const mismatch = await pay(B, '50.00', 'BANK', { allocations: [{ invoiceId: a1.id, amount: '50.00' }] });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('BRANCH_DUE_MISMATCH');
    const tooMuch = await pay(B, '721.00', 'BANK');
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('BRANCH_DUE_EXCEEDED');
    ev.assertEquals('7. B cannot collect A', 'Invoice A1 unchanged', '800.00', await remaining(a1.id));
    ev.assertEquals('7. B cannot collect A', 'Due unchanged', '1520.00', await dueOf(ctx, shop.employee.id));
  });

  // ------------------------------------------------------------------ 8. a collection reduces branch and company due

  it('[8] a branch collection reduces that branch\'s due and the company-wide due, with cash and bank kept apart', async () => {
    const S = '8. Branch collection';
    const cashBefore = await glBalance(ctx, 'CASH_IN_HAND', A);
    const receipt = ok(await pay(A, '300.00', 'CASH', { idempotencyKey: 'branch-collect-A-0001' }), 201).body;
    expect(receipt.branch.id).toBe(A);
    expect(receipt.allocations).toEqual([{ invoiceId: a1.id, invoiceNo: a1.invoiceNo, amount: '300.00', invoiceOutstanding: '500.00' }]);
    ev.assertEquals(S, 'Cash GL at Branch A increased', (Number(cashBefore) + 300).toFixed(2), await glBalance(ctx, 'CASH_IN_HAND', A));
    expect(await count(`SELECT COUNT(*) AS n FROM cash_transactions WHERE source_type = 'DUE_COLLECTION' AND source_id = $1 AND branch_id = $2`, [receipt.id, A])).toBe(1);
    const bankReceipt = ok(await pay(B, '120.00', 'BANK', { allocations: [{ invoiceId: b1.id, amount: '120.00' }] }), 201).body;
    expect(await count(`SELECT COUNT(*) AS n FROM cash_transactions WHERE source_id = $1`, [bankReceipt.id])).toBe(0);
    const b = await breakdown();
    ev.assertEquals(S, 'Branch A remaining', '500.00', branchDue(b, A));
    ev.assertEquals(S, 'Branch B remaining', '600.00', branchDue(b, B));
    ev.assertEquals(S, 'Company-wide due', '1100.00', b.currentDue);
    ev.assertEquals(S, 'A cash collected', '300.00', b.branches.find((r) => r.branchId === A)!.cashCollected);
    ev.assertEquals(S, 'B bank collected', '120.00', b.branches.find((r) => r.branchId === B)!.bankCollected);
    const [txn] = await ctx.ds.query(`SELECT branch_id FROM employee_due_transactions WHERE reference_id = $1`, [bankReceipt.id]);
    expect(txn.branch_id).toBe(B);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 9 / 10. salary deduction

  let batchId: string;
  it('[9] a salary deduction reduces the due, is allocated to explicit invoices/branches and shows separately in the ledger', async () => {
    const S = '9. Salary deduction';
    batchId = await exportBatch('2026-10-01', '2026-10-31');
    ev.assertEquals(S, 'Export changes nothing', '1100.00', await dueOf(ctx, shop.employee.id));
    const res = ok(await api.post(`/salary-deductions/${batchId}/confirm`, {
      items: [{ employeeId: shop.employee.id, confirmedAmount: '600.00' }, { employeeId: other.id, confirmedAmount: '0.00' }],
      payrollReference: 'PR-2026-10',
    }), 200).body;
    // Oldest open invoice first: A1 (500 left) then B1 (100 of 600).
    expect(res).toMatchObject({ status: 'CONFIRMED', totalConfirmed: '600.00', payrollReference: 'PR-2026-10', byBranch: { B01: '500.00', B02: '100.00' } });
    ev.assertEquals(S, 'Company-wide due after deduction', '500.00', await dueOf(ctx, shop.employee.id));
    ev.assertEquals(S, 'Invoice A1 remaining', '0.00', await remaining(a1.id));
    ev.assertEquals(S, 'Invoice B1 remaining', '500.00', await remaining(b1.id));
    const b = await breakdown();
    ev.assertEquals(S, 'Ledger: A salary deducted', '500.00', b.branches.find((r) => r.branchId === A)!.salaryDeducted);
    ev.assertEquals(S, 'Ledger: B salary deducted', '100.00', b.branches.find((r) => r.branchId === B)!.salaryDeducted);
    ev.assertEquals(S, 'Ledger: company salary deducted', '600.00', b.companyTotal.salaryDeducted);
    const ledger = ok(await api.get(`/employees/${shop.employee.id}/due-ledger?pageSize=100`)).body.data as
      { kind: string; amount: string; branchId: string; remarks: string; referenceNo: string; invoices: { invoiceId: string; amount: string }[] }[];
    const deductions = ledger.filter((t) => t.kind === 'SALARY_DEDUCTION');
    const byText = (x: unknown, y: unknown) => String(x).localeCompare(String(y));
    expect(deductions.map((t) => `${t.branchId}:${t.amount}`).sort(byText)).toEqual([`${A}:-500.00`, `${B}:-100.00`].sort(byText));
    expect(deductions.every((t) => t.remarks.includes('PR-2026-10'))).toBe(true);
    expect(deductions.flatMap((t) => t.invoices.map((i) => `${i.invoiceId}:${i.amount}`)).sort(byText)).toEqual([`${a1.id}:500.00`, `${b1.id}:100.00`].sort(byText));
    // Never labelled as a collection.
    expect(ledger.filter((t) => t.kind.endsWith('_COLLECTION')).map((t) => t.amount).sort(byText)).toEqual(['-120.00', '-300.00']);
    await assertBooksReconcile(ctx);
  });

  it('[10] a salary deduction creates no cashbook entry, no cash and no bank receipt', async () => {
    expect(await count(`SELECT COUNT(*) AS n FROM cash_transactions WHERE source_id = $1`, [batchId])).toBe(0);
    const lines: { key: string | null; debit: string; credit: string; branch_id: string }[] = await ctx.ds.query(
      `SELECT am.key, l.debit, l.credit, j.branch_id FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
         LEFT JOIN account_mappings am ON am.account_id = l.account_id
        WHERE j.reference_type = 'SALARY_DEDUCTION' AND j.reference_id = $1 ORDER BY j.branch_id, l.line_no`, [batchId]);
    expect(new Set(lines.map((l) => l.key))).toEqual(new Set(['SALARY_DEDUCTION_CLEARING', 'EMPLOYEE_RECEIVABLE']));
    const cashOrBank: { n: string }[] = await ctx.ds.query(
      `SELECT COUNT(*) AS n FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id WHERE j.reference_id = $1 AND a.is_cash_equivalent`, [batchId]);
    expect(Number(cashOrBank[0].n)).toBe(0);
    ev.assertEquals('10. No cash for salary deduction', 'Receivable credited at A', '500.00', lines.find((l) => l.branch_id === A && l.key === 'EMPLOYEE_RECEIVABLE')!.credit);
    ev.assertEquals('10. No cash for salary deduction', 'Receivable credited at B', '100.00', lines.find((l) => l.branch_id === B && l.key === 'EMPLOYEE_RECEIVABLE')!.credit);
    const dash = ok(await api.get('/dashboard')).body;
    expect(dash.paymentMethods.some((p: { type: string }) => p.type === 'SALARY')).toBe(false);
  });

  // ------------------------------------------------------------------ 11. duplicates

  it('[11] the same salary deduction and the same collection cannot be applied twice', async () => {
    expect((await api.post(`/salary-deductions/${batchId}/confirm`, {})).status).toBe(409);
    const again = await exportBatch('2026-10-15', '2026-10-31');
    const dup = await api.post(`/salary-deductions/${again}/confirm`, {
      items: [{ employeeId: shop.employee.id, confirmedAmount: '50.00' }, { employeeId: other.id, confirmedAmount: '0.00' }],
    });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DUPLICATE_SALARY_DEDUCTION');
    ok(await api.post(`/salary-deductions/${again}/cancel`), 200);
    const nextMonth = await exportBatch('2026-11-01', '2026-11-30');
    const refReuse = await api.post(`/salary-deductions/${nextMonth}/confirm`, {
      items: [{ employeeId: shop.employee.id, confirmedAmount: '50.00' }, { employeeId: other.id, confirmedAmount: '0.00' }],
      payrollReference: 'pr-2026-10',
    });
    expect(refReuse.status).toBe(409);
    expect(refReuse.body.code).toBe('DUPLICATE_PAYROLL_REFERENCE');
    ok(await api.post(`/salary-deductions/${nextMonth}/cancel`), 200);
    // Collections: a retried request returns the original receipt and charges nothing.
    const first = ok(await pay(A, '300.00', 'CASH', { idempotencyKey: 'branch-collect-A-0001' }), 201).body;
    expect(await count(`SELECT COUNT(*) AS n FROM due_collections WHERE idempotency_key = 'branch-collect-A-0001'`)).toBe(1);
    expect(first.dueAfter).toBe('1220.00'); // the original receipt, not a new one
    ev.assertEquals('11. Duplicates prevented', 'Due unchanged by retries', '500.00', await dueOf(ctx, shop.employee.id));
  });

  // ------------------------------------------------------------------ 12. concurrency on one invoice

  it('[12] concurrent collections cannot over-allocate one invoice', async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      pay(B, '200.00', 'BANK', { allocations: [{ invoiceId: b1.id, amount: '200.00' }] })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409).every((r) => ['ALLOCATION_EXCEEDS_INVOICE', 'BRANCH_DUE_EXCEEDED', 'DUE_OVERPAYMENT'].includes(r.body.code))).toBe(true);
    ev.assertEquals('12. Concurrent collections', 'Invoice B1 remaining', '100.00', await remaining(b1.id));
    const [chk] = await ctx.ds.query(
      `SELECT i.due_settled, (SELECT SUM(amount) FROM invoice_due_settlements s WHERE s.invoice_id = i.id) AS entries FROM sales_invoices i WHERE i.id = $1`, [b1.id]);
    expect(chk.due_settled).toBe(chk.entries);
    ev.assertEquals('12. Concurrent collections', 'Company-wide due', '100.00', await dueOf(ctx, shop.employee.id));
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 13. returns and cancellations

  it('[13] returns and cancellations keep branch and employee balances right, never settling another branch\'s invoice', async () => {
    const S = '13. Returns and cancellations';
    const a2 = await sell(A, [rice('5')]); // 400 due at A
    ok(await pay(A, '400.00', 'CASH', { allocations: [{ invoiceId: a2.id, amount: '400.00' }] }), 201); // a2 paid off
    const a3 = await sell(A, [rice('2')]); // 160 due at A
    ev.assertEquals(S, 'Company due before return', '260.00', await dueOf(ctx, shop.employee.id));
    // Returning a2 (400, already collected): that money may only move to A's open invoices (a3, 160);
    // B1 (older, 100 open) is not touched; the remaining 240 is refunded.
    const ret = ok(await api.post('/sales-returns', { invoiceId: a2.id, items: [{ invoiceItemId: a2.items[0].id, quantity: '5' }], reason: 'Wrong item' }), 201).body;
    const refunds = Object.fromEntries(ret.refunds.map((r: { paymentMethod: { code: string }; amount: string }) => [r.paymentMethod.code, r.amount]));
    expect(refunds).toEqual({ EMPLOYEE_DUE: '160.00', CASH: '240.00' });
    ev.assertEquals(S, 'Invoice A3 settled by moved money', '0.00', await remaining(a3.id));
    ev.assertEquals(S, 'Invoice B1 untouched', '100.00', await remaining(b1.id));
    ev.assertEquals(S, 'Company due after return', '100.00', await dueOf(ctx, shop.employee.id));
    // A cancellation reverses its own due at its own branch.
    const b2 = await sell(B, [oil('1')]);
    ev.assertEquals(S, 'Company due after B2', '280.00', await dueOf(ctx, shop.employee.id));
    ok(await api.post(`/sales/${b2.id}/cancel`, { reason: 'Entered by mistake' }), 200);
    ev.assertEquals(S, 'Company due after cancellation', '100.00', await dueOf(ctx, shop.employee.id));
    const b = await breakdown();
    ev.assertEquals(S, 'Branch A remaining', '0.00', branchDue(b, A));
    ev.assertEquals(S, 'Branch B remaining', '100.00', branchDue(b, B));
    ev.assertEquals(S, 'Branch A return adjustment (a2 reversal net of moved money)', '0.00',
      b.invoices.find((i) => i.invoiceId === a2.id)!.returnAdjustment);
    ev.assertEquals(S, 'Branch A return adjustment on a3 (money moved in)', '160.00', b.invoices.find((i) => i.invoiceId === a3.id)!.returnAdjustment);
    const branches: { branch_id: string }[] = await ctx.ds.query(`SELECT DISTINCT branch_id FROM employee_due_transactions WHERE reference_id = $1`, [ret.id]);
    expect(branches.map((r) => r.branch_id)).toEqual([A]);
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ 1 / 2. dashboard

  it('[1] the All Branches (Central Store) dashboard equals the sum of the branches, nothing counted twice', async () => {
    const S = '1. Consolidated dashboard';
    const d = ok(await api.get('/dashboard')).body;
    const bd = d.branchBreakdown.today;
    const sumOf = (key: string) => bd.rows.reduce((t: number, r: Record<string, string>) => t + Number(r[key]), 0).toFixed(2);
    for (const [label, top, key] of [
      ['Gross sales', d.today.grossSales, 'grossSales'], ['Net sales', d.today.netSales, 'netSales'], ['Sales returns', d.today.salesReturns, 'salesReturns'],
      ['Due collections', d.today.dueCollections, 'dueCollections'], ['Cash received', d.cashReceived, 'cashReceived'],
      ['Bank received', d.bankReceived, 'bankReceived'], ['Purchases', d.today.purchases, 'purchases'], ['Vendor payable', d.vendorPayable, 'vendorPayable'],
    ] as const) {
      ev.assertEquals(S, `${label}: consolidated = Σ branches`, top, sumOf(key));
      ev.assertEquals(S, `${label}: totals row = Σ branches`, bd.totals[key], sumOf(key));
    }
    // Independent figures straight from the posted documents.
    const [db] = await ctx.ds.query(`SELECT (SELECT SUM(total) FROM sales_invoices)::numeric(14,2) AS sales, (SELECT SUM(amount) FROM due_collections)::numeric(14,2) AS collections`);
    ev.assertEquals(S, 'Gross sales = invoices posted', db.sales, d.today.grossSales);
    ev.assertEquals(S, 'Collections = receipts posted', db.collections, d.today.dueCollections);
    // Employee due: the company total = Σ branch-attributed due + due not linked to an invoice.
    const companyDue = (await ctx.ds.query(`SELECT SUM(current_due)::numeric(14,2) AS v FROM employee_credit_accounts`))[0].v;
    ev.assertEquals(S, 'Employee due = company balances', companyDue, d.employeeDue);
    ev.assertEquals(S, 'Employee due = Σ branches + not linked', d.employeeDue, (Number(sumOf('employeeDue')) + Number(d.branchBreakdown.employeeDueNotLinkedToInvoice)).toFixed(2));
    // The central warehouse has no sales: it is not listed as a sales branch.
    expect(bd.rows.map((r: { code: string }) => r.code)).not.toContain('CW');
    expect(bd.rows.map((r: { code: string }) => r.code)).toEqual(expect.arrayContaining(['B01', 'B02']));
  });

  it('[2] selecting Branch A shows only Branch A\'s sales, collections and branch-attributed due', async () => {
    const S = '2. Branch A view';
    const all = ok(await api.get('/dashboard')).body;
    const rowA = all.branchBreakdown.today.rows.find((r: { branchId: string }) => r.branchId === A);
    const dA = ok(await api.get(`/dashboard?branchId=${A}`)).body;
    ev.assertEquals(S, 'Gross sales = A row', rowA.grossSales, dA.today.grossSales);
    ev.assertEquals(S, 'Collections = A row', rowA.dueCollections, dA.today.dueCollections);
    ev.assertEquals(S, 'Cash received = A row', rowA.cashReceived, dA.cashReceived);
    ev.assertEquals(S, 'Bank received = A row', rowA.bankReceived, dA.bankReceived);
    const [aDb] = await ctx.ds.query(
      `SELECT (SELECT SUM(total) FROM sales_invoices WHERE branch_id = $1)::numeric(14,2) AS sales,
              (SELECT COALESCE(SUM(amount), 0) FROM due_collections WHERE branch_id = $1)::numeric(14,2) AS collections,
              (SELECT COALESCE(SUM(due_amount - due_reversed - due_settled), 0) FROM sales_invoices WHERE branch_id = $1)::numeric(14,2) AS due`, [A]);
    ev.assertEquals(S, 'Gross sales = A invoices only', aDb.sales, dA.today.grossSales);
    ev.assertEquals(S, 'Collections = A receipts only', aDb.collections, dA.today.dueCollections);
    ev.assertEquals(S, 'Employee due = open on A invoices', aDb.due, dA.employeeDue);
    expect(dA.employeeDueScope).toBe('BRANCH');
    expect(dA.branchBreakdown.today.rows.map((r: { branchId: string }) => r.branchId)).toEqual([A]);
    // B's figures are not in A's view.
    const dB = ok(await api.get(`/dashboard?branchId=${B}`)).body;
    ev.assertEquals(S, 'A + B gross sales = consolidated', all.today.grossSales, (Number(dA.today.grossSales) + Number(dB.today.grossSales)).toFixed(2));
    ev.assertEquals(S, 'E100 B due not in A view', '100.00', (await breakdown()).branches.find((r) => r.branchId === B)!.remainingDue);
  });

  // ------------------------------------------------------------------ 3. sales history

  it('[3] Sales History applies the same branch filter to records, totals and pagination', async () => {
    const S = '3. Sales History';
    const all = ok(await api.get('/sales?pageSize=3')).body;
    const a = ok(await api.get(`/sales?branchId=${A}&pageSize=100`)).body;
    const b = ok(await api.get(`/sales?branchId=${B}&pageSize=100`)).body;
    expect(all.data).toHaveLength(3);
    expect(all.total).toBe(a.total + b.total);
    expect(all.totals.invoices).toBe(all.total);
    for (const key of ['total', 'paidAmount', 'dueAmount', 'dueSettled', 'dueReversed', 'returnedTotal', 'dueOutstanding']) {
      ev.assertEquals(S, `${key}: all = A + B`, all.totals[key], (Number(a.totals[key]) + Number(b.totals[key])).toFixed(2));
    }
    expect(a.data.every((r: { branchId: string; branchName: string }) => r.branchId === A && r.branchName)).toBe(true);
    expect(all.data.every((r: { branchName: string }) => !!r.branchName)).toBe(true);
    const [aDb] = await ctx.ds.query(`SELECT SUM(total)::numeric(14,2) AS v, COUNT(*) AS n FROM sales_invoices WHERE branch_id = $1`, [A]);
    ev.assertEquals(S, 'Branch A total = A invoices', aDb.v, a.totals.total);
    // Status, outstanding and search filters combine with the branch filter.
    const cancelledA = ok(await api.get(`/sales?branchId=${A}&status=CANCELLED`)).body;
    expect(cancelledA.total).toBe(0);
    const cancelledB = ok(await api.get(`/sales?branchId=${B}&status=CANCELLED`)).body;
    expect(cancelledB.total).toBe(1);
    const openB = ok(await api.get(`/sales?branchId=${B}&outstanding=true&employeeId=${shop.employee.id}`)).body;
    expect(openB.data.map((r: { id: string }) => r.id)).toEqual([b1.id]);
    ev.assertEquals(S, 'Outstanding at B', '100.00', openB.totals.dueOutstanding);
    const search = ok(await api.get(`/sales?branchId=${A}&search=${b1.invoiceNo}`)).body;
    expect(search.total).toBe(0);
  });

  // ------------------------------------------------------------------ 14. authorization

  it('[14] a Branch B manager cannot read or act on Branch A through direct API calls', async () => {
    const mgr = ctx.api(await ctx.createUser({ username: 'mgr-b', role: 'MANAGER', branches: ['B02'] }));
    for (const url of [
      `/dashboard?branchId=${A}`, `/dashboard/sales-summary?branchId=${A}`, `/sales?branchId=${A}`, `/sales/${a1.id}`, `/employee-due?branchId=${A}`,
      `/due-collections?branchId=${A}`, `/employees/${shop.employee.id}/due-breakdown?branchId=${A}`,
      `/employees/${shop.employee.id}/due-ledger?branchId=${A}`, `/dashboard/today?branchId=${A}`,
    ]) {
      const res = await mgr.get(url);
      expect(res.status, url).toBe(403);
    }
    expect((await pay(A, '10.00', 'CASH', {}, mgr)).status).toBe(403);
    // Without a filter they get their own branch only.
    const dash = ok(await mgr.get('/dashboard')).body;
    expect(dash.branchBreakdown.today.rows.map((r: { branchId: string }) => r.branchId)).toEqual([B]);
    const list = ok(await mgr.get('/sales?pageSize=100')).body;
    expect(list.data.every((r: { branchId: string }) => r.branchId === B)).toBe(true);
    // The employee's company-wide due is visible (it is one balance), but A's invoices are not.
    const bd = await breakdown('', mgr);
    expect(bd.currentDue).toBe('100.00');
    expect(bd.invoices.every((i) => i.branchId === B)).toBe(true);
    expect(bd.branches.map((r) => r.branchId)).toEqual([B, null]);
    const ledger = ok(await mgr.get(`/employees/${shop.employee.id}/due-ledger?pageSize=100`)).body.data as { branchId: string }[];
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger.every((t) => t.branchId === B)).toBe(true);
    // A salesman keeps the restricted dashboard.
    const sam = ctx.api(await ctx.createUser({ username: 'sam-a', role: 'SALESMAN', branches: ['B01'] }));
    expect((await sam.get('/dashboard')).status).toBe(403);
    expect((await sam.get(`/dashboard/today?branchId=${B}`)).status).toBe(403);
  });

  // ------------------------------------------------------------------ 15. reconciliation

  it('[15] branch-wise receivables reconcile with the company-wide receivable, the due ledger and the general ledger', async () => {
    const S = '15. Reconciliation';
    for (const [name, id] of [['A', A], ['B', B], ['Central', shop.central]] as const) {
      const [r] = await ctx.ds.query(
        `SELECT (SELECT COALESCE(SUM(amount), 0) FROM employee_due_transactions WHERE branch_id = $1)::numeric(14,2) AS ledger,
                (SELECT COALESCE(SUM(due_amount - due_reversed - due_settled), 0) FROM sales_invoices WHERE branch_id = $1)::numeric(14,2) AS invoices`, [id]);
      const gl = await glBalance(ctx, 'EMPLOYEE_RECEIVABLE', id);
      ev.assertEquals(S, `Branch ${name}: GL receivable = due ledger`, gl, r.ledger);
      ev.assertEquals(S, `Branch ${name}: due ledger = open invoices`, r.ledger, r.invoices);
    }
    const company = await glBalance(ctx, 'EMPLOYEE_RECEIVABLE');
    const [tot] = await ctx.ds.query(`SELECT SUM(current_due)::numeric(14,2) AS balances, (SELECT SUM(amount) FROM employee_due_transactions)::numeric(14,2) AS ledger FROM employee_credit_accounts`);
    ev.assertEquals(S, 'Company: GL = employee balances', company, tot.balances);
    ev.assertEquals(S, 'Company: due ledger = employee balances', tot.ledger, tot.balances);
    const b = await breakdown();
    ev.assertEquals(S, 'E100: Σ branch remaining + not linked = balance', b.currentDue,
      (b.branches.reduce((t, r) => t + Number(r.remainingDue), 0) + Number(b.notLinkedToInvoice)).toFixed(2));
    ev.assertEquals(S, 'E100: Σ branch remaining = open invoices', await openAt(null), b.companyTotal.remainingDue);
    const due = ok(await api.get('/employee-due')).body;
    expect(due.reconciliation.reconciled).toBe(true);
    expect(ev.rows.filter((r) => r.status === 'FAIL')).toHaveLength(0);
    await assertBooksReconcile(ctx);
  });
});
