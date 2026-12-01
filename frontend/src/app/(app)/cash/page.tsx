"use client";

import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, FormModal, useFetch, useOptions } from "@/components/data";
import { BusinessDayNotice } from "@/components/dates";
import { Alert, Badge, Button, Card, DateRange, Field, Input, Modal, PageHeader, Spinner, Stat, Tabs, Textarea, useToast } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, monthStart, taka, today } from "@/lib/format";
import type { Account, BusinessDay, Cashbook, CashSession } from "@/lib/types";

interface Movement {
  id: string; movementNo: string; direction: "IN" | "OUT"; amount: string; description: string | null; businessDate: string;
  contraAccount: { code: string; name: string };
}

const OPENING_SOURCE: Record<string, string> = {
  CARRIED_FORWARD: "Carried forward automatically from the closing of",
  INITIAL_BALANCE: "Initial balance recorded when the branch was first opened",
  NONE: "First business day of the branch — nothing to carry forward",
};

/** One business day of the cashbook: opening balance, every receipt and payment, closing balance. */
function DayBook({ branchId, date, onDate, version }: { branchId: string; date: string; onDate: (d: string) => void; version: number }) {
  const { data, error, reload } = useFetch<Cashbook>(`/cashbook${qs({ branchId, date: date || undefined, v: version })}`);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const d = data.day;
  if (!d) {
    return <Alert tone="amber">{date ? `No business day exists for ${dateOnly(date)} at this branch — nothing was posted on that date.` : "This branch has no business day yet. The first one opens by itself with the first transaction."}</Alert>;
  }
  const closed = d.status === "CLOSED";
  const counted = closed && d.countedCash !== null;
  return (
    <>
      {!date && data.status.state !== "OPEN" && <div className="no-print mb-3"><BusinessDayNotice status={data.status} canManage={false} /></div>}
      {!date && data.status.backdated && <div className="no-print mb-3"><BusinessDayNotice status={data.status} canManage={false} /></div>}
      <div className="no-print mb-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" disabled={!d.previousDate} onClick={() => d.previousDate && onDate(d.previousDate)}>← Previous day</Button>
        <Input type="date" aria-label="Business date" className="w-44 py-1.5" value={d.businessDate} max={data.today} onChange={(e) => onDate(e.target.value)} />
        <Button size="sm" variant="secondary" disabled={!d.nextDate} onClick={() => d.nextDate && onDate(d.nextDate)}>Next day →</Button>
        {date && <Button size="sm" variant="ghost" onClick={() => onDate("")}>Current day</Button>}
        <Badge tone={closed ? "slate" : "green"}>{closed ? "CLOSED" : "OPEN"}</Badge>
        {d.autoClosed && <Badge tone="amber">NOT COUNTED</Badge>}
        {d.backdated && !closed && <Badge tone="amber">BACKDATED</Badge>}
        <Button size="sm" variant="secondary" className="ml-auto" onClick={reload}>Refresh</Button>
        <Button size="sm" variant="secondary" onClick={() => window.print()}>Print</Button>
      </div>

      <div className="print-area">
        <p className="mb-2 hidden text-sm font-semibold print:block">{data.branch.name} · Cashbook · {dateOnly(d.businessDate)}</p>
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Opening balance" value={taka(d.openingBalance)}
            sub={`${OPENING_SOURCE[d.openingSource]}${d.openingSource === "CARRIED_FORWARD" && d.carriedFrom ? ` ${dateOnly(d.carriedFrom)}${d.openingVerified ? " (counted)" : " (book balance — that day was not counted)"}` : ""}`} />
          <Stat label="Cash receipts" value={taka(d.receipts)} tone="good" sub="Cash sales, cash due collections, other cash in" />
          <Stat label="Cash payments" value={taka(d.payments)} tone={Number(d.payments) > 0 ? "bad" : undefined} sub="Refunds, expenses, vendor payments, other cash out" />
          <Stat label={counted ? "Closing balance (counted)" : closed ? "Closing balance (book — not counted)" : "Closing balance so far"} value={taka(counted ? d.countedCash : d.closingBalance)}
            sub={counted
              ? `Expected ${money(d.closingBalance)}${d.difference !== null && Number(d.difference) !== 0 ? ` · difference ${money(d.difference)}` : " · no difference"}`
              : closed ? "The day ended with the date change; no cash count was recorded" : "Opening + receipts − payments"} />
        </div>
        {closed && d.differenceNote && <div className="mb-3"><Alert tone="amber">Cash difference note: {d.differenceNote}</Alert></div>}

        <Card>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Time</th><th className="px-3 py-2">Entry</th><th className="px-3 py-2">Reference</th>
                  <th className="px-3 py-2">Details</th><th className="px-3 py-2 text-right">Receipt</th><th className="px-3 py-2 text-right">Payment</th>
                  <th className="px-3 py-2 text-right">Balance</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-slate-100 bg-slate-50/60 font-medium">
                  <td className="px-3 py-2" /><td className="px-3 py-2" colSpan={3}>Opening balance</td>
                  <td /><td /><td className="num px-3 py-2">{money(d.openingBalance)}</td>
                </tr>
                {data.entries.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-slate-500">No cash has moved on this business day.</td></tr>}
                {data.entries.map((e) => (
                  <tr key={e.id} className="border-b border-slate-100">
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-500">{dateTime(e.createdAt)}</td>
                    <td className="px-3 py-2">{e.label}</td>
                    <td className="px-3 py-2 font-medium">{e.referenceNo ?? ""}</td>
                    <td className="px-3 py-2 text-slate-600">{e.description ?? ""}{e.userName ? <span className="text-xs text-slate-400"> · {e.userName}</span> : null}</td>
                    <td className="num px-3 py-2 text-emerald-700">{e.receipt ? money(e.receipt) : ""}</td>
                    <td className="num px-3 py-2 text-red-700">{e.payment ? money(e.payment) : ""}</td>
                    <td className="num px-3 py-2 font-semibold">{money(e.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t-2 border-slate-200 bg-slate-50 font-semibold">
                <tr>
                  <td colSpan={4} className="px-3 py-2 text-right">Closing balance = opening + receipts − payments</td>
                  <td className="num px-3 py-2">{money(d.receipts)}</td><td className="num px-3 py-2">{money(d.payments)}</td><td className="num px-3 py-2">{money(d.closingBalance)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>

        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Card className="p-4 text-sm">
            <p className="mb-2 font-semibold">By type of entry</p>
            {data.bySource.length === 0 && <p className="text-slate-500">Nothing yet.</p>}
            {data.bySource.map((s) => (
              <div key={`${s.sourceType}-${s.direction}`} className="flex justify-between py-0.5">
                <span>{s.label} <span className="text-xs text-slate-500">({s.count})</span></span>
                <span className={`tabular-nums ${s.direction === "IN" ? "text-emerald-700" : "text-red-700"}`}>{s.direction === "IN" ? "+" : "−"}{money(s.amount)}</span>
              </div>
            ))}
            <p className="mt-2 text-xs text-slate-500">Bank and card payments are not part of the cashbook: they never change the physical cash balance.</p>
          </Card>
          {data.reconciliation && (
            <Card className="p-4 text-sm">
              <p className="mb-2 font-semibold">Reconciliation with the general ledger <Badge tone={data.reconciliation.reconciled ? "green" : "red"}>{data.reconciliation.reconciled ? "Reconciled" : "Difference"}</Badge></p>
              <div className="flex justify-between py-0.5"><span>Cashbook balance</span><span className="tabular-nums">{money(data.reconciliation.cashbookBalance)}</span></div>
              <div className="flex justify-between py-0.5"><span>Cash accounts in the general ledger</span><span className="tabular-nums">{money(data.reconciliation.generalLedger)}</span></div>
              <p className="mt-2 text-xs text-slate-500">Counting and closing the day is done in Daily Closing; the counted amount becomes the next day&apos;s opening balance automatically.</p>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}

function CloseSessionModal({ session, onClose, onDone }: { session: CashSession | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [actual, setActual] = useState("");
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!session) return null;
  const expected = Number(session.openingCash) + Number(session.cashIn) - Number(session.cashOut);
  const diff = actual === "" ? null : Number(actual) - expected;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/cash-sessions/${session.id}/close`, { actualCash: Number(actual || 0).toFixed(2), remarks: remarks || undefined });
      toast("Till closed");
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title="Count and close till" onClose={onClose} size="sm" footer={
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={actual === "" || (diff !== 0 && remarks.trim().length < 3)} onClick={submit}>Close till</Button></>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <div className="space-y-1 rounded-md bg-slate-50 p-3 text-sm">
          <div className="flex justify-between"><span>Float</span><span className="tabular-nums">{money(session.openingCash)}</span></div>
          <div className="flex justify-between"><span>Cash received</span><span className="tabular-nums">+{money(session.cashIn)}</span></div>
          <div className="flex justify-between"><span>Cash paid out</span><span className="tabular-nums">−{money(session.cashOut)}</span></div>
          <div className="flex justify-between border-t border-slate-200 pt-1 font-semibold"><span>Expected in till</span><span className="tabular-nums">{money(expected)}</span></div>
        </div>
        <Field label="Counted cash (৳)" required>
          <Input autoFocus type="number" min={0} step="0.01" className="text-right" value={actual} onChange={(e) => setActual(e.target.value)} />
        </Field>
        {diff !== null && (
          <div className={`flex justify-between rounded-md px-3 py-2 text-sm font-semibold ${diff === 0 ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-800"}`}>
            <span>{diff === 0 ? "Balanced" : diff < 0 ? "Short" : "Over"}</span><span className="tabular-nums">{money(Math.abs(diff))}</span>
          </div>
        )}
        <Field label="Explanation" required={diff !== null && diff !== 0} hint="Required when the counted cash differs from the expected amount.">
          <Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} maxLength={500} />
        </Field>
      </div>
    </Modal>
  );
}

/** Optional per-person tills. Selling never needs one; a till only lets its holder count their own drawer. */
function Tills({ branchId, version, onChange }: { branchId: string; version: number; onChange: () => void }) {
  const { can, profile } = useAuth();
  const toast = useToast();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [float, setFloat] = useState("");
  const [closing, setClosing] = useState<CashSession | null>(null);
  const mine = useFetch<{ session: CashSession | null }>(can("cash.session") ? `/cash-sessions/current${qs({ branchId, v: version })}` : null);
  const open = async () => {
    try {
      await api.post("/cash-sessions/open", { branchId, openingCash: Number(float || 0).toFixed(2) });
      toast("Till opened");
      setFloat("");
      onChange();
    } catch (e) {
      toast(errorMessage(e), "red");
    }
  };
  return (
    <>
      <div className="mb-3"><Alert tone="blue">Tills are optional. Invoices and due collections are recorded in the cashbook whether or not anyone has a till open. An open till must be counted and closed before the business day can be closed.</Alert></div>
      {can("cash.session") && mine.data && !mine.data.session && (
        <Card className="mb-3 flex flex-wrap items-end gap-2 p-4">
          <Field label="Open a till for myself — float (৳)"><Input type="number" min={0} step="0.01" className="w-44 text-right" placeholder="0.00" value={float} onChange={(e) => setFloat(e.target.value)} /></Field>
          <Button variant="secondary" onClick={open}>Open till</Button>
        </Card>
      )}
      <DataTable<CashSession>
        url="/cash-sessions"
        query={{ branchId, from, to }}
        searchable={false}
        reloadKey={version}
        empty="No tills were opened in this period."
        filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
        columns={[
          { key: "businessDate", header: "Date", render: (s) => dateOnly(s.businessDate) },
          { key: "user", header: "Holder", render: (s) => s.user?.name ?? "" },
          { key: "openingCash", header: "Float", align: "right", render: (s) => money(s.openingCash) },
          { key: "cashIn", header: "Cash in", align: "right", render: (s) => money(s.cashIn) },
          { key: "cashOut", header: "Cash out", align: "right", render: (s) => money(s.cashOut) },
          { key: "expectedCash", header: "Expected", align: "right", render: (s) => money(s.expectedCash) },
          { key: "actualCash", header: "Counted", align: "right", render: (s) => (s.actualCash === null ? "—" : money(s.actualCash)) },
          { key: "difference", header: "Difference", align: "right", render: (s) => (s.difference === null ? "" : <span className={Number(s.difference) === 0 ? "" : "font-semibold text-red-700"}>{money(s.difference)}</span>) },
          { key: "status", header: "Status", render: (s) => <Badge>{s.status}</Badge> },
          {
            key: "_a", header: "", align: "right",
            render: (s) => s.status === "OPEN" && can("cash.session") && (s.userId === profile.user.id || can("day_close.close"))
              ? <Button size="sm" variant="secondary" onClick={() => setClosing(s)}>Count &amp; close</Button> : null,
          },
        ]}
      />
      <CloseSessionModal key={closing?.id ?? "none"} session={closing} onClose={() => setClosing(null)} onDone={onChange} />
    </>
  );
}

function CashbookPage({ branchId }: { branchId: string }) {
  const { can, branch } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState<"book" | "days" | "movements" | "tills">("book");
  const [date, setDate] = useState("");
  const [version, setVersion] = useState(0);
  const [moving, setMoving] = useState(false);
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const accounts = useOptions<Account>(can("cash.movement") ? "/accounting/accounts?status=ACTIVE" : null, (a) => `${a.code} ${a.name}`);
  const refresh = () => setVersion((v) => v + 1);

  return (
    <>
      <PageHeader title="Cashbook" description={`${branch?.name ?? ""} — physical cash only. Each day opens by itself with the previous day's closing balance (the counted cash, or the book balance if that day was not counted); bank and card payments do not appear here.`}
        actions={can("cash.movement") && <Button variant="secondary" onClick={() => setMoving(true)}>+ Cash movement</Button>} />
      <Tabs
        tabs={[{ key: "book", label: "Cashbook" }, { key: "days", label: "Daily balances" }, { key: "movements", label: "Cash movements" }, { key: "tills", label: "Cashier tills (optional)" }]}
        value={tab} onChange={setTab} />

      {tab === "book" && <DayBook branchId={branchId} date={date} onDate={setDate} version={version} />}

      {tab === "days" && (
        <DataTable<BusinessDay>
          url="/cashbook/days"
          query={{ branchId }}
          searchable={false}
          reloadKey={version}
          empty="No business day has been opened yet."
          onRowClick={(r) => { setDate(r.businessDate); setTab("book"); }}
          columns={[
            { key: "businessDate", header: "Business date", render: (r) => <span className="font-medium text-brand-800">{dateOnly(r.businessDate)}</span> },
            { key: "status", header: "Status", render: (r) => <span className="flex flex-wrap gap-1"><Badge>{r.status}</Badge>{r.autoClosed && <Badge tone="amber">NOT COUNTED</Badge>}{r.backdated && r.status === "OPEN" && <Badge tone="amber">BACKDATED</Badge>}</span> },
            { key: "openingCash", header: "Opening balance", align: "right", render: (r) => money(r.openingCash) },
            { key: "cashIn", header: "Receipts", align: "right", render: (r) => (r.status === "CLOSED" ? money(r.cashIn) : "in progress") },
            { key: "cashOut", header: "Payments", align: "right", render: (r) => (r.status === "CLOSED" ? money(r.cashOut) : "") },
            { key: "expectedCash", header: "Closing balance", align: "right", render: (r) => (r.status === "CLOSED" ? money(r.expectedCash) : "") },
            { key: "actualCash", header: "Counted", align: "right", render: (r) => (r.actualCash === null ? (r.autoClosed ? <span className="text-xs text-amber-700">not counted</span> : "") : <span className="font-semibold">{money(r.actualCash)}</span>) },
            { key: "difference", header: "Difference", align: "right", render: (r) => (r.difference === null ? "" : <span className={Number(r.difference) === 0 ? "" : "font-semibold text-red-700"}>{money(r.difference)}</span>) },
          ]}
        />
      )}

      {tab === "movements" && (
        <DataTable<Movement>
          url="/cash-movements"
          query={{ branchId, from, to }}
          searchable={false}
          reloadKey={version}
          filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
          empty="No manual cash movements."
          columns={[
            { key: "businessDate", header: "Date", render: (m) => dateOnly(m.businessDate) },
            { key: "movementNo", header: "Reference", render: (m) => <span className="font-medium">{m.movementNo}</span> },
            { key: "direction", header: "Direction", render: (m) => <Badge tone={m.direction === "IN" ? "green" : "amber"}>{m.direction === "IN" ? "CASH IN" : "CASH OUT"}</Badge> },
            { key: "contra", header: "Against account", render: (m) => `${m.contraAccount?.code} ${m.contraAccount?.name}` },
            { key: "description", header: "Description", render: (m) => m.description ?? "" },
            { key: "amount", header: "Amount", align: "right", render: (m) => <span className="font-semibold">{money(m.amount)}</span> },
          ]}
        />
      )}

      {tab === "tills" && <Tills branchId={branchId} version={version} onChange={refresh} />}

      <FormModal open={moving} title="Manual cash movement" submitLabel="Post movement"
        fields={[
          { name: "direction", label: "Direction", type: "select", required: true, default: "OUT", options: [{ value: "IN", label: "Cash received (in)" }, { value: "OUT", label: "Cash paid out" }] },
          { name: "amount", label: "Amount (৳)", type: "money", required: true },
          { name: "contraAccountId", label: "Against account", type: "select", options: accounts, required: true, span: 2, hint: "e.g. Bank Account for a deposit, Opening Balance Equity for owner funding, Other Income for other receipts" },
          { name: "description", label: "Description", type: "textarea", required: true },
        ]}
        onClose={() => setMoving(false)}
        onSubmit={async (v) => {
          await api.post("/cash-movements", { branchId, direction: v.direction, amount: Number(v.amount || 0).toFixed(2), contraAccountId: v.contraAccountId, description: String(v.description ?? "") });
          toast("Cash movement posted");
          refresh();
        }} />
    </>
  );
}

export default function CashPage() {
  // Keyed by branch so the day being viewed never carries over to another branch.
  return <Require any={["cash.view"]}><NeedBranch>{(branchId) => <CashbookPage key={branchId} branchId={branchId} />}</NeedBranch></Require>;
}
