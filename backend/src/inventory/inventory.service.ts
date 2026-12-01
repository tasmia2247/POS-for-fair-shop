import { Injectable } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { allocate, cost, D, Decimal, money, Num, qty } from '../common/decimal.js';
import { badRequest, conflict } from '../common/errors.js';
import { BranchStock, DEFAULT_LOT_NO, MovementType, ProductLot, StockMovement } from './entities.js';

export interface StockRef {
  branchId: string;
  productId: string;
  type: MovementType;
  referenceType: string;
  referenceId?: string | null;
  referenceNo?: string | null;
  businessDate: string;
  userId?: string | null;
}

/** A lot with stock at a branch, as offered for selection. */
export interface LotView {
  lotId: string;
  lotNo: string;
  expiryDate: string | null;
  isDefault: boolean;
  quantity: string;
  unitCost: string;
  /** The expiry date is before the business date. */
  expired: boolean;
}

export interface LotPick { lotId: string; quantity: string }

const LOT_NO = /^[A-Z0-9._/-]{1,60}$/;

/**
 * Moving weighted-average cost (TDS §7) — pure functions so the costing rules can be
 * unit tested without a database.
 */
export function receiveAtCost(stock: { quantity: Num; totalCost: Num }, quantity: Num, totalCost: Num) {
  const newQty = D(stock.quantity).plus(D(quantity));
  const newValue = D(stock.totalCost).plus(D(totalCost)).toDecimalPlaces(2);
  return {
    quantity: qty(newQty),
    totalCost: money(newValue),
    averageCost: newQty.isZero() ? '0.000000' : cost(newValue.dividedBy(newQty)),
  };
}

export function issueAtAverage(stock: { quantity: Num; totalCost: Num; averageCost: Num }, quantity: Num) {
  const onHand = D(stock.quantity);
  const out = D(quantity);
  if (out.greaterThan(onHand)) throw new Error('INSUFFICIENT_STOCK');
  const value = D(stock.totalCost);
  // Issuing everything flushes the full carried value so no rounding residue is left behind.
  const issued = out.equals(onHand)
    ? value
    : Decimal.min(value, out.times(D(stock.averageCost)).toDecimalPlaces(2));
  const newQty = onHand.minus(out);
  const newValue = value.minus(issued);
  return {
    issuedCost: money(issued),
    unitCost: out.isZero() ? '0.000000' : cost(issued.dividedBy(out)),
    quantity: qty(newQty),
    totalCost: money(newValue),
    averageCost: newQty.isZero() ? cost(stock.averageCost) : cost(newValue.dividedBy(newQty)),
  };
}

/** A lot is expired once its expiry date is before the business date. Pure function. */
export function isExpired(expiryDate: string | null, businessDate: string): boolean {
  return expiryDate !== null && expiryDate < businessDate;
}

/**
 * First-expiry-first-out allocation of a quantity over lots (already in FEFO order).
 * Pure function; returns what could not be covered as `short`.
 */
export function allocateLots(quantity: Num, lots: { lotId: string; quantity: Num }[]): { picks: LotPick[]; short: string } {
  let left = D(quantity);
  const picks: LotPick[] = [];
  for (const lot of lots) {
    if (left.lessThanOrEqualTo(0)) break;
    const available = D(lot.quantity);
    if (available.lessThanOrEqualTo(0)) continue;
    const used = Decimal.min(available, left);
    picks.push({ lotId: lot.lotId, quantity: qty(used) });
    left = left.minus(used);
  }
  return { picks, short: qty(left) };
}

/**
 * Chooses the one lot an invoice line is sold from. Pure function; `lots` are the lots with
 * stock at the branch in FEFO order. Returns the lot, or the reason no lot can be chosen.
 */
export function chooseSaleLot(
  lots: LotView[], quantity: Num, opts: { lotId?: string; trackLots: boolean; blockExpired: boolean },
): { lot: LotView } | { error: 'UNKNOWN_LOT' | 'LOT_EXPIRED' | 'INSUFFICIENT_STOCK' | 'LOT_SELECTION_REQUIRED' | 'LOT_SPLIT_REQUIRED'; available: string; lots: LotView[] } {
  const need = D(quantity);
  const sellable = lots.filter((l) => !(opts.blockExpired && l.expired));
  const total = (list: LotView[]) => qty(list.reduce((s, l) => s.plus(D(l.quantity)), D(0)));
  if (opts.lotId) {
    const lot = lots.find((l) => l.lotId === opts.lotId);
    if (!lot) return { error: 'UNKNOWN_LOT', available: '0.000', lots: sellable };
    if (opts.blockExpired && lot.expired) return { error: 'LOT_EXPIRED', available: total(sellable), lots: sellable };
    if (D(lot.quantity).lessThan(need)) return { error: 'INSUFFICIENT_STOCK', available: qty(lot.quantity), lots: sellable };
    return { lot };
  }
  if (sellable.length === 0) return { error: lots.length ? 'LOT_EXPIRED' : 'INSUFFICIENT_STOCK', available: '0.000', lots: sellable };
  // A lot-tracked product with several lots on the shelf: the cashier must say which one was handed over.
  if (opts.trackLots && sellable.length > 1) return { error: 'LOT_SELECTION_REQUIRED', available: total(sellable), lots: sellable };
  const lot = sellable.find((l) => D(l.quantity).greaterThanOrEqualTo(need));
  if (lot) return { lot };
  if (D(total(sellable)).lessThan(need)) return { error: 'INSUFFICIENT_STOCK', available: total(sellable), lots: sellable };
  return { error: 'LOT_SPLIT_REQUIRED', available: total(sellable), lots: sellable };
}

@Injectable()
export class InventoryService {
  /**
   * Locks the branch_stocks rows for the given products (creating zero rows if needed).
   * Rows are always locked in product-id order so concurrent transactions cannot deadlock.
   * The lots of a product at a branch only ever change under this lock.
   */
  async lockStocks(m: EntityManager, branchId: string, productIds: string[]): Promise<Map<string, BranchStock>> {
    const ids = [...new Set(productIds)].sort();
    if (ids.length === 0) return new Map();
    await m.query(
      `INSERT INTO branch_stocks (branch_id, product_id)
       SELECT $1, p FROM unnest($2::uuid[]) AS p
       ON CONFLICT (branch_id, product_id) DO NOTHING`,
      [branchId, ids],
    );
    const rows = await m
      .createQueryBuilder(BranchStock, 's')
      .setLock('pessimistic_write')
      .where('s.branch_id = :branchId AND s.product_id IN (:...ids)', { branchId, ids })
      .orderBy('s.product_id')
      .getMany();
    return new Map(rows.map((r) => [r.productId, r]));
  }

  // ---- Lots ------------------------------------------------------------------

  /** The product's default lot: all stock of a product that is not lot-tracked, and stock from before lot tracking. */
  async defaultLot(m: EntityManager, productId: string): Promise<ProductLot> {
    await m.query(
      `INSERT INTO product_lots (product_id, lot_no, is_default, source) VALUES ($1, $2, true, 'SYSTEM')
       ON CONFLICT (product_id, lot_no) DO NOTHING`,
      [productId, DEFAULT_LOT_NO],
    );
    return m.findOneOrFail(ProductLot, { where: { productId, lotNo: DEFAULT_LOT_NO } });
  }

  /**
   * Finds or creates a named lot of a lot-tracked product. An expiry date is required when
   * the product tracks expiry; it is never guessed. Receiving into an existing lot must not
   * change that lot's expiry.
   */
  async namedLot(
    m: EntityManager,
    product: { id: string; name: string; trackLots: boolean; trackExpiry: boolean },
    input: { lotNo: string; expiryDate?: string | null; unitCost?: Num; source: 'PURCHASE' | 'ADJUSTMENT'; userId?: string | null; businessDate: string },
  ): Promise<ProductLot> {
    if (!product.trackLots) throw badRequest('LOT_NOT_TRACKED', `${product.name} is not lot-tracked; enable lot tracking on the product first`);
    const lotNo = input.lotNo.trim().toUpperCase();
    if (!LOT_NO.test(lotNo)) throw badRequest('INVALID_LOT', 'Lot number may contain letters, digits and . _ / - (max 60)');
    if (lotNo === DEFAULT_LOT_NO) throw badRequest('INVALID_LOT', `"${DEFAULT_LOT_NO}" is reserved for stock without a lot`);
    const expiryDate = input.expiryDate ?? null;
    const existing = await m.findOne(ProductLot, { where: { productId: product.id, lotNo } });
    if (existing) {
      if (expiryDate && existing.expiryDate && existing.expiryDate !== expiryDate) {
        throw conflict('LOT_EXPIRY_MISMATCH', `Lot ${lotNo} of ${product.name} already exists with expiry ${existing.expiryDate}`, {
          lotNo, expiryDate: existing.expiryDate,
        });
      }
      if (expiryDate && !existing.expiryDate) await m.update(ProductLot, existing.id, { expiryDate });
      return { ...existing, expiryDate: existing.expiryDate ?? expiryDate } as ProductLot;
    }
    if (product.trackExpiry && !expiryDate) throw badRequest('EXPIRY_REQUIRED', `An expiry date is required for lot ${lotNo} of ${product.name}`);
    if (isExpired(expiryDate, input.businessDate)) {
      throw conflict('LOT_EXPIRED', `Lot ${lotNo} of ${product.name} expired on ${expiryDate} and cannot be received`, { lotNo, expiryDate });
    }
    await m.query(
      `INSERT INTO product_lots (product_id, lot_no, expiry_date, unit_cost, is_default, source, created_by)
       VALUES ($1, $2, $3, $4, false, $5, $6) ON CONFLICT (product_id, lot_no) DO NOTHING`,
      [product.id, lotNo, expiryDate, cost(input.unitCost), input.source, input.userId ?? null],
    );
    return m.findOneOrFail(ProductLot, { where: { productId: product.id, lotNo } });
  }

  /** Lots with stock at the branch, first-expiry-first-out (no-expiry lots last, then oldest first). */
  async lots(m: EntityManager, branchId: string, productId: string, businessDate: string): Promise<LotView[]> {
    const rows: { id: string; lot_no: string; expiry_date: string | null; is_default: boolean; unit_cost: string; quantity: string }[] = await m.query(
      `SELECT l.id, l.lot_no, l.expiry_date::text, l.is_default, l.unit_cost, ls.quantity
         FROM lot_stocks ls JOIN product_lots l ON l.id = ls.lot_id
        WHERE ls.branch_id = $1 AND ls.product_id = $2 AND ls.quantity > 0
        ORDER BY l.expiry_date NULLS LAST, l.created_at, l.lot_no`,
      [branchId, productId],
    );
    return rows.map((r) => ({
      lotId: r.id, lotNo: r.lot_no, expiryDate: r.expiry_date, isDefault: r.is_default, quantity: qty(r.quantity), unitCost: cost(r.unit_cost),
      expired: isExpired(r.expiry_date, businessDate),
    }));
  }

  /**
   * The single lot an invoice line is sold from (call after lockStocks). An explicit lot must
   * have the whole quantity and must not be expired. Without one, the lot is chosen only when
   * that is unambiguous; otherwise the caller is told to select.
   */
  async saleLot(
    m: EntityManager, branchId: string,
    product: { id: string; name: string; trackLots: boolean }, quantity: Num, lotId: string | undefined, businessDate: string, blockExpired: boolean,
  ): Promise<LotView> {
    const lots = await this.lots(m, branchId, product.id, businessDate);
    const choice = chooseSaleLot(lots, quantity, { lotId, trackLots: product.trackLots, blockExpired });
    if ('lot' in choice) return choice.lot;
    const details = {
      productId: product.id, available: choice.available, requested: qty(quantity),
      lots: choice.lots.map((l) => ({ lotId: l.lotId, lotNo: l.lotNo, expiryDate: l.expiryDate, quantity: l.quantity })),
    };
    switch (choice.error) {
      case 'UNKNOWN_LOT':
        throw conflict('INSUFFICIENT_STOCK', `The selected lot of ${product.name} has no stock at this branch`, details);
      case 'LOT_EXPIRED':
        throw conflict('LOT_EXPIRED', lotId
          ? `The selected lot of ${product.name} has expired and cannot be sold`
          : `All remaining stock of ${product.name} at this branch is in expired lots`, details);
      case 'LOT_SELECTION_REQUIRED':
        throw conflict('LOT_SELECTION_REQUIRED', `${product.name} has several lots in stock: select the lot being sold`, details);
      case 'LOT_SPLIT_REQUIRED':
        throw conflict('LOT_SPLIT_REQUIRED', `No single lot of ${product.name} has ${qty(quantity)}; sell it as separate lines per lot`, details);
      default:
        throw conflict('INSUFFICIENT_STOCK', `Insufficient stock for ${product.name} at this branch`, details);
    }
  }

  // ---- Movements -------------------------------------------------------------

  /** Adds stock to a lot at the given total cost and recomputes the branch weighted average. */
  async stockIn(m: EntityManager, stock: BranchStock, ref: StockRef, quantity: Num, totalCost: Num, lotId: string): Promise<StockMovement> {
    const q = D(quantity);
    if (q.lessThanOrEqualTo(0)) throw conflict('INVALID_QUANTITY', 'Quantity must be greater than zero');
    const next = receiveAtCost(stock, q, totalCost);
    Object.assign(stock, next);
    await m.update(BranchStock, stock.id, next);
    await m.query(
      `INSERT INTO lot_stocks (branch_id, product_id, lot_id, quantity) VALUES ($1, $2, $3, $4)
       ON CONFLICT (branch_id, lot_id) DO UPDATE SET quantity = lot_stocks.quantity + EXCLUDED.quantity, updated_at = now()`,
      [ref.branchId, ref.productId, lotId, qty(q)],
    );
    return this.writeMovement(m, ref, lotId, q, D(totalCost), stock.quantity, stock.totalCost);
  }

  /**
   * Removes stock at the current weighted-average cost. Never lets stock go negative (BR-001).
   * With `lotId` the whole quantity comes from that lot; without, it is taken from the lots
   * first-expiry-first-out. One ledger row is written per lot touched.
   */
  async stockOut(
    m: EntityManager,
    stock: BranchStock,
    ref: StockRef,
    quantity: Num,
    productLabel?: string,
    opts: { lotId?: string } = {},
  ): Promise<{ unitCost: string; totalCost: string; lots: LotPick[] }> {
    const q = D(quantity);
    if (q.lessThanOrEqualTo(0)) throw conflict('INVALID_QUANTITY', 'Quantity must be greater than zero');
    if (q.greaterThan(D(stock.quantity))) {
      throw conflict('INSUFFICIENT_STOCK', `Insufficient stock for ${productLabel ?? 'product'} at this branch`, {
        productId: ref.productId,
        available: qty(stock.quantity),
        requested: qty(q),
      });
    }
    const lots = await this.lots(m, ref.branchId, ref.productId, ref.businessDate);
    const { picks, short } = allocateLots(q, opts.lotId ? lots.filter((l) => l.lotId === opts.lotId) : lots);
    if (D(short).greaterThan(0)) {
      const lot = lots.find((l) => l.lotId === opts.lotId);
      throw conflict('INSUFFICIENT_STOCK', opts.lotId
        ? `Lot ${lot?.lotNo ?? ''} of ${productLabel ?? 'product'} has only ${qty(lot?.quantity)} at this branch`
        : `Insufficient lot stock for ${productLabel ?? 'product'} at this branch`, {
        productId: ref.productId, lotId: opts.lotId ?? null, available: qty(q.minus(D(short))), requested: qty(q),
      });
    }
    const next = issueAtAverage(stock, q);
    const { issuedCost, unitCost, ...balance } = next;
    // The issue is costed once for the whole quantity, then shared out over the lots it came from.
    const shares = allocate(issuedCost, picks.map((p) => p.quantity));
    let runningQty = D(stock.quantity);
    let runningValue = D(stock.totalCost);
    for (const [i, pick] of picks.entries()) {
      await m.query(`UPDATE lot_stocks SET quantity = quantity - $3, updated_at = now() WHERE branch_id = $1 AND lot_id = $2`, [ref.branchId, pick.lotId, pick.quantity]);
      runningQty = runningQty.minus(D(pick.quantity));
      runningValue = runningValue.minus(D(shares[i]));
      await this.writeMovement(m, ref, pick.lotId, D(pick.quantity).negated(), D(shares[i]).negated(), qty(runningQty), money(runningValue), unitCost);
    }
    Object.assign(stock, balance);
    await m.update(BranchStock, stock.id, balance);
    return { unitCost, totalCost: issuedCost, lots: picks };
  }

  /** Quantity and cost that left per lot for a document — used to receive a transfer into the same lots. */
  async issuedByLot(m: EntityManager, referenceType: string, referenceId: string, type: MovementType, productId: string) {
    const rows: { lot_id: string | null; quantity: string; total_cost: string }[] = await m.query(
      `SELECT lot_id, -SUM(quantity) AS quantity, -SUM(total_cost) AS total_cost FROM stock_movements
        WHERE reference_type = $1 AND reference_id = $2 AND type = $3 AND product_id = $4
        GROUP BY lot_id ORDER BY MIN(created_at), lot_id`,
      [referenceType, referenceId, type, productId],
    );
    return rows.map((r) => ({ lotId: r.lot_id, quantity: qty(r.quantity), totalCost: money(r.total_cost) }));
  }

  private async writeMovement(
    m: EntityManager,
    ref: StockRef,
    lotId: string,
    signedQty: Decimal,
    signedCost: Decimal,
    balanceQuantity: string,
    balanceValue: string,
    unitCost?: string,
  ): Promise<StockMovement> {
    return m.save(
      m.create(StockMovement, {
        branchId: ref.branchId,
        productId: ref.productId,
        lotId,
        type: ref.type,
        referenceType: ref.referenceType,
        referenceId: ref.referenceId ?? null,
        referenceNo: ref.referenceNo ?? null,
        quantity: qty(signedQty),
        unitCost: unitCost ?? (signedQty.isZero() ? '0' : cost(signedCost.dividedBy(signedQty))),
        totalCost: money(signedCost),
        balanceQuantity,
        balanceValue,
        businessDate: ref.businessDate,
        createdBy: ref.userId ?? null,
      }),
    );
  }

  async currentStocks(m: EntityManager, branchId: string, productIds: string[]) {
    if (productIds.length === 0) return new Map<string, BranchStock>();
    const rows = await m.find(BranchStock, { where: { branchId, productId: In(productIds) } });
    return new Map(rows.map((r) => [r.productId, r]));
  }
}
