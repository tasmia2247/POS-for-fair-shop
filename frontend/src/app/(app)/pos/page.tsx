"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { BusinessDayBadge, BusinessDayNotice, useLiveReload } from "@/components/dates";
import { EmployeePicker, ProductPicker } from "@/components/pickers";
import { Receipt } from "@/components/receipt";
import { SalaryCreditStrip, useSalaryCredit } from "@/components/salary-credit";
import { Alert, Button, Card, cx, Input, Modal, Textarea, useToast } from "@/components/ui";
import { api, ApiError, errorMessage, Page, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, fromMinor, money, qty, toMinor } from "@/lib/format";
import { CartLine, cartTotals, lineAmounts, lineKey, settle } from "@/lib/invoice-math";
import type { BusinessDayStatus, Employee, Invoice, LotOption, Organization, PaymentMethod, Product, ProductLookup } from "@/lib/types";

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const taka = (minor: number) => `৳${money(fromMinor(minor))}`;
const lotLabel = (lot?: LotOption) => (lot && !lot.isDefault ? `Lot ${lot.lotNo}${lot.expiryDate ? ` · exp ${dateOnly(lot.expiryDate)}` : ""}` : "");

const SummaryRow = ({ label, value, strong, tone }: { label: React.ReactNode; value: string; strong?: boolean; tone?: "green" | "amber" | "red" }) => (
  <div className={cx("flex items-baseline justify-between gap-3", strong && "font-semibold",
    tone === "green" && "text-emerald-700", tone === "amber" && "text-amber-700", tone === "red" && "text-red-700")}>
    <span className={cx(!strong && !tone && "text-slate-600")}>{label}</span>
    <span className="tabular-nums">{value}</span>
  </div>
);

function QuantityControl({ line, onChange }: { line: CartLine; onChange: (quantity: string) => void }) {
  const step = line.product.allowDecimal ? "0.001" : "1";
  return (
    <div className="flex items-center gap-1">
      <Button size="sm" variant="secondary" aria-label={`Decrease quantity of ${line.product.name}`}
        onClick={() => onChange(String(Math.max(0, Number(line.quantity) - 1)))}>−</Button>
      <Input aria-label={`Quantity of ${line.product.name}`} className="w-20 py-1 text-center" type="number" inputMode="decimal" min={0} step={step}
        value={line.quantity} onChange={(e) => onChange(e.target.value)} onFocus={(e) => e.target.select()} />
      <Button size="sm" variant="secondary" aria-label={`Increase quantity of ${line.product.name}`}
        onClick={() => onChange(String(Number(line.quantity) + 1))}>+</Button>
    </div>
  );
}

/**
 * A USB barcode scanner behaves like a keyboard: it types the code very fast and presses
 * Enter. When no field has the focus this catches that burst anywhere on the page, so a scan
 * is never lost because the cursor was somewhere else.
 */
function useScannerWedge(onScan: (code: string) => void) {
  const handler = useRef(onScan);
  useEffect(() => {
    handler.current = onScan;
  });
  useEffect(() => {
    let buffer = "";
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const editable = !!el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable);
      if (editable || e.ctrlKey || e.altKey || e.metaKey || document.querySelector('[role="dialog"]')) {
        buffer = "";
        return;
      }
      const now = Date.now();
      if (now - last > 120) buffer = ""; // slower than a scanner — a person typing: start over
      last = now;
      if (e.key === "Enter") {
        const code = buffer;
        buffer = "";
        if (code.length >= 3) {
          e.preventDefault(); // do not let the Enter press a focused button
          handler.current(code);
        }
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** Asks which lot is being handed over when a lot-tracked product has several on the shelf. */
function LotModal({ prompt, onChoose }: { prompt: { product: Product; lots: LotOption[] } | null; onChoose: (lot: LotOption | null) => void }) {
  if (!prompt) return null;
  return (
    <Modal open title={`Select lot — ${prompt.product.name}`} onClose={() => onChoose(null)} size="md"
      footer={<Button variant="secondary" onClick={() => onChoose(null)}>Cancel</Button>}>
      <p className="mb-3 text-sm text-slate-600">This product has more than one lot in stock at this branch. Choose the lot printed on the pack. Lots are listed earliest expiry first.</p>
      <div className="space-y-2">
        {prompt.lots.map((l, i) => (
          <button key={l.lotId} type="button" autoFocus={i === 0} disabled={l.expired} onClick={() => onChoose(l)}
            className={cx("flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2 text-left text-sm",
              l.expired ? "cursor-not-allowed border-red-200 bg-red-50 text-red-800" : "border-slate-300 bg-white hover:border-brand-500 hover:bg-brand-50")}>
            <span>
              <span className="font-semibold">{l.isDefault ? "No lot recorded" : `Lot ${l.lotNo}`}</span>
              <span className="block text-xs text-slate-500">
                {l.expiryDate ? `Expires ${dateOnly(l.expiryDate)}` : "No expiry recorded"}{l.expired ? " — EXPIRED, cannot be sold" : ""}
                {l.unitCost !== undefined ? ` · cost ৳${money(l.unitCost)}` : ""}
              </span>
            </span>
            <span className="text-right">
              <span className="block font-semibold tabular-nums">{qty(l.quantity)} {prompt.product.unitCode}</span>
              <span className="block text-xs text-slate-500">৳{money(prompt.product.sellingPrice)} · MRP ৳{money(prompt.product.mrp)}</span>
            </span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

function InvoiceScreen({ branchId }: { branchId: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const scanRef = useRef<HTMLInputElement>(null);
  const employeeRef = useRef<HTMLInputElement>(null);
  const cashRef = useRef<HTMLInputElement>(null);
  const canDiscount = can("sales.discount");
  // When the user lacks sales.due, the backend refuses any invoice with a positive dueAmount.
  // Hide the Employee Due tender entirely so the cashier is never prompted to leave an unpaid remainder.
  const canSellOnDue = can("sales.due");

  // Only whether the business day is open. Cash balances and cashbook controls are not part of this screen.
  const day = useFetch<BusinessDayStatus>(`/business-day${qs({ branchId })}`);
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  const org = useFetch<Organization>("/organization");
  const quick = useFetch<Page<Product>>(`/products${qs({ branchId, status: "ACTIVE", inStock: "true", pageSize: 12 })}`);

  const [employee, setEmployee] = useState<Employee | null>(null);
  const [lines, setLines] = useState<CartLine[]>([]);
  // What the customer actually pays, per payment method. Nothing is typed for employee due:
  // it is whatever remains unpaid.
  const [received, setReceived] = useState<Record<string, string>>({});
  const [references, setReferences] = useState<Record<string, string>>({});
  const [comment, setComment] = useState("");
  const [saleKey, setSaleKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Invoice | null>(null);
  const [scan, setScan] = useState<{ tone: "green" | "red"; text: string } | null>(null);
  const [pending, setPending] = useState(0);
  const [lotPrompt, setLotPrompt] = useState<{ product: Product; lots: LotOption[]; resolve: (lot: LotOption | null) => void } | null>(null);

  /** One cart line per product and lot; adding the same one again raises its quantity by one. */
  const addLine = useCallback((product: Product, lot?: LotOption) => {
    setError(null);
    setLines((current) => {
      const key = lineKey({ product, lot });
      if (current.some((l) => lineKey(l) === key)) {
        return current.map((l) => (lineKey(l) === key ? { ...l, product, lot: lot ?? l.lot, quantity: String(Number(l.quantity) + 1) } : l));
      }
      return [...current, { product, lot, quantity: "1", discount: "" }];
    });
  }, []);

  const chooseLot = useCallback((product: Product, lots: LotOption[]) =>
    new Promise<LotOption | null>((resolve) => setLotPrompt({ product, lots, resolve })), []);

  /** Resolves one scanned or typed code and adds the product to the cart. */
  const processScan = useCallback(async (code: string, fallback?: Product) => {
    let found: ProductLookup;
    try {
      found = await api.get<ProductLookup>(`/products/lookup${qs({ code, branchId })}`);
    } catch (e) {
      // Not a code: if the cashier was typing a name, take the product highlighted in the list.
      if (e instanceof ApiError && e.code === "UNKNOWN_BARCODE" && fallback) {
        try {
          found = await api.get<ProductLookup>(`/products/lookup${qs({ code: fallback.sku, branchId })}`);
        } catch (inner) {
          setScan({ tone: "red", text: errorMessage(inner) });
          return;
        }
      } else {
        setScan({ tone: "red", text: errorMessage(e) });
        return;
      }
    }
    const { product } = found;
    const sellable = found.lots.filter((l) => !(found.blockExpired && l.expired));
    if (Number(found.stockQuantity) <= 0) {
      setScan({ tone: "red", text: `${product.name} is out of stock at this branch.` });
      return;
    }
    if (sellable.length === 0) {
      setScan({ tone: "red", text: `All remaining stock of ${product.name} is in expired lots and cannot be sold.` });
      return;
    }
    let lot: LotOption | undefined;
    if (product.trackLots) {
      if (sellable.length > 1) {
        const chosen = await chooseLot(product, found.lots);
        if (!chosen) {
          setScan({ tone: "red", text: `${product.name} was not added — no lot selected.` });
          return;
        }
        lot = chosen;
      } else {
        lot = sellable[0];
      }
    }
    addLine({ ...product, stockQuantity: found.sellableQuantity }, lot);
    const via = found.matchedBarcode?.label ? ` (${found.matchedBarcode.label})` : "";
    setScan({ tone: "green", text: `Added ${product.name}${via}${lot && !lot.isDefault ? ` · lot ${lot.lotNo}` : ""}` });
  }, [addLine, branchId, chooseLot]);

  // Scans are handled strictly one after another, so a rapid series is neither lost nor mixed up.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const enqueue = useCallback((code: string, fallback?: Product) => {
    const value = code.trim();
    if (!value) return;
    setPending((n) => n + 1);
    queue.current = queue.current
      .then(() => processScan(value, fallback))
      .catch(() => undefined)
      .finally(() => setPending((n) => n - 1));
  }, [processScan]);
  useScannerWedge(enqueue);

  const setLine = (key: string, patch: Partial<CartLine>) => setLines((c) => c.map((l) => (lineKey(l) === key ? { ...l, ...patch } : l)));
  const removeLine = (key: string) => setLines((c) => c.filter((l) => lineKey(l) !== key));

  const totals = useMemo(() => cartTotals(lines), [lines]);
  // Salary Credit summary refreshes with the employee and after every completed sale.
  const scSummary = useSalaryCredit(employee?.id);
  const scCycle = scSummary.data?.currentCycle ?? null;
  const scAvailableMinor = scCycle && scSummary.data?.salaryCreditEnabled ? toMinor(scCycle.available) : 0;
  const scEligible = !!scSummary.data?.salaryCreditEnabled && !!scCycle && scAvailableMinor > 0;

  // Order: cash first, then non-cash tenders. Employee Due is hidden when the user lacks sales.due.
  // Salary Credit is hidden when the employee is ineligible or has 0 available this cycle.
  const tenderMethods = (methods.data ?? [])
    .filter((m) => m.type !== "EMPLOYEE_DUE")
    .filter((m) => m.type !== "SALARY_CREDIT" || scEligible)
    .sort((a, b) => Number(b.type === "CASH") - Number(a.type === "CASH"));
  const creditEnabled = canSellOnDue && (methods.data ?? []).some((m) => m.type === "EMPLOYEE_DUE");
  const s = settle(totals.payable, tenderMethods.map((m) => ({ type: m.type, amount: Math.max(0, toMinor(received[m.code])) })));

  const available = toMinor(employee?.availableCredit);
  const overCredit = !!employee && s.due > available;
  const creditShortfall = s.due - available;
  const scMethod = tenderMethods.find((m) => m.type === "SALARY_CREDIT");
  const scTenderedMinor = scMethod ? Math.max(0, toMinor(received[scMethod.code])) : 0;
  const scOverLimit = scMethod ? scTenderedMinor > scAvailableMinor : false;
  /** Stock a line can draw on: its lot when one is selected, otherwise the product's sellable stock. */
  const lineStock = (l: CartLine) => (l.lot ? Number(l.lot.quantity) : l.product.stockQuantity === undefined ? Infinity : Number(l.product.stockQuantity));
  const stockProblems = lines.filter((l) => Number(l.quantity) > lineStock(l));
  const badQuantity = lines.some((l) => !(Number(l.quantity) > 0));
  const dayOpen = !!day.data?.open;
  // The business date changes at midnight even while this screen is left open.
  useLiveReload(day.reload);

  const blocker =
    !dayOpen ? (day.data?.state === "CLOSED" ? "Today's business day has been closed." : day.data ? "The previous business day must be closed first." : "Checking the business day…")
    : lines.length === 0 ? "Add at least one product."
    : badQuantity ? "Every quantity must be greater than zero."
    : stockProblems.length > 0 ? "Reduce the quantities marked as not in stock."
    : totals.payable <= 0 ? "The payable amount must be greater than zero."
    : !employee ? "Select the employee (customer)."
    : scOverLimit ? `Salary Credit tendered exceeds the available ${taka(scAvailableMinor)} for this cycle.`
    : s.nonCashExcess > 0 ? `Bank/card payments exceed the payable amount by ${taka(s.nonCashExcess)}. Only cash can be over-paid.`
    : s.cashNotNeeded ? "The invoice is already covered by the other payments — remove the cash amount."
    : s.due > 0 && !canSellOnDue ? "You cannot leave an unpaid remainder — collect the full payable amount."
    : s.due > 0 && !creditEnabled ? "Credit sales are not enabled — the invoice must be paid in full."
    : overCredit ? `The unpaid ${taka(s.due)} exceeds the available credit. Collect at least ${taka(creditShortfall)} more.`
    : null;

  const setAmount = (code: string, value: string) => setReceived((p) => ({ ...p, [code]: value }));
  /** Fills a method with exactly what is still unpaid after the other methods (capped by SC available). */
  const payRest = (code: string) => {
    const others = tenderMethods.filter((m) => m.code !== code).reduce((sum, m) => sum + Math.max(0, toMinor(received[m.code])), 0);
    let rest = Math.max(0, totals.payable - others);
    const target = tenderMethods.find((m) => m.code === code);
    if (target?.type === "SALARY_CREDIT") rest = Math.min(rest, scAvailableMinor);
    setAmount(code, rest ? fromMinor(rest) : "");
  };

  const reset = () => {
    setLines([]);
    setEmployee(null);
    setReceived({});
    setReferences({});
    setComment("");
    setError(null);
    setScan(null);
    setSaleKey(newKey());
    quick.reload();
    scanRef.current?.focus();
  };

  /** Re-reads price, stock and lots of everything in the cart after the server reported stale data. */
  const refreshCart = async () => {
    const fresh = await Promise.all(lines.map((l) =>
      api.get<ProductLookup>(`/products/lookup${qs({ code: l.product.sku, branchId })}`).catch(() => null)));
    setLines((c) => c.map((l, i) => {
      const f = fresh[i];
      if (!f) return l;
      return { ...l, product: { ...f.product, stockQuantity: f.sellableQuantity }, lot: l.lot ? f.lots.find((x) => x.lotId === l.lot!.lotId) ?? { ...l.lot, quantity: "0" } : undefined };
    }));
  };

  const complete = async () => {
    if (blocker || busy || !employee) return;
    setBusy(true);
    setError(null);
    try {
      const invoice = await api.post<Invoice>("/sales", {
        branchId,
        employeeId: employee.id,
        items: lines.map((l) => ({
          productId: l.product.id, quantity: l.quantity, unitPrice: l.product.sellingPrice,
          ...(l.lot ? { lotId: l.lot.lotId } : {}),
          ...(lineAmounts(l).discount > 0 ? { discount: fromMinor(lineAmounts(l).discount) } : {}),
        })),
        // Only what was actually received is sent. The server works out the payable amount,
        // the change and the unpaid balance, and checks that balance against the credit limit.
        payments: tenderMethods.filter((m) => toMinor(received[m.code]) > 0).map((m) => ({
          paymentMethodCode: m.code, amount: fromMinor(toMinor(received[m.code])),
          ...(m.type !== "CASH" && references[m.code]?.trim() ? { reference: references[m.code].trim() } : {}),
        })),
        expectedTotal: fromMinor(totals.payable),
        ...(comment.trim() ? { remarks: comment.trim() } : {}),
        // The same key is re-sent if the request is retried, so an invoice is never recorded twice.
        idempotencyKey: saleKey,
      });
      setReceipt(invoice);
      day.reload(); // the first invoice of a date opens that day
      scSummary.reload(); // Salary Credit used/available moved after this sale
      toast(`Invoice ${invoice.invoiceNo} completed`);
    } catch (e) {
      setError(errorMessage(e));
      // Refresh whatever the server said was stale so the cashier sees current values.
      const stale = ["INSUFFICIENT_STOCK", "PRICE_CHANGED", "TOTAL_CHANGED", "LOT_SELECTION_REQUIRED", "LOT_EXPIRED", "LOT_SPLIT_REQUIRED", "PRODUCT_INACTIVE"];
      if (e instanceof ApiError && stale.includes(e.code)) await refreshCart();
      if (e instanceof ApiError && e.code === "CREDIT_LIMIT_EXCEEDED") {
        api.get<Employee>(`/employees/${employee.id}`).then(setEmployee).catch(() => undefined);
      }
      if (e instanceof ApiError && (e.code === "SALARY_CREDIT_EXHAUSTED" || e.code === "SALARY_CREDIT_NOT_AVAILABLE")) {
        scSummary.reload();
      }
    } finally {
      setBusy(false);
    }
  };

  // Keyboard shortcuts for a mouse-free checkout.
  const completeRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    completeRef.current = complete;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F2") { e.preventDefault(); scanRef.current?.focus(); }
      if (e.key === "F4") { e.preventDefault(); employeeRef.current?.focus(); }
      if (e.key === "F8") { e.preventDefault(); cashRef.current?.focus(); }
      if (e.key === "F9") { e.preventDefault(); void completeRef.current(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const lineNote = (l: CartLine) => {
    const stock = lineStock(l);
    const short = Number(l.quantity) > stock;
    const parts = [l.product.sku, lotLabel(l.lot), Number.isFinite(stock) ? `stock ${qty(stock)} ${l.product.unitCode ?? ""}` : ""].filter(Boolean);
    return { short, text: `${parts.join(" · ")}${short ? " — not enough stock" : ""}` };
  };
  const discountInput = (l: CartLine) => (
    <Input aria-label={`Discount on ${l.product.name}`} className="w-24 py-1 text-right" type="number" inputMode="decimal" min={0} step="0.01" placeholder="0.00"
      value={l.discount} onChange={(e) => setLine(lineKey(l), { discount: e.target.value })} />
  );
  const removeButton = (l: CartLine) => (
    <button type="button" aria-label={`Remove ${l.product.name}`} className="rounded px-2 py-1 text-slate-400 hover:bg-red-50 hover:text-red-700" onClick={() => removeLine(lineKey(l))}>✕</button>
  );
  const priceCell = (l: CartLine) => (
    <>
      <span className="font-medium tabular-nums">{money(l.product.sellingPrice)}</span>
      {Number(l.product.mrp) > Number(l.product.sellingPrice) && <span className="block text-xs tabular-nums text-slate-400 line-through">MRP {money(l.product.mrp)}</span>}
    </>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <h1 className="mr-2 text-xl font-semibold">New Invoice</h1>
        {day.data && <BusinessDayBadge status={day.data} />}
        <span className="ml-auto hidden text-xs text-slate-500 lg:inline">Scan anywhere · F2 product · F4 employee · F8 cash · F9 complete</span>
      </div>

      {day.data && <BusinessDayNotice status={day.data} canManage={can("day_close.close")} what="invoices" />}

      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-5">
        {/* ================= LEFT: products and cart ================= */}
        <Card className="lg:col-span-3">
          <div className="border-b border-slate-200 p-3">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Products</p>
            <ProductPicker branchId={branchId} onPick={(p) => enqueue(p.sku)} onEnter={enqueue} inputRef={scanRef} autoFocus placeholder="Scan a barcode, or type a SKU / product name and press Enter…" />
            <p className={cx("mt-2 min-h-5 text-sm", scan?.tone === "red" ? "font-medium text-red-700" : "text-emerald-700")} role="status" aria-live="polite">
              {pending > 0 ? <span className="text-slate-500">Looking up {pending} scan{pending === 1 ? "" : "s"}…</span> : scan ? `${scan.tone === "green" ? "✓" : "✕"} ${scan.text}` : ""}
            </p>
          </div>

          {lines.length === 0 && (
            <p className="px-3 py-10 text-center text-sm text-slate-500">Scan a barcode, type a SKU, or pick a product to start the invoice.</p>
          )}

          {/* Cart as a table on tablets and up. */}
          {lines.length > 0 && (
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
                    <th className="px-3 py-2">Product</th>
                    <th className="px-2 py-2 text-center">Quantity</th>
                    <th className="px-2 py-2 text-right">Sale price</th>
                    {canDiscount && <th className="px-2 py-2 text-right">Discount</th>}
                    <th className="px-2 py-2 text-right">You save</th>
                    <th className="px-3 py-2 text-right">Line total</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const note = lineNote(l);
                    const a = lineAmounts(l);
                    return (
                      <tr key={lineKey(l)} className={cx("border-b border-slate-100", note.short && "bg-red-50")}>
                        <td className="px-3 py-2">
                          <p className="font-medium">{l.product.name}</p>
                          <p className={cx("text-xs", note.short ? "font-semibold text-red-700" : "text-slate-500")}>{note.text}</p>
                        </td>
                        <td className="px-2 py-2"><div className="flex justify-center"><QuantityControl line={l} onChange={(quantity) => setLine(lineKey(l), { quantity })} /></div></td>
                        <td className="px-2 py-2 text-right">{priceCell(l)}</td>
                        {canDiscount && <td className="px-2 py-2"><div className="flex justify-end">{discountInput(l)}</div></td>}
                        <td className="num px-2 py-2 text-emerald-700">{a.savings > 0 ? money(fromMinor(a.savings)) : ""}</td>
                        <td className="num px-3 py-2 font-semibold">{money(fromMinor(a.net))}</td>
                        <td className="px-1 py-2 text-right">{removeButton(l)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Cart as stacked cards on phones. */}
          {lines.length > 0 && (
            <ul className="divide-y divide-slate-100 sm:hidden">
              {lines.map((l) => {
                const note = lineNote(l);
                const a = lineAmounts(l);
                return (
                  <li key={lineKey(l)} className={cx("p-3", note.short && "bg-red-50")}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium">{l.product.name}</p>
                        <p className={cx("text-xs", note.short ? "font-semibold text-red-700" : "text-slate-500")}>{note.text}</p>
                      </div>
                      {removeButton(l)}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <QuantityControl line={l} onChange={(quantity) => setLine(lineKey(l), { quantity })} />
                      <span className="text-right text-xs">{priceCell(l)}</span>
                      <span className="text-base font-semibold tabular-nums">৳{money(fromMinor(a.net))}</span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 text-xs text-slate-600">
                      <span className="text-emerald-700">{a.savings > 0 ? `You save ৳${money(fromMinor(a.savings))}` : ""}</span>
                      {canDiscount && <span className="flex items-center gap-2"><span>Discount</span>{discountInput(l)}</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {lines.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-slate-200 bg-slate-50 px-3 py-2 text-sm">
              <span className="text-slate-600">{lines.length} item{lines.length === 1 ? "" : "s"}</span>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
                {totals.savings > 0 && <span className="text-emerald-700">Total saving on MRP <span className="font-semibold tabular-nums">৳{money(fromMinor(totals.savings))}</span></span>}
                {totals.discount > 0 && <span className="text-slate-600">Discounts <span className="font-semibold tabular-nums text-slate-900">−{money(fromMinor(totals.discount))}</span></span>}
                <span className="text-slate-600">Subtotal <span className="text-base font-semibold tabular-nums text-slate-900">৳{money(fromMinor(totals.subtotal))}</span></span>
              </div>
            </div>
          )}

          {quick.data && quick.data.data.length > 0 && (
            <div className="border-t border-slate-200 p-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">In stock at this branch</p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                {quick.data.data.map((p) => (
                  <button key={p.id} type="button" onClick={() => enqueue(p.sku)}
                    className="rounded-md border border-slate-200 bg-white p-2 text-left text-xs hover:border-brand-500 hover:bg-brand-50">
                    <span className="line-clamp-2 font-medium text-slate-900">{p.name}</span>
                    <span className="mt-1 flex justify-between text-slate-500">
                      <span>৳{money(p.sellingPrice)}{Number(p.mrp) > Number(p.sellingPrice) && <span className="ml-1 text-slate-400 line-through">{money(p.mrp)}</span>}</span>
                      <span>{qty(p.stockQuantity)} {p.unitCode}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </Card>

        {/* ================= RIGHT: customer and billing ================= */}
        <div className="flex flex-col gap-3 lg:sticky lg:top-16 lg:col-span-2 lg:max-h-[calc(100vh-5rem)] lg:overflow-y-auto">
          <Card className="p-3">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Customer (employee)</p>
            {employee ? (
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-semibold">{employee.employeeCode} — {employee.name}</p>
                    <p className="text-xs text-slate-500">{[employee.department, employee.designation, employee.branchName].filter(Boolean).join(" · ")}</p>
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => setEmployee(null)}>Change</Button>
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
                  <div className="rounded bg-slate-50 p-2"><p className="text-slate-500">Credit limit</p><p className="text-sm font-semibold tabular-nums">{money(employee.creditLimit)}</p></div>
                  <div className="rounded bg-slate-50 p-2"><p className="text-slate-500">Outstanding due</p><p className="text-sm font-semibold tabular-nums">{money(employee.currentDue)}</p></div>
                  <div className={cx("rounded p-2", overCredit ? "bg-red-100" : "bg-emerald-50")}>
                    <p className="text-slate-600">Available credit</p>
                    <p className={cx("text-sm font-bold tabular-nums", overCredit ? "text-red-700" : "text-emerald-700")}>{money(employee.availableCredit)}</p>
                  </div>
                </div>
                <div className="mt-2">
                  <SalaryCreditStrip summary={scSummary.data} />
                </div>
              </div>
            ) : (
              <EmployeePicker onPick={setEmployee} inputRef={employeeRef} />
            )}
          </Card>

          <Card className="p-3">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Billing</p>
            <div className="space-y-1 text-sm">
              {totals.savings > 0 && <SummaryRow label="Value at MRP" value={money(fromMinor(totals.atMrp))} />}
              <SummaryRow label="Subtotal (sale price)" value={money(fromMinor(totals.subtotal))} />
              <SummaryRow label="Discount" value={totals.discount > 0 ? `−${money(fromMinor(totals.discount))}` : "0.00"} />
              {totals.tax > 0 && <SummaryRow label="Tax / VAT (added)" value={money(fromMinor(totals.tax))} />}
              <div className="flex items-baseline justify-between border-t border-slate-200 pt-2">
                <span className="text-base font-semibold">Payable amount</span>
                <span className="text-3xl font-bold tabular-nums text-brand-800" aria-label="Payable amount">৳{money(fromMinor(totals.payable))}</span>
              </div>
              {totals.savings > 0 && <SummaryRow tone="green" strong label="Customer saves on MRP" value={money(fromMinor(totals.savings))} />}
            </div>

            <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">Payment received</p>
            <div className="space-y-2">
              {tenderMethods.map((m) => {
                const isCash = m.type === "CASH";
                const isSc = m.type === "SALARY_CREDIT";
                const amount = toMinor(received[m.code]);
                const scBad = isSc && amount > scAvailableMinor;
                return (
                  <div key={m.code}>
                    <div className="flex items-center gap-2">
                      <label htmlFor={`pay-${m.code}`} className="w-24 shrink-0 text-sm font-medium sm:w-32">
                        {isCash ? `${m.name} received` : m.name}
                        {isSc && <span className="block text-[10px] font-normal text-indigo-700">Max ৳{money(fromMinor(scAvailableMinor))}</span>}
                      </label>
                      <Input id={`pay-${m.code}`} ref={isCash ? cashRef : undefined}
                        className={cx("min-w-0 flex-1 py-1.5 text-right",
                          !isCash && !isSc && s.nonCashExcess > 0 && amount > 0 && "border-red-500 bg-red-50",
                          scBad && "border-red-500 bg-red-50")}
                        type="number" inputMode="decimal" min={0} step="0.01" placeholder="0.00"
                        value={received[m.code] ?? ""} onChange={(e) => setAmount(m.code, e.target.value)} onFocus={(e) => e.target.select()} />
                      <Button size="sm" variant="secondary" disabled={totals.payable === 0} onClick={() => payRest(m.code)} title="Fill the amount still unpaid">Exact</Button>
                    </div>
                    {!isCash && !isSc && amount > 0 && (
                      <Input aria-label={`${m.name} reference`} className="ml-auto mt-1 w-full py-1 text-xs sm:w-[calc(100%-8.5rem)]" maxLength={100}
                        placeholder="Reference / transaction no (optional)" value={references[m.code] ?? ""}
                        onChange={(e) => setReferences((r) => ({ ...r, [m.code]: e.target.value }))} />
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-3 space-y-1 rounded-md bg-slate-50 p-3 text-sm" aria-live="polite">
              <SummaryRow label="Paid towards invoice" value={money(fromMinor(s.paid))} />
              {s.cashReceived > 0 && <SummaryRow label="Cash received" value={money(fromMinor(s.cashReceived))} />}
              <SummaryRow label="Change to return" value={money(fromMinor(s.change))} strong={s.change > 0} tone={s.change > 0 ? "green" : undefined} />
              <div className="border-t border-slate-200 pt-1">
                <SummaryRow strong tone={overCredit || (s.due > 0 && !canSellOnDue) ? "red" : s.due > 0 ? "amber" : "green"}
                  label={s.due > 0 ? (canSellOnDue ? "Outstanding due → employee due" : "Unpaid remainder (not allowed)") : "Outstanding due"} value={money(fromMinor(s.due))} />
              </div>
              {employee && s.due > 0 && !overCredit && (
                <p className="text-xs text-slate-500">
                  {employee.employeeCode}&apos;s due will become ৳{money(fromMinor(toMinor(employee.currentDue) + s.due))} (limit ৳{money(employee.creditLimit)}).
                </p>
              )}
            </div>

            <label className="mt-3 block">
              <span className="mb-1 flex justify-between text-xs font-medium text-slate-600"><span>Comments (optional)</span><span className="text-slate-400">{comment.length}/500</span></span>
              <Textarea rows={2} maxLength={500} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Printed on the receipt and kept with the invoice" aria-label="Invoice comments" />
            </label>

            {lines.length > 0 && blocker && <div className="mt-2"><Alert tone={overCredit || s.nonCashExcess > 0 || s.cashNotNeeded || stockProblems.length > 0 ? "red" : "amber"}>{blocker}</Alert></div>}
            {error && <div className="mt-2"><Alert>{error}</Alert></div>}
            <div className="mt-3 flex gap-2">
              <Button variant="secondary" onClick={reset} disabled={busy}>Clear</Button>
              <Button size="lg" className="flex-1" loading={busy} disabled={!!blocker} onClick={complete}>Complete invoice (F9)</Button>
            </div>
          </Card>
        </div>
      </div>

      <LotModal prompt={lotPrompt} onChoose={(lot) => { lotPrompt?.resolve(lot); setLotPrompt(null); scanRef.current?.focus(); }} />

      <Modal open={!!receipt} title="Invoice completed" onClose={() => { setReceipt(null); reset(); }} size="sm" footer={
        <>
          <Button variant="secondary" onClick={() => window.print()}>Print receipt</Button>
          <Button autoFocus onClick={() => { setReceipt(null); reset(); }}>New invoice</Button>
        </>
      }>
        {receipt && (
          <>
            <div className="no-print mb-3 grid grid-cols-3 gap-2 text-center text-xs">
              <div className="rounded bg-slate-50 p-2"><p className="text-slate-500">Paid</p><p className="text-sm font-semibold tabular-nums">{money(receipt.paidAmount)}</p></div>
              <div className={cx("rounded p-2", Number(receipt.changeAmount) > 0 ? "bg-emerald-100" : "bg-slate-50")}>
                <p className="text-slate-600">Change to return</p><p className="text-lg font-bold tabular-nums text-emerald-800">{money(receipt.changeAmount)}</p>
              </div>
              <div className={cx("rounded p-2", Number(receipt.dueAmount) > 0 ? "bg-amber-100" : "bg-slate-50")}>
                <p className="text-slate-600">Added to due</p><p className="text-sm font-semibold tabular-nums">{money(receipt.dueAmount)}</p>
              </div>
            </div>
            <Receipt invoice={receipt} org={org.data} />
          </>
        )}
      </Modal>
    </div>
  );
}

export default function InvoicePage() {
  return (
    <Require any={["sales.create"]}>
      {/* Keyed by branch: switching branch starts a fresh invoice, since stock and day status are per branch. */}
      <NeedBranch>{(branchId) => <InvoiceScreen key={branchId} branchId={branchId} />}</NeedBranch>
    </Require>
  );
}
