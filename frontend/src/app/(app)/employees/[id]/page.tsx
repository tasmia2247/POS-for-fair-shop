"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Require, useBranch } from "@/components/app-shell";
import { DataTable, FormModal, useFetch, useOptions } from "@/components/data";
import { CollectDueModal, DueBreakdownPanel, DueLedgerTable } from "@/components/due";
import { SalaryCreditPanel, SalaryCreditUsageTable } from "@/components/salary-credit";
import { Alert, Badge, Button, PageHeader, Spinner, Stat, Tabs, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, taka, titleCase } from "@/lib/format";
import type { Account, Employee } from "@/lib/types";

interface SaleRow { id: string; invoiceNo: string; branchName?: string; businessDate: string; total: string; paidAmount: string; dueAmount: string; dueOutstanding: string; status: string }

function EmployeeView({ id }: { id: string }) {
  const { can } = useAuth();
  const branch = useBranch();
  const toast = useToast();
  const { data: e, error, loading, reload } = useFetch<Employee>(`/employees/${id}`);
  const accounts = useOptions<Account>(can("employee_due.adjust") ? "/accounting/accounts?status=ACTIVE" : null, (a) => `${a.code} ${a.name}`);
  const [tab, setTab] = useState<"ledger" | "salary-credit" | "purchases">("ledger");
  const canViewSalaryCredit = can("salary_credit.view");
  const [collecting, setCollecting] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [version, setVersion] = useState(0);
  if (error) return <Alert>{error}</Alert>;
  if (loading || !e) return <Spinner />;
  const refresh = () => { reload(); setVersion((v) => v + 1); };
  return (
    <>
      <PageHeader
        title={`${e.employeeCode} — ${e.name}`}
        description={[e.company, e.department, e.designation, e.branchName && `Home branch: ${e.branchName}`].filter(Boolean).join(" · ")}
        actions={
          <>
            <Link href="/employees" className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-50">Back</Link>
            {can("employee_due.adjust") && branch && <Button variant="secondary" onClick={() => setAdjusting(true)}>Adjust due</Button>}
            {can("employee_due.collect") && branch && <Button disabled={Number(e.currentDue) <= 0} onClick={() => setCollecting(true)}>Collect due payment</Button>}
          </>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Salary basis" value={taka(e.salaryAmount)} sub={`Credit ${Number(e.creditPercentage)}%`} />
        <Stat label="Credit limit" value={taka(e.creditLimit)} sub="Salary × credit %" />
        <Stat label="Outstanding due (all branches)" value={taka(e.currentDue)} tone={Number(e.currentDue) > 0 ? "bad" : undefined} />
        <Stat label="Available credit" value={taka(e.availableCredit)} tone="good" sub="Limit − outstanding due" />
        <Stat label="Status" value={<Badge>{e.status}</Badge>} sub={titleCase(e.employmentStatus)} />
      </div>
      {e.salaryCreditEnabled && (
        <div className="mb-4 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
          Salary Credit enabled · {Number(e.salaryCreditPercentage ?? 0)}% of salary = monthly allowance <b>৳{money(e.salaryCreditMonthlyAllowance ?? "0")}</b>.
          Separate from the Ordinary Due above — never summed.
        </div>
      )}
      <Tabs
        tabs={[
          { key: "ledger", label: "Due ledger" },
          ...(canViewSalaryCredit ? [{ key: "salary-credit" as const, label: "Salary Credit" }] : []),
          { key: "purchases", label: "Purchase history" },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === "ledger" && (can("employee_due.view") ? (
        <div className="space-y-4">
          <DueBreakdownPanel employeeId={id} reloadKey={version} />
          <div>
            <p className="mb-2 text-sm font-semibold">Transaction history and running balance</p>
            <DueLedgerTable employeeId={id} reloadKey={version} />
          </div>
        </div>
      ) : <Alert tone="amber">You do not have permission to view the due ledger.</Alert>)}
      {tab === "salary-credit" && (canViewSalaryCredit ? (
        <div className="space-y-4">
          <SalaryCreditPanel employeeId={id} reloadKey={version} />
          <SalaryCreditUsageTable employeeId={id} reloadKey={version} />
        </div>
      ) : <Alert tone="amber">You do not have permission to view Salary Credit.</Alert>)}
      {tab === "purchases" && (can("sales.view") ? (
        <DataTable<SaleRow>
          url="/sales"
          query={{ employeeId: id }}
          searchable={false}
          reloadKey={version}
          columns={[
            { key: "businessDate", header: "Date", render: (r) => dateOnly(r.businessDate) },
            { key: "invoiceNo", header: "Invoice", render: (r) => <Link className="font-medium text-brand-700 hover:underline" href={`/sales/${r.id}`}>{r.invoiceNo}</Link> },
            { key: "branchName", header: "Branch", render: (r) => r.branchName ?? "" },
            { key: "total", header: "Total", align: "right", render: (r) => money(r.total) },
            { key: "paidAmount", header: "Paid at checkout", align: "right", render: (r) => money(r.paidAmount) },
            { key: "dueAmount", header: "Due at checkout", align: "right", render: (r) => money(r.dueAmount) },
            { key: "dueOutstanding", header: "Remaining due", align: "right", render: (r) => <span className={Number(r.dueOutstanding) > 0 ? "font-semibold text-amber-700" : ""}>{money(r.dueOutstanding)}</span> },
            { key: "status", header: "Status", render: (r) => <Badge>{r.status}</Badge> },
          ]}
        />
      ) : <Alert tone="amber">You do not have permission to view sales.</Alert>)}

      {branch && <CollectDueModal employee={e} branchId={branch.id} open={collecting} onClose={() => setCollecting(false)} onDone={refresh} />}
      {branch && (
        <FormModal
          open={adjusting}
          title="Adjust employee due"
          submitLabel="Post adjustment"
          fields={[
            { name: "direction", label: "Adjustment", type: "select", required: true, default: "INCREASE", options: [{ value: "INCREASE", label: "Increase due (e.g. opening balance)" }, { value: "DECREASE", label: "Reduce due (write-off / correction)" }] },
            { name: "amount", label: "Amount (৳)", type: "money", required: true },
            { name: "contraAccountId", label: "Contra account", type: "select", options: accounts, span: 2, hint: "Defaults to Opening Balance Equity" },
            { name: "reason", label: "Reason", type: "textarea", required: true },
          ]}
          onClose={() => setAdjusting(false)}
          onSubmit={async (v) => {
            const amount = Number(v.amount || 0).toFixed(2);
            await api.post(`/employees/${id}/due-adjustments`, {
              branchId: branch.id, amount: v.direction === "DECREASE" ? `-${amount}` : amount, reason: String(v.reason ?? ""),
              contraAccountId: v.contraAccountId || undefined,
            });
            toast("Adjustment posted");
            refresh();
          }}
        />
      )}
    </>
  );
}

export default function EmployeePage() {
  const { id } = useParams<{ id: string }>();
  return <Require any={["employees.view", "employee_due.view"]}><EmployeeView id={id} /></Require>;
}
