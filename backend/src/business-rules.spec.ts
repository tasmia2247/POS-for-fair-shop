import { normaliseJournalLines } from './accounting/journal.service.js';
import { schemaState } from './app.module.js';
import { addDays, businessDateIn, dateTimeIn, now, setClockForTests } from './common/business-date.js';
import { renderTable } from './exports/export.util.js';
import { allocate, money } from './common/decimal.js';
import { expectedCash } from './day-close/day.service.js';
import { allocateSettlement, availableCredit, canTakeDue, computeCreditLimit, splitReturnReversal } from './employee-credit/credit.service.js';
import { allocateLots, chooseSaleLot, isExpired, issueAtAverage, LotView, receiveAtCost } from './inventory/inventory.service.js';
import { ean13CheckDigit, internalBarcode, normaliseTax, validatePrices } from './products/products.controller.js';
import { allocateLandedCost, allocateToPurchases, purchaseSettlement } from './purchases/purchases.service.js';
import { periodKeys, totalOfPeriods } from './reports/reports.controller.js';
import { computeLine, settlePayments } from './sales/sales.service.js';

describe('Employee credit rules (SRS §10, BR-002/003)', () => {
  it('credit limit = salary × percentage', () => {
    expect(computeCreditLimit('30000', '30')).toBe('9000.00');
    expect(computeCreditLimit('17500', '30')).toBe('5250.00');
    expect(computeCreditLimit('22333.33', '12.5')).toBe('2791.67');
  });

  it('available credit = limit − current due, never negative', () => {
    expect(availableCredit('9000', '6000')).toBe('3000.00');
    expect(availableCredit('9000', '9000')).toBe('0.00');
    // A limit lowered below the outstanding due leaves nothing available rather than a negative figure.
    expect(availableCredit('5000', '6000')).toBe('0.00');
  });

  it('allows due only while new outstanding due ≤ credit limit', () => {
    expect(canTakeDue('9000', '6000', '3000')).toBe(true);
    expect(canTakeDue('9000', '6000', '3000.01')).toBe(false);
    expect(canTakeDue('9000', '0', '9000')).toBe(true);
  });
});

describe('Due settlement per invoice', () => {
  const invoices = [
    { id: 'a', invoiceNo: 'SI-1', outstanding: '300.00' },
    { id: 'b', invoiceNo: 'SI-2', outstanding: '360.00' },
    { id: 'c', invoiceNo: 'SI-3', outstanding: '0.00' },
  ];

  it('a collection settles the oldest open invoice first and never closes one early', () => {
    expect(allocateSettlement('200', invoices)).toEqual({ allocations: [{ invoiceId: 'a', invoiceNo: 'SI-1', amount: '200.00' }], unallocated: '0.00' });
    expect(allocateSettlement('400', invoices).allocations.map((x) => [x.invoiceId, x.amount])).toEqual([['a', '300.00'], ['b', '100.00']]);
    expect(allocateSettlement('660', invoices).allocations.map((x) => x.amount)).toEqual(['300.00', '360.00']);
  });

  it('what no invoice can take belongs to a balance without an invoice', () => {
    expect(allocateSettlement('700', invoices)).toMatchObject({ unallocated: '40.00' });
    expect(allocateSettlement('50', [])).toEqual({ allocations: [], unallocated: '50.00' });
  });

  it('a return reverses the invoice\'s own open due first, then moves collection money already applied to it', () => {
    const amounts = (r: ReturnType<typeof splitReturnReversal>) => [r.own.toFixed(2), r.moved.toFixed(2)];
    // due 360, 100 collected, 260 open: a 180 return is absorbed by the open due.
    expect(amounts(splitReturnReversal('180', '360', '0', '100'))).toEqual(['180.00', '0.00']);
    // due 500 fully collected: an 80 reversal can only come out of the collected money.
    expect(amounts(splitReturnReversal('80', '500', '0', '500'))).toEqual(['0.00', '80.00']);
    // partly open: 100 open + 75 collected, 150 reversed → 100 own, 50 moved.
    expect(amounts(splitReturnReversal('150', '175', '0', '75'))).toEqual(['100.00', '50.00']);
    // never more than was actually collected on the invoice.
    expect(amounts(splitReturnReversal('300', '200', '150', '50'))).toEqual(['0.00', '50.00']);
  });
});

describe('Weighted-average cost (SRS §44, TDS §7)', () => {
  it('recomputes the moving average on receipt', () => {
    const first = receiveAtCost({ quantity: '0', totalCost: '0' }, '100', '7000');
    expect(first).toEqual({ quantity: '100.000', totalCost: '7000.00', averageCost: '70.000000' });
    const second = receiveAtCost(first, '50', '4000');
    expect(second.quantity).toBe('150.000');
    expect(second.totalCost).toBe('11000.00');
    expect(second.averageCost).toBe('73.333333');
  });

  it('issues at the current average and leaves the average unchanged', () => {
    const out = issueAtAverage({ quantity: '150', totalCost: '11000', averageCost: '73.333333' }, '30');
    expect(out.issuedCost).toBe('2200.00');
    expect(out.quantity).toBe('120.000');
    expect(out.totalCost).toBe('8800.00');
    expect(out.averageCost).toBe('73.333333');
  });

  it('flushes the full remaining value when the last unit is issued (no rounding residue)', () => {
    let stock = { quantity: '3.000', totalCost: '10.00', averageCost: '3.333333' };
    let issued = 0;
    for (let i = 0; i < 3; i++) {
      const out = issueAtAverage(stock, '1');
      issued += Number(out.issuedCost);
      stock = { quantity: out.quantity, totalCost: out.totalCost, averageCost: out.averageCost };
    }
    expect(issued.toFixed(2)).toBe('10.00');
    expect(stock.quantity).toBe('0.000');
    expect(stock.totalCost).toBe('0.00');
  });

  it('never issues more than is on hand', () => {
    expect(() => issueAtAverage({ quantity: '5', totalCost: '50', averageCost: '10' }, '5.001')).toThrow('INSUFFICIENT_STOCK');
  });
});

describe('Landed cost allocation', () => {
  it('spreads additional cost by line value and the parts sum exactly to the total', () => {
    const lines = allocateLandedCost(
      [{ quantity: '10', unitCost: '100' }, { quantity: '20', unitCost: '50' }, { quantity: '3', unitCost: '33.33' }],
      '100',
    );
    const allocated = lines.reduce((s, l) => s + Number(l.allocatedLandedCost), 0);
    expect(allocated.toFixed(2)).toBe('100.00');
    expect(lines[0].lineTotal).toBe('1000.00');
    expect(Number(lines[0].unitLandedCost)).toBeGreaterThan(100);
  });

  it('allocate() distributes rounding remainders without losing a paisa', () => {
    expect(allocate('100', ['1', '1', '1'])).toEqual(['33.34', '33.33', '33.33']);
    expect(allocate('0', ['1', '2'])).toEqual(['0.00', '0.00']);
  });
});

describe('Invoice maths and payment allocation (SRS §28)', () => {
  it('computes authoritative line totals with decimal precision', () => {
    expect(computeLine({ quantity: '2.500', unitPrice: '78.00' })).toMatchObject({ gross: '195.00', net: '195.00', total: '195.00' });
    expect(computeLine({ quantity: '3', unitPrice: '0.10' }).total).toBe('0.30'); // 0.1 × 3 is 0.30000000000000004 in floats
    expect(computeLine({ quantity: '1', unitPrice: '100', discount: '10', taxRate: '15' })).toMatchObject({ net: '90.00', tax: '13.50', total: '103.50' });
  });

  it('payable = subtotal − discounts, per line and with decimal quantities', () => {
    expect(computeLine({ quantity: '10', unitPrice: '80', discount: '50' })).toMatchObject({ gross: '800.00', discount: '50.00', net: '750.00', total: '750.00' });
    expect(computeLine({ quantity: '1.255', unitPrice: '99.99' }).gross).toBe('125.49'); // 125.48745 rounds half-up
    expect(computeLine({ quantity: '0.005', unitPrice: '100' }).gross).toBe('0.50');
  });
});

describe('Payment settlement: payable, valid payments, change and due', () => {
  const cash = (amount: string) => ({ amount, type: 'CASH' });
  const bank = (amount: string) => ({ amount, type: 'BANK' });
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return 'NO_ERROR';
  };

  it('full payment leaves no due and no change', () => {
    expect(settlePayments('5000', [cash('5000')])).toEqual({
      applied: ['5000.00'], paidAmount: '5000.00', cashReceived: '5000.00', changeAmount: '0.00', dueAmount: '0.00',
    });
  });

  it('a payment below the payable amount leaves the difference as due', () => {
    expect(settlePayments('5000', [cash('1999.99')])).toMatchObject({ paidAmount: '1999.99', changeAmount: '0.00', dueAmount: '3000.01' });
    expect(settlePayments('0.03', [cash('0.01')])).toMatchObject({ paidAmount: '0.01', dueAmount: '0.02' });
  });

  it('no payment at all makes the whole payable amount due', () => {
    expect(settlePayments('750.50', [])).toEqual({ applied: [], paidAmount: '0.00', cashReceived: '0.00', changeAmount: '0.00', dueAmount: '750.50' });
  });

  it('cash above the payable amount is change, not payment, and never creates a negative due', () => {
    expect(settlePayments('400', [cash('500')])).toEqual({
      applied: ['400.00'], paidAmount: '400.00', cashReceived: '500.00', changeAmount: '100.00', dueAmount: '0.00',
    });
    expect(settlePayments('0.10', [cash('1000')])).toMatchObject({ paidAmount: '0.10', changeAmount: '999.90', dueAmount: '0.00' });
  });

  it('mixed payments: non-cash is applied in full, cash covers the rest whatever the order', () => {
    expect(settlePayments('580', [bank('200'), cash('300')])).toMatchObject({ applied: ['200.00', '300.00'], paidAmount: '500.00', changeAmount: '0.00', dueAmount: '80.00' });
    expect(settlePayments('580', [cash('500'), bank('200')])).toMatchObject({ applied: ['380.00', '200.00'], paidAmount: '580.00', cashReceived: '500.00', changeAmount: '120.00', dueAmount: '0.00' });
    expect(settlePayments('580', [bank('100'), { amount: '80', type: 'OTHER' }, cash('400')])).toMatchObject({ paidAmount: '580.00', changeAmount: '0.00', dueAmount: '0.00' });
  });

  it('the figures always reconcile: paid + due = payable and cash received = cash kept + change', () => {
    for (const [payable, tenders] of [
      ['1234.56', [cash('1000'), bank('34.56')]], ['99.99', [cash('100')]], ['50', []], ['75.25', [bank('75.25')]], ['300', [cash('100'), cash('500')]],
    ] as [string, { amount: string; type: string }[]][]) {
      const s = settlePayments(payable, tenders);
      expect((Number(s.paidAmount) + Number(s.dueAmount)).toFixed(2), payable).toBe(Number(payable).toFixed(2));
      const kept = tenders.reduce((sum, t, i) => sum + (t.type === 'CASH' ? Number(s.applied[i]) : 0), 0);
      expect((kept + Number(s.changeAmount)).toFixed(2), payable).toBe(s.cashReceived);
      expect(Number(s.dueAmount) >= 0 && Number(s.changeAmount) >= 0).toBe(true);
      expect(Number(s.dueAmount) === 0 || Number(s.changeAmount) === 0).toBe(true);
    }
  });

  it('rejects a non-cash overpayment, cash that is not needed, and invalid amounts', () => {
    expect(code(() => settlePayments('400', [bank('400.01')]))).toBe('OVERPAYMENT');
    expect(code(() => settlePayments('400', [bank('300'), bank('200')]))).toBe('OVERPAYMENT');
    expect(code(() => settlePayments('400', [bank('400'), cash('50')]))).toBe('OVERPAYMENT');
    expect(code(() => settlePayments('400', [cash('400'), cash('50')]))).toBe('OVERPAYMENT');
    expect(code(() => settlePayments('400', [cash('0')]))).toBe('INVALID_AMOUNT');
    expect(code(() => settlePayments('400', [cash('-10')]))).toBe('INVALID_AMOUNT');
    expect(code(() => settlePayments('400', [cash('10.005')]))).toBe('INVALID_AMOUNT');
  });
});

describe('Journal balancing (BR-012)', () => {
  it('accepts a balanced entry and drops zero lines', () => {
    const r = normaliseJournalLines([{ debit: '100' }, { credit: '60' }, { credit: '40' }, { debit: '0', credit: '0' }]);
    expect(r.balanced).toBe(true);
    expect(r.lines).toHaveLength(3);
    expect(r.debit.toFixed(2)).toBe('100.00');
  });

  it('detects an unbalanced entry', () => {
    expect(normaliseJournalLines([{ debit: '100' }, { credit: '99.99' }]).balanced).toBe(false);
  });

  it('rejects negative and two-sided lines', () => {
    expect(() => normaliseJournalLines([{ debit: '-5' }, { credit: '-5' }])).toThrow();
    expect(() => normaliseJournalLines([{ debit: '5', credit: '5' }])).toThrow();
  });
});

describe('Day-close cash formula (SRS §32)', () => {
  it('expected = opening + cash in − cash out', () => {
    expect(expectedCash('1000', '5500.50', '1200.25')).toBe('5300.25');
    expect(expectedCash('0', '0', '0')).toBe('0.00');
  });
});

describe('Business date and money helpers', () => {
  it('uses the branch timezone, not UTC, for the business date', () => {
    // 20:30 UTC on the 10th is already 02:30 on the 11th in Dhaka (UTC+6).
    expect(businessDateIn('Asia/Dhaka', new Date('2026-10-10T20:30:00Z'))).toBe('2026-10-11');
    expect(businessDateIn('UTC', new Date('2026-10-10T20:30:00Z'))).toBe('2026-10-10');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('the business date changes exactly at midnight in Dhaka', () => {
    expect(businessDateIn('Asia/Dhaka', new Date('2026-10-11T17:59:59Z'))).toBe('2026-10-11'); // 23:59:59
    expect(businessDateIn('Asia/Dhaka', new Date('2026-10-11T18:00:00Z'))).toBe('2026-10-12'); // 00:00:00
    expect(businessDateIn('Asia/Dhaka', new Date('2026-12-31T18:00:00Z'))).toBe('2027-01-01'); // year end
    expect(businessDateIn('Asia/Dhaka', new Date('2028-02-28T18:00:00Z'))).toBe('2028-02-29'); // leap day
    expect(dateTimeIn('Asia/Dhaka', new Date('2026-10-11T18:05:00Z'))).toBe('2026-10-12 00:05');
    expect(dateTimeIn('Asia/Dhaka', new Date('2026-10-11T07:30:00Z'))).toBe('2026-10-11 13:30');
  });

  it('there is one clock: the real time, which only a test may move', () => {
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1000);
    setClockForTests(() => new Date('2030-01-01T00:00:00Z'));
    expect(businessDateIn('Asia/Dhaka')).toBe('2030-01-01');
    setClockForTests(null);
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1000);
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    expect(() => setClockForTests(() => new Date(0))).toThrow();
    process.env.NODE_ENV = env;
  });

  it('exports print a date as stored and an instant in Dhaka time, never shifted through UTC', async () => {
    const file = await renderTable({
      title: 'T', columns: [{ key: 'd', label: 'Date', type: 'date' }, { key: 't', label: 'Posted At', type: 'datetime' }],
      // A business date, and an instant at 00:30 on the 12th in Dhaka (18:30 UTC on the 11th).
      rows: [{ d: '2026-10-11', t: new Date('2026-10-11T18:30:00Z') }, { d: '2026-10-12', t: '2026-10-12T03:15:00.000Z' }],
    }, 'csv');
    const text = file.buffer.toString('utf8');
    expect(text.slice(text.indexOf('Date')).trim().split('\r\n')).toEqual(['Date,Posted At', '2026-10-11,2026-10-12 00:30', '2026-10-12,2026-10-12 09:15']);
  });

  it('rounds money half-up at 2 decimals', () => {
    expect(money('2.345')).toBe('2.35');
    expect(money('2.344')).toBe('2.34');
    expect(money(null)).toBe('0.00');
  });
});

describe('Product prices, tax and in-house barcodes', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return 'OK';
  };

  it('MRP, Sale Price and Cost Price must all be positive and the sale price may not exceed MRP', () => {
    expect(code(() => validatePrices({ mrp: '120', sellingPrice: '100', purchaseCost: '80' }))).toBe('OK');
    expect(code(() => validatePrices({ mrp: '100', sellingPrice: '100', purchaseCost: '100' }))).toBe('OK');
    expect(code(() => validatePrices({ mrp: '0', sellingPrice: '0', purchaseCost: '80' }))).toBe('INVALID_PRICE');
    expect(code(() => validatePrices({ mrp: '120', sellingPrice: '100', purchaseCost: '0' }))).toBe('INVALID_PRICE');
    expect(code(() => validatePrices({ mrp: '99.99', sellingPrice: '100', purchaseCost: '80' }))).toBe('SALE_PRICE_ABOVE_MRP');
  });

  it('tax is either absent or has a type and a rate between 0 and 100', () => {
    expect(normaliseTax(undefined, undefined)).toEqual({ taxType: null, vatRate: '0' });
    expect(normaliseTax(null, '0')).toEqual({ taxType: null, vatRate: '0' });
    expect(normaliseTax('VAT', '7.5')).toEqual({ taxType: 'VAT', vatRate: '7.5000' });
    expect(code(() => normaliseTax(null, '5'))).toBe('TAX_TYPE_REQUIRED');
    expect(code(() => normaliseTax('VAT', '0'))).toBe('INVALID_TAX_RATE');
    expect(code(() => normaliseTax('VAT', '100.01'))).toBe('INVALID_TAX_RATE');
  });

  it('tax is exclusive of the price and MRP savings count price difference and discount once', () => {
    expect(computeLine({ quantity: '2', unitPrice: '100', discount: '10', taxRate: '7.5', mrp: '120' }))
      .toEqual({ gross: '200.00', discount: '10.00', net: '190.00', tax: '14.25', total: '204.25', savings: '50.00' });
    expect(computeLine({ quantity: '3', unitPrice: '100', discount: '15', mrp: '120' }).savings).toBe('75.00'); // 360 − 285
    expect(computeLine({ quantity: '1.5', unitPrice: '80', mrp: '80' }).savings).toBe('0.00');
    expect(computeLine({ quantity: '2', unitPrice: '100' }).savings).toBe('0.00'); // no MRP recorded on an old invoice line
    expect(computeLine({ quantity: '1', unitPrice: '100', mrp: '90' }).savings).toBe('0.00'); // never negative
  });

  it('generated barcodes are valid EAN-13 numbers in the in-store range', () => {
    expect(ean13CheckDigit('400638133393')).toBe('1'); // a published EAN-13 example: 4006381333931
    expect(internalBarcode(1)).toBe('2000000000015');
    expect(internalBarcode(42)).toMatch(/^20\d{11}$/);
    const seen = new Set(Array.from({ length: 500 }, (_, i) => internalBarcode(i + 1)));
    expect(seen.size).toBe(500);
    for (const b of seen) expect(b[12]).toBe(ean13CheckDigit(b.slice(0, 12)));
  });
});

describe('Lot selection (first expiry first, expired lots blocked)', () => {
  const lot = (lotId: string, quantity: string, expiryDate: string | null, today = '2026-10-12'): LotView =>
    ({ lotId, lotNo: lotId.toUpperCase(), expiryDate, isDefault: false, quantity, unitCost: '0', expired: isExpired(expiryDate, today) });

  it('a lot is expired only after its expiry date', () => {
    expect(isExpired('2026-10-11', '2026-10-12')).toBe(true);
    expect(isExpired('2026-10-12', '2026-10-12')).toBe(false);
    expect(isExpired(null, '2026-10-12')).toBe(false);
  });

  it('spreads a quantity over lots in the order given and reports what is short', () => {
    const lots = [{ lotId: 'a', quantity: '3' }, { lotId: 'b', quantity: '0' }, { lotId: 'c', quantity: '5' }];
    expect(allocateLots('4', lots)).toEqual({ picks: [{ lotId: 'a', quantity: '3.000' }, { lotId: 'c', quantity: '1.000' }], short: '0.000' });
    expect(allocateLots('9', lots).short).toBe('1.000');
  });

  it('an invoice line is sold from one lot: the selected one, or the only one possible', () => {
    const a = lot('a', '5', '2026-10-20');
    const b = lot('b', '5', '2026-11-20');
    const old = lot('old', '4', '2026-10-01');
    const pick = (lots: LotView[], q: string, opts: { lotId?: string; trackLots?: boolean; blockExpired?: boolean } = {}) => {
      const r = chooseSaleLot(lots, q, { trackLots: true, blockExpired: true, ...opts });
      return 'lot' in r ? r.lot.lotId : r.error;
    };
    expect(pick([a, b], '2', { lotId: 'b' })).toBe('b');
    expect(pick([a, b], '6', { lotId: 'a' })).toBe('INSUFFICIENT_STOCK');
    expect(pick([a, b], '1')).toBe('LOT_SELECTION_REQUIRED');
    expect(pick([a], '1')).toBe('a');
    expect(pick([old, b], '1')).toBe('b'); // the expired lot is not a choice, so nothing is ambiguous
    expect(pick([old, b], '1', { lotId: 'old' })).toBe('LOT_EXPIRED');
    expect(pick([old], '1')).toBe('LOT_EXPIRED');
    expect(pick([old, b], '1', { lotId: 'old', blockExpired: false })).toBe('old');
    expect(pick([], '1')).toBe('INSUFFICIENT_STOCK');
    expect(pick([a, b], '1', { lotId: 'zzz' })).toBe('UNKNOWN_LOT');
    // Not lot-tracked: the first lot that can cover the line is used without asking.
    expect(pick([a, b], '5', { trackLots: false })).toBe('a');
    expect(pick([lot('x', '2', null), lot('y', '9', null)], '5', { trackLots: false })).toBe('y');
    expect(pick([lot('x', '2', null), lot('y', '2', null)], '3', { trackLots: false })).toBe('LOT_SPLIT_REQUIRED');
    expect(pick([lot('x', '2', null), lot('y', '2', null)], '5', { trackLots: false })).toBe('INSUFFICIENT_STOCK');
  });
});

describe('Purchase settlement (what is still owed on a purchase)', () => {
  it('initial due = owed − initial payment; remaining due = initial due − later payments − credits', () => {
    const p = { total: '10000.00', vendorAmount: '10000.00', paidAmount: '4000.00' };
    expect(purchaseSettlement(p)).toMatchObject({ initialPayment: '4000.00', initialDue: '6000.00', subsequentPayments: '0.00', remainingDue: '6000.00', paidToDate: '4000.00', status: 'PARTIALLY_PAID' });
    expect(purchaseSettlement(p, { payments: '6000.00' })).toMatchObject({ subsequentPayments: '6000.00', remainingDue: '0.00', paidToDate: '10000.00', status: 'PAID' });
    expect(purchaseSettlement(p, { payments: '1000.00', returnCredits: '500.00', creditApplied: '250.00' })).toMatchObject({ remainingDue: '4250.00', paidToDate: '5000.00', status: 'PARTIALLY_PAID' });
    expect(purchaseSettlement({ total: '500.00', vendorAmount: '500.00', paidAmount: '0' })).toMatchObject({ initialDue: '500.00', remainingDue: '500.00', status: 'UNPAID' });
    // Landed cost paid directly is part of the inventory value, not of what the vendor is owed.
    expect(purchaseSettlement({ total: '1100.00', vendorAmount: '1000.00', paidAmount: '1000.00' })).toMatchObject({ purchaseTotal: '1100.00', initialDue: '0.00', status: 'PAID' });
  });

  it('owed to vendor always equals initial payment + later payments + credits + remaining due', () => {
    for (const [paid, later, returned, credit] of [['0', '0', '0', '0'], ['250.25', '100.10', '0', '0'], ['0', '333.33', '111.11', '55.56'], ['999.99', '0.01', '0', '0']]) {
      const x = purchaseSettlement({ total: '1000.00', vendorAmount: '1000.00', paidAmount: paid }, { payments: later, returnCredits: returned, creditApplied: credit });
      expect((Number(x.initialPayment) + Number(x.subsequentPayments) + Number(x.returnCredits) + Number(x.creditApplied) + Number(x.remainingDue)).toFixed(2)).toBe('1000.00');
    }
  });

  it('a payment is spread over open purchases in order and never over-applied', () => {
    const open = [{ id: 'a', purchaseNo: 'P1', remaining: '300.00' }, { id: 'b', purchaseNo: 'P2', remaining: '0.00' }, { id: 'c', purchaseNo: 'P3', remaining: '500.00' }];
    expect(allocateToPurchases('650.00', open)).toEqual({ allocations: [{ purchaseId: 'a', purchaseNo: 'P1', amount: '300.00' }, { purchaseId: 'c', purchaseNo: 'P3', amount: '350.00' }], unallocated: '0.00' });
    expect(allocateToPurchases('1000.00', open)).toMatchObject({ unallocated: '200.00' });
    expect(allocateToPurchases('0', open)).toEqual({ allocations: [], unallocated: '0.00' });
  });
});

describe('Dashboard periods', () => {
  it('lists every day of a range and every month of a year, across month and year ends', () => {
    expect(periodKeys('2026-12-30', '2027-01-02', 'day')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(periodKeys('2028-02-01', '2028-02-29', 'day')).toHaveLength(29);
    expect(periodKeys('2026-01-01', '2026-12-31', 'month')).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`));
    expect(periodKeys('2026-11-15', '2027-02-03', 'month')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  it('totals are the sum of the periods; net = gross − cancellations − returns holds for the total', () => {
    const row = (period: string, gross: string, cancelled: string, returned: string) => ({
      period, invoices: 2, grossSales: gross, cancelledInvoices: 1, cancellations: cancelled, completedSales: (Number(gross) - Number(cancelled)).toFixed(2), returnCount: 1,
      salesReturns: returned, netSales: (Number(gross) - Number(cancelled) - Number(returned)).toFixed(2), paidAtCheckout: gross, creditSales: '0.00', dueCollections: '10.00', dueCollectionReceipts: 1,
    });
    const t = totalOfPeriods([row('2026-10-12', '620.00', '80.00', '180.00'), row('2026-10-13', '160.00', '0.00', '180.00')]);
    expect(t).toMatchObject({ period: 'TOTAL', invoices: 4, grossSales: '780.00', cancellations: '80.00', completedSales: '700.00', salesReturns: '360.00', netSales: '340.00', dueCollections: '20.00' });
    expect((Number(t.grossSales) - Number(t.cancellations) - Number(t.salesReturns)).toFixed(2)).toBe(t.netSales);
  });
});

describe('API build vs database schema', () => {
  it('reports a process that is older or newer than the database', () => {
    expect(schemaState(['A1', 'B2'], ['A1', 'B2'])).toBe('IN_STEP');
    expect(schemaState(['A1', 'B2'], ['A1', 'B2', 'C3'])).toBe('DATABASE_AHEAD'); // not restarted after an update
    expect(schemaState(['A1', 'B2', 'C3'], ['A1', 'B2'])).toBe('BUILD_AHEAD'); // migration not applied yet
    expect(schemaState([], [])).toBe('IN_STEP');
  });
});
