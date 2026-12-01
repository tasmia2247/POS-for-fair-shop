"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable } from "@/components/data";
import { Badge, DateRange, Field, Modal, PageHeader, Select } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { dateTime, monthStart, titleCase, today } from "@/lib/format";

interface AuditRow {
  id: string; createdAt: string; username: string | null; role: string | null; branchId: string | null; action: string; module: string;
  entityType: string | null; reference: string | null; beforeJson: unknown; afterJson: unknown; remarks: string | null; ip: string | null; requestId: string | null;
}
const MODULES = ["auth", "users", "roles", "branches", "settings", "employees", "employee_due", "products", "catalog", "sales", "purchases",
  "vendors", "vendor_payments", "stock_transfers", "stock_adjustments", "stock_counts", "expenses", "cash", "day_close", "accounting"];

const Json = ({ value }: { value: unknown }) =>
  value === null || value === undefined ? <span className="text-slate-400">—</span>
    : <pre className="max-h-64 overflow-auto rounded bg-slate-50 p-2 text-xs">{JSON.stringify(value, null, 2)}</pre>;

function AuditLogs() {
  const { profile } = useAuth();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [module, setModule] = useState("");
  const [branchId, setBranchId] = useState("");
  const [open, setOpen] = useState<AuditRow | null>(null);
  const branchName = (id: string | null) => profile.branches.find((b) => b.id === id)?.code ?? "";
  return (
    <>
      <PageHeader title="Audit Logs" description="Append-only trail of critical activity: who did what, where and when, with previous and new values." />
      <DataTable<AuditRow>
        url="/audit-logs"
        query={{ from, to, module, branchId }}
        searchPlaceholder="Reference, user, action…"
        onRowClick={setOpen}
        pageSize={50}
        filters={
          <>
            <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
            <Field label="Module">
              <Select value={module} onChange={(e) => setModule(e.target.value)}>
                <option value="">All</option>
                {MODULES.map((m) => <option key={m} value={m}>{titleCase(m)}</option>)}
              </Select>
            </Field>
            <Field label="Branch">
              <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">All</option>
                {profile.branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "createdAt", header: "Date / time", render: (r) => dateTime(r.createdAt) },
          { key: "username", header: "User", render: (r) => <span>{r.username ?? "—"}<span className="block text-xs text-slate-500">{r.role ? titleCase(r.role) : ""}</span></span> },
          { key: "branch", header: "Branch", render: (r) => branchName(r.branchId) },
          { key: "module", header: "Module", render: (r) => titleCase(r.module) },
          { key: "action", header: "Action", render: (r) => <Badge tone={/CANCEL|REJECT|REOPEN|FAILED|LOCKED/.test(r.action) ? "red" : /CHANGED|ADJUST|RESET|REVERS/.test(r.action) ? "amber" : "slate"}>{r.action}</Badge> },
          { key: "reference", header: "Reference", render: (r) => r.reference ?? "" },
          { key: "remarks", header: "Remarks", render: (r) => <span className="line-clamp-1 max-w-xs">{r.remarks ?? ""}</span> },
        ]}
      />
      <Modal open={!!open} title={open ? `${open.action} — ${open.reference ?? ""}` : ""} onClose={() => setOpen(null)} size="lg">
        {open && (
          <div className="space-y-3 text-sm">
            <div className="grid grid-cols-2 gap-x-6 gap-y-1">
              <p><span className="text-slate-500">When:</span> {dateTime(open.createdAt)}</p>
              <p><span className="text-slate-500">User:</span> {open.username ?? "—"} {open.role ? `(${titleCase(open.role)})` : ""}</p>
              <p><span className="text-slate-500">Module:</span> {titleCase(open.module)}</p>
              <p><span className="text-slate-500">Branch:</span> {branchName(open.branchId) || "—"}</p>
              <p><span className="text-slate-500">Entity:</span> {open.entityType ?? "—"}</p>
              <p><span className="text-slate-500">IP / request:</span> {open.ip ?? "—"} · {open.requestId?.slice(0, 8) ?? "—"}</p>
            </div>
            {open.remarks && <p><span className="text-slate-500">Remarks:</span> {open.remarks}</p>}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div><p className="mb-1 text-xs font-semibold uppercase text-slate-500">Previous value</p><Json value={open.beforeJson} /></div>
              <div><p className="mb-1 text-xs font-semibold uppercase text-slate-500">New value</p><Json value={open.afterJson} /></div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}

export default function AuditLogsPage() {
  return <Require any={["audit_logs.view"]}><AuditLogs /></Require>;
}
