"use client";

import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { Alert, Badge, Button, Input, Modal, PageHeader, Spinner, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateTime, qty } from "@/lib/format";

interface CountItem { id: string; productId: string; systemQuantity: string; countedQuantity: string | null; difference: string | null; product: { sku: string; name: string; unit?: { shortCode: string } } }
interface Count {
  id: string; countNo: string; status: string; remarks: string | null; createdAt: string; postedAt: string | null; adjustmentId: string | null;
  branch: { code: string; name: string }; items?: CountItem[]; totals?: { items: number; counted: number };
}

function CountSheet({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: count, loading, reload } = useFetch<Count>(id ? `/stock-counts/${id}` : null);
  const [entered, setEntered] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = count?.status === "DRAFT";
  const dirty = Object.entries(entered).filter(([, v]) => v !== "");

  const save = async () => {
    if (dirty.length === 0) return;
    await api.patch(`/stock-counts/${id}/items`, { items: dirty.map(([productId, countedQuantity]) => ({ productId, countedQuantity })) });
    setEntered({});
  };
  const act = async (fn: () => Promise<void>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      toast(message);
      reload();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const items = (count?.items ?? []).filter((i) => !filter || `${i.product.name} ${i.product.sku}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <Modal open={!!id} title={count ? `Stock count ${count.countNo}` : "Stock count"} onClose={onClose} size="xl" footer={draft && (
      <>
        {can("stock_counts.create") && <Button variant="danger" disabled={busy} onClick={() => act(async () => { await api.post(`/stock-counts/${id}/cancel`); }, "Count cancelled")}>Cancel count</Button>}
        {can("stock_counts.create") && <Button variant="secondary" loading={busy} disabled={dirty.length === 0} onClick={() => act(save, "Counts saved")}>Save counts</Button>}
        {can("stock_counts.approve") && (
          <Button loading={busy} onClick={() => act(async () => { await save(); await api.post(`/stock-counts/${id}/post`); }, "Count posted — differences adjusted")}>Post count</Button>
        )}
      </>
    )}>
      {loading || !count ? <Spinner /> : (
        <div className="space-y-3">
          {error && <Alert>{error}</Alert>}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
            <span><b>{count.branch.name}</b></span><Badge>{count.status}</Badge>
            <span className="text-slate-500">Created {dateTime(count.createdAt)}</span>
            <span className="text-slate-500">{count.totals?.counted ?? 0} of {count.totals?.items ?? 0} counted</span>
            <Input className="ml-auto w-56 py-1" placeholder="Filter products…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter products" />
          </div>
          {draft && <Alert tone="blue">Enter the physically counted quantity. Leave a line empty if it was not counted. Posting compares against the live system quantity and creates a count-difference adjustment.</Alert>}
          {count.status === "POSTED" && count.adjustmentId && <Alert tone="green">Differences were posted as a stock adjustment — see Stock Adjustments.</Alert>}
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
                <th className="px-3 py-2">Product</th><th className="px-3 py-2 text-right">System qty</th><th className="px-3 py-2 text-right">Counted qty</th><th className="px-3 py-2 text-right">Difference</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const value = entered[i.productId] ?? (i.countedQuantity === null ? "" : String(Number(i.countedQuantity)));
                const diff = value === "" ? null : Number(value) - Number(i.systemQuantity);
                return (
                  <tr key={i.id} className="border-b border-slate-100">
                    <td className="px-3 py-1.5">{i.product.name}<span className="block text-xs text-slate-500">{i.product.sku}</span></td>
                    <td className="num px-3 py-1.5">{qty(i.systemQuantity)} {i.product.unit?.shortCode ?? ""}</td>
                    <td className="px-3 py-1.5">
                      {draft && can("stock_counts.create") ? (
                        <Input aria-label={`Counted quantity of ${i.product.name}`} className="ml-auto w-32 py-1 text-right" type="number" min={0} step="0.001" value={value}
                          onChange={(e) => setEntered((v) => ({ ...v, [i.productId]: e.target.value }))} />
                      ) : <span className="num block">{i.countedQuantity === null ? "—" : qty(i.countedQuantity)}</span>}
                    </td>
                    <td className={`num px-3 py-1.5 font-semibold ${diff === null || diff === 0 ? "text-slate-400" : diff < 0 ? "text-red-700" : "text-emerald-700"}`}>
                      {diff === null ? "—" : `${diff > 0 ? "+" : ""}${qty(diff)}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

function Counts({ branchId }: { branchId: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      const count = await api.post<Count>("/stock-counts", { branchId });
      setVersion((v) => v + 1);
      setOpenId(count.id);
    } catch (e) {
      toast(errorMessage(e), "red");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageHeader title="Stock Count" description="Physical stock counting. A new count sheet lists every active product with its system quantity."
        actions={can("stock_counts.create") && <Button loading={busy} onClick={start}>+ Start new count</Button>} />
      <DataTable<Count>
        url="/stock-counts"
        query={{ branchId }}
        searchable={false}
        reloadKey={version}
        onRowClick={(c) => setOpenId(c.id)}
        empty="No stock counts yet."
        columns={[
          { key: "countNo", header: "Count", render: (c) => <span className="font-medium text-brand-800">{c.countNo}</span> },
          { key: "createdAt", header: "Started", render: (c) => dateTime(c.createdAt) },
          { key: "postedAt", header: "Posted", render: (c) => dateTime(c.postedAt) },
          { key: "remarks", header: "Remarks", render: (c) => c.remarks ?? "" },
          { key: "status", header: "Status", render: (c) => <Badge>{c.status}</Badge> },
        ]}
      />
      <CountSheet id={openId} onClose={() => setOpenId(null)} onChanged={() => setVersion((v) => v + 1)} />
    </>
  );
}

export default function StockCountsPage() {
  return <Require any={["stock_counts.view"]}><NeedBranch>{(branchId) => <Counts branchId={branchId} />}</NeedBranch></Require>;
}
