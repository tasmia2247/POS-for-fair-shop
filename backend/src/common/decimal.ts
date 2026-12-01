import { Decimal } from 'decimal.js';

/**
 * Decimal-safe arithmetic helpers. Monetary values are never handled as JS floats:
 * they travel as decimal strings and are computed with decimal.js.
 */
Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export type Num = Decimal.Value | null | undefined;

export const D = (v: Num): Decimal => new Decimal(v === null || v === undefined || v === '' ? 0 : v);

/** Money: 2 decimal places, half-up. */
export const money = (v: Num): string => D(v).toDecimalPlaces(2).toFixed(2);
/** Quantity: 3 decimal places. */
export const qty = (v: Num): string => D(v).toDecimalPlaces(3).toFixed(3);
/** Unit cost: 6 decimal places (kept finer than money to limit averaging drift). */
export const cost = (v: Num): string => D(v).toDecimalPlaces(6).toFixed(6);

export const sum = (values: Num[]): Decimal => values.reduce<Decimal>((acc, v) => acc.plus(D(v)), new Decimal(0));

export const isZero = (v: Num) => D(v).isZero();
export const gt = (a: Num, b: Num) => D(a).greaterThan(D(b));
export const lt = (a: Num, b: Num) => D(a).lessThan(D(b));
export const eq = (a: Num, b: Num) => D(a).equals(D(b));

/**
 * Splits `total` across `weights` proportionally, rounding each share to 2dp and
 * giving the rounding remainder to the largest share so the parts sum exactly to total.
 */
export function allocate(total: Num, weights: Num[]): string[] {
  const t = D(total).toDecimalPlaces(2);
  const w = weights.map((x) => D(x));
  const weightSum = sum(w);
  if (w.length === 0) return [];
  if (weightSum.isZero() || t.isZero()) return w.map(() => '0.00');
  const shares = w.map((x) => t.times(x).dividedBy(weightSum).toDecimalPlaces(2, Decimal.ROUND_DOWN));
  let remainder = t.minus(sum(shares));
  if (!remainder.isZero()) {
    let idx = 0;
    w.forEach((x, i) => {
      if (x.greaterThan(w[idx])) idx = i;
    });
    shares[idx] = shares[idx].plus(remainder);
    remainder = new Decimal(0);
  }
  return shares.map((s) => s.toFixed(2));
}

export { Decimal };
