"use client";

import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { BusinessDayNotice } from "@/components/dates";
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, ReasonModal, Spinner, Textarea, useToast } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, taka, titleCase } from "@/lib/format";
import type { BusinessDay, CurrentDay, DaySummary } from "@/lib/types";

const Line = ({ label, value, bold }: { label: string; value: string | number; bold?: boolean }) => (
  <div className={`flex justify-between py-0.5 ${bold ? "border-t border-slate-200 pt-1 font-semibold" : ""}`}>
    <span className="text-slate-600">{label}</span><span className="tabular-nums">{value}</span>
  </div>
);

/** Daily business summary (SRS §34). */
function SummaryView({ s }: { s: DaySummary }) {
  return (
    <div className="grid grid-cols-1 gap-3 text-sm md:grid-cols-2 xl:grid-cols-3">
      <Card className="p-4">
        <p className="mb-2 font-semibold">Sales</p>
        <Line label="Total invoices" value={s.sales.invoices} />
        <Line label="Total sales" value={money(s.sales.totalSales)} />
        {s.sales.byPaymentMethod.map((m) => <Line key={m.code} label={`${m.name}`} value={money(m.amount)} />)}
        <Line label="Sales returns" value={money(s.sales.returns)} />
        <Line label="Total collected amount" value={money(s.sales.collected)} bold />
      </Card>
      <Card className="p-4">
        <p className="mb-2 font-semibold">Employee due</p>
        <Line label="Opening due" value={money(s.employeeDue.openingDue)} />
        <Line label="New due" value={money(s.employeeDue.newDue)} />
        <Line label="Due collection" value={money(s.employeeDue.dueCollection)} />
        <Line label="Salary settlement" value={money(s.employeeDue.salarySettlement)} />
        <Line label="Returns / adjustments" value={money(s.employeeDue.returnsAndAdjustments)} />
        <Line label="Closing due" value={money(s.employeeDue.closingDue)} bold />
      </Card>
      <Card className="p-4">
        <p className="mb-2 font-semibold">Cash</p>
        <Line label="Opening balance (carried forward)" value={money(s.cash.openingCash)} />
        <Line label="Cash receipts" value={money(s.cash.cashInflow)} />
        <Line label="Cash payments" value={money(s.cash.cashOutflow)} />
        <Line label="Expected closing cash" value={money(s.cash.expectedClosingCash)} bold />
        {s.cash.actualClosingCash !== null && <Line label="Actual closing cash" value={money(s.cash.actualClosingCash)} />}
        {s.cash.difference !== null && <Line label="Difference" value={money(s.cash.difference)} />}
        {s.cash.breakdown.length > 0 && (
          <div className="mt-2 border-t border-dashed border-slate-200 pt-2 text-xs text-slate-500">
            {s.cash.breakdown.map((b) => <div key={`${b.source}-${b.direction}`} className="flex justify-between"><span>{titleCase(b.source)} ({b.direction.toLowerCase()})</span><span className="tabular-nums">{money(b.amount)}</span></div>)}
          </div>
        )}
      </Card>
      <Card className="p-4">
        <p className="mb-2 font-semibold">Purchasing</p>
        <Line label="Purchase amount" value={money(s.purchasing.purchaseAmount)} />
        <Line label="Purchase payment" value={money(s.purchasing.purchasePayment)} />
        <Line label="Purchase returns" value={money(s.purchasing.purchaseReturns)} />
        <Line label="Vendor due" value={money(s.purchasing.vendorDue)} bold />
      </Card>
      <Card className="p-4">
        <p className="mb-2 font-semibold">Expenses</p>
        {s.expenses.byCategory.length === 0 && <p className="text-slate-500">No expenses.</p>}
        {s.expenses.byCategory.map((e) => <Line key={e.category} label={e.category} value={money(e.amount)} />)}
        <Line label="Total expenses" value={money(s.expenses.total)} bold />
      </Card>
      <Card className="p-4">
        <p className="mb-2 font-semibold">Inventory (at cost)</p>
        <Line label="Opening stock" value={money(s.inventory.openingStock)} />
        <Line label="Stock received" value={money(s.inventory.stockReceived)} />
        <Line label="Transferred in / out" value={`${money(s.inventory.transferIn)} / ${money(s.inventory.transferOut)}`} />
        <Line label="Stock sold" value={money(s.inventory.stockSold)} />
        <Line label="Returns in / to vendor" value={`${money(s.inventory.saleReturns)} / ${money(s.inventory.purchaseReturns)}`} />
        <Line label="Adjustments" value={money(s.inventory.adjustments)} />
        <Line label="Closing stock" value={money(s.inventory.closingStock)} bold />
      </Card>
    </div>
  );
}

function DayClose({ branchId }: { branchId: string }) {
  const { can, branch } = useAuth();
  const toast = useToast();
  const current = useFetch<CurrentDay>(`/day-close/current${qs({ branchId })}`);
  const [openingCash, setOpeningCash] = useState("");
  const [openingNote, setOpeningNote] = useState("");
  const [actualCash, setActualCash] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [viewId, setViewId] = useState<string | null>(null);
  const [reopenId, setReopenId] = useState<string | null>(null);
  const viewed = useFetch<BusinessDay>(viewId ? `/day-close/${viewId}` : null);
  const d = current.data;
  const refresh = () => { current.reload(); setVersion((v) => v + 1); };

  const run = async (fn: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      toast(message);
      setActualCash("");
      setNote("");
      setOpeningCash("");
      setOpeningNote("");
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (current.error) return <Alert>{current.error}</Alert>;
  if (!d) return <Spinner />;
  const s = d.openDay?.summary;
  const expected = Number(s?.cash.expectedClosingCash ?? 0);
  const diff = actualCash === "" ? null : Number(actualCash) - expected;
  const firstDay = d.suggestedOpeningCash === null;
  const initialBalance = firstDay && Number(openingCash || 0) > 0;

  return (
    <>
      <PageHeader title="Daily Closing" description={`${branch?.name} — open the day, reconcile cash, then close and lock the business date.`} />
      {error && <div className="mb-3"><Alert>{error}</Alert></div>}

      {d.openDay && d.status.state !== "OPEN" && <div className="mb-3"><BusinessDayNotice status={d.status} canManage={false} /></div>}
      {d.openDay && d.status.backdated && <div className="mb-3"><BusinessDayNotice status={d.status} canManage={false} /></div>}

      {!d.openDay ? (
        <Card className="mb-4 p-5">
          <p className="text-base font-semibold">{d.status.state === "CLOSED" ? `Today's business day (${dateOnly(d.today)}) is closed` : "No business day is open yet today"}</p>
          <p className="mt-1 text-sm text-slate-500">
            {d.lastClosed ? `Last closed day: ${dateOnly(d.lastClosed.businessDate)}${d.lastClosed.autoClosed ? " (ended by the date change, not counted)" : ""}.` : "This branch has no business day yet."}{" "}
            {d.status.state === "CLOSED"
              ? "Transactions can be posted again from tomorrow, or after an authorised reopen (see the history below)."
              : `The day of ${dateOnly(d.today)} opens by itself with the first transaction and carries the previous closing balance forward — opening it here is optional.`}
          </p>
          {d.status.state === "CLOSED" ? null : can("day_close.open") ? (
            <div className="mt-4 space-y-3">
              {firstDay ? (
                <Alert tone="blue">
                  This is the branch&apos;s first business day, so there is no closing balance to carry forward: the cashbook opens at ৳0.00.
                  {can("cash.movement") ? " If cash is already in the drawer, record it below as the initial balance with an explanation." : " A user with the cash movement permission can record an initial balance."}
                </Alert>
              ) : (
                <Alert tone="green">
                  Opening cash balance <b>৳{money(d.suggestedOpeningCash)}</b> — carried forward automatically from the {d.lastClosed?.autoClosed ? "book balance" : "counted closing"} of {dateOnly(d.lastClosed?.businessDate)}{d.lastClosed?.autoClosed ? " (that day was not counted)" : ""}. Nothing needs to be entered.
                </Alert>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Business date"><Input value={dateOnly(d.today)} disabled className="w-40" /></Field>
                {firstDay && can("cash.movement") && (
                  <>
                    <Field label="Initial cash balance (৳, optional)">
                      <Input type="number" min={0} step="0.01" className="w-44 text-right" placeholder="0.00" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} />
                    </Field>
                    {initialBalance && (
                      <Field label="Where does this cash come from?" required className="min-w-64 flex-1">
                        <Input value={openingNote} maxLength={500} onChange={(e) => setOpeningNote(e.target.value)} placeholder="e.g. Float handed over by head office" />
                      </Field>
                    )}
                  </>
                )}
                <Button loading={busy} disabled={initialBalance && openingNote.trim().length < 3}
                  onClick={() => run(() => api.post("/day-close/open", {
                    branchId, ...(initialBalance ? { openingCash: Number(openingCash).toFixed(2), openingNote: openingNote.trim() } : {}),
                  }), "Business day opened")}>Open business day</Button>
              </div>
            </div>
          ) : <div className="mt-3"><Alert tone="amber">You do not have permission to open the day.</Alert></div>}
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <Badge tone="green">OPEN</Badge>
            <span className="text-base font-semibold">Business date {dateOnly(d.openDay.businessDate)}</span>
            <span className="text-sm text-slate-500">opened {dateTime(d.openDay.openedAt)}</span>
            {d.openDay.autoOpened && <Badge tone="slate">Opened automatically</Badge>}
            {d.openDay.backdated && <Badge tone="amber">BACKDATED</Badge>}
            {d.openDay.reopenCount > 0 && <Badge tone="amber">{`Reopened ${d.openDay.reopenCount}×`}</Badge>}
            <Button size="sm" variant="secondary" className="ml-auto" onClick={() => current.reload()}>Refresh</Button>
          </div>
          {s && <SummaryView s={s} />}
          <Card className="mt-4 p-5">
            <p className="text-base font-semibold">Close the day</p>
            <div className="mt-2 space-y-2">
              {d.openSessions.length > 0 && (
                <Alert tone="amber">
                  {d.openSessions.length} cashier session{d.openSessions.length > 1 ? "s are" : " is"} still open ({d.openSessions.map((x) => x.user.name).join(", ")}).
                  Each open till must be counted and closed in Cashbook → Cashier tills first.
                </Alert>
              )}
              {s && (s.pending.expenses + s.pending.adjustments + s.pending.transfersToReceive + s.pending.transfersToDispatch > 0) && (
                <Alert tone="blue">
                  Pending items (not blocking): {s.pending.expenses} expense(s) awaiting approval, {s.pending.adjustments} stock adjustment(s) awaiting approval,
                  {" "}{s.pending.transfersToReceive} transfer(s) to receive, {s.pending.transfersToDispatch} transfer(s) to dispatch.
                </Alert>
              )}
            </div>
            {can("day_close.close") ? (
              <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-4">
                <Field label="Expected closing cash"><Input value={money(expected)} disabled className="text-right" /></Field>
                <Field label="Counted cash (৳)" required>
                  <Input type="number" min={0} step="0.01" className="text-right" value={actualCash} onChange={(e) => setActualCash(e.target.value)} />
                </Field>
                <Field label="Difference">
                  <Input disabled className={`text-right font-semibold ${diff !== null && diff !== 0 ? "text-red-700" : ""}`} value={diff === null ? "" : money(diff)} />
                </Field>
                <div className="flex items-end">
                  <Button className="w-full" loading={busy} disabled={actualCash === "" || d.openSessions.length > 0 || (diff !== 0 && note.trim().length < 3)}
                    onClick={() => run(() => api.post("/day-close/close", { branchId, actualCash: Number(actualCash).toFixed(2), differenceNote: note || undefined }), "Day closed and locked")}>
                    Close &amp; lock day
                  </Button>
                </div>
                <Field label="Explanation of difference" required={diff !== null && diff !== 0} className="md:col-span-4" hint="Required when counted cash differs from expected. The variance is posted to Cash Short / Over, and the counted amount becomes tomorrow's opening balance.">
                  <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
                </Field>
              </div>
            ) : <div className="mt-3"><Alert tone="amber">You do not have permission to close the day.</Alert></div>}
          </Card>
        </>
      )}

      <p className="mb-2 mt-6 text-sm font-semibold">Business day history</p>
      <DataTable<BusinessDay>
        url="/day-close"
        query={{ branchId }}
        searchable={false}
        reloadKey={version}
        onRowClick={(r) => setViewId(r.id)}
        columns={[
          { key: "businessDate", header: "Business date", render: (r) => <span className="font-medium">{dateOnly(r.businessDate)}</span> },
          { key: "status", header: "Status", render: (r) => <span className="flex flex-wrap gap-1"><Badge>{r.status}</Badge>{r.autoClosed && <Badge tone="amber">NOT COUNTED</Badge>}{r.backdated && r.status === "OPEN" && <Badge tone="amber">BACKDATED</Badge>}</span> },
          { key: "openingCash", header: "Opening cash", align: "right", render: (r) => money(r.openingCash) },
          { key: "expectedCash", header: "Expected", align: "right", render: (r) => (r.status === "CLOSED" ? money(r.expectedCash) : "") },
          { key: "actualCash", header: "Counted", align: "right", render: (r) => (r.actualCash === null ? (r.autoClosed ? <span className="text-xs text-amber-700">not counted</span> : "") : money(r.actualCash)) },
          { key: "difference", header: "Difference", align: "right", render: (r) => (r.difference === null ? "" : <span className={Number(r.difference) === 0 ? "" : "font-semibold text-red-700"}>{money(r.difference)}</span>) },
          { key: "closedAt", header: "Closed", render: (r) => dateTime(r.closedAt) },
          { key: "reopenCount", header: "Reopened", align: "center", render: (r) => (r.reopenCount ? `${r.reopenCount}×` : "") },
          {
            key: "_a", header: "", align: "right",
            render: (r) => r.status === "CLOSED" && can("day_close.reopen")
              ? <Button size="sm" variant="secondary" onClick={(e) => { e.stopPropagation(); setReopenId(r.id); }}>Reopen</Button> : null,
          },
        ]}
      />

      <Modal open={!!viewId} title={viewed.data ? `Business day ${dateOnly(viewed.data.businessDate)} — ${taka(viewed.data.actualCash ?? viewed.data.expectedCash)} cash` : "Business day"}
        onClose={() => setViewId(null)} size="xl" footer={<Button variant="secondary" onClick={() => window.print()}>Print summary</Button>}>
        {viewed.loading || !viewed.data ? <Spinner /> : (
          <div className="print-area space-y-3">
            <p className="text-sm font-semibold">{viewed.data.branch?.name} · Daily Business Summary · {dateOnly(viewed.data.businessDate)} · {viewed.data.status}</p>
            {viewed.data.differenceNote && <Alert tone="amber">Cash difference note: {viewed.data.differenceNote}</Alert>}
            {viewed.data.reopenReason && <Alert tone="blue">Reopened: {viewed.data.reopenReason}</Alert>}
            {viewed.data.summary ? <SummaryView s={viewed.data.summary} /> : <p className="text-sm text-slate-500">No summary stored.</p>}
          </div>
        )}
      </Modal>
      <ReasonModal open={!!reopenId} title="Reopen business day" label="Reason for reopening (audited)" danger minLength={5} confirmLabel="Reopen day" onClose={() => setReopenId(null)}
        onConfirm={async (reason) => {
          try {
            await api.post(`/day-close/${reopenId}/reopen`, { reason });
            toast("Business day reopened");
            refresh();
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

export default function DayClosePage() {
  return <Require any={["day_close.view"]}><NeedBranch>{(branchId) => <DayClose branchId={branchId} />}</NeedBranch></Require>;
}
