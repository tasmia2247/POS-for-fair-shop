"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable, FormModal, useOptions } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Alert, Badge, Button, DateRange, Field, PageHeader, Select, Tabs, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, monthStart, qty, today } from "@/lib/format";
import type { Named } from "@/lib/types";

interface StockRow {
  productId: string; sku: string; barcode: string | null; name: string; categoryName: string; unitCode: string; reorderLevel: string;
  sellingPrice: string; quantity: string; totalCost: string; averageCost: string; lowStock: boolean;
  branches: { branchId: string; branchCode: string; quantity: string }[];
}
interface MovementRow {
  id: string; businessDate: string; createdAt?: string; type: string; referenceNo: string | null; quantity: string; unitCost: string; totalCost: string;
  balanceQuantity: string; balanceValue: string; product: { sku: string; name: string }; branch: { code: string }; lotNo?: string | null;
}
interface LotRow {
  lotId: string; productId: string; productCode: string; sku: string; name: string; unitCode: string; lotNo: string | null; isDefault: boolean;
  expiryDate: string | null; expiryStatus: "EXPIRED" | "EXPIRING" | "OK" | "NO_EXPIRY"; daysToExpiry: number | null; quantity: string;
  unitCost?: string; mrp: string; sellingPrice: string; note: string | null; trackExpiry: boolean;
}
const EXPIRY_TONE = { EXPIRED: "red", EXPIRING: "amber", OK: "green", NO_EXPIRY: "slate" } as const;
const TYPES = ["PURCHASE", "PURCHASE_RETURN", "SALE", "SALE_RETURN", "TRANSFER_OUT", "TRANSFER_IN", "ADJUSTMENT_IN", "ADJUSTMENT_OUT"];

function Inventory() {
  const { branch, can } = useAuth();
  const categories = useOptions<Named>("/categories?status=ACTIVE&pageSize=500", (c) => c.name);
  const [tab, setTab] = useState<"stock" | "lots" | "movements">("stock");
  const [expiry, setExpiry] = useState("");
  const [editingLot, setEditingLot] = useState<LotRow | null>(null);
  const [lotVersion, setLotVersion] = useState(0);
  const toast = useToast();
  const showCost = can("products.cost_view");
  const [consolidated, setConsolidated] = useState(false);
  const [categoryId, setCategoryId] = useState("");
  const [lowStock, setLowStock] = useState("");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [type, setType] = useState("");
  const showConsolidated = consolidated && can("inventory.view_consolidated");
  return (
    <>
      <PageHeader title="Stock" description="Each branch keeps its own stock. The consolidated view only adds the branch balances together for visibility." />
      <Tabs tabs={[{ key: "stock", label: "Current stock" }, { key: "lots", label: "Lots & expiry" }, { key: "movements", label: "Stock movements" }]} value={tab} onChange={setTab} />
      {tab === "stock" && (!branch && !showConsolidated ? <Alert tone="amber">Select a branch.</Alert> : (
        <DataTable<StockRow>
          url="/inventory/stock"
          query={showConsolidated ? { consolidated: "true", categoryId, lowStock } : { branchId: branch?.id, categoryId, lowStock }}
          rowKey={(r) => r.productId}
          searchPlaceholder="Name, SKU or barcode…"
          filters={
            <>
              {can("inventory.view_consolidated") && (
                <Field label="View">
                  <Select value={consolidated ? "all" : "branch"} onChange={(e) => setConsolidated(e.target.value === "all")}>
                    <option value="branch">{branch?.name ?? "Branch"}</option>
                    <option value="all">Consolidated — all branches</option>
                  </Select>
                </Field>
              )}
              <Field label="Category">
                <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                  <option value="">All</option>
                  {categories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                </Select>
              </Field>
              <Field label="Show">
                <Select value={lowStock} onChange={(e) => setLowStock(e.target.value)}>
                  <option value="">All products</option>
                  <option value="true">Low stock only</option>
                </Select>
              </Field>
            </>
          }
          columns={[
            { key: "sku", header: "SKU", render: (r) => <span className="font-medium">{r.sku}</span> },
            { key: "name", header: "Product", render: (r) => <span>{r.name}<span className="block text-xs text-slate-500">{r.categoryName}</span></span> },
            { key: "quantity", header: "Quantity", align: "right", render: (r) => <span className={r.lowStock ? "font-semibold text-red-700" : "font-semibold"}>{qty(r.quantity)} {r.unitCode}</span> },
            ...(showConsolidated ? [{
              key: "branches", header: "By branch",
              render: (r: StockRow) => <span className="text-xs text-slate-600">{r.branches.map((b) => `${b.branchCode}: ${qty(b.quantity)}`).join(" · ")}</span>,
            }] : []),
            { key: "reorderLevel", header: "Reorder level", align: "right", render: (r) => qty(r.reorderLevel) },
            ...(showCost ? [
              { key: "averageCost", header: "Avg cost", align: "right" as const, render: (r: StockRow) => money(r.averageCost) },
              { key: "totalCost", header: "Stock value", align: "right" as const, render: (r: StockRow) => money(r.totalCost) },
            ] : []),
            { key: "sellingPrice", header: "Price", align: "right", render: (r) => money(r.sellingPrice) },
            { key: "alert", header: "", render: (r) => (r.lowStock ? <Badge tone="red">LOW</Badge> : null) },
          ]}
        />
      ))}
      {tab === "lots" && (!branch ? <Alert tone="amber">Select a branch.</Alert> : (
        <DataTable<LotRow>
          url="/inventory/lots"
          query={{ branchId: branch.id, expiry }}
          rowKey={(r) => r.lotId}
          reloadKey={lotVersion}
          searchPlaceholder="Product, SKU or lot no…"
          empty="No lot stock at this branch."
          filters={
            <Field label="Expiry">
              <Select value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                <option value="">All lots</option>
                <option value="EXPIRED">Expired</option>
                <option value="EXPIRING">Expiring within 30 days</option>
                <option value="OK">Not expiring soon</option>
              </Select>
            </Field>
          }
          columns={[
            { key: "name", header: "Product", render: (r) => <span>{r.name}<span className="block text-xs text-slate-500">{r.productCode} · {r.sku}</span></span> },
            { key: "lotNo", header: "Lot / batch", render: (r) => (r.isDefault ? <span className="text-slate-500">No lot recorded</span> : <span className="font-medium">{r.lotNo}</span>) },
            { key: "expiryDate", header: "Expiry", render: (r) => (r.expiryDate ? dateOnly(r.expiryDate) : "—") },
            { key: "expiryStatus", header: "Status", render: (r) => <Badge tone={EXPIRY_TONE[r.expiryStatus]}>{r.expiryStatus === "NO_EXPIRY" ? "No expiry recorded" : r.expiryStatus === "EXPIRING" ? `Expires in ${r.daysToExpiry} days` : r.expiryStatus}</Badge> },
            { key: "quantity", header: "Quantity", align: "right", render: (r) => <span className="font-semibold">{qty(r.quantity)} {r.unitCode}</span> },
            ...(showCost ? [{ key: "unitCost", header: "Lot cost", align: "right" as const, render: (r: LotRow) => (r.isDefault ? "" : money(r.unitCost)) }] : []),
            { key: "mrp", header: "MRP", align: "right", render: (r) => money(r.mrp) },
            { key: "sellingPrice", header: "Sale price", align: "right", render: (r) => money(r.sellingPrice) },
            {
              key: "_a", header: "", align: "right",
              render: (r) => can("inventory.lot_manage") && !r.isDefault ? <Button size="sm" variant="ghost" onClick={() => setEditingLot(r)}>Correct expiry</Button> : null,
            },
          ]}
        />
      ))}
      <FormModal open={!!editingLot} title={editingLot ? `Lot ${editingLot.lotNo} — ${editingLot.name}` : ""} submitLabel="Save" size="sm"
        initial={{ expiryDate: editingLot?.expiryDate ?? "", note: editingLot?.note ?? "" }}
        fields={[
          { name: "expiryDate", label: "Expiry date", type: "date", span: 2, hint: "Only the date is corrected here; quantities change through purchases, sales and stock adjustments." },
          { name: "note", label: "Note", type: "textarea" },
        ]}
        onClose={() => setEditingLot(null)}
        onSubmit={async (v) => {
          await api.patch(`/inventory/lots/${editingLot!.lotId}`, { expiryDate: v.expiryDate || null, note: v.note || null });
          toast("Lot updated");
          setLotVersion((x) => x + 1);
        }} />
      {tab === "movements" && (
        <DataTable<MovementRow>
          url="/inventory/movements"
          query={{ branchId: branch?.id, from, to, type }}
          searchPlaceholder="Reference, product…"
          filters={
            <>
              <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
              <Field label="Type">
                <Select value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="">All</option>
                  {TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
                </Select>
              </Field>
            </>
          }
          columns={[
            { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
            { key: "branch", header: "Branch", render: (r) => r.branch?.code },
            { key: "product", header: "Product", render: (r) => <span>{r.product?.name}<span className="block text-xs text-slate-500">{r.product?.sku}{r.lotNo ? ` · lot ${r.lotNo}` : ""}</span></span> },
            { key: "type", header: "Type", render: (r) => <Badge tone={Number(r.quantity) > 0 ? "green" : "amber"}>{r.type}</Badge> },
            { key: "referenceNo", header: "Reference", render: (r) => r.referenceNo ?? "" },
            { key: "quantity", header: "Qty", align: "right", render: (r) => <span className={Number(r.quantity) < 0 ? "text-red-700" : "text-emerald-700"}>{Number(r.quantity) > 0 ? "+" : ""}{qty(r.quantity)}</span> },
            ...(showCost ? [
              { key: "unitCost", header: "Unit cost", align: "right" as const, render: (r: MovementRow) => money(r.unitCost) },
              { key: "totalCost", header: "Value", align: "right" as const, render: (r: MovementRow) => money(r.totalCost) },
            ] : []),
            { key: "balanceQuantity", header: "Balance qty", align: "right", render: (r) => qty(r.balanceQuantity) },
            ...(showCost ? [{ key: "balanceValue", header: "Balance value", align: "right" as const, render: (r: MovementRow) => money(r.balanceValue) }] : []),
          ]}
        />
      )}
    </>
  );
}

export default function InventoryPage() {
  return <Require any={["inventory.view"]}><Inventory /></Require>;
}
