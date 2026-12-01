"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { useFetch, useOptions } from "@/components/data";
import { BusinessDayNotice } from "@/components/dates";
import { DocLine, LineEditor } from "@/components/lines";
import { Alert, Button, Card, Field, Input, PageHeader, Select, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { money } from "@/lib/format";
import type { BusinessDayStatus, PaymentMethod, Vendor } from "@/lib/types";

function NewPurchase({ branchId }: { branchId: string }) {
  const router = useRouter();
  const toast = useToast();
  const { branch, can } = useAuth();
  const vendors = useOptions<Vendor>("/vendors?status=ACTIVE&pageSize=500", (v) => `${v.vendorCode} — ${v.name}`);
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  const day = useFetch<BusinessDayStatus>(`/business-day?branchId=${branchId}`);
  const tenders = (methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE");
  const [vendorId, setVendorId] = useState("");
  const [vendorInvoiceNo, setVendorInvoiceNo] = useState("");
  const [lines, setLines] = useState<DocLine[]>([]);
  const [additionalCost, setAdditionalCost] = useState("");
  const [costPaidBy, setCostPaidBy] = useState("");
  const [paid, setPaid] = useState("");
  const [paidBy, setPaidBy] = useState("CASH");
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid = lines.filter((l) => Number(l.quantity) > 0);
  const missingExpiry = valid.some((l) => l.product.trackExpiry && !l.expiryDate);
  const subtotal = valid.reduce((s, l) => s + Number(l.quantity) * Number(l.value || 0), 0);
  const extra = Number(additionalCost || 0);
  const vendorAmount = subtotal + (costPaidBy ? 0 : extra);
  const payNow = Number(paid || 0);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const p = await api.post<{ id: string; purchaseNo: string }>("/purchases", {
        branchId, vendorId, vendorInvoiceNo: vendorInvoiceNo || undefined, remarks: remarks || undefined,
        items: valid.map((l) => ({
          productId: l.product.id, quantity: l.quantity, unitCost: Number(l.value || 0).toFixed(2),
          ...(l.product.trackLots && l.lotNo?.trim() ? { lotNo: l.lotNo.trim() } : {}),
          ...(l.product.trackLots && l.expiryDate ? { expiryDate: l.expiryDate } : {}),
        })),
        ...(extra > 0 ? { additionalCost: extra.toFixed(2), ...(costPaidBy ? { additionalCostPaymentMethodCode: costPaidBy } : {}) } : {}),
        ...(payNow > 0 ? { payments: [{ paymentMethodCode: paidBy, amount: payNow.toFixed(2) }] } : {}),
      });
      toast(`Purchase ${p.purchaseNo} received`);
      router.push(`/purchases/${p.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="New Purchase" description={`Receive goods into ${branch?.name}. Stock increases and the weighted-average cost is recalculated on save.`}
        actions={<Link href="/purchases" className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-50">Back</Link>} />
      {day.data && <div className="mb-3 empty:hidden"><BusinessDayNotice status={day.data} canManage={can("day_close.close")} what="purchases" /></div>}
      {error && <div className="mb-3"><Alert>{error}</Alert></div>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select value={vendorId} onChange={(e) => setVendorId(e.target.value)}>
                <option value="">Select vendor…</option>
                {vendors.map((v) => <option key={v.value} value={v.value}>{v.label}</option>)}
              </Select>
            </Field>
            <Field label="Vendor invoice no"><Input value={vendorInvoiceNo} onChange={(e) => setVendorInvoiceNo(e.target.value)} maxLength={60} /></Field>
          </Card>
          <LineEditor branchId={branchId} lines={lines} onChange={setLines} valueLabel="Unit cost (৳)" showTotal lotMode="receive" />
          <Card className="p-4"><Field label="Remarks"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} maxLength={500} /></Field></Card>
        </div>
        <Card className="h-fit space-y-3 p-4">
          <p className="text-sm font-semibold">Costs &amp; payment</p>
          <Field label="Additional (landed) cost (৳)" hint="Freight, loading etc. — allocated to the lines by value and added to inventory cost.">
            <Input type="number" min={0} step="0.01" className="text-right" placeholder="0.00" value={additionalCost} onChange={(e) => setAdditionalCost(e.target.value)} />
          </Field>
          {extra > 0 && (
            <Field label="Additional cost is">
              <Select value={costPaidBy} onChange={(e) => setCostPaidBy(e.target.value)}>
                <option value="">Billed by the vendor (added to payable)</option>
                {tenders.map((m) => <option key={m.code} value={m.code}>Paid directly — {m.name}</option>)}
              </Select>
            </Field>
          )}
          <div className="space-y-1 rounded-md bg-slate-50 p-3 text-sm">
            <div className="flex justify-between"><span>Goods value</span><span className="tabular-nums">{money(subtotal)}</span></div>
            <div className="flex justify-between"><span>Additional cost</span><span className="tabular-nums">{money(extra)}</span></div>
            <div className="flex justify-between font-semibold"><span>Inventory value received</span><span className="tabular-nums">{money(subtotal + extra)}</span></div>
            <div className="flex justify-between border-t border-slate-200 pt-1"><span>Owed to vendor</span><span className="font-semibold tabular-nums">{money(vendorAmount)}</span></div>
          </div>
          <Field label="Pay vendor now (৳)" hint="Leave empty for a credit purchase; the balance becomes vendor payable.">
            <div className="flex gap-2">
              <Input type="number" min={0} max={vendorAmount} step="0.01" className="text-right" placeholder="0.00" value={paid} onChange={(e) => setPaid(e.target.value)} />
              <Button variant="secondary" onClick={() => setPaid(vendorAmount.toFixed(2))}>Full</Button>
            </div>
          </Field>
          {payNow > 0 && (
            <Field label="Paid by">
              <Select value={paidBy} onChange={(e) => setPaidBy(e.target.value)}>
                {tenders.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
              </Select>
            </Field>
          )}
          {payNow > vendorAmount && <Alert tone="amber">Payment exceeds the amount owed to the vendor.</Alert>}
          <div className="flex justify-between rounded-md bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
            <span>Vendor payable after this purchase</span><span className="tabular-nums">+{money(Math.max(0, vendorAmount - payNow))}</span>
          </div>
          <Button size="lg" className="w-full" loading={busy} disabled={!vendorId || valid.length === 0 || payNow > vendorAmount || missingExpiry} onClick={submit}>Receive purchase</Button>
        </Card>
      </div>
    </>
  );
}

export default function NewPurchasePage() {
  return <Require any={["purchases.create", "purchases.create_central"]}><NeedBranch>{(branchId) => <NewPurchase branchId={branchId} />}</NeedBranch></Require>;
}
