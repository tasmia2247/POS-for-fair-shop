import { lineMinor, taxMinor, toMinor } from "./format";
import type { LotOption, Product } from "./types";

/**
 * On-screen invoice arithmetic in integer paisa. It mirrors the API's rules exactly so the
 * cashier sees the figures the server will post, but the server always recalculates and is
 * the only authority: it refuses the invoice if its payable amount differs.
 */

export interface CartLine {
  product: Product;
  /** The lot being sold; undefined when the product has a single lot and the server picks it. */
  lot?: LotOption;
  quantity: string;
  discount: string;
}

/** One cart line per product and lot. */
export const lineKey = (line: { product: { id: string }; lot?: { lotId: string } }): string => `${line.product.id}|${line.lot?.lotId ?? ""}`;

export interface LineAmounts { gross: number; discount: number; net: number; tax: number; atMrp: number; savings: number }

/**
 * MRP savings = (MRP − actual selling price) × quantity, where the actual selling price is
 * the net amount per unit: a sale price below MRP and a discount are each counted once.
 */
export function lineAmounts(line: CartLine): LineAmounts {
  const gross = lineMinor(line.quantity, line.product.sellingPrice);
  const discount = Math.min(Math.max(toMinor(line.discount), 0), gross);
  const net = gross - discount;
  const atMrp = lineMinor(line.quantity, line.product.mrp);
  return { gross, discount, net, tax: taxMinor(net, line.product.vatRate), atMrp, savings: Math.max(0, atMrp - net) };
}

export interface CartTotals { subtotal: number; discount: number; tax: number; payable: number; atMrp: number; savings: number }

/** Payable Amount = Subtotal − Discounts (+ VAT where a product carries it). */
export function cartTotals(lines: CartLine[]): CartTotals {
  const t = { subtotal: 0, discount: 0, tax: 0, payable: 0, atMrp: 0, savings: 0 };
  for (const line of lines) {
    const a = lineAmounts(line);
    t.subtotal += a.gross;
    t.discount += a.discount;
    t.tax += a.tax;
    t.atMrp += a.atMrp;
    t.savings += a.savings;
  }
  t.payable = t.subtotal - t.discount + t.tax;
  return t;
}

export interface Settlement {
  /** Everything the customer handed over, all methods. */
  received: number;
  /** Portion of it that pays the invoice. */
  paid: number;
  cashReceived: number;
  /** Cash to hand back. Change is not a payment. */
  change: number;
  /** Outstanding Due = Payable Amount − Valid Payments, never negative. */
  due: number;
  /** Non-cash methods cannot exceed the payable amount (no change is given on them). */
  nonCashExcess: number;
  /** Cash was entered although the other methods already cover the invoice. */
  cashNotNeeded: boolean;
}

export function settle(payable: number, tenders: { type: string; amount: number }[]): Settlement {
  const cashReceived = tenders.filter((t) => t.type === "CASH").reduce((s, t) => s + t.amount, 0);
  const nonCash = tenders.filter((t) => t.type !== "CASH").reduce((s, t) => s + t.amount, 0);
  const cashRoom = Math.max(0, payable - nonCash);
  const cashKept = Math.min(cashReceived, cashRoom);
  return {
    received: cashReceived + nonCash,
    paid: Math.min(nonCash, payable) + cashKept,
    cashReceived,
    change: cashReceived - cashKept,
    due: Math.max(0, payable - nonCash - cashKept),
    nonCashExcess: Math.max(0, nonCash - payable),
    cashNotNeeded: cashReceived > 0 && cashRoom === 0 && payable > 0,
  };
}
