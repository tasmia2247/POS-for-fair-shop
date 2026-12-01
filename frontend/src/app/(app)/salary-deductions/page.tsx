"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Spinner, Table, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, monthStart, today } from "@/lib/format";

interface Batch {
  id: string; batchNo: string; branchId: string | null; periodStart: string; periodEnd: string; status: string; totalProposed: string;
  totalConfirmed: string; exportedAt: string; confirmedAt: string | null; payrollReference: string | null;
}
interface BatchItem {
  id: string; employeeId: string; salaryAmount: string; creditLimit: string; outstandingDue: string; proposedDeduction: string;
  confirmedAmount: string | null; employee: { employeeCode: string; name: string; department: string | null; creditAccount?: { currentDue: string } };
}

function BatchModal({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: batch, loading, reload } = useFetch<Batch & { items: BatchItem[] }>(id ? `/salary-deductions/${id}` : null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [payrollReference, setPayrollReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = batch?.status === "EXPORTED" && can("employee_due.settle");
  const value = (i: BatchItem) => amounts[i.employeeId] ?? i.proposedDeduction;
  const total = (batch?.items ?? []).reduce((s, i) => s + Number(value(i) || 0), 0);

  const act = async (fn: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      toast(message);
      setAmounts({});
      reload();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={!!id} title={batch ? `Salary deduction batch ${batch.batchNo}` : "Salary deduction batch"} onClose={onClose} size="xl" footer={batch && (
      <>
        {can("employee_due.export") && <Button variant="secondary" onClick={() => void api.download(`/salary-deductions/${batch.id}/export?format=xlsx`)}>Download Excel</Button>}
        {can("employee_due.export") && <Button variant="secondary" onClick={() => void api.download(`/salary-deductions/${batch.id}/export?format=csv`)}>Download CSV</Button>}
        {batch.status === "EXPORTED" && can("employee_due.export") && (
          <Button variant="danger" loading={busy} onClick={() => act(() => api.post(`/salary-deductions/${batch.id}/cancel`), "Batch cancelled")}>Cancel batch</Button>
        )}
        {editable && (
          <Button loading={busy} onClick={() => act(() => api.post(`/salary-deductions/${batch.id}/confirm`, {
            items: batch.items.map((i) => ({ employeeId: i.employeeId, confirmedAmount: Number(value(i) || 0).toFixed(2) })),
            payrollReference: payrollReference.trim() || undefined,
          }), "Salary deductions confirmed — employee balances reduced (no cash or bank entry)")}>Confirm deductions (৳{money(total)})</Button>
        )}
      </>
    )}>
      {loading || !batch ? <Spinner /> : (
        <div className="space-y-3">
          {error && <Alert>{error}</Alert>}
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span>Period <b>{dateOnly(batch.periodStart)} – {dateOnly(batch.periodEnd)}</b></span>
            <span>Exported <b>{dateTime(batch.exportedAt)}</b></span>
            <span>Status <Badge>{batch.status}</Badge></span>
            {batch.payrollReference && <span>Payroll reference <b>{batch.payrollReference}</b></span>}
            {batch.confirmedAt && <span>Confirmed <b>{dateTime(batch.confirmedAt)}</b></span>}
          </div>
          {batch.status === "EXPORTED" && (
            <Alert tone="blue">
              Exporting does not change any balance. When HR confirms what was actually deducted from salaries, enter the confirmed amounts
              below and confirm — only then are the employees&apos; dues reduced. A salary deduction is recorded as its own transaction type:
              it is not cash or bank money received and makes no cashbook entry. Each deduction settles the employee&apos;s open invoices oldest
              first, at whichever branch they were issued, and the due ledger shows which branch balances were reduced.
            </Alert>
          )}
          {editable && (
            <Field label="Payroll / salary-sheet reference" hint="Optional. A reference can be applied by one batch only, so the same deduction is never recorded twice.">
              <Input className="w-72" value={payrollReference} maxLength={60} onChange={(e) => setPayrollReference(e.target.value)} placeholder="e.g. PAYROLL-2026-10" />
            </Field>
          )}
          <Table<BatchItem>
            rows={batch.items}
            rowKey={(i) => i.id}
            columns={[
              { key: "code", header: "Employee ID", render: (i) => i.employee.employeeCode },
              { key: "name", header: "Name", render: (i) => <span>{i.employee.name}<span className="block text-xs text-slate-500">{i.employee.department ?? ""}</span></span> },
              { key: "salaryAmount", header: "Salary", align: "right", render: (i) => money(i.salaryAmount) },
              { key: "creditLimit", header: "Credit limit", align: "right", render: (i) => money(i.creditLimit) },
              { key: "outstandingDue", header: "Due at export", align: "right", render: (i) => money(i.outstandingDue) },
              { key: "proposedDeduction", header: "Proposed", align: "right", render: (i) => money(i.proposedDeduction) },
              {
                key: "confirmed", header: "Confirmed by HR", align: "right",
                render: (i) => editable ? (
                  <Input aria-label={`Confirmed amount for ${i.employee.employeeCode}`} className="ml-auto w-32 py-1 text-right" type="number" min={0} step="0.01"
                    value={value(i)} onChange={(e) => setAmounts((a) => ({ ...a, [i.employeeId]: e.target.value }))} />
                ) : (i.confirmedAmount === null ? "—" : money(i.confirmedAmount)),
              },
            ]}
            footer={
              <tr>
                <td colSpan={5} className="px-3 py-2 text-right">Total</td>
                <td className="num px-3 py-2">{money(batch.totalProposed)}</td>
                <td className="num px-3 py-2">{batch.status === "CONFIRMED" ? money(batch.totalConfirmed) : money(total)}</td>
              </tr>
            }
          />
        </div>
      )}
    </Modal>
  );
}

function SalaryDeductions() {
  const { can, profile } = useAuth();
  const toast = useToast();
  const [periodStart, setPeriodStart] = useState(monthStart());
  const [periodEnd, setPeriodEnd] = useState(today());
  const [branchId, setBranchId] = useState(profile.allBranches ? "" : (profile.branches[0]?.id ?? ""));
  const [format, setFormat] = useState("xlsx");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.downloadPost("/exports/hr-due", { periodStart, periodEnd, format, branchId: branchId || undefined });
      toast("HR file generated. Balances are unchanged until deductions are confirmed.");
      setVersion((v) => v + 1);
      const id = res.headers.get("X-Batch-Id");
      if (id) setOpenId(id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="Salary Deduction (HR)" description="Export employee due for payroll deduction, then record what HR actually deducted." />
      {can("employee_due.export") && (
        <Card className="mb-4 p-4">
          <p className="mb-3 text-sm font-semibold">Generate employee due export</p>
          {error && <div className="mb-3"><Alert>{error}</Alert></div>}
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Period start"><Input type="date" value={periodStart} max={periodEnd} onChange={(e) => setPeriodStart(e.target.value)} /></Field>
            <Field label="Period end"><Input type="date" value={periodEnd} min={periodStart} onChange={(e) => setPeriodEnd(e.target.value)} /></Field>
            <Field label="Employees of branch">
              <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                {profile.allBranches && <option value="">All branches</option>}
                {profile.branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
              </Select>
            </Field>
            <Field label="Format">
              <Select value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="xlsx">Excel (.xlsx)</option>
                <option value="csv">CSV</option>
              </Select>
            </Field>
            <Button loading={busy} onClick={generate}>Generate &amp; download</Button>
          </div>
        </Card>
      )}
      <DataTable<Batch>
        url="/salary-deductions"
        searchable={false}
        reloadKey={version}
        onRowClick={(b) => setOpenId(b.id)}
        empty="No export batches yet."
        columns={[
          { key: "batchNo", header: "Batch", render: (b) => <span className="font-medium text-brand-800">{b.batchNo}</span> },
          { key: "period", header: "Period", render: (b) => `${dateOnly(b.periodStart)} – ${dateOnly(b.periodEnd)}` },
          { key: "scope", header: "Scope", render: (b) => (b.branchId ? profile.branches.find((x) => x.id === b.branchId)?.name ?? "Branch" : "All branches") },
          { key: "exportedAt", header: "Exported", render: (b) => dateTime(b.exportedAt) },
          { key: "totalProposed", header: "Proposed", align: "right", render: (b) => money(b.totalProposed) },
          { key: "totalConfirmed", header: "Confirmed", align: "right", render: (b) => (b.status === "CONFIRMED" ? money(b.totalConfirmed) : "—") },
          { key: "payrollReference", header: "Payroll ref.", render: (b) => b.payrollReference ?? "" },
          { key: "status", header: "Status", render: (b) => <Badge>{b.status}</Badge> },
        ]}
      />
      <BatchModal id={openId} onClose={() => setOpenId(null)} onChanged={() => setVersion((v) => v + 1)} />
    </>
  );
}

export default function SalaryDeductionsPage() {
  return <Require any={["employee_due.export", "employee_due.settle"]}><SalaryDeductions /></Require>;
}
