"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useDebounced, useFetch } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Alert, Badge, Card, DateRange, Field, Input, Pager, Select, PageHeader, Spinner, Stat, Table } from "@/components/ui";
import { Page, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { money, monthStart, taka, today } from "@/lib/format";

interface SaleRow {
  id: string; invoiceNo: string; businessDate: string; createdAt?: string; status: string; branchName: string; employeeCode: string; employeeName: string;
  salesmanName: string; total: string; paidAmount: string; dueAmount: string; dueReversed: string; dueSettled: string; dueOutstanding: string;
  returnedTotal: string; remarks: string | null;
}
interface SalesPage extends Page<SaleRow> {
  totals: { invoices: number; total: string; paidAmount: string; dueAmount: string; dueSettled: string; dueReversed: string; returnedTotal: string; dueOutstanding: string };
}

const PAGE_SIZE = 25;

/**
 * Sales History. For every invoice: the invoice amount, what was paid at checkout, what was
 * put on due, what has been collected or returned since, and what is still owed. The figures
 * are read from the server each time the page is opened, so a collection or return made
 * elsewhere is reflected here.
 */
function SalesHistory() {
  const router = useRouter();
  const { branch, profile } = useAuth();
  // "" = every branch the user may read (the server enforces which ones); otherwise one branch.
  const [scope, setScope] = useState<string | null>(null);
  const branchId = scope ?? branch?.id ?? "";
  const scopeName = branchId ? profile.branches.find((b) => b.id === branchId)?.name ?? "the selected branch" : profile.allBranches ? "all branches" : "all my branches";
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [status, setStatus] = useState("");
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [search, setSearch] = useState("");
  const term = useDebounced(search).trim();
  const filterKey = `${branchId}|${from}|${to}|${status}|${onlyOpen}|${term}`;
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  const page = pageState.key === filterKey ? pageState.page : 1;
  const { data, error } = useFetch<SalesPage>(
    `/sales${qs({ branchId: branchId || undefined, from, to, status, search: term, outstanding: onlyOpen ? "true" : undefined, page, pageSize: PAGE_SIZE })}`);
  const t = data?.totals;

  return (
    <>
      <PageHeader title="Sales History" description={`Invoices of ${scopeName}. Totals cover every matching invoice of this scope. Click an invoice to view, print, return or cancel it.`} />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Invoice amount" value={t ? taka(t.total) : "…"} sub={t ? `${t.invoices} invoice${t.invoices === 1 ? "" : "s"}` : undefined} />
        <Stat label="Paid at checkout" value={t ? taka(t.paidAmount) : "…"} sub={t ? `On due at checkout ${taka(t.dueAmount)}` : undefined} />
        <Stat label="Due collected since" value={t ? taka(t.dueSettled) : "…"} sub="Collections and salary deductions" />
        <Stat label="Returned" value={t ? taka(t.returnedTotal) : "…"} sub={t ? `Due reduced by returns ${taka(t.dueReversed)}` : undefined} />
        <Stat label="Remaining due" value={t ? taka(t.dueOutstanding) : "…"} tone={t && Number(t.dueOutstanding) > 0 ? "bad" : "good"} sub="Still owed on these invoices" />
      </div>
      <Card>
        <div className="no-print flex flex-wrap items-end gap-3 border-b border-slate-200 p-3">
          {profile.branches.length > 1 || profile.allBranches ? (
            <Field label="Branch">
              <Select aria-label="Branch filter" className="w-56" value={branchId} onChange={(e) => setScope(e.target.value)}>
                <option value="">{profile.allBranches ? "Central Store — all branches" : "All my branches"}</option>
                {profile.branches.filter((b) => b.branchType === "SHOP").map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
              </Select>
            </Field>
          ) : null}
          <div className="w-64"><Field label="Search"><Input placeholder="Invoice no, employee…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search" /></Field></div>
          <DateRange from={from} to={to} onChange={(f, tt) => { setFrom(f); setTo(tt); }} />
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              {["COMPLETED", "PARTIALLY_RETURNED", "RETURNED", "CANCELLED"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
            </Select>
          </Field>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />
            Only invoices with remaining due
          </label>
        </div>
        {error && <div className="p-3"><Alert>{error}</Alert></div>}
        {!data ? !error && <Spinner /> : (
          <Table<SaleRow>
            rows={data.data}
            rowKey={(r) => r.id}
            onRowClick={(r) => router.push(`/sales/${r.id}`)}
            empty="No invoices match these filters."
            columns={[
              { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
              {
                key: "invoiceNo", header: "Invoice",
                render: (r) => (
                  <span className="font-medium text-brand-800">{r.invoiceNo}
                    {r.remarks && <span className="block max-w-56 truncate text-xs font-normal text-slate-500" title={r.remarks}>💬 {r.remarks}</span>}
                  </span>
                ),
              },
              { key: "branchName", header: "Branch", render: (r) => r.branchName },
              { key: "employee", header: "Employee", render: (r) => <span>{r.employeeCode} — {r.employeeName}<span className="block text-xs text-slate-500">{r.salesmanName}</span></span> },
              { key: "total", header: "Invoice amount", align: "right", render: (r) => money(r.total) },
              { key: "paidAmount", header: "Paid at checkout", align: "right", render: (r) => money(r.paidAmount) },
              { key: "dueAmount", header: "Due at checkout", align: "right", render: (r) => (Number(r.dueAmount) ? money(r.dueAmount) : "") },
              { key: "dueSettled", header: "Collected since", align: "right", render: (r) => (Number(r.dueSettled) ? money(r.dueSettled) : "") },
              { key: "returnedTotal", header: "Returned", align: "right", render: (r) => (Number(r.returnedTotal) ? money(r.returnedTotal) : "") },
              {
                key: "dueOutstanding", header: "Remaining due", align: "right",
                render: (r) => Number(r.dueOutstanding) > 0
                  ? <span className="font-bold text-amber-700">{money(r.dueOutstanding)}</span>
                  : <span className="text-emerald-700">{Number(r.dueAmount) > 0 ? "Cleared" : "Paid"}</span>,
              },
              { key: "status", header: "Status", render: (r) => <Badge>{r.status}</Badge> },
            ]}
            footer={t && data.data.length > 0 ? (
              <tr>
                <td colSpan={4} className="px-3 py-2">All {t.invoices} matching invoices</td>
                <td className="num px-3 py-2">{money(t.total)}</td>
                <td className="num px-3 py-2">{money(t.paidAmount)}</td>
                <td className="num px-3 py-2">{money(t.dueAmount)}</td>
                <td className="num px-3 py-2">{money(t.dueSettled)}</td>
                <td className="num px-3 py-2">{money(t.returnedTotal)}</td>
                <td className="num px-3 py-2">{money(t.dueOutstanding)}</td>
                <td />
              </tr>
            ) : undefined}
          />
        )}
        {data && <Pager page={data.page} totalPages={data.totalPages} total={data.total} onPage={(p) => setPageState({ key: filterKey, page: p })} />}
      </Card>
    </>
  );
}

export default function SalesPage() {
  return <Require any={["sales.view"]}><SalesHistory /></Require>;
}
