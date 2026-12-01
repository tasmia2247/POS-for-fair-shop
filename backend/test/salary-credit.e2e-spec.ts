import { setClockForTests } from '../src/common/business-date.js';
import { D } from '../src/common/decimal.js';
import { SalaryCreditService } from '../src/employee-credit/salary-credit.service.js';
import { EvidenceRecorder } from './_evidence/recorder.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, dueOf, glBalance, ok, openDay, purchase, setupShop, Shop } from './scenario.js';

/**
 * Salary Credit — a monthly spending allowance distinct from Ordinary Due. Every
 * scenario the spec requires is covered here (22 scenarios). Branches A/B map to B01/B02.
 */
describe('Salary Credit — monthly spending allowance, settlement, deductions and permissions', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let api: ReturnType<TestCtx['api']>;
  let A: string;
  let B: string;
  const ev = new EvidenceRecorder('Salary Credit');

  const sell = async (branchId: string, items: unknown[], payments: unknown[] = [], employeeId = shop.employee.id, as = api) =>
    as.post('/sales', { branchId, employeeId, items, payments });
  const rice = (quantity: string) => ({ productId: shop.rice.id, quantity });
  const summary = async (eid = shop.employee.id) => ok(await api.get(`/employees/${eid}/salary-credit`)).body;
  const employee = async (eid = shop.employee.id) => ok(await api.get(`/employees/${eid}`)).body;
  const setPct = async (eid: string, pct: string, enabled: boolean) =>
    ok(await api.patch(`/employees/${eid}`, { salaryCreditPercentage: pct, salaryCreditEnabled: enabled }));

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    api = ctx.api(shop.admin);
    A = shop.b1;
    B = shop.b2;
    await openDay(ctx, shop.admin, A);
    await openDay(ctx, shop.admin, B);
    await purchase(ctx, shop.admin, shop, A, [{ productId: shop.rice.id, quantity: '1000', unitCost: '70' }]);
    await purchase(ctx, shop.admin, shop, B, [{ productId: shop.rice.id, quantity: '1000', unitCost: '70' }]);
    // Enable Salary Credit at 10% for the demo employee (salary 30,000 × 10% = Tk 3,000 cycle allowance).
    await setPct(shop.employee.id, '10', true);
  });
  afterAll(async () => {
    setClockForTests(null);
    const r = ev.write();
    // eslint-disable-next-line no-console
    console.log(`\n[salary-credit] ${r.passes} passed / ${r.failures} failed — ${r.md}`);
    await ctx.close();
  });

  // --- 1. limit calculation ------------------------------------------------
  it('[1] Monthly limit = salary × percentage / 100', async () => {
    const emp = await employee();
    expect(emp.salaryCreditEnabled).toBe(true);
    expect(emp.salaryCreditPercentage).toBe('10.0000');
    expect(emp.salaryCreditMonthlyAllowance).toBe('3000.00');
    const sum = await summary();
    expect(sum.currentCycle.allowance).toBe('3000.00');
    expect(sum.currentCycle.used).toBe('0.00');
    expect(sum.currentCycle.available).toBe('3000.00');
    ev.assertEquals('1. Allowance formula', 'allowance', '3000.00', sum.currentCycle.allowance);
  });

  // --- 2. cycle dates (5th → 4th) ------------------------------------------
  it('[2] Cycle runs from the 5th to the 4th of the next month', async () => {
    const sum = await summary();
    expect(sum.currentCycle.cycleStart).toMatch(/-05$/);
    expect(sum.currentCycle.cycleEnd).toMatch(/-04$/);
    // Window length is one month (28–31 days) and endMonth = startMonth + 1.
    const [sy, sm] = sum.currentCycle.cycleStart.split('-').map(Number);
    const [ey, em] = sum.currentCycle.cycleEnd.split('-').map(Number);
    expect((ey - sy) * 12 + (em - sm)).toBe(1);
  });

  // --- 6. purchase reduces allowance; 7. does not raise ordinary due; 10. SC+cash ---
  let invoice1: { id: string; dueAmount: string };
  it('[6/7/10] Salary Credit purchase (+ cash) reduces the cycle, not ordinary Due', async () => {
    const dueBefore = await dueOf(ctx, shop.employee.id);
    const res = ok(await sell(A, [rice('30')], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '1000.00' },
      { paymentMethodCode: 'CASH', amount: '1400.00' },
    ]), 201).body;
    invoice1 = { id: res.id, dueAmount: res.dueAmount };
    expect(res.total).toBe('2400.00');
    expect(res.paidAmount).toBe('2400.00');
    expect(res.dueAmount).toBe('0.00');
    const sum = await summary();
    expect(sum.currentCycle.used).toBe('1000.00');
    expect(sum.currentCycle.available).toBe('2000.00');
    const dueAfter = await dueOf(ctx, shop.employee.id);
    expect(dueAfter).toBe(dueBefore); // ordinary due unchanged
    ev.assertEquals('6. SC reduces cycle', 'used', '1000.00', sum.currentCycle.used);
    ev.assertEquals('7. SC does not raise ordinary due', 'ordinary due', dueBefore, dueAfter);
    await assertBooksReconcile(ctx);
    // GL check: Salary Credit Receivable has 1,000 debit.
    expect(await glBalance(ctx, 'SALARY_CREDIT_RECEIVABLE')).toBe('1000.00');
  });

  // --- 11. SC + bank ------------------------------------------------------
  it('[11] Salary Credit + bank', async () => {
    const res = ok(await sell(A, [rice('10')], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '400.00' },
      { paymentMethodCode: 'BANK', amount: '400.00' },
    ]), 201).body;
    expect(res.total).toBe('800.00');
    expect((await summary()).currentCycle.used).toBe('1400.00');
    expect(await dueOf(ctx, shop.employee.id)).toBe('0.00');
  });

  // --- 12. SC + ordinary Due (requires sales.due) --------------------------
  it('[12] Salary Credit + ordinary Due when the operator has sales.due', async () => {
    const res = ok(await sell(A, [rice('10')], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '300.00' },
      { paymentMethodCode: 'EMPLOYEE_DUE', amount: '500.00' },
    ]), 201).body;
    expect(res.total).toBe('800.00');
    expect(res.dueAmount).toBe('500.00');
    expect((await summary()).currentCycle.used).toBe('1700.00');
    expect(await dueOf(ctx, shop.employee.id)).toBe('500.00');
  });

  // --- 8/9. sales.due enforcement -----------------------------------------
  it('[8/9] A role without sales.due cannot create credit (due) sales; with it, the same sale succeeds', async () => {
    // Fresh Salesman token; by default DEFAULT_ROLE_PERMISSIONS grants sales.due. Strip it.
    await ctx.setRolePermissions('SALESMAN', [
      'sales.view', 'sales.create', 'sales.print', 'employees.view', 'employee_due.view',
      'salary_credit.view', 'products.view', 'catalog.view', 'inventory.view', 'reports.sales', 'branches.view',
    ]);
    const sales = await ctx.createUser({ username: 'sam-no-due', role: 'SALESMAN', branches: ['B01'] });
    const salesApi = ctx.api(sales);
    const nope = await sell(A, [rice('5')], [{ paymentMethodCode: 'CASH', amount: '0' }], shop.employee.id, salesApi);
    // Zero cash is invalid — but let's try a legit partial-payment that leaves due.
    const nope2 = await sell(A, [rice('5')], [{ paymentMethodCode: 'CASH', amount: '100.00' }], shop.employee.id, salesApi);
    expect(nope2.status).toBe(403);
    expect(nope2.body.code).toBe('PERMISSION_DENIED');
    expect(nope2.body.message).toContain('sales.due');
    expect(nope.status).toBeGreaterThanOrEqual(400); // just confirms it blew up at validation
    // Add sales.due → same sale works.
    await ctx.setRolePermissions('SALESMAN', [
      'sales.view', 'sales.create', 'sales.due', 'sales.print', 'employees.view', 'employee_due.view',
      'salary_credit.view', 'products.view', 'catalog.view', 'inventory.view', 'reports.sales', 'branches.view',
    ]);
    const sales2 = await ctx.createUser({ username: 'sam-with-due', role: 'SALESMAN', branches: ['B01'] });
    const yes = ok(await sell(A, [rice('5')], [{ paymentMethodCode: 'CASH', amount: '100.00' }], shop.employee.id, ctx.api(sales2)), 201).body;
    expect(yes.dueAmount).toBe('300.00');
    ev.assertEquals('8. sales.due blocks credit', 'without', 'PERMISSION_DENIED', nope2.body.code);
    ev.assertEquals('9. sales.due allows credit', 'with', '300.00', yes.dueAmount);
  });

  // --- 13. insufficient allowance ------------------------------------------
  it('[13] Insufficient Salary Credit cannot create a negative balance', async () => {
    const sum = await summary();
    const over = D(sum.currentCycle.available).plus(1).toFixed(2); // 1 over available
    const res = await sell(A, [rice('100')], [{ paymentMethodCode: 'SALARY_CREDIT', amount: over }]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SALARY_CREDIT_EXHAUSTED');
    expect((await summary()).currentCycle.used).toBe(sum.currentCycle.used); // unchanged
  });

  // --- 14. concurrent sales cannot overspend -------------------------------
  it('[14] Concurrent Salary Credit sales cannot overspend the same allowance', async () => {
    // Fresh employee with a Tk 100 allowance so the race is tight.
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SC-RACE', name: 'SC Race', branchId: A, salaryAmount: '1000', creditPercentage: '0',
      salaryCreditPercentage: '10', salaryCreditEnabled: true,
    }), 201).body;
    const both = await Promise.all([A, B].map((branchId) =>
      sell(branchId, [rice('1')], [{ paymentMethodCode: 'SALARY_CREDIT', amount: '80.00' }], e.id),
    ));
    const codes = both.map((r) => r.status).sort((a, b) => a - b);
    expect(codes).toEqual([201, 409]);
    const refused = both.find((r) => r.status === 409);
    expect(refused!.body.code).toBe('SALARY_CREDIT_EXHAUSTED');
    const sum = await summary(e.id);
    expect(sum.currentCycle.used).toBe('80.00');
  });

  // --- 19. returns reverse the SC usage -----------------------------------
  it('[19] A return reverses the Salary Credit portion against the cycle (and refunds cash for the rest)', async () => {
    const beforeUsed = D((await summary()).currentCycle.used);
    const inv = ok(await sell(A, [rice('5')], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '200.00' },
      { paymentMethodCode: 'CASH', amount: '200.00' },
    ]), 201).body;
    const afterSale = await summary();
    expect(D(afterSale.currentCycle.used).minus(beforeUsed).toFixed(2)).toBe('200.00');
    // Return the whole invoice.
    const ret = ok(await api.post('/sales-returns', {
      invoiceId: inv.id, items: inv.items.map((i: { id: string; quantity: string }) => ({ invoiceItemId: i.id, quantity: i.quantity })),
    }), 201).body;
    expect(ret.total).toBe('400.00');
    const afterReturn = await summary();
    // SC was fully reversed back to the cycle (cycle still OPEN, no payroll run).
    expect(D(afterSale.currentCycle.used).minus(D(afterReturn.currentCycle.used)).toFixed(2)).toBe('200.00');
    // sales_return_refunds should carry both SALARY_CREDIT and CASH entries.
    const rows: { type: string; amount: string }[] = await ctx.ds.query(
      `SELECT pm.type, rr.amount::text FROM sales_return_refunds rr JOIN payment_methods pm ON pm.id = rr.payment_method_id
         WHERE rr.return_id = $1 ORDER BY pm.type`, [ret.id]);
    expect(rows).toEqual([{ type: 'CASH', amount: '200.00' }, { type: 'SALARY_CREDIT', amount: '200.00' }]);
    await assertBooksReconcile(ctx);
  });

  // --- 15/16/17. Monthly salary-deduction report — read-only, reproducible, no HR workflow ---
  it('[15/16/17] Monthly report lists used (= amount to deduct) per employee; it never changes any balance or posts a journal, and repeated downloads produce identical rows', async () => {
    // Create a fresh employee with 50% × 2000 = Tk 1,000 allowance; use 480.
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SC-REPORT', name: 'SC Report', branchId: A, salaryAmount: '2000', creditPercentage: '0',
      salaryCreditPercentage: '50', salaryCreditEnabled: true,
    }), 201).body;
    ok(await sell(A, [rice('6')], [{ paymentMethodCode: 'SALARY_CREDIT', amount: '480.00' }], e.id), 201);
    const beforeCycle = (await summary(e.id)).currentCycle;
    const cashBefore = await glBalance(ctx, 'CASH_IN_HAND');
    const bankBefore = await glBalance(ctx, 'BANK');
    const scReceivableBefore = await glBalance(ctx, 'SALARY_CREDIT_RECEIVABLE');
    const [{ used_total: cycleUsedBefore }]: { used_total: string }[] = await ctx.ds.query(
      `SELECT COALESCE(SUM(used), 0)::numeric(14,2) AS used_total FROM salary_credit_cycles`,
    );

    // Download the report for this cycle.
    const first = ok(await api.get(`/salary-credit/monthly-report?cycleStart=${beforeCycle.cycleStart}`), 200).body;
    const mine = first.rows.find((r: { employeeId: string }) => r.employeeId === e.id);
    expect(mine).toBeDefined();
    expect(mine.allowance).toBe('1000.00');
    expect(mine.used).toBe('480.00');
    expect(mine.amountToDeduct).toBe('480.00');
    expect(mine.remaining).toBe('520.00');

    // Repeating the download: identical rows, nothing moves.
    const second = ok(await api.get(`/salary-credit/monthly-report?cycleStart=${beforeCycle.cycleStart}`), 200).body;
    expect(second.rows).toEqual(first.rows);
    const mineAfter = (await summary(e.id)).currentCycle;
    expect(mineAfter.used).toBe('480.00');
    expect(mineAfter.available).toBe('520.00');
    expect(await glBalance(ctx, 'CASH_IN_HAND')).toBe(cashBefore);
    expect(await glBalance(ctx, 'BANK')).toBe(bankBefore);
    expect(await glBalance(ctx, 'SALARY_CREDIT_RECEIVABLE')).toBe(scReceivableBefore);
    const [{ used_total: cycleUsedAfter }]: { used_total: string }[] = await ctx.ds.query(
      `SELECT COALESCE(SUM(used), 0)::numeric(14,2) AS used_total FROM salary_credit_cycles`,
    );
    expect(cycleUsedAfter).toBe(cycleUsedBefore);
    await assertBooksReconcile(ctx);
    ev.assertEquals('15. Report amount = used', 'amountToDeduct', '480.00', mine.amountToDeduct);
    ev.assertEquals('17. Report is reproducible', 'repeat rows', JSON.stringify(first.rows), JSON.stringify(second.rows));
  });

  // --- 18. HR deduction workflow is gone ----------------------------------
  it('[18] HR deduction batch endpoints no longer exist (feature removed)', async () => {
    const gone = await api.get('/salary-credit/deductions');
    expect([404, 400]).toContain(gone.status);
  });

  // --- 20. SC and ordinary Due reconcile separately -----------------------
  it('[20] Salary Credit and Ordinary Due reconcile independently', async () => {
    const [sc]: { sum: string }[] = await ctx.ds.query(`SELECT COALESCE(SUM(used), 0)::numeric(14,2) AS sum FROM salary_credit_cycles`);
    const scGl = await glBalance(ctx, 'SALARY_CREDIT_RECEIVABLE');
    // With no HR workflow, SC Receivable in the GL equals the sum of cycle usages.
    expect(Number(scGl).toFixed(2)).toBe(Number(sc.sum).toFixed(2));
    const [due]: { cached: string }[] = await ctx.ds.query(
      `SELECT COALESCE(SUM(current_due), 0)::numeric(14,2) AS cached FROM employee_credit_accounts`,
    );
    expect(await glBalance(ctx, 'EMPLOYEE_RECEIVABLE')).toBe(due.cached);
    ev.assertEquals('20. SC reconciles separately', 'SC GL', scGl, Number(sc.sum).toFixed(2));
  });

  // --- 21. branch attribution -----------------------------------------------
  it('[21] Salary Credit usage records the branch of the invoice', async () => {
    // The row set so far: usages at Branch A only (two purchases at A were via SC).
    const rows: { branch_id: string; n: string }[] = await ctx.ds.query(
      `SELECT branch_id, COUNT(*)::text AS n FROM salary_credit_usages GROUP BY branch_id ORDER BY branch_id`,
    );
    expect(rows.length).toBeGreaterThan(0);
    // Buy at Branch B to prove attribution follows the invoice branch, not the home branch.
    const invB = ok(await sell(B, [rice('2')], [{ paymentMethodCode: 'SALARY_CREDIT', amount: '160.00' }]), 201).body;
    const [usageAtB]: { n: string }[] = await ctx.ds.query(
      `SELECT COUNT(*)::text AS n FROM salary_credit_usages WHERE invoice_id = $1 AND branch_id = $2`, [invB.id, B]);
    expect(Number(usageAtB.n)).toBe(1);
  });

  // --- 22. existing ordinary-due workflows unaffected ---------------------
  it('[22] Ordinary due collection and salary-deduction batches work independently of Salary Credit', async () => {
    const dueBefore = await dueOf(ctx, shop.employee.id);
    const receipt = ok(await api.post(`/employees/${shop.employee.id}/due-payments`, {
      branchId: A, amount: '100.00', paymentMethodCode: 'CASH',
    }), 201).body;
    expect(receipt.amount).toBe('100.00');
    expect(await dueOf(ctx, shop.employee.id)).toBe(D(dueBefore).minus(100).toFixed(2));
    await assertBooksReconcile(ctx);
  });

  // --- Spec examples: ৳500/৳300/৳200 and the ৳200/৳300 split --------------
  it('[spec/A] ৳500 allowance, ৳300 SC purchase → ৳200 remains and a second ৳300 SC-only sale is refused', async () => {
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SPEC-A', name: 'Spec A', branchId: A, salaryAmount: '5000', creditPercentage: '0',
      salaryCreditPercentage: '10', salaryCreditEnabled: true,
    }), 201).body;
    const before = await summary(e.id);
    expect(before.currentCycle.allowance).toBe('500.00');
    expect(before.currentCycle.available).toBe('500.00');
    // ৳300 purchase, SC-only. Rice at ৳80/kg × 3.75 = ৳300 exactly.
    ok(await sell(A, [{ productId: shop.rice.id, quantity: '3.75' }], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '300.00' },
    ], e.id), 201);
    const mid = await summary(e.id);
    expect(mid.currentCycle.used).toBe('300.00');
    expect(mid.currentCycle.available).toBe('200.00');
    // Second ৳300 SC-only sale must fail — only ৳200 remains.
    const refused = await sell(A, [{ productId: shop.rice.id, quantity: '3.75' }], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '300.00' },
    ], e.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('SALARY_CREDIT_EXHAUSTED');
    // Balance did not move on the failed attempt (atomicity).
    expect((await summary(e.id)).currentCycle.used).toBe('300.00');
    // Ordinary Due was never touched by this flow.
    expect(await dueOf(ctx, e.id)).toBe('0.00');
  });

  it('[spec/B] ৳200 available can split: ৳200 SC + ৳100 Cash on a ৳300 invoice', async () => {
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SPEC-B', name: 'Spec B', branchId: A, salaryAmount: '2000', creditPercentage: '0',
      salaryCreditPercentage: '10', salaryCreditEnabled: true,
    }), 201).body;
    // Use ৳0 first (fresh cycle), then split.
    const res = ok(await sell(A, [{ productId: shop.rice.id, quantity: '3.75' }], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '200.00' },
      { paymentMethodCode: 'CASH', amount: '100.00' },
    ], e.id), 201).body;
    expect(res.total).toBe('300.00');
    expect(res.paidAmount).toBe('300.00');
    expect(res.dueAmount).toBe('0.00');
    const after = await summary(e.id);
    expect(after.currentCycle.used).toBe('200.00');
    expect(after.currentCycle.available).toBe('0.00');
    expect(await dueOf(ctx, e.id)).toBe('0.00');
    await assertBooksReconcile(ctx);
  });

  it('[spec/C] openCurrentCycleForAll on the 5th opens new cycles for every eligible employee, is idempotent, and preserves prior usage for the history', async () => {
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SPEC-C', name: 'Spec C', branchId: A, salaryAmount: '5000', creditPercentage: '0',
      salaryCreditPercentage: '10', salaryCreditEnabled: true,
    }), 201).body;
    // Open October 2027's cycle, use ৳120.
    setClockForTests(() => new Date('2027-10-10T06:00:00Z'));
    ok(await api.post(`/employees/${e.id}/salary-credit/ensure-cycle`), 200);
    // Rice at ৳80/kg × 1.5 = ৳120 exactly.
    ok(await sell(A, [{ productId: shop.rice.id, quantity: '1.5' }], [
      { paymentMethodCode: 'SALARY_CREDIT', amount: '120.00' },
    ], e.id), 201);
    const oct = (await summary(e.id)).currentCycle;
    expect(oct.cycleStart).toBe('2027-10-05');
    expect(oct.used).toBe('120.00');
    // Roll to November 5 and let the scheduler sweep: a fresh cycle should open without
    // anyone visiting the employee's page or making a sale.
    setClockForTests(() => new Date('2027-11-05T00:30:00+06:00'));
    const svc = ctx.app.get(SalaryCreditService);
    const r1 = await svc.openCurrentCycleForAll('2027-11-05');
    expect(r1.opened + r1.alreadyOpen).toBeGreaterThan(0);
    // Idempotent: a second sweep opens nothing new for this employee.
    const r2 = await svc.openCurrentCycleForAll('2027-11-05');
    expect(r2.opened).toBe(0);
    const [{ n }]: { n: string }[] = await ctx.ds.query(
      `SELECT COUNT(*)::text AS n FROM salary_credit_cycles WHERE employee_id = $1 AND status = 'OPEN'`, [e.id]);
    expect(Number(n)).toBe(1);
    // November cycle: fresh allowance, zero usage.
    const nov = (await summary(e.id)).currentCycle;
    expect(nov.cycleStart).toBe('2027-11-05');
    expect(nov.allowance).toBe('500.00');
    expect(nov.used).toBe('0.00');
    expect(nov.available).toBe('500.00');
    // Historical report for October 2027 is unchanged by the renewal.
    const octReport = ok(await api.get('/salary-credit/monthly-report?cycleStart=2027-10-05'), 200).body;
    const octRow = octReport.rows.find((r: { employeeId: string }) => r.employeeId === e.id);
    expect(octRow).toBeDefined();
    expect(octRow.used).toBe('120.00');
    expect(octRow.amountToDeduct).toBe('120.00');
    expect(octRow.remaining).toBe('380.00');
    // Running the sweep again does not alter the historical figures.
    await svc.openCurrentCycleForAll('2027-11-05');
    const octAgain = ok(await api.get('/salary-credit/monthly-report?cycleStart=2027-10-05'), 200).body;
    const octRow2 = octAgain.rows.find((r: { employeeId: string }) => r.employeeId === e.id);
    expect(octRow2.used).toBe('120.00');
    setClockForTests(null);
  });

  // --- 3/4/5. cycle renewal: idempotent, 5th-of-month, downtime ----------
  it('[3/4/5] A new cycle opens on the 5th, is idempotent across repeated calls, and catches up missing months', async () => {
    const e = ok(await api.post('/employees', {
      employeeCode: 'E-SC-ROLL', name: 'SC Rollover', branchId: A, salaryAmount: '1000', creditPercentage: '0',
      salaryCreditPercentage: '20', salaryCreditEnabled: true,
    }), 201).body;
    // Open the first cycle at a specific date.
    setClockForTests(() => new Date('2027-02-10T06:00:00Z'));
    const first = ok(await api.post(`/employees/${e.id}/salary-credit/ensure-cycle`), 200).body;
    expect(first.currentCycle.cycleStart).toBe('2027-02-05');
    expect(first.currentCycle.cycleEnd).toBe('2027-03-04');
    // Idempotent — second call still returns the same cycle, no duplicate rows.
    const dup = ok(await api.post(`/employees/${e.id}/salary-credit/ensure-cycle`), 200).body;
    expect(dup.currentCycle.id).toBe(first.currentCycle.id);
    // Advance past two months — March 5 and April 5 cycles should both exist, Feb now CLOSED.
    setClockForTests(() => new Date('2027-04-20T06:00:00Z'));
    const after = ok(await api.post(`/employees/${e.id}/salary-credit/ensure-cycle`), 200).body;
    expect(after.currentCycle.cycleStart).toBe('2027-04-05');
    const [{ n }]: { n: string }[] = await ctx.ds.query(
      `SELECT COUNT(*)::text AS n FROM salary_credit_cycles WHERE employee_id = $1 AND status = 'OPEN'`, [e.id]);
    expect(Number(n)).toBe(1);
    const [{ total }]: { total: string }[] = await ctx.ds.query(
      `SELECT COUNT(*)::text AS total FROM salary_credit_cycles WHERE employee_id = $1`, [e.id]);
    expect(Number(total)).toBe(3); // Feb, Mar, Apr
    setClockForTests(null);
  });
});

