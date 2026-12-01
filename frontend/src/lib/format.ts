const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Display-only formatting. Amounts are sent to and computed by the API as decimal strings. */
export const money = (v: unknown): string =>
  num(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const taka = (v: unknown): string => `৳${money(v)}`;

export const qty = (v: unknown): string =>
  num(v).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 3 });

/**
 * The business timezone. Every date and time on screen is shown in it — whatever the
 * timezone of the computer the browser runs on — so that it agrees with the API, which
 * decides business dates in the same zone.
 */
export const BUSINESS_TIMEZONE = process.env.NEXT_PUBLIC_BUSINESS_TIMEZONE || "Asia/Dhaka";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DAY: Intl.DateTimeFormatOptions = { day: "2-digit", month: "short", year: "numeric" };
const CLOCK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

const instant = (v: unknown): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

/** An instant (timestamp) as date and time in the business timezone. */
export const dateTime = (v: unknown): string => {
  if (!v) return "";
  const d = instant(v);
  return d ? d.toLocaleString("en-GB", { ...DAY, ...CLOCK, timeZone: BUSINESS_TIMEZONE }) : String(v);
};

/** The time of day of an instant in the business timezone (HH:mm). */
export const timeOnly = (v: unknown): string => {
  const d = instant(v);
  return d ? d.toLocaleTimeString("en-GB", { ...CLOCK, timeZone: BUSINESS_TIMEZONE }) : "";
};

/**
 * A calendar date. A stored date (YYYY-MM-DD) is a day, not an instant, and is printed as
 * it is; a timestamp is converted to its calendar day in the business timezone.
 */
export const dateOnly = (v: unknown): string => {
  if (!v) return "";
  const s = String(v);
  if (DATE_ONLY.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { ...DAY, timeZone: "UTC" });
  }
  const d = instant(v);
  return d ? d.toLocaleDateString("en-GB", { ...DAY, timeZone: BUSINESS_TIMEZONE }) : s;
};

/** YYYY-MM-DD of an instant in the business timezone (default: now). */
export const businessDateOf = (v: unknown = new Date()): string => {
  const d = instant(v) ?? new Date();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
};

/** Today's date in the business timezone — the default of every date filter. */
export const today = (): string => businessDateOf();
export const monthStart = (): string => `${today().slice(0, 8)}01`;

/**
 * Exact decimal arithmetic for on-screen totals: amounts are held as integer paisa so the
 * cart never shows float artefacts. The API recalculates everything authoritatively.
 */
export const toMinor = (v: unknown): number => Math.round(num(v) * 100);
export const fromMinor = (m: number): string => (m / 100).toFixed(2);
/** n ÷ d rounded half-up on non-negative integers — the same rounding the API applies. */
const divHalfUp = (n: number, d: number): number => Math.floor((2 * n + d) / (2 * d));
/** quantity (3 dp) × unit price in paisa. */
export const lineMinor = (quantity: unknown, unitPrice: unknown): number =>
  divHalfUp(Math.round(num(quantity) * 1000) * toMinor(unitPrice), 1000);
/** VAT in paisa on a net amount, for a percentage rate with up to 4 decimals. */
export const taxMinor = (netMinor: number, ratePercent: unknown): number =>
  divHalfUp(netMinor * Math.round(num(ratePercent) * 10000), 1_000_000);

export const titleCase = (s: string): string =>
  s.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
