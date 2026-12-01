/**
 * Where a purchase stands with its vendor, as calculated by the API. The web app never
 * works these figures out itself: it shows what the server sent, and says so when the
 * server did not send them.
 */
export interface PurchaseSettlement {
  purchaseTotal: string; vendorAmount: string; initialPayment: string; initialDue: string; subsequentPayments: string;
  returnCredits: string; creditApplied: string; paidToDate: string; remainingDue: string; status: "PAID" | "PARTIALLY_PAID" | "UNPAID";
}
export type PaymentStatus = PurchaseSettlement["status"] | "UNKNOWN";

const AMOUNTS = ["purchaseTotal", "vendorAmount", "initialPayment", "initialDue", "subsequentPayments", "returnCredits", "creditApplied", "paidToDate", "remainingDue"] as const;
const isAmount = (v: unknown): v is string | number => (typeof v === "string" || typeof v === "number") && v !== "" && Number.isFinite(Number(v));

/**
 * The settlement exactly as sent — or null when it is missing, null or incomplete (for
 * example an API process that was not restarted after an update). Nothing is filled in:
 * an unknown amount stays unknown.
 */
export function readSettlement(raw: unknown): PurchaseSettlement | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!AMOUNTS.every((k) => isAmount(r[k]))) return null;
  if (r.status !== "PAID" && r.status !== "PARTIALLY_PAID" && r.status !== "UNPAID") return null;
  return Object.fromEntries([...AMOUNTS.map((k) => [k, String(r[k])]), ["status", r.status]]) as unknown as PurchaseSettlement;
}

/** What one row of Purchase History shows. A null cell means "not available", never zero. */
export interface PurchaseDueCells {
  /** False when the server sent no settlement: only what the purchase itself records is shown. */
  available: boolean;
  paidAtPurchase: string | null;
  paidLater: string | null;
  credits: string | null;
  remainingDue: string | null;
  status: PaymentStatus;
}

export function purchaseDueCells(purchase: { paidAmount?: unknown; settlement?: unknown }): PurchaseDueCells {
  const s = readSettlement(purchase.settlement);
  if (s) {
    return {
      available: true, paidAtPurchase: s.initialPayment, paidLater: s.subsequentPayments,
      credits: (Number(s.returnCredits) + Number(s.creditApplied)).toFixed(2), remainingDue: s.remainingDue, status: s.status,
    };
  }
  // The amount paid with the purchase is recorded on the purchase itself, so it is still a fact.
  // Later payments, credits and the remaining due are not known here and are not guessed.
  return {
    available: false, paidAtPurchase: isAmount(purchase.paidAmount) ? String(purchase.paidAmount) : null,
    paidLater: null, credits: null, remainingDue: null, status: "UNKNOWN",
  };
}

/** The most that may be entered as a payment, or null when the server gave no figure to base it on. */
export function paymentLimit(chosen: { settlement?: unknown } | undefined, vendorPayable: unknown, openPurchases: { settlement?: unknown }[] | null): number | null {
  if (chosen) {
    const s = readSettlement(chosen.settlement);
    return s ? Number(s.remainingDue) : null;
  }
  if (isAmount(vendorPayable)) return Number(vendorPayable);
  if (!openPurchases) return null;
  let total = 0;
  for (const p of openPurchases) {
    const s = readSettlement(p.settlement);
    if (!s) return null;
    total += Number(s.remainingDue);
  }
  return total;
}
