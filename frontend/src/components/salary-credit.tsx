"use client";

import { useEffect, useRef } from "react";
import { useFetch } from "@/components/data";
import { Alert, Badge, Card, cx, Table } from "@/components/ui";
import { dateOnly, dateTime, money } from "@/lib/format";
import type { SalaryCreditSummary, SalaryCreditUsageRow } from "@/lib/types";

/** Fetches /employees/:id/salary-credit for the given employee (null = disabled). */
export function useSalaryCredit(employeeId: string | null | undefined) {
  return useFetch<SalaryCreditSummary>(employeeId ? `/employees/${employeeId}/salary-credit` : null);
}

/** Compact pill shown next to an employee at the POS; nothing when ineligible. */
export function SalaryCreditStrip({ summary }: { summary: SalaryCreditSummary | null | undefined }) {
  if (!summary || !summary.salaryCreditEnabled || !summary.currentCycle) {
    return (
      <div className="rounded-md border border-slate-200 bg-slate-50 p-2 text-xs text-slate-600">
        Salary Credit not enabled for this employee.
      </div>
    );
  }
  const c = summary.currentCycle;
  const used = Number(c.used);
  const allowance = Number(c.allowance);
  const pct = allowance > 0 ? Math.min(100, Math.round((used / allowance) * 100)) : 0;
  const availZero = Number(c.available) <= 0;
  return (
    <div className={cx("rounded-md border p-2 text-xs", availZero ? "border-amber-200 bg-amber-50 text-amber-900" : "border-indigo-200 bg-indigo-50 text-indigo-900")}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-semibold">Salary Credit · cycle {dateOnly(c.cycleStart)} – {dateOnly(c.cycleEnd)}</span>
        <span>{Number(summary.salaryCreditPercentage)}% of salary = ৳{money(c.allowance)}</span>
      </div>
      <div className="mt-1 grid grid-cols-3 gap-2">
        <span>Allowance <b className="block tabular-nums">৳{money(c.allowance)}</b></span>
        <span>Used <b className="block tabular-nums">৳{money(c.used)}</b></span>
        <span>Available <b className={cx("block tabular-nums", availZero ? "text-amber-800" : "text-indigo-800")}>৳{money(c.available)}</b></span>
      </div>
      <div className="mt-1 h-1.5 w-full rounded bg-indigo-100">
        <div className="h-1.5 rounded bg-indigo-600" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/**
 * Panel for the Employee profile — current cycle, pending deduction, and the 24-month history.
 * Visually distinct from the Ordinary Due panel; its figures are NEVER summed with Ordinary Due.
 */
export function SalaryCreditPanel({ employeeId, reloadKey }: { employeeId: string; reloadKey?: unknown }) {
  const { data, error, reload } = useSalaryCredit(employeeId);
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) { firstLoad.current = false; return; }
    reload();
  }, [reloadKey, reload]);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <p className="p-3 text-sm text-slate-500">Loading salary credit…</p>;
  const c = data.currentCycle;
  const monthlyAllowance = Number(data.salaryAmount) * Number(data.salaryCreditPercentage) / 100;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 rounded-md border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
        <span className="font-semibold">Salary Credit</span>
        {data.salaryCreditEnabled ? (
          <>
            <span>Monthly allowance <b className="tabular-nums">৳{money(monthlyAllowance)}</b> ({Number(data.salaryCreditPercentage)}% of salary)</span>
            {c ? (
              <>
                <span>Current cycle <b>{dateOnly(c.cycleStart)} – {dateOnly(c.cycleEnd)}</b></span>
                <span>Available this cycle <b className="text-lg tabular-nums">৳{money(c.available)}</b></span>
              </>
            ) : <span className="italic">No cycle open for today.</span>}
            {Number(data.pendingDeduction) > 0 && (
              <span>Pending for payroll <b className="tabular-nums">৳{money(data.pendingDeduction)}</b></span>
            )}
          </>
        ) : (
          <span>Not enabled for this employee. Enable to let them use Salary Credit at the POS.</span>
        )}
      </div>
      <Card>
        <p className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">Cycle history (last 24)</p>
        <Table
          rows={data.history}
          rowKey={(r) => r.id}
          empty="No cycles yet."
          columns={[
            { key: "cycleStart", header: "Cycle", render: (r) => `${dateOnly(r.cycleStart)} – ${dateOnly(r.cycleEnd)}` },
            { key: "allowance", header: "Allowance", align: "right", render: (r) => money(r.allowance) },
            { key: "used", header: "Used", align: "right", render: (r) => money(r.used) },
            { key: "pending", header: "Pending for payroll", align: "right", render: (r) => (Number(r.pendingDeduction) > 0 ? <span className="font-semibold text-amber-700">{money(r.pendingDeduction)}</span> : money(r.pendingDeduction)) },
            { key: "status", header: "Status", render: (r) => <Badge>{r.status}</Badge> },
            { key: "closedAt", header: "Closed", render: (r) => (r.closedAt ? dateTime(r.closedAt) : "") },
          ]}
        />
      </Card>
    </div>
  );
}

const USAGE_TYPE: Record<string, { label: string; tone: "amber" | "green" | "blue" | "slate" | "red" }> = {
  PURCHASE: { label: "Salary Credit purchase", tone: "amber" },
  RETURN_REVERSAL: { label: "Salary Credit return", tone: "green" },
};

/** Separate "Salary Credit usage" list for the Employee profile — distinct rows from the Due ledger. */
export function SalaryCreditUsageTable({ employeeId, reloadKey }: { employeeId: string; reloadKey?: unknown }) {
  const { data, error, reload } = useFetch<SalaryCreditUsageRow[]>(`/employees/${employeeId}/salary-credit/usage`);
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) { firstLoad.current = false; return; }
    reload();
  }, [reloadKey, reload]);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <p className="p-3 text-sm text-slate-500">Loading…</p>;
  return (
    <Card>
      <p className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">Salary Credit usage</p>
      <Table<SalaryCreditUsageRow>
        rows={data}
        rowKey={(r) => r.id}
        empty="No Salary Credit activity yet."
        columns={[
          { key: "businessDate", header: "Date", render: (r) => dateOnly(r.businessDate) },
          { key: "type", header: "Type", render: (r) => {
            const k = USAGE_TYPE[r.type] ?? { label: r.type, tone: "slate" as const };
            return <Badge tone={k.tone}>{k.label}</Badge>;
          } },
          { key: "invoice", header: "Invoice / return", render: (r) => <span>{r.returnNo ?? r.invoiceNo}<span className="block text-xs text-slate-500">{r.branchCode}</span></span> },
          { key: "amount", header: "Amount", align: "right", render: (r) => <span className={Number(r.amount) < 0 ? "text-emerald-700" : ""}>{money(r.amount)}</span> },
          { key: "balanceAfter", header: "Cycle used after", align: "right", render: (r) => money(r.balanceAfter) },
        ]}
      />
    </Card>
  );
}
