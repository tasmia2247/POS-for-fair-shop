"use client";

import Link from "next/link";
import { useState } from "react";
import { useFetch } from "@/components/data";
import { NoAccess } from "@/components/app-shell";
import { Alert, Card, Input, PageHeader, Spinner } from "@/components/ui";

interface ReportInfo { key: string; title: string; group: string; description: string }
const GROUPS: [string, string][] = [
  ["sales", "Sales Reports"], ["employee", "Employee Reports"], ["inventory", "Inventory Reports"],
  ["purchasing", "Purchasing Reports"], ["financial", "Financial Reports"], ["management", "Management Reports"],
];

export default function ReportsPage() {
  const { data, error, loading } = useFetch<ReportInfo[]>("/reports");
  const [filter, setFilter] = useState("");
  if (error) return <Alert>{error}</Alert>;
  if (loading || !data) return <Spinner />;
  if (data.length === 0) return <NoAccess />;
  const match = (r: ReportInfo) => !filter || `${r.title} ${r.description}`.toLowerCase().includes(filter.toLowerCase());
  return (
    <>
      <PageHeader title="Reports" description="Branch-wise and consolidated reports. Every report can be filtered, printed and exported to Excel, CSV or PDF."
        actions={<Input className="w-64" placeholder="Find a report…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find a report" />} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {GROUPS.map(([group, label]) => {
          const items = data.filter((r) => r.group === group && match(r));
          if (items.length === 0) return null;
          return (
            <Card key={group} className="p-4">
              <p className="mb-2 text-sm font-semibold text-brand-800">{label}</p>
              <ul className="space-y-0.5">
                {items.map((r) => (
                  <li key={r.key}>
                    <Link href={`/reports/${r.key}`} className="block rounded px-2 py-1.5 hover:bg-brand-50">
                      <span className="text-sm font-medium text-slate-900">{r.title}</span>
                      <span className="block text-xs text-slate-500">{r.description}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          );
        })}
      </div>
    </>
  );
}
