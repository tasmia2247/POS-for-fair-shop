"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Badge, DateRange, Field, PageHeader, Select } from "@/components/ui";
import { NotAvailable, PaymentStatusBadge } from "@/components/vendor-pay";
import { purchaseDueCells } from "@/lib/purchase-settlement";
import { useAuth } from "@/lib/auth";
import { money, monthStart, today } from "@/lib/format";

interface PurchaseRow {
  id: string; purchaseNo: string; vendorInvoiceNo: string | null; businessDate: string; createdAt?: string; purchaseType: string; status: string; total: string;
  vendorAmount: string; paidAmount: string; returnedTotal: string; vendor: { name: string }; branch: { code: string; name: string };
  /** Calculated by the API. Absent only if the server did not send it — then the row shows "not available". */
  settlement?: unknown;
}

export default function PurchasesPage() {
  const router = useRouter();
  const { branch, can } = useAuth();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [status, setStatus] = useState("");
  const [payment, setPayment] = useState("");
  const canCreate = branch && can(branch.branchType === "CENTRAL" ? "purchases.create_central" : "purchases.create");
  return (
    <Require any={["purchases.view"]}>
      <PageHeader
        title="Purchases"
        description={`Goods received at ${branch?.name ?? "your branches"}${branch?.branchType === "CENTRAL" ? " (central purchasing)" : ""}.`}
        actions={canCreate && <Link href="/purchases/new" className="rounded-md bg-brand-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-brand-700">+ New purchase</Link>}
      />
      <DataTable<PurchaseRow>
        url="/purchases"
        query={{ branchId: branch?.id, from, to, status, payment }}
        searchPlaceholder="Purchase no, vendor invoice, vendor…"
        onRowClick={(p) => router.push(`/purchases/${p.id}`)}
        filters={
          <>
            <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
            <Field label="Status">
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {["RECEIVED", "PARTIALLY_RETURNED", "RETURNED", "CANCELLED"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
              </Select>
            </Field>
            <Field label="Vendor due">
              <Select value={payment} onChange={(e) => setPayment(e.target.value)}>
                <option value="">All</option>
                <option value="DUE">Still due</option>
                <option value="PAID">Fully settled</option>
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "businessDate", header: "Date", render: (p) => <DateCell date={p.businessDate} at={p.createdAt} /> },
          { key: "purchaseNo", header: "Purchase", render: (p) => <span className="font-medium text-brand-800">{p.purchaseNo}</span> },
          { key: "vendor", header: "Vendor", render: (p) => <span>{p.vendor?.name}<span className="block text-xs text-slate-500">{p.vendorInvoiceNo ?? ""}</span></span> },
          { key: "purchaseType", header: "Type", render: (p) => <Badge tone={p.purchaseType === "CENTRAL" ? "blue" : "slate"}>{p.purchaseType}</Badge> },
          { key: "total", header: "Total", align: "right", render: (p) => money(p.total) },
          { key: "paidAmount", header: "Paid at purchase", align: "right", render: (p) => { const c = purchaseDueCells(p); return c.paidAtPurchase === null ? <NotAvailable /> : money(c.paidAtPurchase); } },
          { key: "later", header: "Paid later", align: "right", render: (p) => { const c = purchaseDueCells(p); return c.paidLater === null ? <NotAvailable /> : Number(c.paidLater) ? money(c.paidLater) : ""; } },
          { key: "credits", header: "Credits", align: "right", render: (p) => { const c = purchaseDueCells(p); return c.credits === null ? <NotAvailable /> : Number(c.credits) ? money(c.credits) : ""; } },
          { key: "due", header: "Remaining due", align: "right", render: (p) => { const c = purchaseDueCells(p); return c.remainingDue === null ? <NotAvailable /> : <span className={Number(c.remainingDue) > 0 ? "font-semibold text-amber-700" : ""}>{money(c.remainingDue)}</span>; } },
          { key: "payment", header: "Payment", render: (p) => <PaymentStatusBadge status={purchaseDueCells(p).status} /> },
          { key: "status", header: "Status", render: (p) => <Badge>{p.status}</Badge> },
        ]}
      />
    </Require>
  );
}
