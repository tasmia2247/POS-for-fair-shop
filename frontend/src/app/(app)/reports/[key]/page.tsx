"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useFetch, useOptions } from "@/components/data";
import { EmployeePicker, ProductPicker } from "@/components/pickers";
import { Alert, Button, Card, cx, Field, Input, PageHeader, Select, Spinner } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, monthStart, qty, today } from "@/lib/format";
import type { Account, Named, Vendor } from "@/lib/types";

type ColumnType = "text" | "money" | "qty" | "number" | "percent" | "date" | "datetime";
interface ReportInfo {
  key: string; title: string; group: string; description: string; filters: string[]; groupByOptions?: { value: string; label: string }[];
}
interface ReportData {
  title: string; subtitle?: string; columns: { key: string; label: string; type?: ColumnType }[];
  rows: Record<string, unknown>[]; totals?: Record<string, unknown>; generatedAt?: string;
}

const numeric = (t?: ColumnType) => t === "money" || t === "qty" || t === "number" || t === "percent";
function cell(value: unknown, type?: ColumnType): string {
  if (value === null || value === undefined || value === "") return "";
  switch (type) {
    case "money": return money(value);
    case "qty": return qty(value);
    case "number": return Number(value).toLocaleString("en-US");
    case "percent": return `${Number(value).toFixed(2)}%`;
    case "date": return dateOnly(value);
    case "datetime": return dateTime(value);
    default: return String(value);
  }
}

function Picked({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-slate-300 bg-slate-50 px-3 py-2 text-sm">
      <span className="truncate">{label}</span>
      <button type="button" aria-label="Clear" className="text-slate-500 hover:text-red-700" onClick={onClear}>✕</button>
    </div>
  );
}

function ReportRunner({ info }: { info: ReportInfo }) {
  const { profile, can, branch } = useAuth();
  const has = (f: string) => info.filters.includes(f);
  const [branchId, setBranchId] = useState(profile.allBranches ? "" : (branch?.id ?? ""));
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [product, setProduct] = useState<{ id: string; label: string } | null>(null);
  const [employee, setEmployee] = useState<{ id: string; label: string } | null>(null);
  const [categoryId, setCategoryId] = useState("");
  const [vendorId, setVendorId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [groupBy, setGroupBy] = useState(info.groupByOptions?.[0]?.value ?? "");
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const categories = useOptions<Named>(has("category") ? "/categories?pageSize=500" : null, (c) => c.name);
  const vendors = useOptions<Vendor>(has("vendor") ? "/vendors?pageSize=500" : null, (v) => `${v.vendorCode} — ${v.name}`);
  const accounts = useOptions<Account>(has("account") ? "/accounting/accounts" : null, (a) => `${a.code} ${a.name}`);

  const query = qs({
    branchId: has("branch") ? branchId : undefined,
    from: has("dateRange") ? from : undefined,
    to: has("dateRange") || has("asOf") ? to : undefined,
    productId: product?.id, employeeId: employee?.id, categoryId, vendorId, accountId, groupBy: has("groupBy") ? groupBy : undefined,
  });
  const { data, error, loading, reload } = useFetch<ReportData>(`/reports/${info.key}${query}`);

  const exportAs = async (format: string) => {
    setExporting(format);
    setExportError(null);
    try {
      await api.download(`/reports/${info.key}/export${query}${query ? "&" : "?"}format=${format}`);
    } catch (e) {
      setExportError(errorMessage(e));
    } finally {
      setExporting(null);
    }
  };

  return (
    <>
      <PageHeader title={info.title} description={info.description} actions={
        <>
          <Link href="/reports" className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-50">All reports</Link>
          <Button variant="secondary" onClick={() => window.print()}>Print</Button>
          {can("reports.export") && ["xlsx", "csv", "pdf"].map((f) => (
            <Button key={f} variant="secondary" loading={exporting === f} onClick={() => void exportAs(f)}>{f === "xlsx" ? "Excel" : f.toUpperCase()}</Button>
          ))}
        </>
      } />
      <Card className="no-print mb-4 p-3">
        <div className="flex flex-wrap items-end gap-3">
          {has("branch") && (
            <Field label="Branch">
              <Select className="w-60" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">{profile.allBranches ? "All branches (consolidated)" : "All my branches"}</option>
                {profile.branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
              </Select>
            </Field>
          )}
          {has("dateRange") && <Field label="From"><Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></Field>}
          {(has("dateRange") || has("asOf")) && <Field label={has("asOf") ? "As of" : "To"}><Input type="date" value={to} min={has("dateRange") ? from : undefined} onChange={(e) => setTo(e.target.value)} /></Field>}
          {has("groupBy") && info.groupByOptions && (
            <Field label="Group by">
              <Select value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                {info.groupByOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Field>
          )}
          {has("category") && (
            <Field label="Category">
              <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">All</option>
                {categories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </Select>
            </Field>
          )}
          {has("vendor") && (
            <Field label="Vendor">
              <Select className="w-60" value={vendorId} onChange={(e) => setVendorId(e.target.value)}>
                <option value="">All</option>
                {vendors.map((v) => <option key={v.value} value={v.value}>{v.label}</option>)}
              </Select>
            </Field>
          )}
          {has("account") && (
            <Field label="Account">
              <Select className="w-64" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">All accounts</option>
                {accounts.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
              </Select>
            </Field>
          )}
          {has("product") && (
            <Field label="Product" className="w-64">
              {product ? <Picked label={product.label} onClear={() => setProduct(null)} /> : <ProductPicker placeholder="All products — search…" onPick={(p) => setProduct({ id: p.id, label: `${p.sku} — ${p.name}` })} />}
            </Field>
          )}
          {has("employee") && (
            <Field label="Employee" className="w-64">
              {employee ? <Picked label={employee.label} onClear={() => setEmployee(null)} /> : <EmployeePicker onPick={(e) => setEmployee({ id: e.id, label: `${e.employeeCode} — ${e.name}` })} />}
            </Field>
          )}
          <Button variant="secondary" onClick={reload}>Refresh</Button>
        </div>
      </Card>
      {exportError && <div className="mb-3"><Alert>{exportError}</Alert></div>}
      {error && <Alert>{error}</Alert>}
      {loading && !data && <Spinner />}
      {data && (
        <Card className="print-area">
          <div className="border-b border-slate-200 px-4 py-3">
            <p className="text-base font-semibold">{data.title}</p>
            <p className="text-xs text-slate-500">{data.subtitle}{data.generatedAt ? ` · generated ${data.generatedAt} UTC` : ""}</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                  {data.columns.map((c) => <th key={c.key} className={cx("px-3 py-2", numeric(c.type) && "text-right")}>{c.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {data.rows.length === 0 && <tr><td colSpan={data.columns.length} className="px-3 py-10 text-center text-slate-500">No records for the selected filters.</td></tr>}
                {data.rows.map((row, i) => {
                  const first = String(row[data.columns[0].key] ?? row[data.columns[1]?.key] ?? "");
                  const emphasised = /^(TOTAL|NET |GROSS PROFIT)/.test(String(row.item ?? "")) || first === "Opening" || first === "Closing";
                  return (
                    <tr key={i} className={cx("border-b border-slate-100", emphasised && "bg-slate-50 font-semibold")}>
                      {data.columns.map((c) => <td key={c.key} className={cx("px-3 py-1.5", numeric(c.type) && "num")}>{cell(row[c.key], c.type)}</td>)}
                    </tr>
                  );
                })}
              </tbody>
              {data.totals && (
                <tfoot>
                  <tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold">
                    {data.columns.map((c) => <td key={c.key} className={cx("px-3 py-2", numeric(c.type) && "num")}>{cell(data.totals![c.key], c.type)}</td>)}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

export default function ReportPage() {
  const { key } = useParams<{ key: string }>();
  const catalog = useFetch<ReportInfo[]>("/reports");
  if (catalog.error) return <Alert>{catalog.error}</Alert>;
  if (!catalog.data) return <Spinner />;
  const info = catalog.data.find((r) => r.key === key);
  if (!info) return <Alert tone="amber">This report does not exist or you do not have permission to view it.</Alert>;
  return <ReportRunner key={info.key} info={info} />;
}
