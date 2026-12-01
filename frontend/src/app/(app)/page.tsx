"use client";

import Link from "next/link";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { useLiveReload } from "@/components/dates";
import { SalesSummary, TodaySummary } from "@/components/sales-summary";
import { Alert, Badge, Button, Card, Input, PageHeader, Select, Spinner, Stat, Table } from "@/components/ui";
import { qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, qty, taka } from "@/lib/format";

interface Figures {
  invoices: number; grossSales: string; salesReturns: string; returnCount: number; cancellations: string; cancelledInvoices: number; netSales: string;
  paidAtCheckout: string; creditSales: string; dueCollections: string; dueCollectionReceipts: number; purchases: string; purchaseCount: number;
  expenses: string; expenseCount: number; costOfSales: string; grossProfit: string;
}
interface Dashboard {
  calendarDate: string; asOf: string; monthStart: string; businessDate: string | null;
  /** False: this user may see today only (no other dates, no month-to-date, no trends). */
  history: boolean;
  businessDays: {
    branchId: string; code: string; name: string; businessDate: string; status: string; counted: boolean | null;
    backdated: boolean; pendingDate: string | null; canPost: boolean;
  }[];
  today: Figures; month: Figures | null;
  paymentMethods: { code: string; name: string; type: string; sales: string; refunds: string; dueCollections: string; net: string }[];
  cashReceived: string; bankReceived: string; otherReceived: string; cashInHand: string | null;
  employeeDue: string; employeesWithDue: number; vendorPayable: string; inventoryValue: string;
  monthRevenue: string | null; monthCogs: string | null; monthGrossProfit: string | null; monthExpenses: string | null; monthNetProfit: string | null;
  lowStockCount: number;
  lowStock: { branchCode: string; sku: string; name: string; quantity: string; reorderLevel: string }[];
  branchPerformance: { branchId: string; code: string; name: string; invoices: number; grossSales: string; salesReturns: string; sales: string; grossProfit: string }[];
  salesTrend: { date: string; sales: string }[];
  employeeDueScope: "COMPANY" | "BRANCH"; employeeDueNotLinkedToInvoice: string;
  branchBreakdown: {
    scope: "ALL" | "BRANCHES";
    today: Breakdown; month: Breakdown | null;
    employeeDueNotLinkedToInvoice: string;
  };
}
interface BreakdownFigures {
  invoices: number; grossSales: string; salesReturns: string; cancellations: string; netSales: string; creditSales: string;
  dueCollections: string; dueCollectionReceipts: number; cashReceived: string; bankReceived: string; otherReceived: string;
  purchases: string; purchaseCount: number; vendorPayable: string; employeeDue: string;
}
interface Breakdown {
  range: "day" | "month";
  rows: (BreakdownFigures & { branchId: string; code: string; name: string; branchType: string; employeesWithDue: number })[];
  totals: BreakdownFigures;
}

function BranchBreakdown({ data, title, consolidated, notLinked }: { data: Breakdown; title: string; consolidated: boolean; notLinked: string }) {
  type Row = Breakdown["rows"][number];
  const t = data.totals;
  const cell = (v: string | number) => <td className="num px-3 py-2">{typeof v === "number" ? v : money(v)}</td>;
  return (
    <Card>
      <p className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">{title}</p>
      <Table<Row>
        rows={data.rows}
        rowKey={(r) => r.branchId}
        empty="No branches in scope."
        columns={[
          { key: "name", header: "Branch", render: (r) => <span>{r.code} — {r.name}{r.branchType !== "SHOP" && <span className="block text-xs text-slate-500">{r.branchType.toLowerCase()}</span>}</span> },
          { key: "invoices", header: "Invoices", align: "right" },
          { key: "grossSales", header: "Sales", align: "right", render: (r) => money(r.grossSales) },
          { key: "salesReturns", header: "Returns / cancel.", align: "right", render: (r) => money(Number(r.salesReturns) + Number(r.cancellations)) },
          { key: "netSales", header: "Net sales", align: "right", render: (r) => <span className="font-semibold">{money(r.netSales)}</span> },
          { key: "dueCollections", header: "Due collected", align: "right", render: (r) => money(r.dueCollections) },
          { key: "cashReceived", header: "Cash received", align: "right", render: (r) => money(r.cashReceived) },
          { key: "bankReceived", header: "Bank received", align: "right", render: (r) => money(r.bankReceived) },
          { key: "purchases", header: "Purchases", align: "right", render: (r) => money(r.purchases) },
          { key: "vendorPayable", header: "Vendor payable", align: "right", render: (r) => money(r.vendorPayable) },
          { key: "employeeDue", header: "Employee due", align: "right", render: (r) => money(r.employeeDue) },
        ]}
        footer={
          <>
            <tr className="font-semibold">
              <td className="px-3 py-2">{consolidated ? "All branches" : "Total"}</td>
              {cell(t.invoices)}{cell(t.grossSales)}{cell(String(Number(t.salesReturns) + Number(t.cancellations)))}{cell(t.netSales)}{cell(t.dueCollections)}
              {cell(t.cashReceived)}{cell(t.bankReceived)}{cell(t.purchases)}{cell(t.vendorPayable)}{cell(t.employeeDue)}
            </tr>
            {consolidated && Number(notLinked) !== 0 && (
              <tr className="text-xs text-slate-600">
                <td className="px-3 py-1" colSpan={10}>Employee due not linked to any invoice (opening balances / adjustments) — not credited to a branch</td>
                <td className="num px-3 py-1">{money(notLinked)}</td>
              </tr>
            )}
          </>
        }
      />
    </Card>
  );
}

function Trend({ points }: { points: Dashboard["salesTrend"] }) {
  const max = Math.max(1, ...points.map((p) => Number(p.sales)));
  return (
    <div className="flex h-36 items-end gap-1.5" role="img" aria-label="Net sales for the last 14 business dates">
      {points.map((p) => (
        <div key={p.date} className="flex flex-1 flex-col items-center gap-1" title={`${dateOnly(p.date)}: ${taka(p.sales)}`}>
          <div className="w-full rounded-t bg-brand-500" style={{ height: `${Math.max(2, (Math.max(0, Number(p.sales)) / max) * 100)}%` }} />
          <span className="text-[10px] text-slate-500">{p.date.slice(8)}</span>
        </div>
      ))}
    </div>
  );
}

const Section = ({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) => (
  <section className="mt-5">
    <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-600">{title}</h2>
      {note && <span className="text-xs text-slate-500">{note}</span>}
    </div>
    {children}
  </section>
);

function DashboardView() {
  const { profile, can } = useAuth();
  // Managers see only their granted branches; "All" means all branches they can access.
  const [branchId, setBranchId] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  // Empty = today (the date transactions are being posted to); otherwise the chosen business date.
  const [date, setDate] = useState("");
  const { data, error, loading, reload } = useFetch<Dashboard>(`/dashboard${qs({ branchId, date })}`);
  // New invoices, returns and collections appear without reloading the page; the date moves on at midnight.
  useLiveReload(reload, 30_000);
  if (error) return <Alert>{error}</Alert>;
  if (loading && !data) return <Spinner />;
  if (!data) return <Spinner />;
  const t = data.today;
  const m = data.month;
  const net = Number(data.monthNetProfit ?? 0);
  const isToday = !date || date === data.calendarDate;
  const dayLabel = data.businessDate
    ? `${isToday && data.businessDate === data.calendarDate ? "Today" : "Business date"} ${dateOnly(data.businessDate)}`
    : "Each branch's own business date (dates differ — see the table below)";
  const dayWord = isToday ? "today" : dateOnly(data.asOf);
  const notCounted = data.businessDays.filter((d) => d.pendingDate);
  const backdated = data.businessDays.filter((d) => d.backdated);

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={`${dayLabel} · calendar date ${dateOnly(data.calendarDate)}${loading ? " · updating…" : ""}`}
        actions={
          <>
            <Select aria-label="Branch filter" className="w-60" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">{profile.allBranches ? "Central Store — all branches consolidated" : "All my branches"}</option>
              {profile.branches.filter((b) => b.branchType === "SHOP").map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </Select>
            {data.history && <Input type="date" aria-label="Business date" className="w-44" value={date || data.asOf} max={data.calendarDate} onChange={(e) => setDate(e.target.value === data.calendarDate ? "" : e.target.value)} />}
            {!isToday && <Button variant="secondary" onClick={() => setDate("")}>Today</Button>}
            <Button variant="secondary" onClick={reload}>Refresh</Button>
            <Button variant="ghost" onClick={() => setShowHelp((v) => !v)}>{showHelp ? "Hide definitions" : "How figures are defined"}</Button>
          </>
        }
      />
      {showHelp && (
        <Card className="mb-4 p-4 text-sm text-slate-700">
          <ul className="list-disc space-y-1 pl-5">
            <li><b>The business date</b> of a transaction is the calendar date in Bangladesh time on which it is posted; the day changes at midnight by itself. The dashboard shows today unless another date is chosen. Only a day an authorised user reopened can take postings after its own date, and that is shown as backdated.</li>
            <li><b>Gross sales</b> are the invoices posted on the day. <b>Returns</b> and <b>cancelled invoices</b> are counted on the day they are posted. <b>Net sales</b> = gross sales − returns − cancellations.</li>
            <li><b>Due collections</b> are payments against earlier credit sales. They are money received, never sales.</li>
            <li><b>Received by payment method</b> = sales receipts − refunds + due collections. Change handed back is not a receipt.</li>
            <li><b>Employee due outstanding</b>: for all branches, the sum of each employee&apos;s one company-wide balance; for a selected branch, the due still open on the invoices that branch issued (what it can collect) — the same figures as Due Collection.</li>
            <li><b>Branch-wise breakdown</b>: every invoice, return, collection and purchase belongs to the one branch that posted it, so the branch rows add up exactly to the consolidated total. The central warehouse appears only when it has figures.</li>
            <li><b>Stock value</b> is at weighted-average cost. <b>Profit</b> figures are month to date from the general ledger (revenue excludes VAT).</li>
          </ul>
        </Card>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-500">Showing</span>
        <Badge tone={branchId ? "blue" : "green"}>
          {branchId
            ? `${profile.branches.find((b) => b.id === branchId)?.name ?? "Selected branch"} only`
            : profile.allBranches ? "Central Store — all branches consolidated" : `All my branches (${profile.branches.map((b) => b.code).join(", ")})`}
        </Badge>
      </div>

      {backdated.length > 0 && isToday && (
        <div className="mb-3"><Alert tone="amber">
          A backdated business day is open at {backdated.map((d) => `${d.code} (${dateOnly(d.businessDate)})`).join(", ")}: transactions posted there now carry that date, not today&apos;s.
        </Alert></div>
      )}
      {notCounted.length > 0 && isToday && can("cash.view") && (
        <div className="mb-3"><Alert tone="blue">
          Not yet counted and closed: {notCounted.map((d) => `${d.code} — ${dateOnly(d.pendingDate)}`).join(", ")}. <Link className="font-semibold underline" href="/day-close">Daily Closing</Link>
        </Alert></div>
      )}

      <Section title={`Sales — ${dayWord}`} note={data.businessDate ? dateOnly(data.businessDate) : undefined}>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Gross sales" value={taka(t.grossSales)} sub={`${t.invoices} invoice${t.invoices === 1 ? "" : "s"} · paid at checkout ${taka(t.paidAtCheckout)} · on credit ${taka(t.creditSales)}`} />
          <Stat label="Returns and cancellations" value={taka(Number(t.salesReturns) + Number(t.cancellations))} tone={Number(t.salesReturns) + Number(t.cancellations) > 0 ? "bad" : undefined}
            sub={`${t.returnCount} return${t.returnCount === 1 ? "" : "s"} ${taka(t.salesReturns)} · ${t.cancelledInvoices} cancelled ${taka(t.cancellations)}`} />
          <Stat label="Net sales" value={taka(t.netSales)} tone="good" sub={`Gross profit ${taka(t.grossProfit)}`} />
          <Stat label="Due collections received" value={taka(t.dueCollections)} sub={`${t.dueCollectionReceipts} receipt${t.dueCollectionReceipts === 1 ? "" : "s"} · not counted as sales`} />
        </div>
      </Section>

      <Section title={`Money received — ${dayWord}`} note="Sales receipts − refunds + due collections">
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <Table
              columns={[
                { key: "name", header: "Payment method", render: (r) => (r.type === "EMPLOYEE_DUE" ? "Employee due (credit, not money)" : r.name) },
                { key: "sales", header: "Sales", align: "right", render: (r) => money(r.sales) },
                { key: "refunds", header: "Refunds / due reversed", align: "right", render: (r) => (Number(r.refunds) ? `−${money(r.refunds)}` : money(0)) },
                { key: "dueCollections", header: "Due collections", align: "right", render: (r) => (r.type === "EMPLOYEE_DUE" ? "" : money(r.dueCollections)) },
                { key: "net", header: "Net received", align: "right", render: (r) => (r.type === "EMPLOYEE_DUE" ? "" : <span className="font-semibold">{money(r.net)}</span>) },
              ]}
              rows={data.paymentMethods}
              rowKey={(r) => r.code}
              empty="Nothing to report."
            />
          </Card>
          <div className="grid grid-cols-1 gap-3">
            <Stat label="Cash received (net)" value={taka(data.cashReceived)} sub={`Bank ${taka(data.bankReceived)} · other ${taka(data.otherReceived)}`} />
            {data.cashInHand !== null && (
              <Stat label={isToday ? "Cash in hand (cashbook)" : `Cash in hand at end of ${dateOnly(data.asOf)}`} value={taka(data.cashInHand)} sub={can("cash.view") ? "Opening + receipts − payments · see Cashbook" : undefined} />
            )}
          </div>
        </div>
      </Section>

      <Section title="Balances">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label={data.employeeDueScope === "BRANCH" ? "Employee due on this scope's invoices" : "Employee due outstanding (company)"} value={taka(data.employeeDue)} tone={Number(data.employeeDue) > 0 ? "bad" : undefined}
            sub={`${data.employeesWithDue} employee${data.employeesWithDue === 1 ? "" : "s"}${m ? ` · collected this month ${taka(m.dueCollections)}` : ""}`} />
          <Stat label="Vendor payable" value={taka(data.vendorPayable)} />
          <Stat label="Stock value" value={taka(data.inventoryValue)} sub="At weighted-average cost" />
          <Stat label={`Purchases / expenses ${dayWord}`} value={taka(t.purchases)} sub={`Expenses ${taka(t.expenses)}${m ? ` · month: purchases ${taka(m.purchases)}, expenses ${taka(m.expenses)}` : ""}`} />
        </div>
      </Section>

      <Section title="Branch-wise breakdown" note={branchId ? "Selected branch" : "Rows add up to the consolidated total"}>
        <div className="space-y-4">
          <BranchBreakdown data={data.branchBreakdown.today} title={`${isToday ? "Today" : dateOnly(data.asOf)} by branch`} consolidated={!branchId && profile.allBranches}
            notLinked={data.branchBreakdown.employeeDueNotLinkedToInvoice} />
          {data.branchBreakdown.month && (
            <BranchBreakdown data={data.branchBreakdown.month} title={`Month to date by branch (${dateOnly(data.monthStart)} – ${dateOnly(data.asOf)})`}
              consolidated={!branchId && profile.allBranches} notLinked={data.branchBreakdown.employeeDueNotLinkedToInvoice} />
          )}
        </div>
      </Section>

      {data.history && <SalesSummary branchId={branchId} calendarDate={data.calendarDate} onPickDate={(d) => { setDate(d === data.calendarDate ? "" : d); window.scrollTo({ top: 0, behavior: "smooth" }); }} />}

      {m && <Section title="Month to date" note={`${dateOnly(data.monthStart)} – ${dateOnly(data.asOf)}`}>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Net sales (month)" value={taka(m.netSales)} sub={`${m.invoices} invoices · gross ${taka(m.grossSales)} · returns ${taka(Number(m.salesReturns) + Number(m.cancellations))}`} />
          <Stat label="Cost of goods sold" value={taka(data.monthCogs)} sub={`Revenue ${taka(data.monthRevenue)}`} />
          <Stat label="Gross profit" value={taka(data.monthGrossProfit)} sub={`Operating expenses ${taka(data.monthExpenses)}`} />
          <Stat label={net < 0 ? "Net loss" : "Net profit"} value={taka(data.monthNetProfit)} tone={net < 0 ? "bad" : "good"} />
        </div>
      </Section>}

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        {data.history && <Card className="p-4 xl:col-span-2">
          <p className="mb-3 text-sm font-semibold">Net sales — 14 days to {dateOnly(data.asOf)}</p>
          <Trend points={data.salesTrend} />
        </Card>}
        <Card>
          <p className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">Business day status</p>
          <Table
            columns={[
              { key: "name", header: "Branch", render: (r) => `${r.code} — ${r.name}` },
              { key: "businessDate", header: "Business date", render: (r) => <span>{dateOnly(r.businessDate)}{r.backdated && <span className="block text-xs text-amber-700">backdated</span>}</span> },
              { key: "status", header: "Status", render: (r) => (
                <span className="flex flex-wrap gap-1">
                  <Badge tone={r.status === "OPEN" ? "green" : r.status === "CLOSED" ? "slate" : "amber"}>{r.status === "NOT OPENED" ? "NO TRANSACTIONS YET" : r.status}</Badge>
                  {r.counted === false && <Badge tone="amber">NOT COUNTED</Badge>}
                </span>
              ) },
            ]}
            rows={data.businessDays}
            rowKey={(r) => r.branchId}
          />
        </Card>
        {data.history && <Card className="xl:col-span-2">
          <p className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">Branch performance (month to date)</p>
          <Table
            columns={[
              { key: "name", header: "Branch", render: (r) => `${r.code} — ${r.name}` },
              { key: "invoices", header: "Invoices", align: "right" },
              { key: "grossSales", header: "Gross sales", align: "right", render: (r) => money(r.grossSales) },
              { key: "salesReturns", header: "Returns", align: "right", render: (r) => money(r.salesReturns) },
              { key: "sales", header: "Net sales", align: "right", render: (r) => <span className="font-semibold">{money(r.sales)}</span> },
              { key: "grossProfit", header: "Gross profit", align: "right", render: (r) => money(r.grossProfit) },
            ]}
            rows={data.branchPerformance}
            rowKey={(r) => r.branchId}
          />
        </Card>}
        <Card>
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <p className="text-sm font-semibold">Low stock <Badge tone={data.lowStockCount ? "red" : "green"}>{String(data.lowStockCount)}</Badge></p>
            <Link href="/reports/low-stock" className="text-xs font-medium text-brand-700 hover:underline">View all</Link>
          </div>
          <Table
            columns={[
              { key: "name", header: "Product", render: (r) => <span>{r.name}<span className="block text-xs text-slate-500">{r.branchCode} · {r.sku}</span></span> },
              { key: "quantity", header: "On hand", align: "right", render: (r) => qty(r.quantity) },
              { key: "reorderLevel", header: "Reorder", align: "right", render: (r) => qty(r.reorderLevel) },
            ]}
            rows={data.lowStock}
            rowKey={(r, i) => `${r.branchCode}-${r.sku}-${i}`}
            empty="Nothing below reorder level."
          />
        </Card>
      </div>
    </>
  );
}

export default function DashboardPage() {
  const { can } = useAuth();
  // A salesman gets today's sales summary of their own branch — nothing historical.
  if (!can("dashboard.view") && can("sales.create", "sales.view")) return <TodaySummary />;
  // Users with neither land on a simple start page.
  if (!can("dashboard.view")) {
    return (
      <Card className="mx-auto mt-10 max-w-lg p-6 text-center">
        <p className="text-lg font-semibold">Welcome</p>
        <p className="mt-1 text-sm text-slate-500">Use the menu to open the modules assigned to you.</p>
        {can("sales.create") && <Link href="/pos" className="mt-4 inline-block rounded-md bg-brand-600 px-5 py-2.5 font-medium text-white hover:bg-brand-700">New invoice</Link>}
      </Card>
    );
  }
  return <Require any={["dashboard.view"]}><DashboardView /></Require>;
}
