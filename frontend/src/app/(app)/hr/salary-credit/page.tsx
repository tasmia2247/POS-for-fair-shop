"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Select, Spinner, Table } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money } from "@/lib/format";

interface ReportRow {
  employeeId: string; employeeCode: string; employeeName: string; department: string | null;
  homeBranchCode: string; homeBranchName: string;
  salaryAmount: string; salaryCreditPercentage: string;
  allowance: string; used: string; amountToDeduct: string; remaining: string;
  cycleStatus: "OPEN" | "CLOSED";
}

interface Report {
  cycleStart: string; cycleEnd: string;
  rows: ReportRow[];
  totals: { allowance: string; used: string; amountToDeduct: string; remaining: string };
}

/** YYYY-MM of the most recently started cycle (today's cycle, 5th → 4th). */
function currentCycleMonth(): string {
  const d = new Date();
  // The cycle that is "open now" starts on the 5th; if today is before the 5th, it is still last month's 5th.
  const beforeFifth = d.getDate() < 5;
  const refMonth = beforeFifth ? d.getMonth() - 1 : d.getMonth();
  const anchor = new Date(d.getFullYear(), refMonth, 5);
  return `${anchor.getFullYear()}-${String(anchor.getMonth() + 1).padStart(2, "0")}`;
}

function MonthlyReport() {
  const { profile } = useAuth();
  // `<input type="month">` gives us YYYY-MM; we expand to YYYY-MM-05 before calling the API.
  const [month, setMonth] = useState(currentCycleMonth());
  const cycleStart = `${month}-05`;
  const [branchId, setBranchId] = useState(profile.allBranches ? "" : (profile.branches[0]?.id ?? ""));
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const report = useFetch<Report>(`/salary-credit/monthly-report${qs({ cycleStart, branchId: branchId || undefined })}`);

  const download = async (format: "xlsx" | "csv" | "pdf") => {
    setDownloading(true);
    setError(null);
    try {
      await api.download(`/salary-credit/monthly-report${qs({ cycleStart, branchId: branchId || undefined, format })}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Salary Credit — monthly report"
        description="Read-only payroll deduction worksheet. Generating or downloading never changes a balance, posts a journal, or alters history."
      />
      <Card className="mb-4 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Month" hint="Each cycle runs from the 5th of the chosen month through the 4th of the next.">
            <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          </Field>
          <Field label="Employees of branch">
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              {profile.allBranches && <option value="">All branches</option>}
              {profile.branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </Select>
          </Field>
          <div className="flex items-center gap-2">
            <Button loading={downloading} onClick={() => download("xlsx")}>Download .xlsx</Button>
            <Button variant="secondary" disabled={downloading} onClick={() => download("csv")}>CSV</Button>
            <Button variant="secondary" disabled={downloading} onClick={() => download("pdf")}>PDF</Button>
          </div>
        </div>
      </Card>
      {error && <div className="mb-3"><Alert>{error}</Alert></div>}
      {report.error && <div className="mb-3"><Alert>{report.error}</Alert></div>}
      {!report.data && !report.error ? <Spinner /> : report.data && (
        <>
          <div className="mb-3 flex flex-wrap items-baseline gap-x-6 gap-y-1 rounded-md border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
            <span className="font-semibold">Cycle {dateOnly(report.data.cycleStart)} – {dateOnly(report.data.cycleEnd)}</span>
            <span>Employees in report <b>{report.data.rows.length}</b></span>
            <span>Total allowance <b className="tabular-nums">৳{money(report.data.totals.allowance)}</b></span>
            <span>Total used <b className="tabular-nums">৳{money(report.data.totals.used)}</b></span>
            <span>Total to deduct <b className="tabular-nums text-indigo-800">৳{money(report.data.totals.amountToDeduct)}</b></span>
          </div>
          <Card>
            <Table<ReportRow>
              rows={report.data.rows}
              rowKey={(r) => r.employeeId}
              empty="No Salary Credit cycles exist for this period."
              columns={[
                { key: "homeBranchCode", header: "Branch" },
                { key: "employeeCode", header: "Employee ID", render: (r) => <span className="font-medium">{r.employeeCode}</span> },
                { key: "employeeName", header: "Name", render: (r) => <span>{r.employeeName}<span className="block text-xs text-slate-500">{r.department ?? ""}</span></span> },
                { key: "salaryAmount", header: "Salary", align: "right", render: (r) => money(r.salaryAmount) },
                { key: "salaryCreditPercentage", header: "SC %", align: "right", render: (r) => `${Number(r.salaryCreditPercentage)}%` },
                { key: "allowance", header: "Allowance", align: "right", render: (r) => money(r.allowance) },
                { key: "used", header: "Used", align: "right", render: (r) => money(r.used) },
                { key: "amountToDeduct", header: "Amount to deduct", align: "right", render: (r) => <span className="font-semibold text-indigo-800">{money(r.amountToDeduct)}</span> },
                { key: "remaining", header: "Remaining", align: "right", render: (r) => money(r.remaining) },
                { key: "cycleStatus", header: "Cycle", render: (r) => <Badge>{r.cycleStatus}</Badge> },
              ]}
              footer={
                <tr>
                  <td colSpan={5} className="px-3 py-2 text-right">Totals</td>
                  <td className="num px-3 py-2">{money(report.data.totals.allowance)}</td>
                  <td className="num px-3 py-2">{money(report.data.totals.used)}</td>
                  <td className="num px-3 py-2">{money(report.data.totals.amountToDeduct)}</td>
                  <td className="num px-3 py-2">{money(report.data.totals.remaining)}</td>
                  <td />
                </tr>
              }
            />
          </Card>
        </>
      )}
    </>
  );
}

export default function SalaryCreditReportPage() {
  return <Require any={["salary_credit.view"]}><MonthlyReport /></Require>;
}
