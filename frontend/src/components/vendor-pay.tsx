"use client";

import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { money, taka } from "@/lib/format";
import { paymentLimit, PaymentStatus, PurchaseSettlement, readSettlement } from "@/lib/purchase-settlement";
import type { PaymentMethod } from "@/lib/types";
import { useFetch } from "./data";
import { Alert, Badge, Button, Field, Input, Modal, Select, Textarea, useToast } from "./ui";

export type { PurchaseSettlement };
interface OpenPurchase { id: string; purchaseNo: string; vendorInvoiceNo: string | null; businessDate: string; branch?: { code: string }; settlement?: PurchaseSettlement | null }
interface PaymentResult { paymentNo: string; amount: string; allocations?: { purchaseNo: string; amount: string }[] }

export const PaymentStatusBadge = ({ status }: { status: PaymentStatus }) => (
  status === "UNKNOWN"
    ? <span title="The server did not send the payment figures for this purchase"><Badge tone="slate">NOT AVAILABLE</Badge></span>
    : <Badge tone={status === "PAID" ? "green" : status === "PARTIALLY_PAID" ? "amber" : "red"}>{status === "PARTIALLY_PAID" ? "PARTLY PAID" : status}</Badge>
);

/** Shown in place of an amount the server did not send. Never a zero: the figure is unknown, not nil. */
export const NotAvailable = () => <span className="text-slate-400" title="Not sent by the server — nothing is assumed">—</span>;

/** Explains why payment figures are missing, without guessing them. */
export const SettlementUnavailable = () => (
  <Alert tone="amber">
    Payment details (paid later, credits, remaining due) were not sent by the server, so they are not shown — nothing has been calculated or assumed in their place.
    This happens when the API server is still running a version from before an update; it has to be restarted. Vendor balances and the ledgers are not affected.
  </Alert>
);

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * Records a payment to a vendor for a purchase already received. It settles the liability
 * only — stock and purchase totals are not touched. The amount can never exceed what is owed.
 */
export function VendorPaymentModal({ vendor, branch, purchaseId, onClose, onDone }: {
  vendor: { id: string; name: string; payableBalance?: string };
  branch: { id: string; name: string };
  /** Pay the remaining due of this purchase; otherwise the user chooses, or the oldest open purchases are settled first. */
  purchaseId?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  const open = useFetch<OpenPurchase[]>(`/vendors/${vendor.id}/open-purchases`);
  const [target, setTarget] = useState(purchaseId ?? "");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("BANK");
  const [reference, setReference] = useState("");
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per opened dialog: a double click or a retry after a lost reply never pays twice.
  const [key] = useState(newKey);

  const purchases = Array.isArray(open.data) ? open.data : [];
  const chosen = purchases.find((p) => p.id === target);
  const chosenFigures = readSettlement(chosen?.settlement);
  const dueOf = (p: OpenPurchase) => readSettlement(p.settlement)?.remainingDue;
  // What may be paid at most, from the server's own figures; null when it sent none (the server still refuses an overpayment).
  const limit = paymentLimit(chosen ?? (target ? {} : undefined), vendor.payableBalance, open.data ? purchases : null);
  const totalDue = paymentLimit(undefined, undefined, open.data ? purchases : null);
  const value = Number(amount || 0);
  const tender = (methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE");
  const isCash = tender.find((m) => m.code === method)?.type === "CASH";
  const problem = value <= 0 ? "Enter the amount paid." : limit !== null && value > limit + 0.001 ? `The amount is more than is owed (${money(limit)}).` : null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<PaymentResult>(`/vendors/${vendor.id}/payments`, {
        branchId: branch.id, amount: value.toFixed(2), paymentMethodCode: method, reference: reference.trim() || undefined, remarks: remarks.trim() || undefined,
        purchaseInvoiceId: target || undefined, idempotencyKey: key,
      });
      toast(`Payment ${res.paymentNo} recorded — ${(res.allocations ?? []).map((a) => `${a.purchaseNo}: ${money(a.amount)}`).join(", ") || money(res.amount)}`);
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={`Pay ${vendor.name}`} onClose={onClose} size="md" footer={
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={!!problem || open.loading} onClick={submit}>Record payment</Button></>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        {open.error && <Alert>{open.error}</Alert>}
        <Field label="Pay for" hint={target ? undefined : "The oldest purchase of this branch is settled first, then the vendor's other open purchases."}>
          <Select value={target} disabled={!!purchaseId} onChange={(e) => { setTarget(e.target.value); setAmount(""); }}>
            {!purchaseId && <option value="">All open purchases, oldest first{totalDue !== null ? ` — ${money(totalDue)} due` : ""}</option>}
            {purchaseId && !chosen && <option value={purchaseId}>This purchase</option>}
            {purchases.map((p) => (
              <option key={p.id} value={p.id}>{p.purchaseNo}{p.vendorInvoiceNo ? ` (${p.vendorInvoiceNo})` : ""}{p.branch?.code ? ` · ${p.branch.code}` : ""}{dueOf(p) !== undefined ? ` — ${money(dueOf(p))} due` : ""}</option>
            ))}
          </Select>
        </Field>
        {chosenFigures && (
          <div className="grid grid-cols-3 gap-2 rounded-md bg-slate-50 p-3 text-xs">
            <div><p className="text-slate-500">Owed for the purchase</p><p className="text-sm font-semibold tabular-nums">{money(chosenFigures.vendorAmount)}</p></div>
            <div><p className="text-slate-500">Paid and credited so far</p><p className="text-sm font-semibold tabular-nums">{money(Number(chosenFigures.vendorAmount) - Number(chosenFigures.remainingDue))}</p></div>
            <div><p className="text-slate-500">Remaining due</p><p className="text-sm font-semibold tabular-nums text-amber-700">{money(chosenFigures.remainingDue)}</p></div>
          </div>
        )}
        {open.data && target && !chosenFigures && <SettlementUnavailable />}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount (৳)" required hint={limit !== null ? `At most ${taka(limit)}` : "The server checks the amount against what is owed"}>
            <div className="flex gap-2">
              <Input type="number" min={0} step="0.01" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
              <Button type="button" variant="secondary" disabled={limit === null} onClick={() => limit !== null && setAmount(limit.toFixed(2))}>Full</Button>
            </div>
          </Field>
          <Field label="Payment method" required hint={isCash ? `Cash leaves the ${branch.name} cashbook` : "Bank / card: the cashbook is not affected"}>
            <Select value={method} onChange={(e) => setMethod(e.target.value)}>
              {tender.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
            </Select>
          </Field>
        </div>
        <Field label="Reference"><Input value={reference} maxLength={100} placeholder="Cheque / transfer / receipt no" onChange={(e) => setReference(e.target.value)} /></Field>
        <Field label="Remarks"><Textarea rows={2} value={remarks} maxLength={500} onChange={(e) => setRemarks(e.target.value)} /></Field>
        {amount !== "" && problem && <p className="text-sm text-red-700">{problem}</p>}
        <p className="text-xs text-slate-500">Paid from {branch.name}. This settles what is already owed; it does not change stock or the purchase total.</p>
      </div>
    </Modal>
  );
}
