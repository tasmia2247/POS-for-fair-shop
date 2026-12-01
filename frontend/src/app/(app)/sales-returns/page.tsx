"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Badge, DateRange, PageHeader } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { money, monthStart, today } from "@/lib/format";

interface ReturnRow {
  id: string; returnNo: string; businessDate: string; createdAt?: string; kind: string; total: string; costTotal: string; reason: string | null;
  invoiceId: string; invoice: { invoiceNo: string }; branch: { name: string };
}

export default function SalesReturnsPage() {
  const router = useRouter();
  const { branch } = useAuth();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  return (
    <Require any={["sales_returns.view"]}>
      <PageHeader title="Sales Returns" description="Returns and cancellations. To create a return, open the original invoice from Sales History." />
      <DataTable<ReturnRow>
        url="/sales-returns"
        query={{ branchId: branch?.id, from, to }}
        searchPlaceholder="Return or invoice no…"
        onRowClick={(r) => router.push(`/sales/${r.invoiceId}`)}
        filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
        columns={[
          { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
          { key: "returnNo", header: "Return no", render: (r) => <span className="font-medium">{r.returnNo}</span> },
          { key: "invoice", header: "Original invoice", render: (r) => <span className="text-brand-800">{r.invoice?.invoiceNo}</span> },
          { key: "branch", header: "Branch", render: (r) => r.branch?.name },
          { key: "kind", header: "Type", render: (r) => <Badge tone={r.kind === "CANCELLATION" ? "red" : "amber"}>{r.kind}</Badge> },
          { key: "total", header: "Return value", align: "right", render: (r) => money(r.total) },
          { key: "costTotal", header: "Stock value", align: "right", render: (r) => money(r.costTotal) },
          { key: "reason", header: "Reason", render: (r) => r.reason ?? "" },
        ]}
      />
    </Require>
  );
}
