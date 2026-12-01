"use client";

import Link from "next/link";
import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, useDebounced, useFetch } from "@/components/data";
import { DateCell } from "@/components/dates";
import { CollectDueModal, DueBreakdownPanel, DueLedgerTable, DueReceipt, DueReceiptView } from "@/components/due";
import { Alert, Badge, Button, Card, DateRange, Field, Input, Modal, PageHeader, Pager, Select, Spinner, Stat, Table, Tabs } from "@/components/ui";
import { qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, monthStart, taka, today } from "@/lib/format";
import type { EmployeeDueOverview, EmployeeDueRow, Organization } from "@/lib/types";

const PAGE_SIZE = 25;

/** Reprint of a past collection receipt, loaded with its employee and branch. */
function ReceiptModal({ id, onClose }: { id: string; onClose: () => void }) {
  const receipt = useFetch<DueReceipt>(`/due-collections/${id}`);
  const org = useFetch<Organization>("/organization");
  return (
    <Modal open title="Due payment receipt" onClose={onClose} size="sm" footer={
      <><Button variant="secondary" onClick={onClose}>Close</Button><Button disabled={!receipt.data} onClick={() => window.print()}>Print</Button></>
    }>
      {receipt.error && <Alert>{receipt.error}</Alert>}
      {receipt.data ? <DueReceiptView receipt={receipt.data} org={org.data} /> : !receipt.error && <Spinner />}
    </Modal>
  );
}

/** Employee-wise outstanding due: one balance per employee, searchable, with the collection workflow. */
function Outstanding({ branchId, canCollect, canViewLedger }: { branchId: string; canCollect: boolean; canViewLedger: boolean }) {
  const { profile } = useAuth();
  const [search, setSearch] = useState("");
  const term = useDebounced(search).trim();
  const [home, setHome] = useState("");
  const [onlyDue, setOnlyDue] = useState(true);
  // A search looks through every employee (anyone may come to pay); otherwise the list shows the chosen scope.
  const filterKey = `${home}|${onlyDue}|${term}`;
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  const page = pageState.key === filterKey ? pageState.page : 1;
  const overview = useFetch<EmployeeDueOverview>(
    `/employee-due${qs({ branchId: home, search: term, withDue: !term && onlyDue ? "true" : undefined, page, pageSize: PAGE_SIZE })}`);
  const [collecting, setCollecting] = useState<EmployeeDueRow | null>(null);
  const [historyFor, setHistory] = useState<EmployeeDueRow | null>(null);
  const [ledgerVersion, setLedgerVersion] = useState(0);

  const data = overview.data;
  // The row as it is now, so the history dialog shows the balance after a collection.
  const history = historyFor && (data?.data.find((r) => r.id === historyFor.id) ?? historyFor);
  const scopeLabel = home ? `invoices of ${profile.branches.find((b) => b.id === home)?.name ?? "the selected branch"}` : profile.allBranches ? "the whole company" : "invoices of my branches";
  const branchScoped = data?.summary.scope === "BRANCH";
  const refresh = () => {
    overview.reload();
    setLedgerVersion((v) => v + 1);
  };

  return (
    <>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat label={branchScoped ? "Outstanding due at branch" : "Total outstanding due"} value={data ? taka(data.summary.totalOutstanding) : "…"}
          sub={data && !branchScoped && Number(data.summary.notLinkedToInvoice) !== 0 ? `For ${scopeLabel} · ${money(data.summary.notLinkedToInvoice)} not linked to an invoice` : `For ${scopeLabel}`}
          tone={data && Number(data.summary.totalOutstanding) > 0 ? "bad" : undefined} />
        <Stat label="Employees with due" value={data ? String(data.summary.employeesWithDue) : "…"} sub={data ? `of ${data.summary.employees} employees` : undefined} />
        <Stat label="Ledger check" value={data ? <Badge tone={data.reconciliation.reconciled ? "green" : "red"}>{data.reconciliation.reconciled ? "Reconciled" : "Difference"}</Badge> : "…"}
          sub={data ? `Balances ${money(data.reconciliation.employeeBalances)} · due ledger ${money(data.reconciliation.dueLedger)} · general ledger ${money(data.reconciliation.generalLedger)}` : undefined} />
      </div>

      <Card>
        <div className="no-print flex flex-wrap items-end gap-3 border-b border-slate-200 p-3">
          <div className="w-full sm:w-72">
            <Field label="Find employee">
              <Input autoFocus placeholder="Employee ID, name or phone…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search employee" />
            </Field>
          </div>
          <Field label="Branch">
            <Select className="w-56" value={home} onChange={(e) => setHome(e.target.value)} disabled={!!term}>
              <option value="">{profile.allBranches ? "All branches" : "All my branches"}</option>
              {profile.branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </Select>
          </Field>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={onlyDue && !term} disabled={!!term} onChange={(e) => setOnlyDue(e.target.checked)} />
            Only employees with due
          </label>
          {term && <p className="pb-2 text-xs text-slate-500">Searching all employees.</p>}
        </div>
        {overview.error && <div className="p-3"><Alert>{overview.error}</Alert></div>}
        {!data ? !overview.error && <Spinner /> : (
          <Table<EmployeeDueRow>
            rows={data.data}
            rowKey={(r) => r.id}
            empty={term ? "No employee matches the search." : onlyDue ? "No employee has outstanding due." : "No employees found."}
            columns={[
              {
                key: "employee", header: "Employee",
                render: (r) => (
                  <span>
                    <Link href={`/employees/${r.id}`} className="font-semibold text-brand-700 hover:underline">{r.employeeCode} — {r.name}</Link>
                    <span className="block text-xs text-slate-500">{[r.department, r.designation].filter(Boolean).join(" · ")}{r.status !== "ACTIVE" ? " · inactive" : ""}</span>
                  </span>
                ),
              },
              { key: "branchName", header: "Home branch", render: (r) => r.branchName ?? "" },
              { key: "creditLimit", header: "Credit limit", align: "right", render: (r) => money(r.creditLimit) },
              {
                key: "currentDue", header: "Company-wide due", align: "right",
                render: (r) => <span className={Number(r.currentDue) > 0 ? "text-base font-bold text-amber-700" : "text-slate-500"}>{money(r.currentDue)}</span>,
              },
              ...(branchScoped ? [{
                key: "branchDue", header: "Due at this branch", align: "right" as const,
                render: (r: EmployeeDueRow) => <span className={Number(r.branchDue) > 0 ? "font-semibold" : "text-slate-500"}>{money(r.branchDue)}</span>,
              }] : []),
              { key: "availableCredit", header: "Available credit", align: "right", render: (r) => money(r.availableCredit) },
              { key: "lastActivity", header: "Last activity", render: (r) => dateOnly(r.lastActivity) || "—" },
              {
                key: "_actions", header: "", align: "right",
                render: (r) => (
                  <span className="flex justify-end gap-1">
                    {canViewLedger && <Button size="sm" variant="ghost" onClick={() => setHistory(r)}>History</Button>}
                    {canCollect && <Button size="sm" disabled={Number(r.currentDue) <= 0} onClick={() => setCollecting(r)}>Collect</Button>}
                  </span>
                ),
              },
            ]}
          />
        )}
        {data && <Pager page={data.page} totalPages={data.totalPages} total={data.total} onPage={(p) => setPageState({ key: filterKey, page: p })} />}
      </Card>

      {collecting && <CollectDueModal employee={collecting} branchId={branchId} open onClose={() => setCollecting(null)} onDone={refresh} />}
      <Modal open={!!history} title={history ? `Due history — ${history.employeeCode} ${history.name}` : ""} onClose={() => setHistory(null)} size="xl" footer={
        history && (
          <>
            <span className="mr-auto self-center text-sm">Outstanding due <span className="font-bold tabular-nums text-amber-700">{taka(history.currentDue)}</span></span>
            <Button variant="secondary" onClick={() => setHistory(null)}>Close</Button>
            {canCollect && Number(history.currentDue) > 0 && <Button onClick={() => { setCollecting(history); setHistory(null); }}>Collect payment</Button>}
          </>
        )
      }>
        {history && (
          <div className="space-y-4">
            <DueBreakdownPanel employeeId={history.id} reloadKey={ledgerVersion} />
            <DueLedgerTable employeeId={history.id} reloadKey={ledgerVersion} pageSize={15} />
          </div>
        )}
      </Modal>
    </>
  );
}

/** Every due payment received at the branch, with receipt reprint. */
function CollectionHistory({ branchId }: { branchId: string }) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [receiptId, setReceiptId] = useState<string | null>(null);
  return (
    <>
      <DataTable<DueReceipt>
        url="/due-collections"
        query={{ branchId, from, to }}
        searchPlaceholder="Receipt no, employee…"
        onRowClick={(r) => setReceiptId(r.id)}
        empty="No due payments were received in this period."
        filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
        columns={[
          { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
          { key: "receiptNo", header: "Receipt", render: (r) => <span className="font-medium text-brand-800">{r.receiptNo}</span> },
          { key: "employee", header: "Employee", render: (r) => `${r.employee?.employeeCode} — ${r.employee?.name}` },
          { key: "branch", header: "Branch", render: (r) => r.branch?.name ?? "" },
          { key: "amount", header: "Collected", align: "right", render: (r) => <span className="font-semibold">{money(r.amount)}</span> },
          { key: "dueBefore", header: "Due before", align: "right", render: (r) => money(r.dueBefore) },
          { key: "dueAfter", header: "Due after", align: "right", render: (r) => money(r.dueAfter) },
          { key: "reference", header: "Reference", render: (r) => r.reference ?? "" },
        ]}
      />
      {receiptId && <ReceiptModal id={receiptId} onClose={() => setReceiptId(null)} />}
    </>
  );
}

function DueCollection({ branchId }: { branchId: string }) {
  const { can, branch } = useAuth();
  const canView = can("employee_due.view");
  const [tab, setTab] = useState<"outstanding" | "history">("outstanding");
  return (
    <>
      <PageHeader title="Employee Due Collection"
        description={`Each employee has one company-wide balance. Payments received at ${branch?.name ?? "the active branch"} settle only that branch's invoices.`} />
      {canView && (
        <Tabs tabs={[{ key: "outstanding", label: "Outstanding by employee" }, { key: "history", label: "Collection receipts" }]} value={tab} onChange={setTab} />
      )}
      {tab === "outstanding" || !canView
        ? <Outstanding branchId={branchId} canCollect={can("employee_due.collect")} canViewLedger={canView} />
        : <CollectionHistory branchId={branchId} />}
    </>
  );
}

export default function DueCollectionPage() {
  return (
    <Require any={["employee_due.collect", "employee_due.view"]}>
      <NeedBranch>{(branchId) => <DueCollection branchId={branchId} />}</NeedBranch>
    </Require>
  );
}
