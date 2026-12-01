"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, errorMessage } from "@/lib/api";
import { dateOnly, dateTime, fromMinor, money, titleCase, toMinor } from "@/lib/format";
import type { DueBucket, DueInvoiceRow, Employee, EmployeeDueBreakdown, Organization, PaymentMethod } from "@/lib/types";
import { useAuth } from "@/lib/auth";
import { DataTable, useFetch } from "./data";
import { Alert, Badge, Button, Card, cx, Field, Input, Modal, Select, Table, Textarea, useToast } from "./ui";

export interface DueReceipt {
  id: string; receiptNo: string; amount: string; dueBefore: string; dueAfter: string; businessDate: string; createdAt: string;
  reference: string | null; employee?: { employeeCode: string; name: string }; branch?: { name: string };
  /** Invoices this payment settled, oldest first. */
  allocations?: { invoiceId: string; invoiceNo: string; amount: string; invoiceOutstanding: string }[];
  paymentMethodName?: string | null; kind?: string;
}

/** Printable due-collection receipt (SRS §55.3). */
export function DueReceiptView({ receipt, employee, org }: { receipt: DueReceipt; employee?: { employeeCode: string; name: string }; org: Organization | null }) {
  const who = employee ?? receipt.employee;
  return (
    <div className="print-area receipt mx-auto w-[76mm] bg-white p-2 font-mono text-[11px] leading-snug text-black">
      <p className="text-center text-sm font-bold">{org?.name ?? "Ananta Group"}</p>
      <p className="text-center font-semibold">{receipt.branch && /fair price shop/i.test(receipt.branch.name) ? receipt.branch.name : `Fair Price Shop${receipt.branch ? ` — ${receipt.branch.name}` : ""}`}</p>
      <p className="mt-1 text-center font-bold">DUE PAYMENT RECEIPT</p>
      <div className="my-1 border-t border-dashed border-black" />
      <div className="flex justify-between"><span>Receipt</span><span>{receipt.receiptNo}</span></div>
      <div className="flex justify-between"><span>Date</span><span>{dateTime(receipt.createdAt)}</span></div>
      {who && <p>Employee: {who.employeeCode} — {who.name}</p>}
      <div className="my-1 border-t border-dashed border-black" />
      <div className="flex justify-between"><span>Previous due</span><span>{money(receipt.dueBefore)}</span></div>
      <div className="flex justify-between font-bold"><span>Payment received</span><span>{money(receipt.amount)}</span></div>
      <div className="flex justify-between"><span>Remaining due</span><span>{money(receipt.dueAfter)}</span></div>
      {!!receipt.allocations?.length && (
        <>
          <div className="my-1 border-t border-dashed border-black" />
          <p>Applied to invoices:</p>
          {receipt.allocations.map((a) => (
            <div key={a.invoiceId} className="flex justify-between"><span>{a.invoiceNo}</span><span>{money(a.amount)}</span></div>
          ))}
        </>
      )}
      {receipt.reference && <p>Ref: {receipt.reference}</p>}
      <div className="my-1 border-t border-dashed border-black" />
      <p className="text-center">{org?.invoiceFooter ?? "Thank you."}</p>
    </div>
  );
}

interface LedgerRow {
  id: string; type: string; kind: string; amount: string; balanceAfter: string; referenceType: string; referenceNo: string | null; businessDate: string;
  remarks: string | null; branch?: { code: string; name: string }; paymentMethodName: string | null;
  invoices: { invoiceId: string; invoiceNo: string; branchCode: string; amount: string }[];
}

/** Ledger entry kinds as people say them. A salary deduction is never shown as money received. */
export const DUE_KIND_LABEL: Record<string, { label: string; tone: "amber" | "green" | "blue" | "slate" | "red" }> = {
  CREDIT_SALE: { label: "Credit sale", tone: "amber" },
  CASH_COLLECTION: { label: "Cash collection", tone: "green" },
  BANK_COLLECTION: { label: "Bank collection", tone: "green" },
  OTHER_COLLECTION: { label: "Collection (other)", tone: "green" },
  SALARY_DEDUCTION: { label: "Salary deduction", tone: "blue" },
  SALES_RETURN_ADJUSTMENT: { label: "Sales return adjustment", tone: "slate" },
  ADJUSTMENT: { label: "Authorised adjustment", tone: "red" },
};

/** The employee's due ledger: every sale on credit, collection, return, adjustment and salary deduction, with the running balance. */
export function DueLedgerTable({ employeeId, reloadKey, pageSize }: { employeeId: string; reloadKey?: unknown; pageSize?: number }) {
  return (
    <DataTable<LedgerRow>
      url={`/employees/${employeeId}/due-ledger`}
      searchable={false}
      reloadKey={reloadKey}
      pageSize={pageSize}
      empty="No due transactions yet."
      columns={[
        { key: "businessDate", header: "Date", render: (r) => dateOnly(r.businessDate) },
        {
          key: "type", header: "Type",
          render: (r) => {
            const k = DUE_KIND_LABEL[r.kind] ?? { label: titleCase(r.type), tone: "slate" as const };
            return <Badge tone={k.tone}>{k.label}</Badge>;
          },
        },
        {
          key: "referenceNo", header: "Reference",
          render: (r) => (
            <span>{r.referenceNo ?? titleCase(r.referenceType)}
              {!!r.invoices?.length && <span className="block text-xs text-slate-500">{r.invoices.map((i) => `${i.invoiceNo} (${i.branchCode}) ${money(i.amount)}`).join(", ")}</span>}
            </span>
          ),
        },
        { key: "branch", header: "Branch", render: (r) => r.branch?.code ?? "" },
        { key: "increase", header: "Due added", align: "right", render: (r) => (Number(r.amount) > 0 ? money(r.amount) : "") },
        { key: "decrease", header: "Due settled", align: "right", render: (r) => (Number(r.amount) < 0 ? money(-Number(r.amount)) : "") },
        { key: "balanceAfter", header: "Balance", align: "right", render: (r) => <span className="font-semibold">{money(r.balanceAfter)}</span> },
        { key: "remarks", header: "Remarks", render: (r) => r.remarks ?? "" },
      ]}
    />
  );
}

/**
 * Where an employee's one company-wide balance comes from: branch by branch and invoice by
 * invoice — sold on credit, collected (cash / bank), deducted from salary, reversed by returns,
 * adjusted, and what remains.
 */
export function DueBreakdownPanel({ employeeId, reloadKey }: { employeeId: string; reloadKey?: unknown }) {
  const { data, error, reload } = useFetch<EmployeeDueBreakdown>(`/employees/${employeeId}/due-breakdown`);
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) { firstLoad.current = false; return; }
    reload();
  }, [reloadKey, reload]);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <p className="p-3 text-sm text-slate-500">Loading due breakdown…</p>;
  const t = data.companyTotal;
  const cols = <T extends Omit<DueBucket, "invoices" | "openInvoices">,>() => [
    { key: "originalDue", header: "Original due", align: "right" as const, render: (r: T) => money(r.originalDue) },
    { key: "cash", header: "Cash collected", align: "right" as const, render: (r: T) => money(r.cashCollected) },
    { key: "bank", header: "Bank collected", align: "right" as const, render: (r: T) => money(Number(r.bankCollected) + Number(r.otherCollected)) },
    { key: "salary", header: "Salary deducted", align: "right" as const, render: (r: T) => money(r.salaryDeducted) },
    { key: "returns", header: "Return adj.", align: "right" as const, render: (r: T) => money(r.returnAdjustment) },
    { key: "adjust", header: "Other adj.", align: "right" as const, render: (r: T) => money(r.otherAdjustment) },
    { key: "remainingDue", header: "Remaining due", align: "right" as const, render: (r: T) => <span className={Number(r.remainingDue) > 0 ? "font-bold text-amber-700" : ""}>{money(r.remainingDue)}</span> },
  ];
  type BranchRow = EmployeeDueBreakdown["branches"][number];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
        <span>Company-wide outstanding due <b className="text-lg tabular-nums">৳{money(data.currentDue)}</b></span>
        <span>Credit limit {money(data.creditLimit)} · available {money(data.availableCredit)}</span>
        {Number(data.notLinkedToInvoice) !== 0 && <span>Not linked to an invoice (opening balance / adjustment): <b>{money(data.notLinkedToInvoice)}</b></span>}
      </div>
      <Card>
        <p className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">Outstanding by branch</p>
        <Table<BranchRow>
          rows={data.branches}
          rowKey={(r) => r.branchId ?? "other"}
          empty="No credit sales."
          columns={[
            { key: "branch", header: "Branch", render: (r) => (r.branchId ? `${r.branchCode} — ${r.branchName}` : <span className="italic">{r.branchName}</span>) },
            ...cols<BranchRow>(),
          ]}
          footer={
            <tr className="font-semibold">
              <td className="px-3 py-2">Company total</td>
              <td className="num px-3 py-2">{money(t.originalDue)}</td>
              <td className="num px-3 py-2">{money(t.cashCollected)}</td>
              <td className="num px-3 py-2">{money(Number(t.bankCollected) + Number(t.otherCollected))}</td>
              <td className="num px-3 py-2">{money(t.salaryDeducted)}</td>
              <td className="num px-3 py-2">{money(t.returnAdjustment)}</td>
              <td className="num px-3 py-2">{money(t.otherAdjustment)}</td>
              <td className="num px-3 py-2">{money(t.remainingDue)}{Number(data.notLinkedToInvoice) !== 0 && <span className="block text-xs font-normal">+ {money(data.notLinkedToInvoice)} not linked = {money(data.currentDue)}</span>}</td>
            </tr>
          }
        />
      </Card>
      <Card>
        <p className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">Invoices sold on credit</p>
        <Table<DueInvoiceRow>
          rows={data.invoices}
          rowKey={(r) => r.invoiceId}
          empty="No credit invoices you can view."
          columns={[
            { key: "invoiceNo", header: "Invoice", render: (r) => <span><Link className="font-medium text-brand-700 hover:underline" href={`/sales/${r.invoiceId}`}>{r.invoiceNo}</Link><span className="block text-xs text-slate-500">{dateOnly(r.invoiceDate)} · {r.branchName}</span></span> },
            { key: "invoiceTotal", header: "Invoice total", align: "right", render: (r) => money(r.invoiceTotal) },
            ...cols<DueInvoiceRow>(),
          ]}
        />
      </Card>
    </div>
  );
}

interface CollectDueProps {
  employee: Pick<Employee, "id" | "employeeCode" | "name">; branchId: string; open: boolean; onClose: () => void; onDone: () => void;
}

/** Employee-level due payment: reduces the running due, not individual invoices. */
export function CollectDueModal(props: CollectDueProps) {
  // Mounted only while open: a fresh form, a fresh balance and a fresh idempotency key for each payment.
  return props.open ? <OpenCollectDueModal {...props} /> : null;
}

function OpenCollectDueModal({ employee, branchId, onClose, onDone }: CollectDueProps) {
  const toast = useToast();
  const { profile } = useAuth();
  // The balances are read from the server when the dialog opens — never from a list that may be stale.
  const credit = useFetch<EmployeeDueBreakdown>(`/employees/${employee.id}/due-breakdown?branchId=${branchId}`);
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  const org = useFetch<Organization>("/organization");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("");
  const [reference, setReference] = useState("");
  const [remarks, setRemarks] = useState("");
  // Invoice-level allocation: empty = this branch's oldest open invoices first.
  const [pick, setPick] = useState(false);
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  // Re-sent unchanged if the request is retried, so a payment is never recorded twice.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<DueReceipt | null>(null);

  const branchName = profile.branches.find((b) => b.id === branchId)?.name ?? "this branch";
  const eligible = credit.data?.selectedBranch?.eligibleInvoices ?? [];
  const tenders = (methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE");
  const methodCode = method || tenders.find((m) => m.type === "CASH")?.code || tenders[0]?.code || "";
  const companyDue = toMinor(credit.data?.currentDue);
  // What this branch may collect: only what is open on its own invoices.
  const due = toMinor(credit.data?.selectedBranch?.eligibleDue);
  const allocations = eligible
    .map((i) => ({ invoiceId: i.invoiceId, minor: Math.max(0, toMinor(alloc[i.invoiceId])), open: toMinor(i.remainingDue), invoiceNo: i.invoiceNo }))
    .filter((a) => a.minor > 0);
  const allocTooMuch = allocations.find((a) => a.minor > a.open);
  const paying = pick ? allocations.reduce((s, a) => s + a.minor, 0) : Math.max(0, toMinor(amount));
  const tooMuch = paying > due;
  const remaining = Math.max(0, companyDue - paying);
  const ready = !!credit.data && !!methodCode && paying > 0 && !tooMuch && !allocTooMuch;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<DueReceipt>(`/employees/${employee.id}/due-payments`, {
        branchId, amount: fromMinor(paying), paymentMethodCode: methodCode, reference: reference.trim() || undefined, remarks: remarks.trim() || undefined,
        idempotencyKey: key,
        allocations: pick ? allocations.map((a) => ({ invoiceId: a.invoiceId, amount: fromMinor(a.minor) })) : undefined,
      });
      setReceipt(r);
      toast(`Payment ${r.receiptNo} recorded`);
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      // The balance moved (another payment or sale): show the current one and start a new request.
      if (e instanceof ApiError && ["DUE_OVERPAYMENT", "BRANCH_DUE_EXCEEDED", "ALLOCATION_EXCEEDS_INVOICE", "INVOICE_NOT_OPEN", "IDEMPOTENCY_KEY_REUSED"].includes(e.code)) {
        credit.reload();
        setKey(crypto.randomUUID());
      }
    } finally {
      setBusy(false);
    }
  };

  if (receipt) {
    return (
      <Modal open title="Payment received" onClose={onClose} size="sm" footer={
        <><Button variant="secondary" onClick={() => window.print()}>Print receipt</Button><Button onClick={onClose}>Done</Button></>
      }>
        <DueReceiptView receipt={receipt} employee={employee} org={org.data} />
      </Modal>
    );
  }
  return (
    <Modal open title={`Collect due — ${employee.employeeCode} ${employee.name}`} onClose={onClose} size="lg" footer={
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={!ready} onClick={submit}>Record payment</Button>
      </>
    }>
      <div className="space-y-3">
        {(error || credit.error) && <Alert>{error ?? credit.error}</Alert>}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-600">Company-wide due (for information)</p>
            <p className="text-xl font-bold tabular-nums text-slate-800">{credit.data ? `৳${money(credit.data.currentDue)}` : "…"}</p>
          </div>
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
            <p className="text-xs font-medium uppercase tracking-wide text-amber-900">Collectable at {branchName}</p>
            <p className="text-2xl font-bold tabular-nums text-amber-900">{credit.data ? `৳${money(credit.data.selectedBranch?.eligibleDue ?? 0)}` : "…"}</p>
          </div>
        </div>
        {credit.data && companyDue > due && (
          <Alert tone="blue">
            ৳{money(fromMinor(companyDue - due))} of this employee&apos;s due is owed to other branches{Number(credit.data.notLinkedToInvoice) > 0 ? " or is not linked to an invoice" : ""}.
            A branch can only collect its own invoices: that part must be collected at the branch that made the sale (or cleared by salary deduction).
          </Alert>
        )}
        <div className="rounded-md border border-slate-200">
          <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
            <p className="text-sm font-semibold">Open invoices at {branchName}</p>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={pick} disabled={!eligible.length} onChange={(e) => setPick(e.target.checked)} />
              Choose invoices and amounts
            </label>
          </div>
          {eligible.length === 0 ? <p className="p-3 text-sm text-slate-500">No open invoices at this branch.</p> : (
            <table className="w-full text-sm">
              <thead><tr className="text-xs text-slate-500"><th className="px-3 py-1 text-left">Invoice</th><th className="px-3 py-1 text-right">Original due</th><th className="px-3 py-1 text-right">Remaining</th>{pick && <th className="px-3 py-1 text-right">Pay now</th>}</tr></thead>
              <tbody>
                {eligible.map((i) => (
                  <tr key={i.invoiceId} className="border-t border-slate-100">
                    <td className="px-3 py-1">{i.invoiceNo}<span className="block text-xs text-slate-500">{dateOnly(i.invoiceDate)}</span></td>
                    <td className="num px-3 py-1">{money(i.originalDue)}</td>
                    <td className="num px-3 py-1 font-semibold">{money(i.remainingDue)}</td>
                    {pick && (
                      <td className="px-3 py-1 text-right">
                        <Input aria-label={`Amount for ${i.invoiceNo}`} type="number" min={0} step="0.01" className={cx("ml-auto w-28 py-1 text-right", toMinor(alloc[i.invoiceId]) > toMinor(i.remainingDue) && "border-red-500 bg-red-50")}
                          value={alloc[i.invoiceId] ?? ""} onChange={(e) => setAlloc((a) => ({ ...a, [i.invoiceId]: e.target.value }))} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {!pick && eligible.length > 0 && <p className="border-t border-slate-100 px-3 py-1 text-xs text-slate-500">The payment settles these invoices oldest first.</p>}
        </div>
        {allocTooMuch && <Alert>Invoice {allocTooMuch.invoiceNo} has only ৳{money(fromMinor(allocTooMuch.open))} outstanding.</Alert>}
        <Field label="Collection amount (৳)" required>
          <div className="flex gap-2">
            <Input autoFocus type="number" inputMode="decimal" min={0} step="0.01" placeholder="0.00" disabled={pick}
              className={cx("text-right", tooMuch && "border-red-500 bg-red-50")} value={pick ? fromMinor(paying) : amount}
              onChange={(e) => setAmount(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void submit()} />
            <Button variant="secondary" disabled={due <= 0 || pick} onClick={() => setAmount(fromMinor(due))}>Full</Button>
          </div>
        </Field>
        <Field label="Payment method" required>
          <Select value={methodCode} onChange={(e) => setMethod(e.target.value)}>
            {tenders.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
          </Select>
        </Field>
        <div className={cx("flex items-baseline justify-between rounded-md p-3", tooMuch ? "bg-red-50 text-red-800" : "bg-emerald-50 text-emerald-900")} aria-live="polite">
          <span className="text-sm font-medium">{tooMuch ? `Exceeds what ${branchName} can collect by` : "Company-wide balance after this payment"}</span>
          <span className="text-xl font-bold tabular-nums">৳{money(fromMinor(tooMuch ? paying - due : remaining))}</span>
        </div>
        {credit.data && companyDue <= 0 && <Alert tone="green">This employee has no outstanding due.</Alert>}
        {credit.data && companyDue > 0 && due <= 0 && <Alert tone="amber">Nothing is outstanding on {branchName}&apos;s invoices. This employee&apos;s due belongs to other branches and must be collected there.</Alert>}
        <Field label="Reference"><Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} placeholder="Cheque / transaction no (optional)" /></Field>
        <Field label="Remarks"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} maxLength={500} /></Field>
      </div>
    </Modal>
  );
}
