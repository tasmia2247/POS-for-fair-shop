"use client";

import { dateOnly, money, qty } from "@/lib/format";
import type { LotOption, Product } from "@/lib/types";
import { useFetch } from "./data";
import { ProductPicker } from "./pickers";
import { Input, Select } from "./ui";

export interface DocLine {
  product: Product;
  quantity: string;
  /** Second number on the line: unit cost for purchases, optional cost for stock increases. */
  value: string;
  /** Lot details for lot-tracked products. */
  lotId?: string;
  lotNo?: string;
  expiryDate?: string;
}

/** Existing lots of a product at the branch, for adjusting a specific lot. */
function LotSelect({ productId, branchId, value, onChange }: { productId: string; branchId: string; value: string; onChange: (lotId: string) => void }) {
  const { data } = useFetch<LotOption[]>(`/products/${productId}/lots?branchId=${branchId}`);
  return (
    <Select aria-label="Lot" className="w-64 py-1 text-xs" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Oldest stock first / new lot</option>
      {(data ?? []).map((l) => (
        <option key={l.lotId} value={l.lotId}>
          {l.isDefault ? "No lot recorded" : `Lot ${l.lotNo}`} · {qty(l.quantity)}{l.expiryDate ? ` · exp ${dateOnly(l.expiryDate)}` : ""}{l.expired ? " (expired)" : ""}
        </option>
      ))}
    </Select>
  );
}

/**
 * Product line entry shared by purchases, transfers and stock adjustments.
 * `lotMode` adds lot fields for lot-tracked products: "receive" asks for the lot number and
 * expiry of goods coming in; "adjust" lets an existing lot be chosen, or a new one named.
 */
export function LineEditor({ branchId, lines, onChange, valueLabel, signed, showTotal, lotMode }: {
  branchId?: string; lines: DocLine[]; onChange: (lines: DocLine[]) => void;
  valueLabel?: string; signed?: boolean; showTotal?: boolean; lotMode?: "receive" | "adjust";
}) {
  const add = (p: Product) => {
    if (lines.some((l) => l.product.id === p.id)) return;
    onChange([...lines, { product: p, quantity: "", value: valueLabel && !signed ? String(Number(p.purchaseCost ?? 0) || "") : "" }]);
  };
  const set = (id: string, patch: Partial<DocLine>) => onChange(lines.map((l) => (l.product.id === id ? { ...l, ...patch } : l)));
  const total = lines.reduce((s, l) => s + Number(l.quantity || 0) * Number(l.value || 0), 0);
  const columns = 3 + (branchId ? 1 : 0) + (valueLabel ? 1 : 0) + (showTotal ? 1 : 0);
  return (
    <div className="overflow-x-auto rounded-md border border-slate-200">
      <div className="border-b border-slate-200 p-2">
        <ProductPicker branchId={branchId} onPick={add} placeholder="Add product: scan barcode / SKU or type a name…" />
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
            <th className="px-3 py-2">Product</th>
            {branchId && <th className="px-3 py-2 text-right">In stock</th>}
            <th className="px-3 py-2 text-right">{signed ? "Quantity (+ add / − remove)" : "Quantity"}</th>
            {valueLabel && <th className="px-3 py-2 text-right">{valueLabel}</th>}
            {showTotal && <th className="px-3 py-2 text-right">Line total</th>}
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-500">No products added yet.</td></tr>}
          {lines.map((l) => {
            const lots = !!lotMode && l.product.trackLots;
            const adding = !signed || Number(l.quantity) > 0;
            return [
              <tr key={l.product.id} className={lots ? "" : "border-b border-slate-100 last:border-0"}>
                <td className="px-3 py-1.5">{l.product.name}<span className="block text-xs text-slate-500">{l.product.sku} · {l.product.unitCode}</span></td>
                {branchId && <td className="num px-3 py-1.5 text-slate-600">{l.product.stockQuantity === undefined ? "" : qty(l.product.stockQuantity)}</td>}
                <td className="px-3 py-1.5">
                  <Input aria-label={`Quantity of ${l.product.name}`} className="ml-auto w-32 py-1 text-right" type="number" step={l.product.allowDecimal ? "0.001" : "1"}
                    min={signed ? undefined : 0} value={l.quantity} onChange={(e) => set(l.product.id, { quantity: e.target.value })} />
                </td>
                {valueLabel && (
                  <td className="px-3 py-1.5">
                    <Input aria-label={`${valueLabel} of ${l.product.name}`} className="ml-auto w-32 py-1 text-right" type="number" min={0} step="0.01"
                      value={l.value} onChange={(e) => set(l.product.id, { value: e.target.value })} />
                  </td>
                )}
                {showTotal && <td className="num px-3 py-1.5 font-medium">{money(Number(l.quantity || 0) * Number(l.value || 0))}</td>}
                <td className="px-2 py-1.5 text-right">
                  <button type="button" aria-label={`Remove ${l.product.name}`} className="rounded px-2 py-1 text-slate-400 hover:bg-red-50 hover:text-red-700"
                    onClick={() => onChange(lines.filter((x) => x.product.id !== l.product.id))}>✕</button>
                </td>
              </tr>,
              lots && (
                <tr key={`${l.product.id}-lot`} className="border-b border-slate-100 bg-slate-50/60 last:border-0">
                  <td colSpan={columns} className="px-3 pb-2 pt-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                      <span className="font-medium">Lot</span>
                      {lotMode === "adjust" && branchId && (
                        <LotSelect productId={l.product.id} branchId={branchId} value={l.lotId ?? ""} onChange={(lotId) => set(l.product.id, { lotId: lotId || undefined, lotNo: "", expiryDate: "" })} />
                      )}
                      {adding && !l.lotId && (
                        <>
                          <Input aria-label={`Lot number of ${l.product.name}`} className="w-40 py-1 text-xs" maxLength={60} placeholder={lotMode === "receive" ? "Lot no (auto if empty)" : "New lot no"}
                            value={l.lotNo ?? ""} onChange={(e) => set(l.product.id, { lotNo: e.target.value })} />
                          <span>Expiry{l.product.trackExpiry ? " *" : ""}</span>
                          <Input aria-label={`Expiry date of ${l.product.name}`} type="date" className="w-40 py-1 text-xs"
                            value={l.expiryDate ?? ""} onChange={(e) => set(l.product.id, { expiryDate: e.target.value })} />
                          {l.product.trackExpiry && !l.expiryDate && (lotMode === "receive" || l.lotNo) && <span className="font-medium text-red-700">Expiry date required</span>}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ),
            ];
          })}
        </tbody>
        {showTotal && lines.length > 0 && (
          <tfoot><tr className="border-t-2 border-slate-200 bg-slate-50 font-semibold"><td colSpan={branchId ? 4 : 3} className="px-3 py-2 text-right">Goods value</td><td className="num px-3 py-2">{money(total)}</td><td /></tr></tfoot>
        )}
      </table>
    </div>
  );
}
