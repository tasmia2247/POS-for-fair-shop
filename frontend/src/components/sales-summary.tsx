"use client";

import { useState } from "react";
import { qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, taka } from "@/lib/format";
import { useFetch } from "./data";
import { useLiveReload } from "./dates";
import { Alert, Badge, Button, Card, cx, Field, Input, Select, Spinner, Stat } from "./ui";

export interface PeriodSales {
  period: string; invoices: number; grossSales: string; cancelledInvoices: number; cancellations: string; completedSales: string; returnCount: number;
  salesReturns: string; netSales: string; paidAtCheckout: string; creditSales: string; dueCollections: string; dueCollectionReceipts: number;
}
type View = "daily" | "monthly" | "yearly";
interface Summary {
  view: View; bucket: "day" | "month"; from: string; to: string; year: number; month: number | null; calendarDate: string;
  branches: { id: string; code: string; name: string }[]; rows: PeriodSales[]; totals: PeriodSales;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "2026-10-13" → "13 Oct 2026"; "2026-10" → "October 2026". */
const periodLabel = (period: string) => (period.length === 7 ? `${MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}` : dateOnly(period));
const shortLabel = (period: string) => (period.length === 7 ? MONTHS[Number(period.slice(5, 7)) - 1].slice(0, 3) : period.slice(8));
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/**
 * Net sales per period as bars on one zero-based axis (a period can be negative when more was
 * returned than sold). One series, so no legend: the heading names it. Hovering or focusing
 * a bar shows the figures behind it; the table underneath carries every number.
 */
function PeriodChart({ rows, onPick }: { rows: PeriodSales[]; onPick?: (row: PeriodSales) => void }) {
  const [active, setActive] = useState<number | null>(null);
  const values = rows.map((r) => Number(r.netSales));
  const top = Math.max(0, ...values);
  const bottom = Math.max(0, ...values.map((v) => -v));
  const range = top + bottom || 1;
  const zero = (bottom / range) * 100; // baseline, in % from the bottom
  const every = Math.ceil(rows.length / 16); // selective x labels: never one on every bar of a long range
  const tip = active === null ? null : rows[active];
  return (
    <div>
      <div className="relative flex h-44 items-stretch gap-0.5" role="img" aria-label="Net sales per period">
        <div className="pointer-events-none absolute inset-x-0 border-t border-slate-300" style={{ bottom: `${zero}%` }} />
        <span className="pointer-events-none absolute right-0 top-0 text-[10px] text-slate-400">{taka(top)}</span>
        {rows.map((r, i) => {
          const v = values[i];
          const size = (Math.abs(v) / range) * 100;
          return (
            <button key={r.period} type="button" aria-label={`${periodLabel(r.period)}: net sales ${money(r.netSales)}`}
              className={cx("group relative min-w-0 flex-1 focus:outline-none", onPick && "cursor-pointer")}
              onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}
              onClick={() => onPick?.(r)}>
              <span className={cx("absolute inset-0", active === i && "bg-slate-100")} />
              {v !== 0 && (
                <span className={cx("absolute inset-x-0 mx-auto w-full max-w-7 bg-brand-500 group-focus-visible:ring-2 group-focus-visible:ring-brand-700", v > 0 ? "rounded-t" : "rounded-b")}
                  style={v > 0 ? { bottom: `${zero}%`, height: `${Math.max(size, 1)}%` } : { top: `${100 - zero}%`, height: `${Math.max(size, 1)}%` }} />
              )}
            </button>
          );
        })}
        {tip && (
          <div className="pointer-events-none absolute left-1/2 top-0 z-10 w-56 -translate-x-1/2 rounded-md border border-slate-200 bg-white p-2 text-xs shadow-md">
            <p className="mb-1 font-semibold text-slate-800">{periodLabel(tip.period)}</p>
            {([["Gross sales", tip.grossSales], ["Cancellations", tip.cancellations], ["Sales returns", tip.salesReturns]] as const).map(([label, v]) => (
              <p key={label} className="flex justify-between text-slate-600"><span>{label}</span><span className="tabular-nums">{money(v)}</span></p>
            ))}
            <p className="mt-0.5 flex justify-between border-t border-slate-200 pt-0.5 font-semibold text-slate-800"><span>Net sales</span><span className="tabular-nums">{money(tip.netSales)}</span></p>
          </div>
        )}
      </div>
      <div className="mt-1 flex gap-0.5">
        {rows.map((r, i) => <span key={r.period} className="min-w-0 flex-1 text-center text-[10px] text-slate-500">{i % every === 0 ? shortLabel(r.period) : ""}</span>)}
      </div>
    </div>
  );
}

/** Dashboard history: day-wise, month-wise and year-wise sales, for the roles that may see other periods. */
export function SalesSummary({ branchId, calendarDate, onPickDate }: { branchId: string; calendarDate: string; onPickDate: (date: string) => void }) {
  const thisYear = Number(calendarDate.slice(0, 4));
  const [view, setView] = useState<View>("monthly");
  const [year, setYear] = useState(thisYear);
  const [month, setMonth] = useState(Number(calendarDate.slice(5, 7)));
  const [from, setFrom] = useState(addDays(calendarDate, -6));
  const [to, setTo] = useState(calendarDate);
  const query = view === "daily" ? { view, from, to } : view === "monthly" ? { view, year, month } : { view, year };
  const { data, error, loading, reload } = useFetch<Summary>(`/dashboard/sales-summary${qs({ ...query, branchId })}`);
  useLiveReload(reload, 60_000);
  const years = Array.from({ length: thisYear - 2019 }, (_, i) => thisYear - i);
  const t = data?.totals;
  const pick = (r: PeriodSales) => {
    if (r.period.length === 7) {
      // A month in the yearly view opens that month day by day.
      setYear(Number(r.period.slice(0, 4)));
      setMonth(Number(r.period.slice(5, 7)));
      setView("monthly");
    } else if (r.period <= calendarDate) {
      onPickDate(r.period);
    }
  };
  return (
    <section className="mt-5">
      <div className="mb-2 flex flex-wrap items-end gap-3">
        <h2 className="mr-auto text-sm font-semibold uppercase tracking-wide text-slate-600">Sales summary{data ? ` — ${data.view === "yearly" ? data.year : data.view === "monthly" ? periodLabel(data.from.slice(0, 7)) : `${dateOnly(data.from)} – ${dateOnly(data.to)}`}` : ""}</h2>
        <Field label="Report view">
          <Select aria-label="Report view" value={view} onChange={(e) => setView(e.target.value as View)}>
            <option value="daily">Daily (date range)</option>
            <option value="monthly">Monthly (day by day)</option>
            <option value="yearly">Yearly (month by month)</option>
          </Select>
        </Field>
        {view !== "daily" && (
          <Field label="Year">
            <Select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>{years.map((y) => <option key={y} value={y}>{y}</option>)}</Select>
          </Field>
        )}
        {view === "monthly" && (
          <Field label="Month">
            <Select aria-label="Month" value={month} onChange={(e) => setMonth(Number(e.target.value))}>{MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</Select>
          </Field>
        )}
        {view === "daily" && (
          <>
            <Field label="From"><Input type="date" aria-label="From date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
            <Field label="To"><Input type="date" aria-label="To date" value={to} min={from} max={calendarDate} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
          </>
        )}
      </div>
      {error && <Alert>{error}</Alert>}
      {!data ? (loading ? <Spinner /> : null) : (
        <>
          <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Gross sales" value={taka(t!.grossSales)} sub={`${t!.invoices} invoice${t!.invoices === 1 ? "" : "s"}`} />
            <Stat label="Cancellations" value={taka(t!.cancellations)} sub={`${t!.cancelledInvoices} cancelled invoice${t!.cancelledInvoices === 1 ? "" : "s"}`} />
            <Stat label="Sales returns" value={taka(t!.salesReturns)} sub={`${t!.returnCount} return${t!.returnCount === 1 ? "" : "s"}`} />
            <Stat label="Net sales" value={taka(t!.netSales)} tone="good" sub="Gross − cancellations − returns" />
            <Stat label="Due collections" value={taka(t!.dueCollections)} sub="Received on earlier credit sales · not sales" />
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
            <Card className="p-4 xl:col-span-2">
              <p className="mb-3 text-sm font-semibold">Net sales per {data.bucket === "month" ? "month" : "day"}</p>
              <PeriodChart rows={data.rows} onPick={pick} />
              <p className="mt-2 text-xs text-slate-500">{data.bucket === "month" ? "Select a month to see it day by day." : "Select a day to see its full dashboard above."}</p>
            </Card>
            <Card className="xl:col-span-3">
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-3 py-2">{data.bucket === "month" ? "Month" : "Date"}</th>
                      <th className="px-3 py-2 text-right">Invoices</th><th className="px-3 py-2 text-right">Gross sales</th><th className="px-3 py-2 text-right">Cancellations</th>
                      <th className="px-3 py-2 text-right">Sales returns</th><th className="px-3 py-2 text-right">Net sales</th><th className="px-3 py-2 text-right">Due collections</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r) => {
                      const empty = r.invoices === 0 && r.returnCount === 0 && r.cancelledInvoices === 0 && r.dueCollectionReceipts === 0;
                      return (
                        <tr key={r.period} className={cx("cursor-pointer border-t border-slate-100 hover:bg-slate-50", empty && "text-slate-400")} onClick={() => pick(r)}>
                          <td className="whitespace-nowrap px-3 py-1.5">{periodLabel(r.period)}{r.period === calendarDate && <span className="ml-2"><Badge tone="green">TODAY</Badge></span>}</td>
                          <td className="num px-3 py-1.5">{r.invoices || ""}</td>
                          <td className="num px-3 py-1.5">{empty ? "" : money(r.grossSales)}</td>
                          <td className="num px-3 py-1.5">{Number(r.cancellations) ? money(r.cancellations) : ""}</td>
                          <td className="num px-3 py-1.5">{Number(r.salesReturns) ? money(r.salesReturns) : ""}</td>
                          <td className="num px-3 py-1.5 font-medium">{empty ? "" : money(r.netSales)}</td>
                          <td className="num px-3 py-1.5">{Number(r.dueCollections) ? money(r.dueCollections) : ""}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot className="sticky bottom-0 border-t border-slate-300 bg-slate-50 font-semibold">
                    <tr>
                      <td className="px-3 py-2">Total</td><td className="num px-3 py-2">{t!.invoices}</td><td className="num px-3 py-2">{money(t!.grossSales)}</td>
                      <td className="num px-3 py-2">{money(t!.cancellations)}</td><td className="num px-3 py-2">{money(t!.salesReturns)}</td>
                      <td className="num px-3 py-2">{money(t!.netSales)}</td><td className="num px-3 py-2">{money(t!.dueCollections)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </Card>
          </div>
        </>
      )}
    </section>
  );
}

interface Today {
  calendarDate: string; businessDate: string | null;
  branches: { branchId: string; code: string; name: string; businessDate: string; canPost: boolean; message: string | null }[];
  today: PeriodSales;
  paymentMethods: { code: string; name: string; type: string; sales: string; refunds: string; dueCollections: string; net: string }[];
}

/** Today's sales of the user's own branch — all a Salesman sees of the dashboard. */
export function TodaySummary() {
  const { branch } = useAuth();
  const { data, error, reload } = useFetch<Today>(`/dashboard/today${qs({ branchId: branch?.id })}`);
  useLiveReload(reload, 30_000);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const t = data.today;
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">Today&apos;s summary</h1>
        <span className="text-sm text-slate-500">{data.branches.map((b) => b.name).join(", ")} · {dateOnly(data.businessDate ?? data.calendarDate)}</span>
        <Button variant="secondary" className="ml-auto" onClick={reload}>Refresh</Button>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Gross sales" value={taka(t.grossSales)} sub={`${t.invoices} invoice${t.invoices === 1 ? "" : "s"} · paid ${taka(t.paidAtCheckout)} · on credit ${taka(t.creditSales)}`} />
        <Stat label="Returns and cancellations" value={taka(Number(t.salesReturns) + Number(t.cancellations))}
          sub={`${t.returnCount} return${t.returnCount === 1 ? "" : "s"} ${taka(t.salesReturns)} · ${t.cancelledInvoices} cancelled ${taka(t.cancellations)}`} />
        <Stat label="Net sales" value={taka(t.netSales)} tone="good" sub="Gross − cancellations − returns" />
        <Stat label="Due collections received" value={taka(t.dueCollections)} sub={`${t.dueCollectionReceipts} receipt${t.dueCollectionReceipts === 1 ? "" : "s"} · not counted as sales`} />
      </div>
      <Card className="mt-4">
        <p className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">Received today by payment method</p>
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr><th className="px-3 py-2">Payment method</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Refunds</th><th className="px-3 py-2 text-right">Due collections</th><th className="px-3 py-2 text-right">Net received</th></tr>
          </thead>
          <tbody>
            {data.paymentMethods.map((m) => (
              <tr key={m.code} className="border-t border-slate-100">
                <td className="px-3 py-1.5">{m.type === "EMPLOYEE_DUE" ? "Employee due (credit, not money)" : m.name}</td>
                <td className="num px-3 py-1.5">{money(m.sales)}</td><td className="num px-3 py-1.5">{Number(m.refunds) ? `−${money(m.refunds)}` : money(0)}</td>
                <td className="num px-3 py-1.5">{m.type === "EMPLOYEE_DUE" ? "" : money(m.dueCollections)}</td>
                <td className="num px-3 py-1.5 font-semibold">{m.type === "EMPLOYEE_DUE" ? "" : money(m.net)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <p className="mt-3 text-xs text-slate-500">This page shows today only. Figures for other dates, months and years are available to managers and administrators.</p>
    </>
  );
}
