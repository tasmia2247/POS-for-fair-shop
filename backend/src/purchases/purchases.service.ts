import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { JournalLineInput, JournalService } from '../accounting/journal.service.js';
import { assertBranch, assertPermission, AuthUser, branchScope } from '../auth/auth-user.js';
import { allocate, cost, D, Decimal, money, Num, qty, sum } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate, toPage } from '../common/pagination.js';
import { AuditService, DOC, SequenceService } from '../core/core.services.js';
import { CashService, DayService } from '../day-close/day.service.js';
import { ProductLot } from '../inventory/entities.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { Branch } from '../organizations/entities.js';
import { Product } from '../products/entities.js';
import { loadPaymentMethods, settlementAccount } from '../sales/payment-method.util.js';
import {
  PurchaseInvoice,
  PurchaseInvoiceItem,
  PurchaseReturn,
  PurchaseReturnItem,
  PurchaseSettlement,
  Vendor,
  VendorPayment,
  VendorTransaction,
} from './entities.js';

export interface PurchaseInput {
  branchId: string;
  vendorId: string;
  vendorInvoiceNo?: string | null;
  /** lotNo / expiryDate: for lot-tracked products (expiry is required when the product tracks expiry). */
  items: { productId: string; quantity: string; unitCost: string; lotNo?: string | null; expiryDate?: string | null }[];
  additionalCost?: string;
  additionalCostPaymentMethodCode?: string;
  payments?: { paymentMethodCode: string; amount: string; reference?: string | null }[];
  remarks?: string | null;
  /** A retried or double-clicked request with the same key returns the first purchase instead of receiving again. */
  idempotencyKey?: string;
}

export interface VendorPaymentInput {
  branchId: string;
  amount: string;
  paymentMethodCode: string;
  reference?: string | null;
  remarks?: string | null;
  /** Pay the remaining due of this purchase (the amount may not exceed it). Without it the payment settles the vendor's open purchases in order. */
  purchaseInvoiceId?: string;
  idempotencyKey?: string;
}

export type PurchasePaymentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';

/**
 * Where a purchase stands with its vendor. Pure function — the one definition used by the
 * purchase screen, Purchase History, the reports and the tests:
 *
 *   initial due   = owed to vendor − initial payment
 *   remaining due = initial due − later payments − return credits − vendor credit applied
 *   owed to vendor = initial payment + later payments + return credits + credit applied + remaining due
 */
export function purchaseSettlement(
  p: { total: Num; vendorAmount: Num; paidAmount: Num },
  applied: { payments?: Num; returnCredits?: Num; creditApplied?: Num } = {},
) {
  const vendorAmount = D(p.vendorAmount);
  const initialPayment = D(p.paidAmount);
  const laterPayments = D(applied.payments);
  const returnCredits = D(applied.returnCredits);
  const creditApplied = D(applied.creditApplied);
  const initialDue = vendorAmount.minus(initialPayment);
  const remainingDue = initialDue.minus(laterPayments).minus(returnCredits).minus(creditApplied);
  const paidToDate = initialPayment.plus(laterPayments);
  const status: PurchasePaymentStatus = remainingDue.lessThanOrEqualTo(0) ? 'PAID' : remainingDue.lessThan(vendorAmount) ? 'PARTIALLY_PAID' : 'UNPAID';
  return {
    purchaseTotal: money(p.total), vendorAmount: money(vendorAmount), initialPayment: money(initialPayment), initialDue: money(initialDue),
    subsequentPayments: money(laterPayments), returnCredits: money(returnCredits), creditApplied: money(creditApplied),
    paidToDate: money(paidToDate), remainingDue: money(remainingDue), status,
  };
}

/**
 * Spreads an amount over open purchases in the order given (the caller orders them: the
 * paying branch's purchases first, oldest first). Pure function.
 */
export function allocateToPurchases(amount: Num, open: { id: string; purchaseNo: string; remaining: Num }[]) {
  let left = D(amount).toDecimalPlaces(2);
  const allocations: { purchaseId: string; purchaseNo: string; amount: string }[] = [];
  for (const o of open) {
    if (left.lessThanOrEqualTo(0)) break;
    const remaining = D(o.remaining);
    if (remaining.lessThanOrEqualTo(0)) continue;
    const used = remaining.lessThan(left) ? remaining : left;
    allocations.push({ purchaseId: o.id, purchaseNo: o.purchaseNo, amount: money(used) });
    left = left.minus(used);
  }
  return { allocations, unallocated: money(left) };
}

/**
 * Landed-cost allocation rule (TDS §7): additional cost is spread over lines in
 * proportion to line value (quantity when every line has zero value). Pure function.
 */
export function allocateLandedCost(lines: { quantity: Num; unitCost: Num }[], additionalCost: Num) {
  const lineTotals = lines.map((l) => D(l.quantity).times(D(l.unitCost)).toDecimalPlaces(2));
  const byValue = !sum(lineTotals).isZero();
  const shares = allocate(additionalCost, byValue ? lineTotals : lines.map((l) => l.quantity));
  return lines.map((l, i) => {
    const totalCost = lineTotals[i].plus(D(shares[i]));
    return {
      lineTotal: lineTotals[i].toFixed(2),
      allocatedLandedCost: shares[i],
      totalCost: totalCost.toFixed(2),
      unitLandedCost: cost(totalCost.dividedBy(D(l.quantity))),
    };
  });
}

@Injectable()
export class PurchasesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly cash: CashService,
    private readonly inventory: InventoryService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly audit: AuditService,
  ) {}

  /** Appends to the vendor ledger and updates the cached payable under a row lock. */
  private async vendorTxn(
    m: EntityManager,
    v: { vendorId: string; branchId: string; type: string; amount: Num; referenceType: string; referenceId: string; referenceNo: string; businessDate: string; userId: string; remarks?: string | null },
  ): Promise<{ id: string; before: string; after: string }> {
    const vendor = await m.createQueryBuilder(Vendor, 'v').setLock('pessimistic_write').where('v.id = :id', { id: v.vendorId }).getOneOrFail();
    const before = D(vendor.payableBalance);
    const after = before.plus(D(v.amount));
    const id = randomUUID();
    await m.update(Vendor, vendor.id, { payableBalance: money(after) });
    await m.insert(VendorTransaction, {
      id, vendorId: v.vendorId, branchId: v.branchId, type: v.type, amount: money(v.amount), balanceAfter: money(after),
      referenceType: v.referenceType, referenceId: v.referenceId, referenceNo: v.referenceNo,
      businessDate: v.businessDate, remarks: v.remarks ?? null, createdBy: v.userId,
    });
    return { id, before: money(before), after: money(after) };
  }

  /**
   * The vendor's purchases that still have something due, row-locked: the given branch's
   * first, then the other branches', oldest first within each.
   */
  private async openPurchases(m: EntityManager, vendorId: string, branchId: string, exceptId?: string) {
    const rows: { id: string; purchase_no: string; remaining: string }[] = await m.query(
      `SELECT id, purchase_no, (vendor_amount - paid_amount - due_settled) AS remaining
         FROM purchase_invoices
        WHERE vendor_id = $1 AND vendor_amount - paid_amount - due_settled > 0 AND ($3::uuid IS NULL OR id <> $3)
        ORDER BY (branch_id = $2) DESC, created_at, purchase_no FOR UPDATE`,
      [vendorId, branchId, exceptId ?? null],
    );
    return rows.map((r) => ({ id: r.id, purchaseNo: r.purchase_no, remaining: r.remaining }));
  }

  /** Records how a ledger entry was applied to purchases and moves each purchase's settled amount with it. */
  private async settle(
    m: EntityManager,
    entry: { vendorId: string; vendorTransactionId: string; vendorPaymentId?: string | null; type: 'PAYMENT' | 'RETURN_CREDIT' | 'CREDIT_APPLIED'; businessDate: string },
    allocations: { purchaseId: string; amount: string }[],
    opts: { purchaseAlreadyCounts?: string } = {},
  ) {
    for (const a of allocations) {
      if (a.purchaseId === opts.purchaseAlreadyCounts) continue; // set on insert of that purchase
      await m.query(`UPDATE purchase_invoices SET due_settled = due_settled + $2 WHERE id = $1`, [a.purchaseId, a.amount]);
    }
    if (allocations.length) {
      await m.insert(PurchaseSettlement, allocations.map((a) => ({
        purchaseInvoiceId: a.purchaseId, vendorId: entry.vendorId, vendorTransactionId: entry.vendorTransactionId,
        vendorPaymentId: entry.vendorPaymentId ?? null, type: entry.type, amount: a.amount, businessDate: entry.businessDate,
      })));
    }
  }

  /** A repeated request (same key): hand back the first result, provided it really is the same request. */
  private async replayPurchase(user: AuthUser, existing: PurchaseInvoice, dto: PurchaseInput) {
    const subtotal = sum(dto.items.map((i) => D(i.quantity).times(D(i.unitCost)).toDecimalPlaces(2)));
    if (existing.branchId !== dto.branchId || existing.vendorId !== dto.vendorId || !D(existing.subtotal).equals(subtotal)) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different purchase');
    }
    return this.findOne(user, existing.id);
  }

  /** SRS §55.4 — receive goods, recalculate weighted-average cost, record payable/payment, post accounting. */
  async create(user: AuthUser, dto: PurchaseInput) {
    assertBranch(user, dto.branchId);
    const productIds = dto.items.map((i) => i.productId);
    if (new Set(productIds).size !== productIds.length) throw badRequest('DUPLICATE_LINES', 'A product may appear only once per purchase');
    if (dto.idempotencyKey) {
      const existing = await this.dataSource.getRepository(PurchaseInvoice).findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) return this.replayPurchase(user, existing, dto);
    }
    try {
      return await this.receive(user, dto, productIds);
    } catch (err) {
      // Two identical requests raced: the unique key index let only one through.
      const constraint = (err as { driverError?: { constraint?: string } }).driverError?.constraint;
      if (err instanceof QueryFailedError && constraint === 'uq_purchase_invoices_idem' && dto.idempotencyKey) {
        const existing = await this.dataSource.getRepository(PurchaseInvoice).findOneOrFail({ where: { idempotencyKey: dto.idempotencyKey } });
        return this.replayPurchase(user, existing, dto);
      }
      throw err;
    }
  }

  private receive(user: AuthUser, dto: PurchaseInput, productIds: string[]) {
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      // Central vs branch purchasing are separate permissions (SRS §22 / BR-010).
      assertPermission(user, branch.branchType === 'CENTRAL' ? 'purchases.create_central' : 'purchases.create');
      const day = await this.day.requireOpenDay(m, branch.id);
      // Lock order for everything that touches a vendor: vendor → purchases → stock.
      const vendor = await m.createQueryBuilder(Vendor, 'v').setLock('pessimistic_write').where('v.id = :id', { id: dto.vendorId }).getOne();
      if (!vendor) throw notFound('Vendor');
      if (vendor.status !== 'ACTIVE') throw conflict('VENDOR_INACTIVE', 'Vendor is inactive');
      if (dto.idempotencyKey) {
        // The same request may have been posted while this one waited for the vendor.
        const first = await m.findOne(PurchaseInvoice, { where: { idempotencyKey: dto.idempotencyKey } });
        if (first) return this.replayPurchase(user, first, dto);
      }
      const products = await m.find(Product, { where: { id: In(productIds) } });
      for (const item of dto.items) {
        const p = products.find((x) => x.id === item.productId);
        if (!p) throw notFound('Product');
        if (p.status !== 'ACTIVE') throw conflict('PRODUCT_INACTIVE', `${p.name} is inactive`);
        if (D(item.quantity).lessThanOrEqualTo(0)) throw badRequest('INVALID_QUANTITY', `Quantity for ${p.name} must be greater than zero`);
        if (!p.trackLots && (item.lotNo || item.expiryDate)) {
          throw badRequest('LOT_NOT_TRACKED', `${p.name} is not lot-tracked; enable lot tracking on the product to record a lot or expiry`);
        }
        if (p.trackExpiry && !item.expiryDate) throw badRequest('EXPIRY_REQUIRED', `An expiry date is required for ${p.name}`);
      }

      const additional = D(dto.additionalCost).toDecimalPlaces(2);
      const costs = allocateLandedCost(dto.items, additional);
      const subtotal = sum(costs.map((c) => c.lineTotal));
      const total = subtotal.plus(additional);
      const methodCodes = [...(dto.payments ?? []).map((p) => p.paymentMethodCode)];
      if (dto.additionalCostPaymentMethodCode) methodCodes.push(dto.additionalCostPaymentMethodCode);
      const methods = await loadPaymentMethods(m, methodCodes);
      for (const pm of methods.values()) {
        if (pm.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Employee due cannot be used for purchases');
      }
      const directCostMethod = dto.additionalCostPaymentMethodCode && !additional.isZero() ? methods.get(dto.additionalCostPaymentMethodCode)! : null;
      const vendorAmount = directCostMethod ? subtotal : total;
      const paid = sum((dto.payments ?? []).map((p) => p.amount));
      if ((dto.payments ?? []).some((p) => D(p.amount).lessThanOrEqualTo(0))) throw badRequest('INVALID_AMOUNT', 'Payment amounts must be greater than zero');
      if (paid.greaterThan(vendorAmount)) {
        throw conflict('PAYMENT_EXCEEDS_TOTAL', 'Payments exceed the amount owed to the vendor for this purchase', {
          vendorAmount: money(vendorAmount), paid: money(paid),
        });
      }

      const id = randomUUID();
      const purchaseNo = await this.sequences.documentNo(m, DOC.PURCHASE, branch.code, day.businessDate);
      const stocks = await this.inventory.lockStocks(m, branch.id, productIds);
      const items: PurchaseInvoiceItem[] = [];
      for (const [i, item] of dto.items.entries()) {
        const c = costs[i];
        const product = products.find((x) => x.id === item.productId)!;
        // A lot-tracked product is received into the stated lot (or one named after this purchase line);
        // everything else goes to the product's default lot.
        const lot = product.trackLots
          ? await this.inventory.namedLot(m, product, {
              lotNo: item.lotNo?.trim() || `${purchaseNo}-${i + 1}`, expiryDate: item.expiryDate ?? null, unitCost: c.unitLandedCost,
              source: 'PURCHASE', userId: user.id, businessDate: day.businessDate,
            })
          : await this.inventory.defaultLot(m, product.id);
        await this.inventory.stockIn(
          m, stocks.get(item.productId)!,
          { branchId: branch.id, productId: item.productId, type: 'PURCHASE', referenceType: 'PURCHASE', referenceId: id, referenceNo: purchaseNo, businessDate: day.businessDate, userId: user.id },
          item.quantity, c.totalCost, lot.id,
        );
        // The product's Cost Price is a master value and is not overwritten here; the purchase
        // cost reaches inventory valuation and COGS through the weighted-average cost.
        items.push(m.create(PurchaseInvoiceItem, {
          invoiceId: id, lineNo: i + 1, productId: item.productId, lotId: lot.id, quantity: qty(item.quantity), unitCost: money(item.unitCost),
          lineTotal: c.lineTotal, allocatedLandedCost: c.allocatedLandedCost, totalCost: c.totalCost,
          unitLandedCost: c.unitLandedCost, returnedQuantity: '0',
        }));
      }

      const ref = { referenceType: 'PURCHASE', referenceId: id, referenceNo: purchaseNo, businessDate: day.businessDate, userId: user.id };
      const liability = await this.vendorTxn(m, { vendorId: vendor.id, branchId: branch.id, type: 'PURCHASE', amount: vendorAmount, ...ref });
      // Credit the vendor already owed us (a negative payable, e.g. after returning paid goods) is used up by this purchase first.
      const vendorCredit = D(liability.before).lessThan(0) ? D(liability.before).negated() : D(0);
      const initialDue = vendorAmount.minus(paid);
      const creditApplied = vendorCredit.lessThan(initialDue) ? vendorCredit : initialDue;
      const lines: JournalLineInput[] = [
        { key: 'INVENTORY', debit: total, description: `Goods received ${purchaseNo}` },
        { key: 'VENDOR_PAYABLE', credit: vendorAmount, description: vendor.name },
      ];
      if (directCostMethod) {
        lines.push({ accountId: settlementAccount(directCostMethod), credit: additional, description: 'Landed cost paid directly' });
        if (directCostMethod.type === 'CASH') {
          await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'OUT', amount: additional,
            sourceType: 'PURCHASE_COST', sourceId: id, referenceNo: purchaseNo, description: 'Landed cost paid in cash',
          });
        }
      }
      for (const p of dto.payments ?? []) {
        const pm = methods.get(p.paymentMethodCode)!;
        const paymentNo = await this.sequences.documentNo(m, DOC.VENDOR_PAYMENT, branch.code, day.businessDate);
        const cashSessionId = pm.type === 'CASH'
          ? await this.cash.record(m, user, {
              branchId: branch.id, businessDate: day.businessDate, direction: 'OUT', amount: p.amount,
              sourceType: 'VENDOR_PAYMENT', sourceId: id, referenceNo: purchaseNo, description: `Paid to ${vendor.name}`,
            })
          : null;
        await this.vendorTxn(m, { vendorId: vendor.id, branchId: branch.id, type: 'PAYMENT', amount: D(p.amount).negated(), ...ref, remarks: paymentNo });
        await m.insert(VendorPayment, {
          paymentNo, vendorId: vendor.id, branchId: branch.id, paymentMethodId: pm.id, amount: money(p.amount),
          reference: p.reference ?? null, purchaseInvoiceId: id, businessDate: day.businessDate, cashSessionId, createdBy: user.id,
        });
        lines.push({ key: 'VENDOR_PAYABLE', debit: p.amount, description: `Payment ${paymentNo}` });
        lines.push({ accountId: settlementAccount(pm), credit: p.amount, description: pm.name });
      }
      await this.journal.post(m, { branch, ...ref, createdBy: user.id, description: `Purchase ${purchaseNo} — ${vendor.name}`, lines });

      await m.insert(PurchaseInvoice, {
        id, purchaseNo, branchId: branch.id, vendorId: vendor.id, vendorInvoiceNo: dto.vendorInvoiceNo ?? null,
        purchaseType: branch.branchType === 'CENTRAL' ? 'CENTRAL' : 'BRANCH', status: 'RECEIVED',
        subtotal: money(subtotal), additionalCost: money(additional), additionalCostMethodId: directCostMethod?.id ?? null,
        total: money(total), vendorAmount: money(vendorAmount), paidAmount: money(paid), dueSettled: money(creditApplied), returnedTotal: '0',
        businessDate: day.businessDate, remarks: dto.remarks ?? null, idempotencyKey: dto.idempotencyKey ?? null, createdBy: user.id,
      });
      await m.insert(PurchaseInvoiceItem, items);
      if (creditApplied.greaterThan(0)) {
        await this.settle(m, { vendorId: vendor.id, vendorTransactionId: liability.id, type: 'CREDIT_APPLIED', businessDate: day.businessDate },
          [{ purchaseId: id, amount: money(creditApplied) }], { purchaseAlreadyCounts: id });
      }
      await this.audit.log(m, user, {
        action: 'PURCHASE_CREATED', module: 'purchases', branchId: branch.id, entityType: 'purchase_invoice', entityId: id,
        reference: purchaseNo, after: { vendor: vendor.vendorCode, total: money(total), paid: money(paid), due: money(initialDue.minus(creditApplied)), lines: items.length },
      });
      return this.findOne(user, id, m);
    });
  }

  /** Later payments, return credits and vendor credit applied to each purchase, from the settlement entries. */
  private async appliedByPurchase(m: EntityManager, ids: string[]) {
    const out = new Map<string, { payments: string; returnCredits: string; creditApplied: string }>();
    if (!ids.length) return out;
    const rows: { id: string; payments: string; return_credits: string; credit_applied: string }[] = await m.query(
      `SELECT purchase_invoice_id AS id,
              COALESCE(SUM(amount) FILTER (WHERE type = 'PAYMENT'), 0) AS payments,
              COALESCE(SUM(amount) FILTER (WHERE type = 'RETURN_CREDIT'), 0) AS return_credits,
              COALESCE(SUM(amount) FILTER (WHERE type = 'CREDIT_APPLIED'), 0) AS credit_applied
         FROM purchase_settlements WHERE purchase_invoice_id = ANY($1::uuid[]) GROUP BY 1`, [ids]);
    for (const r of rows) out.set(r.id, { payments: r.payments, returnCredits: r.return_credits, creditApplied: r.credit_applied });
    return out;
  }

  async list(user: AuthUser, q: BranchPageQueryDto & { vendorId?: string; payment?: string }) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(PurchaseInvoice).createQueryBuilder('p')
      .leftJoinAndSelect('p.vendor', 'v').leftJoinAndSelect('p.branch', 'b');
    if (scope) qb.andWhere('p.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.vendorId) qb.andWhere('p.vendor_id = :v', { v: q.vendorId });
    if (q.status) qb.andWhere('p.status = :s', { s: q.status });
    if (q.from) qb.andWhere('p.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('p.business_date <= :to', { to: q.to });
    if (q.payment === 'DUE') qb.andWhere('p.vendor_amount - p.paid_amount - p.due_settled > 0');
    if (q.payment === 'PAID') qb.andWhere('p.vendor_amount - p.paid_amount - p.due_settled <= 0');
    if (q.search) qb.andWhere('(p.purchase_no ILIKE :t OR p.vendor_invoice_no ILIKE :t OR v.name ILIKE :t)', { t: likeTerm(q.search) });
    const totals = await qb.clone().select('COUNT(*)', 'purchases').addSelect('COALESCE(SUM(p.total), 0)', 'total')
      .addSelect('COALESCE(SUM(p.vendor_amount), 0)', 'vendor').addSelect('COALESCE(SUM(p.paid_amount), 0)', 'paid')
      .addSelect('COALESCE(SUM(p.due_settled), 0)', 'settled').addSelect('COALESCE(SUM(p.vendor_amount - p.paid_amount - p.due_settled), 0)', 'remaining')
      .getRawOne<Record<string, string>>();
    const page = await paginate(qb.orderBy('p.createdAt', 'DESC'), q);
    const applied = await this.appliedByPurchase(this.dataSource.manager, page.data.map((r) => r.id));
    return {
      ...page,
      // Each purchase with where it stands today: initial payment, later payments, return credits, remaining due.
      data: page.data.map((r) => ({ ...r, settlement: purchaseSettlement(r, applied.get(r.id)) })),
      totals: {
        purchases: Number(totals?.purchases ?? 0), total: money(totals?.total), vendorAmount: money(totals?.vendor), initialPayments: money(totals?.paid),
        settledLater: money(totals?.settled), remainingDue: money(totals?.remaining),
      },
    };
  }

  async findOne(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const inv = await m.findOne(PurchaseInvoice, {
      where: { id }, relations: { vendor: true, branch: true, items: { product: { unit: true } } },
    });
    if (!inv) throw notFound('Purchase');
    assertBranch(user, inv.branchId);
    inv.items!.sort((a, b) => a.lineNo - b.lineNo);
    const payments = await m.find(VendorPayment, { where: { purchaseInvoiceId: id }, relations: { paymentMethod: true }, order: { createdAt: 'ASC' } });
    const returns = await m.find(PurchaseReturn, { where: { purchaseInvoiceId: id }, order: { createdAt: 'ASC' } });
    const lotIds = inv.items!.map((i) => i.lotId).filter((x): x is string => !!x);
    const lots = lotIds.length ? await m.find(ProductLot, { where: { id: In(lotIds) } }) : [];
    const items = inv.items!.map((i) => {
      const lot = lots.find((l) => l.id === i.lotId);
      return { ...i, lotNo: lot && !lot.isDefault ? lot.lotNo : null, expiryDate: lot?.expiryDate ?? null };
    });
    // Everything that reduced what is owed for this purchase after it was received.
    const settlements: Record<string, unknown>[] = await m.query(
      `SELECT s.id, s.type, s.amount, s.business_date::text AS "businessDate", s.created_at AS "createdAt",
              t.reference_type AS "referenceType", t.reference_no AS "referenceNo", t.branch_id AS "branchId", b.code AS "branchCode",
              vp.id AS "paymentId", vp.payment_no AS "paymentNo", vp.reference, vp.amount AS "paymentAmount",
              pm.code AS "paymentMethodCode", pm.name AS "paymentMethod", pm.type AS "paymentMethodType", u.name AS "userName"
         FROM purchase_settlements s
         JOIN vendor_transactions t ON t.id = s.vendor_transaction_id
         JOIN branches b ON b.id = t.branch_id
         LEFT JOIN vendor_payments vp ON vp.id = s.vendor_payment_id
         LEFT JOIN payment_methods pm ON pm.id = vp.payment_method_id
         LEFT JOIN users u ON u.id = t.created_by
        WHERE s.purchase_invoice_id = $1 ORDER BY s.created_at, s.id`, [id]);
    const sumOf = (type: string) => money(sum(settlements.filter((x) => x.type === type).map((x) => x.amount as string)));
    const settlement = purchaseSettlement(inv, { payments: sumOf('PAYMENT'), returnCredits: sumOf('RETURN_CREDIT'), creditApplied: sumOf('CREDIT_APPLIED') });
    // One chronological payment history: the initial payment(s), then every later entry.
    const users = payments.length ? await m.query(`SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [payments.map((x) => x.createdBy)]) as { id: string; name: string }[] : [];
    const paymentHistory = [
      ...payments.map((x) => ({
        kind: 'INITIAL_PAYMENT', amount: money(x.amount), businessDate: x.businessDate, createdAt: x.createdAt, paymentId: x.id, paymentNo: x.paymentNo,
        referenceNo: x.paymentNo, reference: x.reference, paymentMethod: x.paymentMethod?.name ?? null, paymentMethodType: x.paymentMethod?.type ?? null,
        userName: users.find((u) => u.id === x.createdBy)?.name ?? null,
      })),
      ...settlements.map((x) => ({
        kind: x.type === 'PAYMENT' ? 'LATER_PAYMENT' : (x.type as string), amount: money(x.amount as string), businessDate: x.businessDate, createdAt: x.createdAt,
        paymentId: x.paymentId ?? null, paymentNo: x.paymentNo ?? null, referenceNo: x.paymentNo ?? x.referenceNo, reference: x.reference ?? null,
        paymentMethod: x.paymentMethod ?? null, paymentMethodType: x.paymentMethodType ?? null, userName: x.userName ?? null,
        // A payment can cover several purchases: this is the part applied here, out of the whole payment.
        paymentAmount: x.paymentAmount ? money(x.paymentAmount as string) : null,
      })),
    ];
    return { ...inv, items, payments, returns, settlement, paymentHistory };
  }

  /** A repeated payment request (same key): hand back the first result, provided it really is the same request. */
  private async replayPayment(user: AuthUser, existing: VendorPayment, vendorId: string, dto: VendorPaymentInput) {
    if (existing.vendorId !== vendorId || existing.branchId !== dto.branchId || !D(existing.amount).equals(D(dto.amount))) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different payment');
    }
    return this.findPayment(user, existing.id);
  }

  async findPayment(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const payment = await m.findOne(VendorPayment, { where: { id }, relations: { vendor: true, paymentMethod: true, branch: true } });
    if (!payment) throw notFound('Vendor payment');
    assertBranch(user, payment.branchId);
    return { ...payment, atPurchase: !!payment.purchaseInvoiceId, allocations: (await this.allocationsByPayment(m, [id])).get(id) ?? [] };
  }

  private async allocationsByPayment(m: EntityManager, ids: string[]) {
    const out = new Map<string, { purchaseId: string; purchaseNo: string; amount: string }[]>();
    if (!ids.length) return out;
    const rows: { payment_id: string; purchase_id: string; purchase_no: string; amount: string }[] = await m.query(
      `SELECT s.vendor_payment_id AS payment_id, p.id AS purchase_id, p.purchase_no, s.amount
         FROM purchase_settlements s JOIN purchase_invoices p ON p.id = s.purchase_invoice_id
        WHERE s.vendor_payment_id = ANY($1::uuid[]) ORDER BY s.created_at, p.purchase_no`, [ids]);
    for (const r of rows) out.set(r.payment_id, [...(out.get(r.payment_id) ?? []), { purchaseId: r.purchase_id, purchaseNo: r.purchase_no, amount: money(r.amount) }]);
    return out;
  }

  /**
   * A payment to a vendor after the purchase (SRS §25): Dr Vendor Payable / Cr the cash or
   * bank account of the payment method — it settles an existing liability and never touches
   * inventory or purchase totals. The amount is applied to purchases: to the chosen purchase
   * (never more than it still owes), or to the vendor's open purchases in order.
   */
  async payVendor(user: AuthUser, vendorId: string, dto: VendorPaymentInput) {
    assertBranch(user, dto.branchId);
    if (D(dto.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Payment amount must be greater than zero');
    if (dto.idempotencyKey) {
      const existing = await this.dataSource.getRepository(VendorPayment).findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) return this.replayPayment(user, existing, vendorId, dto);
    }
    try {
      return await this.postPayment(user, vendorId, dto);
    } catch (err) {
      const constraint = (err as { driverError?: { constraint?: string } }).driverError?.constraint;
      if (err instanceof QueryFailedError && constraint === 'uq_vendor_payments_idem' && dto.idempotencyKey) {
        const existing = await this.dataSource.getRepository(VendorPayment).findOneOrFail({ where: { idempotencyKey: dto.idempotencyKey } });
        return this.replayPayment(user, existing, vendorId, dto);
      }
      throw err;
    }
  }

  private postPayment(user: AuthUser, vendorId: string, dto: VendorPaymentInput) {
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const vendor = await m.createQueryBuilder(Vendor, 'v').setLock('pessimistic_write').where('v.id = :id', { id: vendorId }).getOne();
      if (!vendor) throw notFound('Vendor');
      if (dto.idempotencyKey) {
        // The same request may have been posted while this one waited for the vendor.
        const first = await m.findOne(VendorPayment, { where: { idempotencyKey: dto.idempotencyKey } });
        if (first) return this.replayPayment(user, first, vendorId, dto);
      }
      const amount = D(dto.amount).toDecimalPlaces(2);
      if (amount.greaterThan(D(vendor.payableBalance))) {
        throw conflict('PAYMENT_EXCEEDS_PAYABLE', 'Payment exceeds the outstanding vendor payable', {
          payable: money(vendor.payableBalance), requested: money(amount),
        });
      }
      let open = await this.openPurchases(m, vendorId, branch.id);
      if (dto.purchaseInvoiceId) {
        const purchase = await m.findOne(PurchaseInvoice, { where: { id: dto.purchaseInvoiceId } });
        if (!purchase || purchase.vendorId !== vendorId) throw badRequest('INVALID_PURCHASE', 'The purchase does not belong to this vendor');
        const target = open.find((o) => o.id === purchase.id);
        if (!target) throw conflict('PURCHASE_ALREADY_SETTLED', `Nothing is due on ${purchase.purchaseNo}`);
        if (amount.greaterThan(D(target.remaining))) {
          throw conflict('PAYMENT_EXCEEDS_PURCHASE_DUE', `Payment exceeds the remaining due of ${purchase.purchaseNo}`, {
            purchaseNo: purchase.purchaseNo, remainingDue: money(target.remaining), requested: money(amount),
          });
        }
        open = [target];
      }
      const pm = (await loadPaymentMethods(m, [dto.paymentMethodCode])).get(dto.paymentMethodCode)!;
      if (pm.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Employee due cannot be used to pay vendors');
      const id = randomUUID();
      const paymentNo = await this.sequences.documentNo(m, DOC.VENDOR_PAYMENT, branch.code, day.businessDate);
      const ref = { referenceType: 'VENDOR_PAYMENT', referenceId: id, referenceNo: paymentNo, businessDate: day.businessDate, userId: user.id };
      const entry = await this.vendorTxn(m, {
        vendorId, branchId: branch.id, type: 'PAYMENT', amount: amount.negated(), ...ref, remarks: dto.remarks,
      });
      // Physical cash leaves the cashbook only for a cash method; a bank payment moves the bank account alone.
      const cashSessionId = pm.type === 'CASH'
        ? await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'OUT', amount,
            sourceType: 'VENDOR_PAYMENT', sourceId: id, referenceNo: paymentNo, description: `Paid to ${vendor.name}`,
          })
        : null;
      await this.journal.post(m, {
        branch, ...ref, createdBy: user.id, description: `Vendor payment ${paymentNo} — ${vendor.name}`,
        lines: [
          { key: 'VENDOR_PAYABLE', debit: amount, description: vendor.name },
          { accountId: settlementAccount(pm), credit: amount, description: pm.name },
        ],
      });
      await m.insert(VendorPayment, {
        id, paymentNo, vendorId, branchId: branch.id, paymentMethodId: pm.id, amount: money(amount),
        reference: dto.reference ?? null, remarks: dto.remarks ?? null,
        businessDate: day.businessDate, cashSessionId, idempotencyKey: dto.idempotencyKey ?? null, createdBy: user.id,
      });
      const { allocations, unallocated } = allocateToPurchases(amount, open);
      await this.settle(m, { vendorId, vendorTransactionId: entry.id, vendorPaymentId: id, type: 'PAYMENT', businessDate: day.businessDate }, allocations);
      await this.audit.log(m, user, {
        action: 'VENDOR_PAID', module: 'vendor_payments', branchId: branch.id, entityType: 'vendor_payment', entityId: id,
        reference: paymentNo, before: { payable: entry.before },
        after: { payable: entry.after, amount: money(amount), method: pm.code, appliedTo: allocations.map((a) => `${a.purchaseNo}: ${a.amount}`), unallocated },
      });
      return this.findPayment(user, id, m);
    });
  }

  async vendorPayments(user: AuthUser, q: BranchPageQueryDto & { vendorId?: string; paymentMethodCode?: string }) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(VendorPayment).createQueryBuilder('p')
      .leftJoinAndSelect('p.vendor', 'v').leftJoinAndSelect('p.branch', 'b').leftJoinAndSelect('p.paymentMethod', 'pm');
    if (scope) qb.andWhere('p.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.vendorId) qb.andWhere('p.vendor_id = :v', { v: q.vendorId });
    if (q.paymentMethodCode) qb.andWhere('pm.code = :code', { code: q.paymentMethodCode });
    if (q.from) qb.andWhere('p.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('p.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(p.payment_no ILIKE :t OR v.name ILIKE :t)', { t: likeTerm(q.search) });
    const totals = await qb.clone().select('COUNT(*)', 'payments').addSelect('COALESCE(SUM(p.amount), 0)', 'amount')
      .addSelect(`COALESCE(SUM(p.amount) FILTER (WHERE pm.type = 'CASH'), 0)`, 'cash').getRawOne<Record<string, string>>();
    const page = await paginate(qb.orderBy('p.createdAt', 'DESC'), q);
    const m = this.dataSource.manager;
    const allocations = await this.allocationsByPayment(m, page.data.filter((r) => !r.purchaseInvoiceId).map((r) => r.id));
    const purchaseIds = page.data.filter((r) => r.purchaseInvoiceId).map((r) => r.purchaseInvoiceId!);
    const purchases: { id: string; purchase_no: string }[] = purchaseIds.length ? await m.query(`SELECT id, purchase_no FROM purchase_invoices WHERE id = ANY($1::uuid[])`, [purchaseIds]) : [];
    const users: { id: string; name: string }[] = page.data.length ? await m.query(`SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [page.data.map((r) => r.createdBy)]) : [];
    return {
      ...page,
      data: page.data.map((r) => ({
        ...r, atPurchase: !!r.purchaseInvoiceId, userName: users.find((u) => u.id === r.createdBy)?.name ?? null,
        // Which purchases the money went to: the purchase it was part of, or the purchases a later payment settled.
        allocations: r.purchaseInvoiceId
          ? [{ purchaseId: r.purchaseInvoiceId, purchaseNo: purchases.find((x) => x.id === r.purchaseInvoiceId)?.purchase_no ?? null, amount: money(r.amount) }]
          : allocations.get(r.id) ?? [],
      })),
      totals: { payments: Number(totals?.payments ?? 0), amount: money(totals?.amount), cash: money(totals?.cash), nonCash: money(D(totals?.amount).minus(D(totals?.cash))) },
    };
  }

  /**
   * The vendor's ledger: every purchase, payment, return and refund with the running balance,
   * who posted it, how it was paid and which purchase or payment it belongs to.
   */
  async vendorLedger(user: AuthUser, vendorId: string, q: BranchPageQueryDto) {
    const m = this.dataSource.manager;
    const params: unknown[] = [vendorId];
    const add = (v: unknown) => `$${params.push(v)}`;
    const where = ['t.vendor_id = $1'];
    const scope = branchScope(user, q.branchId);
    if (scope) where.push(`t.branch_id = ANY(${add(scope)}::uuid[])`);
    const scoped = [...where];
    const scopedParams = [...params];
    if (q.from) where.push(`t.business_date >= ${add(q.from)}`);
    if (q.to) where.push(`t.business_date <= ${add(q.to)}`);
    const [{ n }]: { n: string }[] = await m.query(`SELECT COUNT(*) AS n FROM vendor_transactions t WHERE ${where.join(' AND ')}`, params);
    const rows: Record<string, unknown>[] = await m.query(
      `SELECT t.id, t.type, t.amount, t.balance_after AS "balanceAfter", t.reference_type AS "referenceType", t.reference_id AS "referenceId",
              t.reference_no AS "referenceNo", t.business_date::text AS "businessDate", t.created_at AS "createdAt", t.remarks,
              b.id AS "branchId", b.code AS "branchCode", b.name AS "branchName", u.name AS "userName",
              vp.id AS "paymentId", vp.payment_no AS "paymentNo", vp.reference AS "paymentReference", pm.name AS "paymentMethod", pm.type AS "paymentMethodType",
              p.id AS "purchaseId", p.purchase_no AS "purchaseNo"
         FROM vendor_transactions t
         JOIN branches b ON b.id = t.branch_id
         LEFT JOIN users u ON u.id = t.created_by
         LEFT JOIN vendor_payments vp ON t.type = 'PAYMENT'
              AND ((t.reference_type = 'VENDOR_PAYMENT' AND vp.id = t.reference_id) OR (t.reference_type = 'PURCHASE' AND vp.payment_no = t.remarks))
         LEFT JOIN payment_methods pm ON pm.id = vp.payment_method_id
         LEFT JOIN purchase_returns pr ON t.reference_type = 'PURCHASE_RETURN' AND pr.id = t.reference_id
         LEFT JOIN purchase_invoices p ON p.id = CASE WHEN t.reference_type = 'PURCHASE' THEN t.reference_id
                                                      WHEN t.reference_type = 'PURCHASE_RETURN' THEN pr.purchase_invoice_id ELSE vp.purchase_invoice_id END
        WHERE ${where.join(' AND ')}
        -- Entries of one document share a timestamp: the liability comes first, then what settled it.
        ORDER BY t.created_at DESC, CASE t.type WHEN 'PURCHASE' THEN 0 WHEN 'PURCHASE_RETURN' THEN 1 WHEN 'PAYMENT' THEN 2 ELSE 3 END DESC, t.id LIMIT ${add(q.pageSize)} OFFSET ${add((q.page - 1) * q.pageSize)}`, params);
    const applied: { txn: string; purchase_id: string; purchase_no: string; amount: string }[] = rows.length ? await m.query(
      `SELECT s.vendor_transaction_id AS txn, p.id AS purchase_id, p.purchase_no, s.amount
         FROM purchase_settlements s JOIN purchase_invoices p ON p.id = s.purchase_invoice_id
        WHERE s.vendor_transaction_id = ANY($1::uuid[]) ORDER BY s.created_at, p.purchase_no`, [rows.map((r) => r.id)]) : [];
    // Balance brought forward into the period (within the caller's branches), and at its end.
    const balance = async (cond: string, value?: string) => {
      const ps = value ? [...scopedParams, value] : scopedParams;
      const [r]: { v: string }[] = await m.query(`SELECT COALESCE(SUM(t.amount), 0) AS v FROM vendor_transactions t WHERE ${scoped.join(' AND ')} ${cond.replace('$N', `$${ps.length}`)}`, ps);
      return money(r.v);
    };
    return {
      ...toPage(rows.map((r) => ({
        ...r, amount: money(r.amount as string), balanceAfter: money(r.balanceAfter as string),
        branch: { id: r.branchId, code: r.branchCode, name: r.branchName },
        appliedTo: applied.filter((a) => a.txn === r.id).map((a) => ({ purchaseId: a.purchase_id, purchaseNo: a.purchase_no, amount: money(a.amount) })),
      })), Number(n), q),
      openingBalance: q.from ? await balance('AND t.business_date < $N', q.from) : '0.00',
      closingBalance: q.to ? await balance('AND t.business_date <= $N', q.to) : await balance(''),
    };
  }

  /** The vendor's purchases that still have something due (for choosing what a payment is for). */
  async vendorOpenPurchases(user: AuthUser, vendorId: string) {
    const scope = branchScope(user);
    const rows = await this.dataSource.getRepository(PurchaseInvoice).createQueryBuilder('p').leftJoinAndSelect('p.branch', 'b')
      .where('p.vendor_id = :vendorId AND p.vendor_amount - p.paid_amount - p.due_settled > 0', { vendorId })
      .andWhere(scope ? 'p.branch_id IN (:...scope)' : 'TRUE', { scope: scope?.length ? scope : [randomUUID()] })
      .orderBy('p.createdAt', 'ASC').getMany();
    const applied = await this.appliedByPurchase(this.dataSource.manager, rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id, purchaseNo: r.purchaseNo, vendorInvoiceNo: r.vendorInvoiceNo, businessDate: r.businessDate, branch: { id: r.branchId, code: r.branch?.code, name: r.branch?.name },
      settlement: purchaseSettlement(r, applied.get(r.id)),
    }));
  }

  /**
   * Proof that the purchasing figures agree with each other and with the general ledger:
   *   Σ vendor balances = vendor ledger = Accounts Payable control account, and
   *   each vendor's balance = what is still due on its purchases − credit not yet used.
   */
  async payableReconciliation() {
    const m = this.dataSource.manager;
    const [t]: Record<string, string>[] = await m.query(
      `SELECT (SELECT COALESCE(SUM(payable_balance), 0) FROM vendors) AS vendor_balances,
              (SELECT COALESCE(SUM(amount), 0) FROM vendor_transactions) AS vendor_ledger,
              (SELECT COALESCE(SUM(l.credit - l.debit), 0) FROM journal_entry_lines l
                 JOIN account_mappings am ON am.account_id = l.account_id AND am.key = 'VENDOR_PAYABLE') AS gl_payable,
              (SELECT COALESCE(SUM(vendor_amount - paid_amount - due_settled), 0) FROM purchase_invoices) AS purchase_due,
              (SELECT COUNT(*) FROM purchase_invoices p
                WHERE p.due_settled <> COALESCE((SELECT SUM(s.amount) FROM purchase_settlements s WHERE s.purchase_invoice_id = p.id), 0)) AS purchases_out_of_step`);
    const vendors: { vendor_code: string; name: string; payable: string; ledger: string; purchase_due: string }[] = await m.query(
      `SELECT v.vendor_code, v.name, v.payable_balance AS payable,
              COALESCE((SELECT SUM(amount) FROM vendor_transactions t WHERE t.vendor_id = v.id), 0) AS ledger,
              COALESCE((SELECT SUM(vendor_amount - paid_amount - due_settled) FROM purchase_invoices p WHERE p.vendor_id = v.id), 0) AS purchase_due
         FROM vendors v ORDER BY v.vendor_code`);
    const problems = vendors
      .map((v) => ({
        vendorCode: v.vendor_code, name: v.name, payable: money(v.payable), ledger: money(v.ledger), purchaseDue: money(v.purchase_due),
        // Positive: vendor credit not yet applied to a purchase. Negative would mean a payable no purchase accounts for.
        unappliedCredit: money(D(v.purchase_due).minus(D(v.payable))),
      }))
      .filter((v) => v.payable !== v.ledger || D(v.unappliedCredit).lessThan(0));
    return {
      vendorBalances: money(t.vendor_balances), vendorLedger: money(t.vendor_ledger), accountsPayable: money(t.gl_payable),
      purchaseDue: money(t.purchase_due), unappliedVendorCredit: money(D(t.purchase_due).minus(D(t.vendor_balances))),
      problems, purchasesOutOfStep: Number(t.purchases_out_of_step),
      reconciled: money(t.vendor_balances) === money(t.vendor_ledger) && money(t.vendor_ledger) === money(t.gl_payable)
        && problems.length === 0 && Number(t.purchases_out_of_step) === 0,
    };
  }

  /**
   * Purchase return (SRS §30). Stock leaves at the branch weighted-average cost; the vendor
   * credit is the returned quantity at the vendor's price; any difference is posted to the
   * purchase price variance account so inventory value always matches the stock ledger.
   */
  async createReturn(
    user: AuthUser,
    dto: { purchaseInvoiceId: string; items?: { purchaseItemId: string; quantity: string }[]; reason?: string | null; refundPaymentMethodCode?: string },
    kind: 'RETURN' | 'CANCELLATION' = 'RETURN',
  ) {
    return this.dataSource.transaction(async (m) => {
      const peek = await m.findOne(PurchaseInvoice, { where: { id: dto.purchaseInvoiceId }, select: { id: true, vendorId: true, branchId: true } });
      if (!peek) throw notFound('Purchase');
      assertBranch(user, peek.branchId);
      // Lock order for everything that touches a vendor: vendor → purchases → stock.
      await m.createQueryBuilder(Vendor, 'v').setLock('pessimistic_write').where('v.id = :id', { id: peek.vendorId }).getOneOrFail();
      const inv = await m.createQueryBuilder(PurchaseInvoice, 'p').setLock('pessimistic_write').where('p.id = :id', { id: dto.purchaseInvoiceId }).getOne();
      if (!inv) throw notFound('Purchase');
      if (inv.status === 'CANCELLED' || inv.status === 'RETURNED') throw conflict('INVALID_STATUS', `Purchase is already ${inv.status.toLowerCase()}`);
      const branch = await m.findOneOrFail(Branch, { where: { id: inv.branchId } });
      const day = await this.day.requireOpenDay(m, branch.id);
      const vendor = await m.findOneOrFail(Vendor, { where: { id: inv.vendorId } });
      const invItems = await m.find(PurchaseInvoiceItem, { where: { invoiceId: inv.id }, relations: { product: true } });

      let requested: { item: PurchaseInvoiceItem; quantity: Decimal }[];
      if (kind === 'CANCELLATION') {
        if (invItems.some((i) => !D(i.returnedQuantity).isZero())) {
          throw conflict('HAS_RETURNS', 'A purchase with returns cannot be cancelled; return the remaining items instead');
        }
        requested = invItems.map((item) => ({ item, quantity: D(item.quantity) }));
      } else {
        if (!dto.items?.length) throw badRequest('VALIDATION_ERROR', 'At least one item is required');
        if (new Set(dto.items.map((i) => i.purchaseItemId)).size !== dto.items.length) throw badRequest('DUPLICATE_LINES', 'Duplicate return lines');
        requested = dto.items.map((r) => {
          const item = invItems.find((i) => i.id === r.purchaseItemId);
          if (!item) throw badRequest('INVALID_ITEM', 'Return line does not belong to this purchase');
          const quantity = D(r.quantity);
          const remaining = D(item.quantity).minus(D(item.returnedQuantity));
          if (quantity.lessThanOrEqualTo(0) || quantity.greaterThan(remaining)) {
            throw conflict('RETURN_EXCEEDS_PURCHASE', `Return quantity for ${item.product!.name} exceeds the remaining ${qty(remaining)}`);
          }
          return { item, quantity };
        });
      }

      const refundMethod = dto.refundPaymentMethodCode
        ? (await loadPaymentMethods(m, [dto.refundPaymentMethodCode])).get(dto.refundPaymentMethodCode)!
        : null;
      if (refundMethod?.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Invalid refund method');

      const id = randomUUID();
      const returnNo = await this.sequences.documentNo(m, DOC.PURCHASE_RETURN, branch.code, day.businessDate);
      const ref = { referenceType: 'PURCHASE_RETURN', referenceId: id, referenceNo: returnNo, businessDate: day.businessDate, userId: user.id };
      const stocks = await this.inventory.lockStocks(m, branch.id, requested.map((r) => r.item.productId));
      const rows: PurchaseReturnItem[] = [];
      for (const { item, quantity } of requested) {
        // Goods go back to the vendor out of the lot they were received into.
        const out = await this.inventory.stockOut(
          m, stocks.get(item.productId)!,
          { branchId: branch.id, productId: item.productId, type: 'PURCHASE_RETURN', ...ref },
          quantity, item.product!.name, item.lotId ? { lotId: item.lotId } : {},
        );
        const lineTotal = quantity.times(D(item.unitCost)).toDecimalPlaces(2);
        rows.push(m.create(PurchaseReturnItem, {
          returnId: id, purchaseItemId: item.id, productId: item.productId, quantity: qty(quantity), unitCost: item.unitCost,
          lineTotal: lineTotal.toFixed(2), costTotal: out.totalCost,
        }));
        await m.update(PurchaseInvoiceItem, item.id, { returnedQuantity: qty(D(item.returnedQuantity).plus(quantity)) });
        item.returnedQuantity = qty(D(item.returnedQuantity).plus(quantity));
      }
      const total = sum(rows.map((r) => r.lineTotal));
      const costTotal = sum(rows.map((r) => r.costTotal));
      const variance = total.minus(costTotal);

      const credit = await this.vendorTxn(m, { vendorId: vendor.id, branchId: branch.id, type: 'PURCHASE_RETURN', amount: total.negated(), ...ref, remarks: dto.reason });
      const lines: JournalLineInput[] = [{ key: 'INVENTORY', credit: costTotal, description: `Returned to ${vendor.name}` }];
      if (!refundMethod && total.greaterThan(0)) {
        // The vendor's credit note takes the value off what is owed: first on this purchase, then —
        // if it was already paid — on the vendor's other open purchases. Anything left stays as
        // vendor credit (a negative balance) and is used by the next purchase.
        const remaining = D(inv.vendorAmount).minus(D(inv.paidAmount)).minus(D(inv.dueSettled));
        const own = remaining.lessThan(total) ? (remaining.greaterThan(0) ? remaining : D(0)) : total;
        const others = allocateToPurchases(total.minus(own), await this.openPurchases(m, vendor.id, branch.id, inv.id)).allocations;
        await this.settle(m, { vendorId: vendor.id, vendorTransactionId: credit.id, type: 'RETURN_CREDIT', businessDate: day.businessDate },
          [...(own.greaterThan(0) ? [{ purchaseId: inv.id, amount: money(own) }] : []), ...others]);
      }
      if (refundMethod) {
        // Vendor refunds the money, so the payable is left where it was.
        await this.vendorTxn(m, { vendorId: vendor.id, branchId: branch.id, type: 'REFUND', amount: total, ...ref, remarks: 'Refund received' });
        lines.push({ accountId: settlementAccount(refundMethod), debit: total, description: `Refund from ${vendor.name}` });
        if (refundMethod.type === 'CASH') {
          await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'IN', amount: total,
            sourceType: 'VENDOR_REFUND', sourceId: id, referenceNo: returnNo, description: `Refund from ${vendor.name}`,
          });
        }
      } else {
        lines.push({ key: 'VENDOR_PAYABLE', debit: total, description: vendor.name });
      }
      if (variance.greaterThan(0)) lines.push({ key: 'PURCHASE_VARIANCE', credit: variance, description: 'Return above average cost' });
      if (variance.lessThan(0)) lines.push({ key: 'PURCHASE_VARIANCE', debit: variance.abs(), description: 'Return below average cost' });
      await this.journal.post(m, { branch, ...ref, createdBy: user.id, description: `Purchase ${kind.toLowerCase()} ${returnNo} — ${inv.purchaseNo}`, lines });

      const fullyReturned = invItems.every((i) => D(i.returnedQuantity).equals(D(i.quantity)));
      const status = kind === 'CANCELLATION' ? 'CANCELLED' : fullyReturned ? 'RETURNED' : 'PARTIALLY_RETURNED';
      await m.update(PurchaseInvoice, inv.id, { status, returnedTotal: money(D(inv.returnedTotal).plus(total)) });
      await m.insert(PurchaseReturn, {
        id, returnNo, purchaseInvoiceId: inv.id, branchId: branch.id, vendorId: vendor.id, kind, reason: dto.reason ?? null,
        total: money(total), costTotal: money(costTotal), refundMethodId: refundMethod?.id ?? null,
        businessDate: day.businessDate, createdBy: user.id,
      });
      await m.insert(PurchaseReturnItem, rows);
      await this.audit.log(m, user, {
        action: kind === 'CANCELLATION' ? 'PURCHASE_CANCELLED' : 'PURCHASE_RETURNED', module: 'purchases', branchId: branch.id,
        entityType: 'purchase_return', entityId: id, reference: returnNo,
        before: { purchaseNo: inv.purchaseNo, status: inv.status }, after: { status, total: money(total), costTotal: money(costTotal) },
        remarks: dto.reason ?? null,
      });
      return this.findReturn(user, id, m);
    });
  }

  async returns(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(PurchaseReturn).createQueryBuilder('r')
      .leftJoinAndSelect('r.vendor', 'v').leftJoinAndSelect('r.branch', 'b').leftJoinAndSelect('r.purchaseInvoice', 'p');
    if (scope) qb.andWhere('r.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.from) qb.andWhere('r.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('r.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(r.return_no ILIKE :t OR p.purchase_no ILIKE :t OR v.name ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('r.createdAt', 'DESC'), q);
  }

  async findReturn(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const r = await m.findOne(PurchaseReturn, {
      where: { id }, relations: { vendor: true, branch: true, purchaseInvoice: true, items: { purchaseItem: { product: true } } },
    });
    if (!r) throw notFound('Purchase return');
    assertBranch(user, r.branchId);
    return r;
  }
}
