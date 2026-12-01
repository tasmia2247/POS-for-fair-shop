import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PurchaseSettlements1791882000000 } from '../src/database/migrations/1791882000000-PurchaseSettlements.js';
import { bootTestApp, TestCtx } from './helpers.js';
import { assertBooksReconcile, ok, openDay, setupShop, Shop, stockOf } from './scenario.js';

interface Settlement {
  purchaseTotal: string; vendorAmount: string; initialPayment: string; initialDue: string; subsequentPayments: string;
  returnCredits: string; creditApplied: string; paidToDate: string; remainingDue: string; status: string;
}
interface Purchase { id: string; purchaseNo: string; total: string; businessDate: string; createdAt: string; returnedTotal: string; items: { id: string }[]; settlement: Settlement; paymentHistory: Record<string, string>[] }

/**
 * Purchase → payment → vendor due. A purchase paid partly at once and settled later must
 * show, at every step: what was paid with it, what was paid since, what is still due — and
 * every ledger (vendor, payable, cashbook, bank, inventory) must agree.
 */
describe('Purchase payments, vendor due and their ledgers', () => {
  let ctx: TestCtx;
  let shop: Shop;
  let admin: ReturnType<TestCtx['api']>;
  let manager: ReturnType<TestCtx['api']>;
  let sales: ReturnType<TestCtx['api']>;
  let vendor2: string;
  let payableCode: string;
  const P: Record<string, Purchase> = {};

  const rice = (quantity: string, unitCost = '100.00') => ({ productId: shop.rice.id, quantity, unitCost });
  const oil = (quantity: string, unitCost = '200.00') => ({ productId: shop.oil.id, quantity, unitCost });
  const buy = async (items: unknown[], extra: Record<string, unknown> = {}, api = admin) =>
    ok(await api.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items, ...extra }), 201).body as Purchase;
  const purchase = async (id: string) => ok(await admin.get(`/purchases/${id}`)).body as Purchase;
  const pay = (body: Record<string, unknown>, vendorId = shop.vendor.id, api = admin) => api.post(`/vendors/${vendorId}/payments`, { branchId: shop.b1, ...body });
  const payable = async (vendorId = shop.vendor.id) => (ok(await admin.get(`/vendors/${vendorId}`)).body as { payableBalance: string }).payableBalance;
  const reconciliation = async () => ok(await admin.get('/vendor-payable/reconciliation')).body;
  const cashbook = async () => ok(await admin.get(`/cashbook?branchId=${shop.b1}`)).body;
  /** Debit and credit per account for the journal of one document. */
  const journal = async (referenceId: string) => {
    const rows: { code: string; debit: string; credit: string }[] = await ctx.ds.query(
      `SELECT a.code, SUM(l.debit)::numeric(14,2) AS debit, SUM(l.credit)::numeric(14,2) AS credit
         FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE j.reference_id = $1 GROUP BY a.code ORDER BY a.code`, [referenceId]);
    return Object.fromEntries(rows.map((r) => [r.code, [r.debit, r.credit]]));
  };
  const count = async (table: string) => Number((await ctx.ds.query(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
  const counts = async () => Object.fromEntries(await Promise.all(
    ['vendor_transactions', 'vendor_payments', 'journal_entries', 'cash_transactions', 'purchase_settlements', 'stock_movements', 'purchase_invoices'].map(async (t) => [t, await count(t)])));
  /** owed to vendor = initial payment + later payments + return credits + credit applied + remaining due */
  const identity = (s: Settlement) =>
    expect((Number(s.initialPayment) + Number(s.subsequentPayments) + Number(s.returnCredits) + Number(s.creditApplied) + Number(s.remainingDue)).toFixed(2)).toBe(s.vendorAmount);

  beforeAll(async () => {
    ctx = await bootTestApp();
    shop = await setupShop(ctx);
    admin = ctx.api(shop.admin);
    manager = ctx.api(await ctx.createUser({ username: 'mgr', role: 'MANAGER', branches: ['B01'] }));
    sales = ctx.api(await ctx.createUser({ username: 'sam', role: 'SALESMAN', branches: ['B01'] }));
    vendor2 = ok(await admin.post('/vendors', { name: 'Second Vendor' })).body.id;
    payableCode = (await ctx.ds.query(`SELECT a.code FROM account_mappings am JOIN chart_of_accounts a ON a.id = am.account_id WHERE am.key = 'VENDOR_PAYABLE'`))[0].code;
    await openDay(ctx, shop.admin, shop.b1, '20000.00');
  });
  afterAll(() => ctx.close());

  // ------------------------------------------------------------------ A. purchase with a partial initial payment

  it('a purchase of 10,000 with 4,000 paid at once: inventory 10,000, cash −4,000, vendor payable 6,000', async () => {
    const body = { items: [rice('100')], payments: [{ paymentMethodCode: 'CASH', amount: '4000.00' }], idempotencyKey: 'purchase-key-0001' };
    P.p1 = await buy(body.items, body);
    expect(P.p1.settlement).toEqual({
      purchaseTotal: '10000.00', vendorAmount: '10000.00', initialPayment: '4000.00', initialDue: '6000.00', subsequentPayments: '0.00',
      returnCredits: '0.00', creditApplied: '0.00', paidToDate: '4000.00', remainingDue: '6000.00', status: 'PARTIALLY_PAID',
    });
    // One balanced journal: Dr Inventory 10,000 / Cr Cash 4,000 / Cr Vendor Payable 6,000 (net).
    const j = await journal(P.p1.id);
    expect(j['1200']).toEqual(['10000.00', '0.00']);
    expect(j['1010']).toEqual(['0.00', '4000.00']);
    expect((Number(j[payableCode][1]) - Number(j[payableCode][0])).toFixed(2)).toBe('6000.00');
    expect(Object.values(j).reduce((t, [d]) => t + Number(d), 0)).toBe(Object.values(j).reduce((t, [, c]) => t + Number(c), 0));
    expect(await payable()).toBe('6000.00');
    expect(await stockOf(ctx, shop.b1, shop.rice.id)).toMatchObject({ quantity: '100.000', total_cost: '10000.00' });
    // Cashbook: 4,000 out, because it was paid in cash.
    expect((await cashbook()).day).toMatchObject({ openingBalance: '20000.00', payments: '4000.00', closingBalance: '16000.00' });

    // Vendor ledger: liability, then the initial settlement — with method, user and the purchase they belong to.
    const ledger = ok(await admin.get(`/vendors/${shop.vendor.id}/ledger`)).body;
    expect(ledger.data.map((r: Record<string, string>) => [r.type, r.amount, r.balanceAfter, r.purchaseNo])).toEqual([
      ['PAYMENT', '-4000.00', '6000.00', P.p1.purchaseNo], ['PURCHASE', '10000.00', '10000.00', P.p1.purchaseNo]]);
    expect(ledger.data[0]).toMatchObject({ paymentMethod: 'Cash', paymentMethodType: 'CASH', purchaseId: P.p1.id, branchCode: 'B01' });
    expect(ledger.data[0].paymentNo).toMatch(/^VP-B01-/);
    expect(ledger.data[0].userName).toBeTruthy();
    expect(ledger).toMatchObject({ openingBalance: '0.00', closingBalance: '6000.00', total: 2 });

    // The same request again (double click, retry): the same purchase, nothing received twice.
    const again = ok(await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, ...body }), 201).body;
    expect(again.id).toBe(P.p1.id);
    expect(await count('purchase_invoices')).toBe(1);
    expect((await stockOf(ctx, shop.b1, shop.rice.id)).quantity).toBe('100.000');
    const reused = await admin.post('/purchases', { branchId: shop.b1, vendorId: shop.vendor.id, items: [rice('1')], idempotencyKey: 'purchase-key-0001' });
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  // ------------------------------------------------------------------ B. the remaining due paid later

  it('paying the remaining 6,000 later settles the liability only: Dr Vendor Payable / Cr Cash — no inventory, no second purchase', async () => {
    const before = await counts();
    const stock = await stockOf(ctx, shop.b1, shop.rice.id);
    const res = ok(await pay({ amount: '6000.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p1.id, reference: 'Receipt 77', idempotencyKey: 'payment-key-0001' }), 201).body;
    expect(res).toMatchObject({ amount: '6000.00', atPurchase: false, allocations: [{ purchaseId: P.p1.id, purchaseNo: P.p1.purchaseNo, amount: '6000.00' }] });
    expect(await journal(res.id)).toEqual({ '1010': ['0.00', '6000.00'], [payableCode]: ['6000.00', '0.00'] });
    expect(await payable()).toBe('0.00');

    const p = await purchase(P.p1.id);
    expect(p.settlement).toMatchObject({ initialPayment: '4000.00', initialDue: '6000.00', subsequentPayments: '6000.00', paidToDate: '10000.00', remainingDue: '0.00', status: 'PAID' });
    identity(p.settlement);
    expect(p.paymentHistory.map((h) => [h.kind, h.amount, h.paymentMethod])).toEqual([['INITIAL_PAYMENT', '4000.00', 'Cash'], ['LATER_PAYMENT', '6000.00', 'Cash']]);
    expect(p.paymentHistory[1]).toMatchObject({ paymentNo: res.paymentNo, reference: 'Receipt 77' });
    expect(p.paymentHistory[1].userName).toBeTruthy();
    // The purchase itself, the stock and the purchase count are untouched.
    expect(p.total).toBe('10000.00');
    expect(await stockOf(ctx, shop.b1, shop.rice.id)).toEqual(stock);
    const after = await counts();
    expect(after).toEqual({ ...before, vendor_transactions: before.vendor_transactions + 1, vendor_payments: before.vendor_payments + 1,
      journal_entries: before.journal_entries + 1, cash_transactions: before.cash_transactions + 1, purchase_settlements: before.purchase_settlements + 1 });
    const book = await cashbook();
    expect(book.day).toMatchObject({ payments: '10000.00', closingBalance: '10000.00' });
    expect(book.reconciliation.reconciled).toBe(true);

    // Duplicate submission: answered with the first payment; a different request under the same key is refused.
    const replay = ok(await pay({ amount: '6000.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p1.id, idempotencyKey: 'payment-key-0001' }), 201).body;
    expect(replay.id).toBe(res.id);
    expect(await counts()).toEqual(after);
    expect((await pay({ amount: '5.00', paymentMethodCode: 'CASH', idempotencyKey: 'payment-key-0001' })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // Nothing more is owed: overpayment is refused, with or without naming the purchase.
    for (const body of [{ amount: '1.00', paymentMethodCode: 'CASH' }, { amount: '1.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p1.id }]) {
      const over = await pay(body);
      expect(over.status).toBe(409);
      expect(over.body.code).toBe('PAYMENT_EXCEEDS_PAYABLE');
    }
    expect(await counts()).toEqual(after);
  });

  // ------------------------------------------------------------------ installments, cash vs bank, failed and concurrent requests

  it('installments by bank and cash: bank payments never touch the cashbook, a failed request leaves nothing behind', async () => {
    P.p2 = await buy([oil('25')]); // 5,000 on credit
    P.p3 = await buy([rice('10')]); // 1,000 on credit
    expect(P.p2.settlement).toMatchObject({ initialPayment: '0.00', initialDue: '5000.00', remainingDue: '5000.00', status: 'UNPAID' });
    const cashBefore = (await cashbook()).day.payments;
    // No purchase named: the oldest open purchase of the branch is settled first.
    const bank = ok(await pay({ amount: '2000.00', paymentMethodCode: 'BANK', reference: 'TRX-1' }), 201).body;
    expect(bank.allocations).toEqual([{ purchaseId: P.p2.id, purchaseNo: P.p2.purchaseNo, amount: '2000.00' }]);
    expect(await journal(bank.id)).toEqual({ '1020': ['0.00', '2000.00'], [payableCode]: ['2000.00', '0.00'] });
    expect((await cashbook()).day.payments).toBe(cashBefore);
    const [{ n }]: { n: string }[] = await ctx.ds.query(`SELECT COUNT(*) AS n FROM cash_transactions WHERE source_id = $1`, [bank.id]);
    expect(Number(n)).toBe(0);

    // More than the purchase still owes: refused, and no ledger, journal, cashbook or payment row exists afterwards.
    const before = await counts();
    const tooMuch = await pay({ amount: '3500.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p2.id });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body).toMatchObject({ code: 'PAYMENT_EXCEEDS_PURCHASE_DUE', details: { remainingDue: '3000.00', requested: '3500.00' } });
    expect((await pay({ amount: '10.00', paymentMethodCode: 'NOPE', purchaseInvoiceId: P.p2.id })).status).toBeGreaterThanOrEqual(400);
    expect((await pay({ amount: '0.00', paymentMethodCode: 'CASH' })).status).toBe(400);
    expect((await pay({ amount: '10.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p1.id })).body.code).toBe('PURCHASE_ALREADY_SETTLED');
    expect((await pay({ amount: '10.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p2.id }, vendor2)).status).toBe(409); // another vendor's purchase
    expect(await counts()).toEqual(before);
    expect(await payable()).toBe('4000.00');

    ok(await pay({ amount: '1500.00', paymentMethodCode: 'CASH', purchaseInvoiceId: P.p2.id }), 201);
    let p2 = await purchase(P.p2.id);
    expect(p2.settlement).toMatchObject({ subsequentPayments: '3500.00', remainingDue: '1500.00', status: 'PARTIALLY_PAID' });
    identity(p2.settlement);

    // Two people pay the last 1,500 at the same moment: one payment is posted.
    const race = await Promise.all([1, 2].map(() => pay({ amount: '1500.00', paymentMethodCode: 'BANK', purchaseInvoiceId: P.p2.id })));
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(['PAYMENT_EXCEEDS_PAYABLE', 'PAYMENT_EXCEEDS_PURCHASE_DUE', 'PURCHASE_ALREADY_SETTLED']).toContain(race.find((r) => r.status === 409)!.body.code);
    p2 = await purchase(P.p2.id);
    expect(p2.settlement).toMatchObject({ subsequentPayments: '5000.00', remainingDue: '0.00', paidToDate: '5000.00', status: 'PAID' });
    expect(p2.paymentHistory.map((h) => [h.kind, h.amount, h.paymentMethodType])).toEqual([
      ['LATER_PAYMENT', '2000.00', 'BANK'], ['LATER_PAYMENT', '1500.00', 'CASH'], ['LATER_PAYMENT', '1500.00', 'BANK']]);
    // The same request sent twice at once under one key: one payment.
    const twice = await Promise.all([1, 2].map(() => pay({ amount: '1000.00', paymentMethodCode: 'BANK', purchaseInvoiceId: P.p3.id, idempotencyKey: 'payment-key-0002' })));
    expect(twice.map((r) => r.status)).toEqual([201, 201]);
    expect(twice[0].body.id).toBe(twice[1].body.id);
    expect(await payable()).toBe('0.00');
    expect((await purchase(P.p3.id)).settlement).toMatchObject({ remainingDue: '0.00', status: 'PAID' });
    expect((await reconciliation()).reconciled).toBe(true);
  });

  // ------------------------------------------------------------------ returns and vendor credit

  it('returns follow the existing rules: a credit note reduces what is owed, a refund does not, unused credit goes to the next purchase', async () => {
    P.p4 = await buy([oil('10', '160.00')], { payments: [{ paymentMethodCode: 'BANK', amount: '600.00' }] }); // 1,600, due 1,000
    // Credit note for 2 bottles (320): comes off this purchase's due.
    const credit = ok(await admin.post('/purchase-returns', { purchaseInvoiceId: P.p4.id, items: [{ purchaseItemId: P.p4.items[0].id, quantity: '2' }], reason: 'Dented' }), 201).body;
    const j = await journal(credit.id);
    expect(j[payableCode]).toEqual(['320.00', '0.00']);
    let p4 = await purchase(P.p4.id);
    expect(p4.settlement).toMatchObject({ initialPayment: '600.00', initialDue: '1000.00', returnCredits: '320.00', remainingDue: '680.00', paidToDate: '600.00' });
    identity(p4.settlement);
    expect(await payable()).toBe('680.00');

    // The vendor refunds 1 bottle in cash: the money comes back, the payable and the purchase's due stay as they were.
    const receipts = (await cashbook()).day.receipts;
    ok(await admin.post('/purchase-returns', { purchaseInvoiceId: P.p4.id, items: [{ purchaseItemId: P.p4.items[0].id, quantity: '1' }], reason: 'Leaking', refundPaymentMethodCode: 'CASH' }), 201);
    expect(await payable()).toBe('680.00');
    expect((await purchase(P.p4.id)).settlement).toMatchObject({ returnCredits: '320.00', remainingDue: '680.00' });
    expect((Number((await cashbook()).day.receipts) - Number(receipts)).toFixed(2)).toBe('160.00');

    // A credit note against a purchase that was already paid in full: the credit is used on the vendor's other open purchase.
    ok(await admin.post('/purchase-returns', { purchaseInvoiceId: P.p1.id, items: [{ purchaseItemId: P.p1.items[0].id, quantity: '5' }], reason: 'Short weight' }), 201);
    expect((await purchase(P.p1.id)).settlement).toMatchObject({ returnCredits: '0.00', remainingDue: '0.00', status: 'PAID' });
    p4 = await purchase(P.p4.id);
    expect(p4.settlement).toMatchObject({ returnCredits: '820.00', remainingDue: '180.00' });
    identity(p4.settlement);
    expect(await payable()).toBe('180.00');
    ok(await pay({ amount: '180.00', paymentMethodCode: 'BANK' }), 201);

    // Nothing is open any more: a further credit note leaves the vendor owing us 300 …
    ok(await admin.post('/purchase-returns', { purchaseInvoiceId: P.p1.id, items: [{ purchaseItemId: P.p1.items[0].id, quantity: '3' }], reason: 'Short weight' }), 201);
    expect(await payable()).toBe('-300.00');
    expect(await reconciliation()).toMatchObject({ unappliedVendorCredit: '300.00', purchaseDue: '0.00', vendorBalances: '-300.00', problems: [], reconciled: true });
    // … which the next purchase uses up before anything has to be paid.
    P.p5 = await buy([rice('10')]);
    expect(P.p5.settlement).toMatchObject({ vendorAmount: '1000.00', initialPayment: '0.00', creditApplied: '300.00', remainingDue: '700.00', status: 'PARTIALLY_PAID' });
    identity(P.p5.settlement);
    expect(await payable()).toBe('700.00');
    expect(await reconciliation()).toMatchObject({ unappliedVendorCredit: '0.00', purchaseDue: '700.00', vendorBalances: '700.00', reconciled: true });
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ several purchases and branches

  it('a payment without a purchase settles the paying branch\'s oldest purchase first, then the vendor\'s other purchases', async () => {
    const at = async (branchId: string, items: unknown[]) => ok(await admin.post('/purchases', { branchId, vendorId: vendor2, items }), 201).body as Purchase;
    P.c = await at(shop.b1, [rice('30')]); // 3,000
    P.d = await at(shop.b1, [rice('20')]); // 2,000
    P.e = await at(shop.b2, [oil('5')]); //   1,000 at the other branch
    const first = ok(await pay({ amount: '4000.00', paymentMethodCode: 'BANK' }, vendor2), 201).body;
    expect(first.allocations.map((a: { purchaseNo: string; amount: string }) => [a.purchaseNo, a.amount])).toEqual([[P.c.purchaseNo, '3000.00'], [P.d.purchaseNo, '1000.00']]);
    const second = ok(await admin.post(`/vendors/${vendor2}/payments`, { branchId: shop.b2, amount: '1500.00', paymentMethodCode: 'BANK' }), 201).body;
    // Branch 2's own purchase is settled in full; the rest goes to the oldest purchase still open elsewhere.
    expect(second.allocations.map((a: { purchaseNo: string; amount: string }) => [a.purchaseNo, a.amount]).sort()).toEqual([[P.d.purchaseNo, '500.00'], [P.e.purchaseNo, '1000.00']].sort());
    expect(await payable(vendor2)).toBe('500.00');
    expect((await purchase(P.d.id)).settlement).toMatchObject({ subsequentPayments: '1500.00', remainingDue: '500.00' });

    const open = ok(await admin.get(`/vendors/${vendor2}/open-purchases`)).body as { purchaseNo: string; settlement: Settlement }[];
    expect(open.map((o) => [o.purchaseNo, o.settlement.remainingDue])).toEqual([[P.d.purchaseNo, '500.00']]);
    const due = ok(await admin.get(`/purchases?vendorId=${vendor2}&payment=DUE`)).body;
    expect(due.data.map((r: Purchase) => r.purchaseNo)).toEqual([P.d.purchaseNo]);
    expect(due.totals).toMatchObject({ purchases: 1, remainingDue: '500.00' });
    const paid = ok(await admin.get(`/purchases?vendorId=${vendor2}&payment=PAID`)).body;
    expect(paid.data.map((r: Purchase) => r.purchaseNo).sort()).toEqual([P.c.purchaseNo, P.e.purchaseNo].sort());
    // A manager of Branch 1 cannot pay from Branch 2; a salesman cannot pay vendors at all.
    expect((await manager.post(`/vendors/${vendor2}/payments`, { branchId: shop.b2, amount: '10.00', paymentMethodCode: 'BANK' })).status).toBe(403);
    expect((await pay({ amount: '10.00', paymentMethodCode: 'CASH' }, vendor2, sales)).status).toBe(403);
    expect((await sales.get('/vendor-payable/reconciliation')).status).toBe(403);
    expect(await payable(vendor2)).toBe('500.00');
  });

  // ------------------------------------------------------------------ reconciliation, filters and reports

  it('every purchase adds up, and vendors, Accounts Payable, cashbook, reports and dashboard agree', async () => {
    const all = ok(await admin.get('/purchases?pageSize=100')).body as { data: Purchase[]; totals: Record<string, string> };
    expect(all.data).toHaveLength(8);
    for (const p of all.data) {
      identity(p.settlement);
      const detail = await purchase(p.id);
      expect(detail.settlement, p.purchaseNo).toEqual(p.settlement);
      // The purchase's own history adds up to what the summary says.
      const later = detail.paymentHistory.filter((h) => h.kind === 'LATER_PAYMENT').reduce((t, h) => t + Number(h.amount), 0);
      expect(later.toFixed(2), p.purchaseNo).toBe(p.settlement.subsequentPayments);
    }
    expect(all.totals).toMatchObject({ purchases: 8, total: '24600.00', remainingDue: '1200.00' });

    const r = await reconciliation();
    expect(r).toMatchObject({ vendorBalances: '1200.00', vendorLedger: '1200.00', accountsPayable: '1200.00', purchaseDue: '1200.00', unappliedVendorCredit: '0.00',
      purchasesOutOfStep: 0, problems: [], reconciled: true });
    const report = async (key: string, query = '') => ok(await admin.get(`/reports/${key}${query}`)).body as { rows: Record<string, string>[]; totals?: Record<string, string> };
    expect((await report('vendor-payable')).totals!.outstanding).toBe('1200.00');
    const tb = await report('trial-balance');
    expect(tb.totals!.debit).toBe(tb.totals!.credit);
    expect(tb.rows.find((x) => x.code === payableCode)!.credit).toBe('1200.00');
    const register = await report('purchase-register');
    expect(register.rows.find((x) => x.purchase_no === P.p2.purchaseNo)).toMatchObject({
      total: '5000.00', vendor_amount: '5000.00', paid_amount: '0.00', initial_due: '5000.00', later_payments: '5000.00', credits: '0.00', remaining_due: '0.00', payment_status: 'PAID' });
    expect(register.rows.find((x) => x.purchase_no === P.p5.purchaseNo)).toMatchObject({ credits: '300.00', remaining_due: '700.00', payment_status: 'PARTLY PAID' });
    expect(register.totals).toMatchObject({ total: '24600.00', remaining_due: '1200.00' });

    // Payment filters: by method, by branch — and the totals split cash from everything else.
    const payments = async (query = '') => ok(await admin.get(`/vendor-payments?pageSize=100${query}`)).body as { data: Record<string, unknown>[]; totals: Record<string, string>; total: number };
    const everything = await payments();
    const cash = await payments('&paymentMethodCode=CASH');
    const bank = await payments('&paymentMethodCode=BANK');
    expect(cash.data.every((x) => (x.paymentMethod as { code: string }).code === 'CASH')).toBe(true);
    expect(cash.totals.amount).toBe('11500.00'); // 4,000 with the purchase + 6,000 + 1,500 later
    expect(everything.totals).toMatchObject({ cash: '11500.00', amount: (Number(cash.totals.amount) + Number(bank.totals.amount)).toFixed(2) });
    expect(everything.total).toBe(cash.total + bank.total);
    expect((await payments(`&branchId=${shop.b2}`)).data.map((x) => x.amount)).toEqual(['1500.00']);
    const p1Initial = everything.data.find((x) => x.atPurchase && (x.allocations as { purchaseNo: string }[])[0].purchaseNo === P.p1.purchaseNo)!;
    expect(p1Initial).toMatchObject({ amount: '4000.00', allocations: [{ purchaseNo: P.p1.purchaseNo, amount: '4000.00' }] });
    // Every later payment is fully traceable to purchases.
    for (const x of everything.data.filter((y) => !y.atPurchase)) {
      expect((x.allocations as { amount: string }[]).reduce((t, a) => t + Number(a.amount), 0).toFixed(2), x.paymentNo as string).toBe(x.amount);
    }

    // Cashbook: only the cash payments and the cash refund; it equals the cash account.
    const book = await cashbook();
    const source = (type: string, direction: string) => book.bySource.find((s: { sourceType: string; direction: string }) => s.sourceType === type && s.direction === direction)?.amount;
    expect(source('VENDOR_PAYMENT', 'OUT')).toBe('11500.00');
    expect(source('VENDOR_REFUND', 'IN')).toBe('160.00');
    expect(book.reconciliation).toMatchObject({ reconciled: true, cashbookBalance: '8660.00' });

    // Dashboard and purchase figures count purchases — never the payments made for them.
    const dash = ok(await admin.get('/dashboard')).body;
    expect(dash.today).toMatchObject({ purchases: '24600.00', purchaseCount: 8 });
    expect(dash.vendorPayable).toBe('1200.00');
    // The vendor ledger for a date range starts from the balance brought forward.
    const tomorrow = ok(await admin.get(`/vendors/${shop.vendor.id}/ledger?from=2999-01-01`)).body;
    expect(tomorrow).toMatchObject({ openingBalance: '700.00', closingBalance: '700.00', total: 0 });
    const ledger = ok(await admin.get(`/vendors/${shop.vendor.id}/ledger?pageSize=100`)).body;
    expect(ledger.data[0].balanceAfter).toBe('700.00');
    expect(ledger.data.find((x: Record<string, unknown>) => x.type === 'PURCHASE_RETURN' && (x.appliedTo as unknown[]).length === 1 && x.purchaseNo === P.p1.purchaseNo))
      .toMatchObject({ amount: '-500.00', appliedTo: [{ purchaseNo: P.p4.purchaseNo, amount: '500.00' }] });
    await assertBooksReconcile(ctx);
  });

  // ------------------------------------------------------------------ API response consistency

  it('every purchase in every list and detail response carries a complete settlement', async () => {
    const KEYS = ['creditApplied', 'initialDue', 'initialPayment', 'paidToDate', 'purchaseTotal', 'remainingDue', 'returnCredits', 'status', 'subsequentPayments', 'vendorAmount'];
    const complete = (x: Record<string, unknown> | undefined, label: string) => {
      expect(x, label).toBeTruthy();
      expect(Object.keys(x!).sort(), label).toEqual(KEYS);
      for (const k of KEYS.filter((k) => k !== 'status')) expect(x![k], `${label} ${k}`).toMatch(/^-?\d+\.\d{2}$/);
      expect(['PAID', 'PARTIALLY_PAID', 'UNPAID'], label).toContain(x!.status);
    };
    // A purchase that has never been paid, returned or credited — the shape of every purchase made before settlements existed.
    const untouched = await buy([rice('1')]);
    // A cancelled purchase.
    const cancelled = await buy([rice('2')]);
    ok(await admin.post(`/purchases/${cancelled.id}/cancel`, { reason: 'Entered twice' }));
    complete(untouched.settlement as unknown as Record<string, unknown>, 'response of POST /purchases');
    const seen = new Set<string>();
    for (const query of ['', '&payment=DUE', '&payment=PAID', '&status=RECEIVED', '&status=CANCELLED', '&status=PARTIALLY_RETURNED', `&branchId=${shop.b1}`, `&branchId=${shop.b2}`,
      `&vendorId=${vendor2}`, `&search=${P.p1.purchaseNo}`, `&from=${P.p1.businessDate}&to=${P.p1.businessDate}`]) {
      const page = ok(await admin.get(`/purchases?pageSize=100${query}`)).body as { data: (Purchase & { status: string })[] };
      for (const row of page.data) {
        complete(row.settlement as unknown as Record<string, unknown>, `${row.purchaseNo} in list ${query || '(all)'}`);
        seen.add(row.id);
      }
    }
    // Page by page as well: no row of any page is left without it.
    const total = (ok(await admin.get('/purchases?pageSize=1')).body as { total: number }).total;
    for (let page = 1; page <= total; page++) {
      const row = (ok(await admin.get(`/purchases?pageSize=1&page=${page}`)).body as { data: Purchase[] }).data[0];
      complete(row.settlement as unknown as Record<string, unknown>, `page ${page}`);
      const detail = await purchase(row.id);
      complete(detail.settlement as unknown as Record<string, unknown>, `detail of ${row.purchaseNo}`);
      expect(detail.settlement, row.purchaseNo).toEqual(row.settlement);
      expect(Array.isArray(detail.paymentHistory), row.purchaseNo).toBe(true);
      identity(detail.settlement);
    }
    expect(seen.size).toBe(total);
    expect((await purchase(untouched.id)).settlement).toEqual({
      purchaseTotal: '100.00', vendorAmount: '100.00', initialPayment: '0.00', initialDue: '100.00', subsequentPayments: '0.00', returnCredits: '0.00',
      creditApplied: '0.00', paidToDate: '0.00', remainingDue: '100.00', status: 'UNPAID',
    });
    // Cancelling credited the whole purchase: nothing is owed for it any more.
    expect((await purchase(cancelled.id)).settlement).toMatchObject({ returnCredits: '200.00', remainingDue: '0.00', status: 'PAID' });
    // Managers get the same shape (it does not depend on the role).
    const mine = ok(await manager.get('/purchases?pageSize=100')).body as { data: Purchase[] };
    for (const row of mine.data) complete(row.settlement as unknown as Record<string, unknown>, `manager: ${row.purchaseNo}`);
    // The open-purchase list used by the payment dialog carries it too.
    for (const row of ok(await admin.get(`/vendors/${shop.vendor.id}/open-purchases`)).body as Purchase[]) complete(row.settlement as unknown as Record<string, unknown>, `open: ${row.purchaseNo}`);
    ok(await pay({ amount: '100.00', paymentMethodCode: 'BANK', purchaseInvoiceId: untouched.id }), 201);
  });

  // ------------------------------------------------------------------ integrity and history

  it('posted figures cannot be edited, and existing records keep their dates', async () => {
    const p1 = await purchase(P.p1.id);
    expect(p1).toMatchObject({ businessDate: P.p1.businessDate, createdAt: P.p1.createdAt, total: '10000.00', returnedTotal: '800.00' });
    await expect(ctx.ds.query(`UPDATE purchase_settlements SET amount = amount + 1`)).rejects.toThrow();
    await expect(ctx.ds.query(`DELETE FROM purchase_settlements`)).rejects.toThrow();
    await expect(ctx.ds.query(`UPDATE purchase_invoices SET paid_amount = 0 WHERE id = $1`, [P.p1.id])).rejects.toThrow(/cannot be edited/);
    await expect(ctx.ds.query(`UPDATE purchase_invoices SET due_settled = due_settled - 1 WHERE id = $1`, [P.p1.id])).rejects.toThrow(/does not match/);
    await expect(ctx.ds.query(`UPDATE purchase_invoices SET due_settled = vendor_amount WHERE id = $1`, [P.p4.id])).rejects.toThrow();
    await expect(ctx.ds.query(`UPDATE vendor_payments SET amount = 1`)).rejects.toThrow();
  });

  it('the migration applies old payments to purchases exactly as new payments are applied', async () => {
    const snapshot = async () => ({
      rows: await ctx.ds.query(
        `SELECT s.purchase_invoice_id, s.vendor_transaction_id, s.vendor_payment_id, s.type, s.amount FROM purchase_settlements s
          WHERE s.vendor_id = $1 ORDER BY 2, 1, 5`, [vendor2]),
      settled: await ctx.ds.query(`SELECT vendor_id, SUM(due_settled)::numeric(14,2) AS settled FROM purchase_invoices GROUP BY 1 ORDER BY 1`),
    });
    const live = await snapshot();
    expect(live.rows).toHaveLength(4);
    const balances = async () => ({
      vendors: await ctx.ds.query(`SELECT vendor_code, payable_balance FROM vendors ORDER BY 1`),
      ledger: await ctx.ds.query(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM vendor_transactions`),
      journals: await count('journal_entries'), cash: await count('cash_transactions'), payments: await count('vendor_payments'),
    });
    const before = await balances();
    const inTransaction = async (work: (runner: ReturnType<typeof ctx.ds.createQueryRunner>) => Promise<void>) => {
      const runner = ctx.ds.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        await runner.query(`ALTER TABLE purchase_settlements DISABLE TRIGGER USER`);
        await runner.query(`ALTER TABLE purchase_invoices DISABLE TRIGGER USER`);
        await work(runner);
        await runner.query(`ALTER TABLE purchase_invoices ENABLE TRIGGER USER`);
        await runner.query(`ALTER TABLE purchase_settlements ENABLE TRIGGER USER`);
        await runner.commitTransaction();
      } catch (err) {
        await runner.rollbackTransaction();
        throw err;
      } finally {
        await runner.release();
      }
    };
    // Put the data back into the shape it had before settlements existed: no settlement entry at all.
    await inTransaction(async (runner) => {
      await runner.query(`DELETE FROM purchase_settlements`);
      await runner.query(`UPDATE purchase_invoices SET due_settled = 0`);
    });
    // Historical purchases still come back complete: with no entries, what is known is the initial payment and the initial due.
    const historical = (ok(await admin.get('/purchases?pageSize=100')).body as { data: Purchase[] }).data;
    expect(historical.length).toBeGreaterThan(8);
    for (const p of historical) {
      expect(p.settlement, p.purchaseNo).toMatchObject({ subsequentPayments: '0.00', returnCredits: '0.00', creditApplied: '0.00', remainingDue: p.settlement.initialDue });
      identity(p.settlement);
      expect((await purchase(p.id)).paymentHistory.every((h) => h.kind === 'INITIAL_PAYMENT'), p.purchaseNo).toBe(true);
    }
    // Missing settlement entries change no balance, ledger, journal, cashbook or payment record.
    expect(await balances()).toEqual(before);
    expect((await reconciliation()).vendorBalances).toBe((await reconciliation()).accountsPayable);
    // Then let the migration allocate the history.
    await inTransaction(async (runner) => {
      await (new PurchaseSettlements1791882000000() as unknown as { allocateHistory(q: unknown): Promise<void> }).allocateHistory(runner);
    });
    expect(await balances()).toEqual(before);
    const replayed = await snapshot();
    expect(replayed.rows).toEqual(live.rows); // untargeted payments: identical allocation
    expect(replayed.settled).toEqual(live.settled); // every vendor: the same total applied to its purchases
    expect(await reconciliation()).toMatchObject({ purchasesOutOfStep: 0, problems: [], reconciled: true });
    for (const p of (ok(await admin.get('/purchases?pageSize=100')).body as { data: Purchase[] }).data) identity(p.settlement);
  });
});
