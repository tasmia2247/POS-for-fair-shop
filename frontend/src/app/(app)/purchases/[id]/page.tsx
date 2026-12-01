"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, ReasonModal, Select, Spinner, Table, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, qty } from "@/lib/format";
import { PaymentStatusBadge, SettlementUnavailable, VendorPaymentModal } from "@/components/vendor-pay";
import { readSettlement } from "@/lib/purchase-settlement";
import type { PaymentMethod } from "@/lib/types";

interface Item {
  id: string; lineNo: number; quantity: string; unitCost: string; lineTotal: string; allocatedLandedCost: string; totalCost: string;
  unitLandedCost: string; returnedQuantity: string; lotNo?: string | null; expiryDate?: string | null; product: { sku: string; name: string; unit?: { shortCode: string } };
}
interface Purchase {
  id: string; purchaseNo: string; vendorInvoiceNo: string | null; status: string; purchaseType: string; businessDate: string; subtotal: string;
  additionalCost: string; total: string; vendorAmount: string; paidAmount: string; returnedTotal: string; remarks: string | null;
  vendor: { id: string; name: string; vendorCode: string }; branch: { id: string; name: string }; items: Item[];
  /** Calculated by the API; absent only if the server did not send them. */
  settlement?: unknown;
  paymentHistory?: {
    kind: "INITIAL_PAYMENT" | "LATER_PAYMENT" | "RETURN_CREDIT" | "CREDIT_APPLIED"; amount: string; businessDate: string; createdAt: string; paymentNo: string | null;
    referenceNo: string | null; reference: string | null; paymentMethod: string | null; userName: string | null; paymentAmount?: string | null;
  }[];
  payments: { id: string; paymentNo: string; amount: string; paymentMethod: { name: string } }[];
  returns: { id: string; returnNo: string; kind: string; total: string; businessDate: string; reason: string | null }[];
}

function ReturnModal({ purchase, open, onClose, onDone }: { purchase: Purchase; open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const methods = useFetch<PaymentMethod[]>(open ? "/payment-methods?status=ACTIVE" : null);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [refund, setRefund] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returnable = purchase.items.filter((i) => Number(i.quantity) > Number(i.returnedQuantity));
  const value = returnable.reduce((s, i) => s + Number(quantities[i.id] || 0) * Number(i.unitCost), 0);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/purchase-returns", {
        purchaseInvoiceId: purchase.id, reason: reason || undefined, refundPaymentMethodCode: refund || undefined,
        items: returnable.filter((i) => Number(quantities[i.id] || 0) > 0).map((i) => ({ purchaseItemId: i.id, quantity: quantities[i.id] })),
      });
      toast("Purchase return recorded");
      setQuantities({});
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title={`Return to vendor — ${purchase.purchaseNo}`} onClose={onClose} size="lg" footer={
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={value <= 0} onClick={submit}>Record return</Button></>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <Table<Item>
          rows={returnable}
          rowKey={(i) => i.id}
          empty="Everything on this purchase has been returned."
          columns={[
            { key: "product", header: "Product", render: (i) => <span>{i.product.name}<span className="block text-xs text-slate-500">{i.product.sku}</span></span> },
            { key: "quantity", header: "Purchased", align: "right", render: (i) => qty(i.quantity) },
            { key: "returnedQuantity", header: "Returned", align: "right", render: (i) => qty(i.returnedQuantity) },
            { key: "unitCost", header: "Vendor price", align: "right", render: (i) => money(i.unitCost) },
            {
              key: "qty", header: "Return quantity", align: "right",
              render: (i) => (
                <Input aria-label={`Return quantity for ${i.product.name}`} className="ml-auto w-28 py-1 text-right" type="number" min={0} step="0.001"
                  max={Number(i.quantity) - Number(i.returnedQuantity)} placeholder="0" value={quantities[i.id] ?? ""}
                  onChange={(e) => setQuantities((q) => ({ ...q, [i.id]: e.target.value }))} />
              ),
            },
          ]}
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Settlement" hint="Stock leaves at the branch average cost; any difference to the vendor price is posted as a price variance.">
            <Select value={refund} onChange={(e) => setRefund(e.target.value)}>
              <option value="">Reduce vendor payable</option>
              {(methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE").map((m) => <option key={m.code} value={m.code}>Vendor refunds — {m.name}</option>)}
            </Select>
          </Field>
          <div className="flex items-center justify-between rounded-md bg-slate-50 p-3 text-sm"><span>Vendor credit</span><span className="text-lg font-semibold tabular-nums">{money(value)}</span></div>
        </div>
        <Field label="Reason"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
      </div>
    </Modal>
  );
}

function PurchaseView({ id }: { id: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: p, error, loading, reload } = useFetch<Purchase>(`/purchases/${id}`);
  const [returning, setReturning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [paying, setPaying] = useState(false);
  if (error) return <Alert>{error}</Alert>;
  if (loading || !p) return <Spinner />;
  const open = p.status === "RECEIVED" || p.status === "PARTIALLY_RETURNED";
  const s = readSettlement(p.settlement);
  const history = Array.isArray(p.paymentHistory) ? p.paymentHistory : [];
  return (
    <>
      <PageHeader title={`Purchase ${p.purchaseNo}`} description={`${p.branch.name} · ${dateOnly(p.businessDate)} · ${p.vendor.vendorCode} — ${p.vendor.name}`}
        actions={
          <>
            <Link href="/purchases" className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-50">Back</Link>
            {s && Number(s.remainingDue) > 0 && can("vendor_payments.create") && <Button onClick={() => setPaying(true)}>Pay vendor due</Button>}
            {open && can("purchase_returns.create") && <Button variant="secondary" onClick={() => setReturning(true)}>Return to vendor</Button>}
            {p.status === "RECEIVED" && can("purchases.cancel") && <Button variant="danger" onClick={() => setCancelling(true)}>Cancel purchase</Button>}
          </>
        } />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <Table<Item>
            rows={p.items}
            rowKey={(i) => i.id}
            columns={[
              { key: "lineNo", header: "#" },
              { key: "product", header: "Product", render: (i) => <span>{i.product.name}<span className="block text-xs text-slate-500">{i.product.sku}{i.lotNo ? ` · lot ${i.lotNo}` : ""}{i.expiryDate ? ` · exp ${dateOnly(i.expiryDate)}` : ""}</span></span> },
              { key: "quantity", header: "Qty", align: "right", render: (i) => `${qty(i.quantity)} ${i.product.unit?.shortCode ?? ""}` },
              { key: "unitCost", header: "Unit cost", align: "right", render: (i) => money(i.unitCost) },
              { key: "lineTotal", header: "Goods value", align: "right", render: (i) => money(i.lineTotal) },
              { key: "allocatedLandedCost", header: "Landed cost", align: "right", render: (i) => (Number(i.allocatedLandedCost) ? money(i.allocatedLandedCost) : "") },
              { key: "unitLandedCost", header: "Landed unit cost", align: "right", render: (i) => money(i.unitLandedCost) },
              { key: "returnedQuantity", header: "Returned", align: "right", render: (i) => (Number(i.returnedQuantity) ? qty(i.returnedQuantity) : "") },
            ]}
            footer={<tr><td colSpan={4} className="px-3 py-2 text-right">Total</td><td className="num px-3 py-2">{money(p.subtotal)}</td><td className="num px-3 py-2">{money(p.additionalCost)}</td><td colSpan={2} /></tr>}
          />
        </Card>
        <div className="space-y-4">
          <Card className="space-y-2 p-4 text-sm">
            <div className="flex items-center justify-between"><span className="text-slate-500">Status</span><Badge>{p.status}</Badge></div>
            <div className="flex justify-between"><span className="text-slate-500">Type</span><span>{p.purchaseType}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Vendor invoice</span><span>{p.vendorInvoiceNo ?? "—"}</span></div>
            <hr className="border-slate-200" />
            <div className="flex justify-between"><span className="text-slate-500">Inventory value received</span><span className="font-semibold tabular-nums">{money(p.total)}</span></div>
            {Number(p.returnedTotal) > 0 && <div className="flex justify-between"><span className="text-slate-500">Returned to vendor</span><span className="tabular-nums">{money(p.returnedTotal)}</span></div>}
            {p.remarks && <p className="pt-1 text-slate-600">{p.remarks}</p>}
          </Card>
          {s ? (
            <Card className="space-y-2 p-4 text-sm">
              <div className="flex items-center justify-between"><span className="font-semibold">Vendor payment</span><PaymentStatusBadge status={s.status} /></div>
              <div className="flex justify-between"><span className="text-slate-500">Owed to vendor for this purchase</span><span className="tabular-nums">{money(s.vendorAmount)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Paid at purchase</span><span className="tabular-nums">−{money(s.initialPayment)}</span></div>
              <div className="flex justify-between border-t border-slate-200 pt-1"><span className="text-slate-500">Initial due</span><span className="tabular-nums">{money(s.initialDue)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Paid later</span><span className="tabular-nums">−{money(s.subsequentPayments)}</span></div>
              {Number(s.returnCredits) > 0 && <div className="flex justify-between"><span className="text-slate-500">Return credits</span><span className="tabular-nums">−{money(s.returnCredits)}</span></div>}
              {Number(s.creditApplied) > 0 && <div className="flex justify-between"><span className="text-slate-500">Vendor credit used</span><span className="tabular-nums">−{money(s.creditApplied)}</span></div>}
              <div className="flex justify-between border-t border-slate-200 pt-1 text-base"><span className="font-semibold">Remaining due</span>
                <span className={`font-semibold tabular-nums ${Number(s.remainingDue) > 0 ? "text-amber-700" : "text-emerald-700"}`}>{money(s.remainingDue)}</span></div>
              <div className="flex justify-between text-xs text-slate-500"><span>Total paid to date</span><span className="tabular-nums">{money(s.paidToDate)}</span></div>
            </Card>
          ) : (
            <Card className="space-y-2 p-4 text-sm">
              <div className="flex items-center justify-between"><span className="font-semibold">Vendor payment</span><PaymentStatusBadge status="UNKNOWN" /></div>
              <div className="flex justify-between"><span className="text-slate-500">Owed to vendor for this purchase</span><span className="tabular-nums">{money(p.vendorAmount)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Paid at purchase</span><span className="tabular-nums">−{money(p.paidAmount)}</span></div>
              <SettlementUnavailable />
            </Card>
          )}
          {history.length > 0 && (
            <Card className="p-4 text-sm">
              <p className="mb-2 font-semibold">Payment history</p>
              {history.map((x, i) => (
                <div key={i} className="border-b border-slate-100 py-1.5 last:border-0">
                  <div className="flex justify-between">
                    <span className="font-medium">{x.kind === "INITIAL_PAYMENT" ? "Paid at purchase" : x.kind === "LATER_PAYMENT" ? "Paid later" : x.kind === "RETURN_CREDIT" ? "Return credit" : "Vendor credit used"}</span>
                    <span className="tabular-nums">{money(x.amount)}</span>
                  </div>
                  <p className="text-xs text-slate-500">
                    {[x.referenceNo, x.paymentMethod, x.reference, dateTime(x.createdAt), x.userName].filter(Boolean).join(" · ")}
                    {x.paymentAmount && Number(x.paymentAmount) !== Number(x.amount) ? ` · part of a payment of ${money(x.paymentAmount)}` : ""}
                  </p>
                </div>
              ))}
            </Card>
          )}
          {p.returns.length > 0 && (
            <Card className="p-4 text-sm">
              <p className="mb-2 font-semibold">Returns</p>
              {p.returns.map((r) => (
                <div key={r.id} className="border-b border-slate-100 py-1.5 last:border-0">
                  <div className="flex justify-between"><span className="font-medium">{r.returnNo}</span><span className="tabular-nums">{money(r.total)}</span></div>
                  <p className="text-xs text-slate-500">{r.kind} · {dateOnly(r.businessDate)}{r.reason ? ` · ${r.reason}` : ""}</p>
                </div>
              ))}
            </Card>
          )}
        </div>
      </div>
      <ReturnModal purchase={p} open={returning} onClose={() => setReturning(false)} onDone={reload} />
      {paying && <VendorPaymentModal vendor={p.vendor} branch={p.branch} purchaseId={p.id} onClose={() => setPaying(false)} onDone={reload} />}
      <ReasonModal open={cancelling} title="Cancel purchase" label="Reason for cancellation" danger confirmLabel="Cancel purchase" onClose={() => setCancelling(false)}
        onConfirm={async (reason) => {
          try {
            await api.post(`/purchases/${p.id}/cancel`, { reason });
            toast("Purchase cancelled — stock and payable reversed");
            reload();
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

export default function PurchasePage() {
  const { id } = useParams<{ id: string }>();
  return <Require any={["purchases.view"]}><PurchaseView id={id} /></Require>;
}
