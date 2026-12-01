"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Badge, DateRange, PageHeader } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { money, monthStart, today } from "@/lib/format";

interface Row {
  id: string; returnNo: string; businessDate: string; createdAt?: string; kind: string; total: string; costTotal: string; reason: string | null; refundMethodId: string | null;
  purchaseInvoiceId: string; purchaseInvoice: { purchaseNo: string }; vendor: { name: string };
}

export default function PurchaseReturnsPage() {
  const router = useRouter();
  const { branch } = useAuth();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  return (
    <Require any={["purchase_returns.view"]}>
      <PageHeader title="Purchase Returns" description="Returns to vendors. To create one, open the original purchase." />
      <DataTable<Row>
        url="/purchase-returns"
        query={{ branchId: branch?.id, from, to }}
        searchPlaceholder="Return no, purchase no, vendor…"
        onRowClick={(r) => router.push(`/purchases/${r.purchaseInvoiceId}`)}
        filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
        columns={[
          { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
          { key: "returnNo", header: "Return no", render: (r) => <span className="font-medium">{r.returnNo}</span> },
          { key: "purchase", header: "Purchase", render: (r) => <span className="text-brand-800">{r.purchaseInvoice?.purchaseNo}</span> },
          { key: "vendor", header: "Vendor", render: (r) => r.vendor?.name },
          { key: "kind", header: "Type", render: (r) => <Badge tone={r.kind === "CANCELLATION" ? "red" : "amber"}>{r.kind}</Badge> },
          { key: "total", header: "Vendor credit", align: "right", render: (r) => money(r.total) },
          { key: "costTotal", header: "Stock value", align: "right", render: (r) => money(r.costTotal) },
          { key: "settlement", header: "Settlement", render: (r) => (r.refundMethodId ? "Refund received" : "Payable reduced") },
          { key: "reason", header: "Reason", render: (r) => r.reason ?? "" },
        ]}
      />
    </Require>
  );
}
