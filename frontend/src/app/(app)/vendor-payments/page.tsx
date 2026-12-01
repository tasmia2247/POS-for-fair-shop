"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { DateCell } from "@/components/dates";
import { DateRange, Field, PageHeader, Select } from "@/components/ui";
import { NotAvailable } from "@/components/vendor-pay";
import type { PaymentMethod } from "@/lib/types";
import { useAuth } from "@/lib/auth";
import { money, monthStart, today } from "@/lib/format";

interface Row {
  id: string; paymentNo: string; businessDate: string; createdAt?: string; amount: string; reference: string | null; purchaseInvoiceId: string | null;
  vendor: { name: string }; branch: { code: string }; paymentMethod: { name: string }; userName?: string | null; atPurchase?: boolean;
  allocations?: { purchaseId: string | null; purchaseNo: string | null; amount: string }[];
}

export default function VendorPaymentsPage() {
  const { branch } = useAuth();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [method, setMethod] = useState("");
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  return (
    <Require any={["vendor_payments.view"]}>
      <PageHeader title="Vendor Payments" description="Every payment made to vendors, with the purchases it settled. Record a payment from a purchase (Pay vendor due) or from the Vendors page." />
      <DataTable<Row>
        url="/vendor-payments"
        query={{ branchId: branch?.id, from, to, paymentMethodCode: method }}
        searchPlaceholder="Payment no, vendor…"
        filters={
          <>
            <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
            <Field label="Method">
              <Select value={method} onChange={(e) => setMethod(e.target.value)}>
                <option value="">All</option>
                {(methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE").map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
          { key: "paymentNo", header: "Payment", render: (r) => <span className="font-medium">{r.paymentNo}</span> },
          { key: "vendor", header: "Vendor", render: (r) => r.vendor?.name },
          { key: "method", header: "Method", render: (r) => r.paymentMethod?.name },
          { key: "amount", header: "Amount", align: "right", render: (r) => <span className="font-semibold">{money(r.amount)}</span> },
          { key: "reference", header: "Reference", render: (r) => r.reference ?? "" },
          { key: "applied", header: "Applied to", render: (r) => {
            // A payment made while receiving a purchase carries that purchase on the payment itself.
            const withPurchase = r.atPurchase ?? !!r.purchaseInvoiceId;
            return (
              <span>{Array.isArray(r.allocations) ? r.allocations.map((a) => `${a.purchaseNo ?? "—"}${r.allocations!.length > 1 ? ` ${money(a.amount)}` : ""}`).join(", ") || "—" : <NotAvailable />}
                <span className="block text-xs text-slate-500">{withPurchase ? "paid with the purchase" : "paid later"}{r.userName ? ` · ${r.userName}` : ""}</span></span>
            );
          } },
        ]}
      />
    </Require>
  );
}
