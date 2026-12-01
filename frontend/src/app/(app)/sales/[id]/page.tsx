"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { ProductPicker } from "@/components/pickers";
import { Receipt } from "@/components/receipt";
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, ReasonModal, Select, Spinner, Table, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, qty, titleCase } from "@/lib/format";
import type { Invoice, InvoiceItem, Organization, PaymentMethod, Product } from "@/lib/types";

interface ReplacementLine {
  productId: string; sku: string; productName: string; unitCode: string; sellingPrice: string; mrp: string;
  vatRate: string; quantity: string; stockQuantity?: string;
}

function ReturnOrExchangeModal({ invoice, open, onClose, onDone, canExchange, canAdjustDue }: {
  invoice: Invoice; open: boolean; onClose: () => void; onDone: () => void; canExchange: boolean; canAdjustDue: boolean;
}) {
  const toast = useToast();
  const methods = useFetch<PaymentMethod[]>(open ? "/payment-methods?status=ACTIVE" : null);
  const [mode, setMode] = useState<"RETURN" | "EXCHANGE">("RETURN");
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [conditions, setConditions] = useState<Record<string, "SELLABLE" | "DAMAGED">>({});
  const [replacements, setReplacements] = useState<ReplacementLine[]>([]);
  const [reason, setReason] = useState("");
  const [refundMethod, setRefundMethod] = useState("CASH");
  const [extraPaymentMethod, setExtraPaymentMethod] = useState("CASH");
  const [extraAmount, setExtraAmount] = useState("");
  const [useCredit, setUseCredit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const returnable = invoice.items.filter((i) => Number(i.quantity) > Number(i.returnedQuantity));
  // Per-unit line price (includes line discount share and tax).
  const unitValue = (i: InvoiceItem) => (Number(i.quantity) > 0 ? Number(i.lineTotal) / Number(i.quantity) : 0);
  const returnedValue = returnable.reduce((s, i) => s + Number(quantities[i.id] || 0) * unitValue(i), 0);
  const replacementValue = replacements.reduce((s, r) => {
    const qty = Number(r.quantity || 0);
    const net = qty * Number(r.sellingPrice);
    const tax = net * (Number(r.vatRate) / 100);
    return s + net + tax;
  }, 0);
  const difference = replacementValue - returnedValue;
  const outstandingDue = Number(invoice.dueOutstanding);
  // When replacement is cheaper or exactly matches, no extra tender; when more expensive and user
  // not using credit, the extra tender must cover the difference exactly.
  const needsExtra = mode === "EXCHANGE" && difference > 0 && !useCredit;
  const needsRefund = mode === "EXCHANGE" ? difference < 0 : returnedValue > outstandingDue;

  const addReplacement = (p: Product) => {
    setReplacements((prev) => {
      const existing = prev.find((r) => r.productId === p.id);
      if (existing) return prev.map((r) => r.productId === p.id ? { ...r, quantity: String(Number(r.quantity) + 1) } : r);
      return [...prev, {
        productId: p.id, sku: p.sku, productName: p.name, unitCode: p.unitCode ?? "unit",
        sellingPrice: p.sellingPrice, mrp: p.mrp, vatRate: p.vatRate ?? "0", quantity: "1", stockQuantity: p.stockQuantity,
      }];
    });
  };
  const updateReplacementQty = (productId: string, quantity: string) =>
    setReplacements((prev) => prev.map((r) => r.productId === productId ? { ...r, quantity } : r));
  const removeReplacement = (productId: string) =>
    setReplacements((prev) => prev.filter((r) => r.productId !== productId));

  const reset = () => {
    setQuantities({}); setConditions({}); setReplacements([]); setReason(""); setExtraAmount(""); setUseCredit(false); setError(null);
  };
  const close = () => { reset(); onClose(); };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const returnedItems = returnable.filter((i) => Number(quantities[i.id] || 0) > 0).map((i) => ({
        invoiceItemId: i.id, quantity: quantities[i.id], condition: conditions[i.id] ?? "SELLABLE",
      }));
      if (returnedItems.length === 0) throw new Error("Pick at least one item to return.");
      if (mode === "RETURN") {
        await api.post("/sales-returns", {
          invoiceId: invoice.id, items: returnedItems.map((it) => ({ invoiceItemId: it.invoiceItemId, quantity: it.quantity })),
          reason: reason.trim() || undefined, refundPaymentMethodCode: refundMethod,
        });
        toast("Return recorded");
      } else {
        if (replacements.length === 0) throw new Error("Pick at least one replacement product, or switch back to Return.");
        const additionalPayments = needsExtra && Number(extraAmount) > 0
          ? [{ paymentMethodCode: extraPaymentMethod, amount: extraAmount }]
          : [];
        await api.post("/sales-returns/exchange", {
          invoiceId: invoice.id, returnedItems,
          replacementItems: replacements.map((r) => ({ productId: r.productId, quantity: r.quantity })),
          additionalPayments, useEmployeeCreditForDelta: useCredit,
          refundPaymentMethodCode: difference < 0 ? refundMethod : undefined,
          reason: reason.trim() || undefined,
        });
        toast("Exchange recorded");
      }
      reset();
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = returnedValue > 0 && (mode === "RETURN" || replacementValue > 0);
  return (
    <Modal open={open} title={`${mode === "RETURN" ? "Return items" : "Exchange items"} — ${invoice.invoiceNo}`} onClose={close} size="lg" footer={
      <>
        <Button variant="secondary" onClick={close}>Cancel</Button>
        <Button loading={busy} disabled={!canSubmit} onClick={submit}>
          {mode === "RETURN" ? "Record return" : "Record exchange"}
        </Button>
      </>
    }>
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {canExchange && (
          <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-sm">
            <button type="button" className={`rounded px-3 py-1 ${mode === "RETURN" ? "bg-white font-medium shadow-sm" : "text-slate-500"}`}
              onClick={() => setMode("RETURN")}>Refund</button>
            <button type="button" className={`rounded px-3 py-1 ${mode === "EXCHANGE" ? "bg-white font-medium shadow-sm" : "text-slate-500"}`}
              onClick={() => setMode("EXCHANGE")}>Exchange</button>
          </div>
        )}
        <div>
          <p className="mb-2 text-sm font-semibold text-slate-700">Items to return</p>
          <Table<InvoiceItem>
            rows={returnable}
            rowKey={(i) => i.id}
            empty="Every item on this invoice has already been returned."
            columns={[
              { key: "productName", header: "Product", render: (i) => <span>{i.productName}<span className="block text-xs text-slate-500">{i.sku}</span></span> },
              { key: "sold", header: "Sold", align: "right", render: (i) => `${qty(i.quantity)} ${i.unitCode}` },
              { key: "returned", header: "Already returned", align: "right", render: (i) => qty(i.returnedQuantity) },
              {
                key: "qty", header: "Return quantity", align: "right",
                render: (i) => (
                  <Input aria-label={`Return quantity for ${i.productName}`} className="ml-auto w-28 py-1 text-right" type="number" min={0} step="0.001"
                    max={Number(i.quantity) - Number(i.returnedQuantity)} placeholder="0" value={quantities[i.id] ?? ""}
                    onChange={(e) => setQuantities((q) => ({ ...q, [i.id]: e.target.value }))} />
                ),
              },
              {
                key: "condition", header: "Condition",
                render: (i) => (
                  <Select aria-label={`Condition for ${i.productName}`} className="w-32 py-1"
                    value={conditions[i.id] ?? "SELLABLE"}
                    onChange={(e) => setConditions((c) => ({ ...c, [i.id]: e.target.value as "SELLABLE" | "DAMAGED" }))}>
                    <option value="SELLABLE">Sellable</option>
                    <option value="DAMAGED">Damaged</option>
                  </Select>
                ),
              },
            ]}
          />
        </div>
        {mode === "EXCHANGE" && (
          <div>
            <p className="mb-2 text-sm font-semibold text-slate-700">Replacement products</p>
            <ProductPicker onPick={addReplacement} branchId={invoice.branch.id} />
            {replacements.length > 0 && (
              <Table<ReplacementLine>
                rows={replacements}
                rowKey={(r) => r.productId}
                empty=""
                columns={[
                  { key: "productName", header: "Product", render: (r) => <span>{r.productName}<span className="block text-xs text-slate-500">{r.sku}</span></span> },
                  { key: "sellingPrice", header: "Price", align: "right", render: (r) => money(r.sellingPrice) },
                  {
                    key: "quantity", header: "Qty", align: "right",
                    render: (r) => (
                      <Input className="ml-auto w-24 py-1 text-right" type="number" min={0.001} step="0.001"
                        value={r.quantity}
                        onChange={(e) => updateReplacementQty(r.productId, e.target.value)} />
                    ),
                  },
                  {
                    key: "lineTotal", header: "Line total", align: "right",
                    render: (r) => money(Number(r.quantity) * Number(r.sellingPrice) * (1 + Number(r.vatRate) / 100)),
                  },
                  {
                    key: "actions", header: "", align: "right",
                    render: (r) => <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => removeReplacement(r.productId)}>Remove</button>,
                  },
                ]}
              />
            )}
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-3">
            {(needsRefund || mode === "RETURN") && (
              <Field label="Refund by" hint={
                mode === "EXCHANGE" && canAdjustDue
                  ? "Choose cash/bank, or reduce the employee's existing due (requires employee_due.adjust and enough current due). Salary Credit paid on the invoice is reversed to the cycle first, automatically."
                  : "The invoice's outstanding employee due is reversed first; Salary Credit used on this invoice is reversed to the cycle before any refund is paid out."
              }>
                <Select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)}>
                  {(methods.data ?? [])
                    .filter((m) => m.type !== "SALARY_CREDIT")
                    .filter((m) => m.type !== "EMPLOYEE_DUE" || (mode === "EXCHANGE" && canAdjustDue))
                    .map((m) => <option key={m.code} value={m.code}>{m.type === "EMPLOYEE_DUE" ? "Reduce employee due" : m.name}</option>)}
                </Select>
              </Field>
            )}
            {needsExtra && (
              <Field label={`Collect ${money(difference)} by`}>
                <Select value={extraPaymentMethod} onChange={(e) => setExtraPaymentMethod(e.target.value)}>
                  {(methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE" && m.type !== "SALARY_CREDIT").map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
                </Select>
                <Input className="mt-2" type="number" min={0} step="0.01" placeholder={money(difference)}
                  value={extraAmount} onChange={(e) => setExtraAmount(e.target.value)} />
              </Field>
            )}
            {mode === "EXCHANGE" && difference > 0 && (
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" checked={useCredit} onChange={(e) => setUseCredit(e.target.checked)} />
                Charge the remaining difference to employee credit
              </label>
            )}
          </div>
          <div className="rounded-md bg-slate-50 p-3 text-sm">
            <div className="flex justify-between"><span>Returned value</span><span className="font-semibold tabular-nums">{money(returnedValue)}</span></div>
            {mode === "EXCHANGE" && (
              <>
                <div className="flex justify-between"><span>Replacement value</span><span className="font-semibold tabular-nums">{money(replacementValue)}</span></div>
                <div className={`mt-1 flex justify-between border-t border-slate-200 pt-1 ${difference > 0 ? "text-amber-700" : difference < 0 ? "text-emerald-700" : ""}`}>
                  <span>Difference</span>
                  <span className="font-semibold tabular-nums">
                    {difference === 0 ? money(0) : difference > 0 ? `+${money(difference)} (customer pays)` : `−${money(Math.abs(difference))} (refund)`}
                  </span>
                </div>
              </>
            )}
            <div className="mt-1 flex justify-between text-slate-500"><span>Due still open on this invoice</span><span className="tabular-nums">{money(outstandingDue)}</span></div>
          </div>
        </div>
        <Field label="Reason"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
      </div>
    </Modal>
  );
}

function InvoiceView({ id }: { id: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: invoice, error, loading, reload } = useFetch<Invoice>(`/sales/${id}`);
  const org = useFetch<Organization>("/organization");
  const [returning, setReturning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [printing, setPrinting] = useState(false);
  if (error) return <Alert>{error}</Alert>;
  if (loading || !invoice) return <Spinner />;
  const open = invoice.status === "COMPLETED" || invoice.status === "PARTIALLY_RETURNED";
  return (
    <>
      <PageHeader
        title={`Invoice ${invoice.invoiceNo}`}
        description={`${invoice.branch.name} · ${dateTime(invoice.createdAt)} · business date ${dateOnly(invoice.businessDate)}`}
        actions={
          <>
            <Link href="/sales" className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-50">Back</Link>
            {can("sales.print") && <Button variant="secondary" onClick={() => setPrinting(true)}>Print receipt</Button>}
            {open && can("sales_returns.create") && (
              <Button variant="secondary" onClick={() => setReturning(true)}>
                {can("sales_returns.exchange") ? "Return / exchange" : "Return items"}
              </Button>
            )}
            {invoice.status === "COMPLETED" && can("sales.cancel") && <Button variant="danger" onClick={() => setCancelling(true)}>Cancel invoice</Button>}
          </>
        }
      />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <Table<InvoiceItem>
            rows={invoice.items}
            rowKey={(i) => i.id}
            columns={[
              { key: "lineNo", header: "#" },
              { key: "productName", header: "Product", render: (i) => <span>{i.productName}<span className="block text-xs text-slate-500">{i.sku}{i.lotNo ? ` · lot ${i.lotNo}` : ""}{i.lotExpiry ? ` · exp ${dateOnly(i.lotExpiry)}` : ""}</span></span> },
              { key: "quantity", header: "Qty", align: "right", render: (i) => `${qty(i.quantity)} ${i.unitCode}` },
              { key: "mrp", header: "MRP", align: "right", render: (i) => (i.mrp ? money(i.mrp) : "—") },
              { key: "unitPrice", header: "Sale price", align: "right", render: (i) => money(i.unitPrice) },
              { key: "discount", header: "Discount", align: "right", render: (i) => (Number(i.discount) ? money(i.discount) : "") },
              { key: "mrpSavings", header: "Saved", align: "right", render: (i) => (Number(i.mrpSavings) ? <span className="text-emerald-700">{money(i.mrpSavings)}</span> : "") },
              { key: "taxAmount", header: "Tax", align: "right", render: (i) => (Number(i.taxAmount) ? <span>{money(i.taxAmount)}<span className="block text-[10px] text-slate-500">{i.taxType ?? "VAT"} {Number(i.taxRate)}%</span></span> : "") },
              { key: "lineTotal", header: "Line total", align: "right", render: (i) => money(i.lineTotal) },
              { key: "returnedQuantity", header: "Returned", align: "right", render: (i) => (Number(i.returnedQuantity) ? qty(i.returnedQuantity) : "") },
            ]}
            footer={<tr><td colSpan={8} className="px-3 py-2 text-right">Invoice total</td><td className="num px-3 py-2">{money(invoice.total)}</td><td /></tr>}
          />
        </Card>
        <div className="space-y-4">
          <Card className="space-y-2 p-4 text-sm">
            <div className="flex items-center justify-between"><span className="text-slate-500">Status</span><Badge>{invoice.status}</Badge></div>
            <div className="flex justify-between"><span className="text-slate-500">Employee</span><Link className="font-medium text-brand-700 hover:underline" href={`/employees/${invoice.employee.id}`}>{invoice.employee.employeeCode} — {invoice.employee.name}</Link></div>
            <div className="flex justify-between"><span className="text-slate-500">Salesman</span><span>{invoice.salesman.name}</span></div>
            <hr className="border-slate-200" />
            <div className="flex justify-between"><span className="text-slate-500">Subtotal</span><span className="tabular-nums">{money(invoice.subtotal)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Discount</span><span className="tabular-nums">{money(invoice.discountTotal)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Tax / VAT</span><span className="tabular-nums">{money(invoice.taxTotal)}</span></div>
            <div className="flex justify-between text-base font-semibold"><span>Total</span><span className="tabular-nums">{money(invoice.total)}</span></div>
            {Number(invoice.savingsTotal) > 0 && <div className="flex justify-between text-emerald-700"><span>Saved on MRP</span><span className="tabular-nums">{money(invoice.savingsTotal)}</span></div>}
            {invoice.remarks && (
              <div className="border-t border-slate-200 pt-2">
                <p className="text-xs font-medium text-slate-500">Comments</p>
                <p className="whitespace-pre-wrap break-words">{invoice.remarks}</p>
              </div>
            )}
          </Card>
          <Card className="p-4 text-sm">
            <p className="mb-2 font-semibold">Payment breakdown</p>
            {invoice.payments.filter((p) => p.type !== "EMPLOYEE_DUE").map((p) => (
              <div key={p.id} className="flex justify-between py-0.5">
                <span>
                  {p.type === "SALARY_CREDIT" ? <span className="text-indigo-700">Salary Credit</span> : p.paymentMethodName}
                  {p.reference ? <span className="text-xs text-slate-500"> ({p.reference})</span> : null}
                </span>
                <span className="tabular-nums">{money(p.amount)}</span>
              </div>
            ))}
            {Number(invoice.paidAmount) === 0 && <p className="py-0.5 text-slate-500">No payment received</p>}
            <hr className="my-2 border-slate-200" />
            <div className="flex justify-between"><span className="text-slate-500">Paid towards invoice</span><span className="font-semibold tabular-nums">{money(invoice.paidAmount)}</span></div>
            {Number(invoice.changeAmount) > 0 && (
              <>
                <div className="flex justify-between"><span className="text-slate-500">Cash received</span><span className="tabular-nums">{money(invoice.cashReceived)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">Change returned</span><span className="tabular-nums">{money(invoice.changeAmount)}</span></div>
              </>
            )}
            <div className="flex justify-between"><span className="text-slate-500">Charged to employee due</span><span className="font-semibold tabular-nums">{money(invoice.dueAmount)}</span></div>
          </Card>
          {Number(invoice.dueAmount) > 0 && (
            <Card className="p-4 text-sm">
              <p className="mb-2 font-semibold">Due on this invoice</p>
              <div className="flex justify-between"><span className="text-slate-500">Due at checkout</span><span className="tabular-nums">{money(invoice.dueAmount)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Reversed by returns</span><span className="tabular-nums">−{money(invoice.dueReversed)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Collected since checkout</span><span className="tabular-nums">−{money(invoice.dueSettled)}</span></div>
              <div className={`mt-1 flex justify-between border-t border-slate-200 pt-1 text-base font-semibold ${Number(invoice.dueOutstanding) > 0 ? "text-amber-700" : "text-emerald-700"}`}>
                <span>Remaining due</span><span className="tabular-nums">{money(invoice.dueOutstanding)}</span>
              </div>
              {invoice.settlements.length > 0 && (
                <div className="mt-3 border-t border-dashed border-slate-200 pt-2 text-xs">
                  <p className="mb-1 font-medium text-slate-600">Collections applied to this invoice</p>
                  {invoice.settlements.map((s) => (
                    <div key={s.id} className="flex justify-between py-0.5">
                      <span>
                        {dateOnly(s.businessDate)} · {s.referenceNo ?? titleCase(s.type)}
                        <span className="text-slate-500"> — {s.type === "SALE_RETURN" ? (Number(s.amount) < 0 ? "moved to another invoice by a return" : "return credit from another invoice") : titleCase(s.type)}</span>
                      </span>
                      <span className="tabular-nums">{money(s.amount)}</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
          {invoice.returns.length > 0 && (
            <Card className="p-4 text-sm">
              <p className="mb-2 font-semibold">Returns & exchanges</p>
              {invoice.returns.map((r) => (
                <div key={r.id} className="border-b border-slate-100 py-1.5 last:border-0">
                  <div className="flex justify-between">
                    <span className="font-medium">{r.returnNo}</span>
                    <span className="tabular-nums">{money(r.total)}</span>
                  </div>
                  <p className="text-xs text-slate-500">{r.kind} · {dateOnly(r.businessDate)}{r.reason ? ` · ${r.reason}` : ""}</p>
                  <p className="text-xs text-slate-500">Due reduced {money(r.dueReversed)} · refunded (incl. any Salary Credit reversal) {money(r.refunded)}</p>
                  {r.kind === "EXCHANGE" && r.replacementInvoiceId && (
                    <p className="text-xs text-slate-500">
                      Replacement {money(r.exchangeTotal)} · difference{" "}
                      <span className={Number(r.differenceAmount) > 0 ? "text-amber-700" : Number(r.differenceAmount) < 0 ? "text-emerald-700" : ""}>
                        {Number(r.differenceAmount) > 0 ? `+${money(r.differenceAmount)}` : money(r.differenceAmount)}
                      </span>
                      {" · "}
                      <Link href={`/sales/${r.replacementInvoiceId}`} className="text-brand-700 hover:underline">View replacement</Link>
                    </p>
                  )}
                </div>
              ))}
            </Card>
          )}
          {invoice.exchangedFromReturnId && (
            <Card className="p-4 text-sm">
              <p className="mb-1 font-semibold">Replacement invoice</p>
              <p className="text-xs text-slate-500">This invoice was created as the replacement side of an exchange on another invoice.</p>
            </Card>
          )}
        </div>
      </div>

      <ReturnOrExchangeModal invoice={invoice} open={returning} onClose={() => setReturning(false)} onDone={reload}
        canExchange={can("sales_returns.exchange")} canAdjustDue={can("employee_due.adjust")} />
      <ReasonModal open={cancelling} title="Cancel invoice" label="Reason for cancellation" danger confirmLabel="Cancel invoice"
        onClose={() => setCancelling(false)}
        onConfirm={async (reason) => {
          try {
            await api.post(`/sales/${invoice.id}/cancel`, { reason });
            toast("Invoice cancelled and fully reversed");
            reload();
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
      <Modal open={printing} title="Receipt" onClose={() => setPrinting(false)} size="sm" footer={
        <><Button variant="secondary" onClick={() => setPrinting(false)}>Close</Button><Button onClick={() => window.print()}>Print</Button></>
      }>
        <Receipt invoice={invoice} org={org.data} />
      </Modal>
    </>
  );
}

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  return <Require any={["sales.view"]}><InvoiceView id={id} /></Require>;
}
