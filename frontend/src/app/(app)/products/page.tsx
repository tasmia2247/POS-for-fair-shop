"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { Barcode, BarcodeLabel } from "@/components/barcode";
import { DataTable, useFetch, useOptions } from "@/components/data";
import { Alert, Badge, Button, cx, Field, Input, Modal, PageHeader, Select, Spinner, useToast } from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, qty } from "@/lib/format";
import type { LotOption, Named, Product, ProductBarcode } from "@/lib/types";

type Option = { value: string; label: string };
interface Draft {
  sku: string; name: string; barcode: string; generateBarcode: boolean; extraBarcodes: string; categoryId: string; brandId: string; unitId: string;
  mrp: string; sellingPrice: string; purchaseCost: string; reorderLevel: string; status: string;
  taxEnabled: boolean; taxType: string; vatRate: string; trackLots: boolean; trackExpiry: boolean;
}
const TAX_TYPES: Option[] = [{ value: "VAT", label: "VAT" }, { value: "SD", label: "Supplementary duty (SD)" }, { value: "OTHER", label: "Other tax" }];
const KIND: Record<string, string> = { MANUFACTURER: "Manufacturer", ADDITIONAL: "Additional", INTERNAL: "Generated in-house" };
const num = (v: string) => Number(v || 0);

const Section = ({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) => (
  <fieldset className="rounded-md border border-slate-200 p-3">
    <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-600">{title}</legend>
    {hint && <p className="mb-2 text-xs text-slate-500">{hint}</p>}
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-6">{children}</div>
  </fieldset>
);

/** Product add / edit form. Fields a user may not change are shown locked; the API enforces the same rules. */
function ProductForm({ product, categories, brands, units, onClose, onSaved }: {
  product: Product | null; categories: Option[]; brands: Option[]; units: Option[]; onClose: () => void; onSaved: (id: string) => void;
}) {
  const { can } = useAuth();
  const toast = useToast();
  const editing = !!product;
  const canPrice = !editing || can("products.price_edit");
  const canCost = can("products.cost_view") && canPrice;
  const canTax = can("products.tax_edit");
  const canBarcode = !editing || can("products.barcode_manage");
  const [d, setD] = useState<Draft>(() => ({
    sku: product?.sku ?? "", name: product?.name ?? "", barcode: product?.barcode ?? "", generateBarcode: false, extraBarcodes: "",
    categoryId: product?.categoryId ?? "", brandId: product?.brandId ?? "", unitId: product?.unitId ?? "",
    mrp: product ? String(Number(product.mrp)) : "", sellingPrice: product ? String(Number(product.sellingPrice)) : "",
    purchaseCost: product?.purchaseCost !== undefined ? String(Number(product.purchaseCost)) : "",
    reorderLevel: product ? String(Number(product.reorderLevel)) : "0", status: product?.status ?? "ACTIVE",
    taxEnabled: !!product?.taxType, taxType: product?.taxType ?? "VAT", vatRate: product?.taxType ? String(Number(product.vatRate)) : "",
    trackLots: product?.trackLots ?? false, trackExpiry: product?.trackExpiry ?? false,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setD((x) => ({ ...x, [key]: value }));

  const problems: string[] = [];
  if (!d.sku.trim()) problems.push("SKU is required.");
  if (d.name.trim().length < 2) problems.push("Product name is required.");
  if (!d.categoryId || !d.unitId) problems.push("Category and unit are required.");
  if (!(num(d.mrp) > 0)) problems.push("MRP is required and must be greater than zero.");
  if (!(num(d.sellingPrice) > 0)) problems.push("Sale Price is required and must be greater than zero.");
  if (canCost && !(num(d.purchaseCost) > 0)) problems.push("Cost Price is required and must be greater than zero.");
  if (num(d.sellingPrice) > num(d.mrp) && num(d.mrp) > 0) problems.push("Sale Price cannot be higher than MRP.");
  if (d.taxEnabled && !(num(d.vatRate) > 0 && num(d.vatRate) <= 100)) problems.push("Enter a tax rate above 0 and up to 100, or switch tax off.");
  if (!editing && !can("products.cost_view")) problems.push("Creating a product needs permission to see and set the Cost Price.");
  const margin = canCost && num(d.sellingPrice) > 0 && num(d.purchaseCost) > 0 ? ((num(d.sellingPrice) - num(d.purchaseCost)) / num(d.sellingPrice)) * 100 : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (problems.length) return;
    setBusy(true);
    setError(null);
    const extra = d.extraBarcodes.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    const body: Record<string, unknown> = {
      sku: d.sku.trim(), name: d.name.trim(), categoryId: d.categoryId, brandId: d.brandId || null, unitId: d.unitId,
      reorderLevel: String(num(d.reorderLevel)), trackLots: d.trackLots || d.trackExpiry, trackExpiry: d.trackExpiry,
      ...(canPrice ? { mrp: num(d.mrp).toFixed(2), sellingPrice: num(d.sellingPrice).toFixed(2) } : {}),
      ...(canCost ? { purchaseCost: num(d.purchaseCost).toFixed(2) } : {}),
      ...(canTax ? (d.taxEnabled ? { taxType: d.taxType, vatRate: String(num(d.vatRate)) } : { taxType: null }) : {}),
    };
    try {
      if (editing) {
        if (canBarcode && (d.barcode.trim() || null) !== product.barcode) body.barcode = d.barcode.trim() || null;
        body.status = d.status;
        await api.patch(`/products/${product.id}`, body);
        toast("Product saved");
        onSaved(product.id);
      } else {
        if (d.generateBarcode) body.generateBarcode = true;
        else if (d.barcode.trim()) body.barcode = d.barcode.trim();
        if (extra.length) body.additionalBarcodes = extra.map((barcode) => ({ barcode }));
        const created = await api.post<{ id: string; productCode: string }>("/products", body);
        toast(`Product ${created.productCode} created`);
        onSaved(created.id);
      }
      onClose();
    } catch (err) {
      const field = err instanceof ApiError ? (err.details as { field?: string } | undefined)?.field : undefined;
      setError({ text: errorMessage(err), field });
    } finally {
      setBusy(false);
    }
  };

  const bad = (field: string) => (error?.field === field ? "border-red-500 bg-red-50" : undefined);
  return (
    <Modal open title={editing ? `Edit product — ${product.productCode}` : "New product"} onClose={onClose} size="lg">
      <form onSubmit={submit} className="space-y-4">
        {error && <Alert>{error.text}</Alert>}
        <Section title="Identification">
          <Field label="Product ID" className="sm:col-span-2" hint="Assigned by the system; never changes.">
            <Input value={product?.productCode ?? "Assigned on save"} disabled />
          </Field>
          <Field label="SKU" required className="sm:col-span-2" hint="Unique product code.">
            <Input value={d.sku} onChange={(e) => set("sku", e.target.value)} maxLength={60} className={bad("sku")} autoFocus={!editing} />
          </Field>
          <Field label="Status" className="sm:col-span-2">
            <Select value={d.status} disabled={!editing || !can("products.delete")} onChange={(e) => set("status", e.target.value)}>
              <option value="ACTIVE">Active</option>
              <option value="INACTIVE">Inactive</option>
            </Select>
          </Field>
          <Field label="Product name" required className="sm:col-span-6">
            <Input value={d.name} onChange={(e) => set("name", e.target.value)} maxLength={200} />
          </Field>
          <Field label="Category" required className="sm:col-span-2">
            <Select value={d.categoryId} onChange={(e) => set("categoryId", e.target.value)}>
              <option value="">Select…</option>
              {categories.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </Field>
          <Field label="Brand" className="sm:col-span-2">
            <Select value={d.brandId} onChange={(e) => set("brandId", e.target.value)}>
              <option value="">— None —</option>
              {brands.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </Field>
          <Field label="Unit of measurement" required className="sm:col-span-2">
            <Select value={d.unitId} onChange={(e) => set("unitId", e.target.value)}>
              <option value="">Select…</option>
              {units.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </Field>
        </Section>

        <Section title="Barcodes" hint={editing ? "The primary barcode is edited here. Additional barcodes, generated barcodes and label printing are in the product's Barcodes view." : undefined}>
          <Field label="Existing barcode (manufacturer / system)" className="sm:col-span-3" hint="Scan it into this field, or leave empty.">
            <Input value={d.generateBarcode ? "" : d.barcode} disabled={!canBarcode || d.generateBarcode} onChange={(e) => set("barcode", e.target.value)} maxLength={60}
              className={bad("barcode")} placeholder={d.generateBarcode ? "Will be generated on save" : ""} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} />
          </Field>
          {!editing && (
            <>
              <label className="flex items-center gap-2 self-end pb-2 text-sm sm:col-span-3">
                <input type="checkbox" checked={d.generateBarcode} onChange={(e) => set("generateBarcode", e.target.checked)} />
                No barcode on the pack — generate one
              </label>
              <Field label="Additional barcodes (same product, other flavour / variant / pack)" className="sm:col-span-6" hint="Optional. One per line or separated by commas; labels can be added afterwards.">
                <Input value={d.extraBarcodes} onChange={(e) => set("extraBarcodes", e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} />
              </Field>
            </>
          )}
        </Section>

        <Section title="Prices" hint="The three prices are kept separately. Sale Price is what the Invoice charges; stock is valued at weighted-average purchase cost, not at the Cost Price entered here.">
          <Field label="MRP (৳)" required className="sm:col-span-2" hint="Maximum retail price on the pack.">
            <Input type="number" min={0} step="0.01" inputMode="decimal" className={cx("text-right", bad("mrp"))} value={d.mrp} disabled={!canPrice} onChange={(e) => set("mrp", e.target.value)} />
          </Field>
          <Field label="Sale Price (৳)" required className="sm:col-span-2" hint="Cannot be above MRP.">
            <Input type="number" min={0} step="0.01" inputMode="decimal" className={cx("text-right", bad("sellingPrice"))} value={d.sellingPrice} disabled={!canPrice} onChange={(e) => set("sellingPrice", e.target.value)} />
          </Field>
          <Field label="Cost Price (৳)" required className="sm:col-span-2" hint={can("products.cost_view") ? (margin === null ? "Purchase cost per unit." : `Margin on sale price ${margin.toFixed(1)}%.`) : "Hidden — you are not permitted to see cost."}>
            <Input type={can("products.cost_view") ? "number" : "text"} min={0} step="0.01" inputMode="decimal" className={cx("text-right", bad("purchaseCost"))}
              value={can("products.cost_view") ? d.purchaseCost : "••••"} disabled={!canCost} onChange={(e) => set("purchaseCost", e.target.value)} />
          </Field>
          {editing && !canPrice && <p className="text-xs text-amber-700 sm:col-span-6">You are not permitted to change prices.</p>}
          {num(d.mrp) > 0 && num(d.sellingPrice) > 0 && num(d.mrp) > num(d.sellingPrice) && (
            <p className="text-xs text-emerald-700 sm:col-span-6">Customer saves ৳{money(num(d.mrp) - num(d.sellingPrice))} per unit against MRP.</p>
          )}
        </Section>

        <Section title="Tax / VAT (optional)" hint="Leave switched off when the product carries no tax. When on, tax is calculated on the net amount and added on top of the price on the invoice.">
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={d.taxEnabled} disabled={!canTax} onChange={(e) => set("taxEnabled", e.target.checked)} />
            Tax applies to this product
          </label>
          {d.taxEnabled && (
            <>
              <Field label="Tax type" required className="sm:col-span-2">
                <Select value={d.taxType} disabled={!canTax} onChange={(e) => set("taxType", e.target.value)}>
                  {TAX_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Field>
              <Field label="Rate (%)" required className="sm:col-span-2">
                <Input type="number" min={0} max={100} step="0.01" className={cx("text-right", bad("vatRate"))} value={d.vatRate} disabled={!canTax} onChange={(e) => set("vatRate", e.target.value)} />
              </Field>
            </>
          )}
          {!canTax && <p className="text-xs text-amber-700 sm:col-span-6">You are not permitted to configure tax.</p>}
        </Section>

        <Section title="Stock, lots and expiry">
          <Field label="Reorder level" className="sm:col-span-2" hint="Low-stock warning at or below this quantity.">
            <Input type="number" min={0} step="any" className="text-right" value={d.reorderLevel} onChange={(e) => set("reorderLevel", e.target.value)} />
          </Field>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" className="mt-1" checked={d.trackLots || d.trackExpiry} disabled={d.trackExpiry} onChange={(e) => set("trackLots", e.target.checked)} />
            <span>Track lots / batches<span className="block text-xs text-slate-500">Stock is received and sold by lot number.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" className="mt-1" checked={d.trackExpiry} onChange={(e) => setD((x) => ({ ...x, trackExpiry: e.target.checked, trackLots: e.target.checked || x.trackLots }))} />
            <span>Track expiry dates<span className="block text-xs text-slate-500">Each lot needs an expiry date; expired lots cannot be sold.</span></span>
          </label>
        </Section>

        {problems.length > 0 && <Alert tone="amber"><ul className="list-disc pl-4">{problems.map((p) => <li key={p}>{p}</li>)}</ul></Alert>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={busy} disabled={problems.length > 0}>{editing ? "Save product" : "Create product"}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Product details: prices, tax, lots at the branch, and the barcode manager with label printing. */
function ProductView({ id, branchId, onClose, onEdit, onChanged }: { id: string; branchId?: string; onClose: () => void; onEdit: (p: Product) => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: p, error, reload } = useFetch<Product & { lots?: LotOption[] }>(`/products/${id}${branchId ? `?branchId=${branchId}` : ""}`);
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [printing, setPrinting] = useState<{ barcode: ProductBarcode; copies: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const manage = can("products.barcode_manage");
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done);
      reload();
      onChanged();
    } catch (e) {
      toast(errorMessage(e), "red");
    } finally {
      setBusy(false);
    }
  };
  const add = () => run(async () => {
    await api.post(`/products/${id}/barcodes`, { barcode: code.trim(), label: label.trim() || undefined });
    setCode("");
    setLabel("");
  }, "Barcode added");

  if (printing && p) {
    const copies = Math.min(200, Math.max(1, Math.floor(Number(printing.copies) || 1)));
    return (
      <Modal open title={`Print labels — ${p.name}`} onClose={() => setPrinting(null)} size="lg" footer={
        <>
          <Button variant="secondary" onClick={() => setPrinting(null)}>Back</Button>
          <Button onClick={() => window.print()}>Print {copies} label{copies === 1 ? "" : "s"}</Button>
        </>
      }>
        <div className="no-print mb-3 flex items-end gap-3">
          <Field label="Number of labels"><Input type="number" min={1} max={200} className="w-32 text-right" value={printing.copies} onChange={(e) => setPrinting({ ...printing, copies: e.target.value })} /></Field>
          <p className="pb-2 text-xs text-slate-500">Printed as {/^\d{13}$/.test(printing.barcode.barcode) ? "EAN-13" : "Code 128"} — readable by any USB retail scanner.</p>
        </div>
        <div className="print-area flex flex-wrap gap-2">
          {Array.from({ length: copies }, (_, i) => (
            <BarcodeLabel key={i} name={p.name} barcode={printing.barcode.barcode} sellingPrice={p.sellingPrice} mrp={p.mrp} note={printing.barcode.label} />
          ))}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open title={p ? `${p.productCode} — ${p.name}` : "Product"} onClose={onClose} size="lg" footer={
      <>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        {p && can("products.edit") && <Button onClick={() => onEdit(p)}>Edit product</Button>}
      </>
    }>
      {error && <Alert>{error}</Alert>}
      {!p ? !error && <Spinner /> : (
        <div className="space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3">
            <p><span className="text-slate-500">Product ID</span><br /><span className="font-semibold">{p.productCode}</span></p>
            <p><span className="text-slate-500">SKU</span><br /><span className="font-semibold">{p.sku}</span></p>
            <p><span className="text-slate-500">Status</span><br /><Badge>{p.status}</Badge></p>
            <p><span className="text-slate-500">Category / brand</span><br />{p.categoryName}{p.brandName ? ` · ${p.brandName}` : ""}</p>
            <p><span className="text-slate-500">Unit</span><br />{p.unitName} ({p.unitCode})</p>
            <p><span className="text-slate-500">Reorder level</span><br />{qty(p.reorderLevel)}</p>
            <p><span className="text-slate-500">MRP</span><br /><span className="font-semibold tabular-nums">৳{money(p.mrp)}</span></p>
            <p><span className="text-slate-500">Sale Price</span><br /><span className="font-semibold tabular-nums">৳{money(p.sellingPrice)}</span></p>
            <p><span className="text-slate-500">Cost Price</span><br />{p.purchaseCost !== undefined ? <span className="font-semibold tabular-nums">৳{money(p.purchaseCost)}</span> : <span className="text-slate-400">not visible</span>}</p>
            <p><span className="text-slate-500">Tax</span><br />{p.taxType ? `${p.taxType} ${Number(p.vatRate)}% (added on top)` : "None configured"}</p>
            <p><span className="text-slate-500">Lots</span><br />{p.trackLots ? "Tracked" : "Not tracked"}{p.trackExpiry ? " · expiry required" : ""}</p>
          </div>

          <div>
            <p className="mb-1 font-semibold">Barcodes</p>
            {p.barcodes.length === 0 && <p className="text-slate-500">No barcode yet. Add the code on the pack, or generate one for a locally sourced product.</p>}
            <div className="divide-y divide-slate-100 rounded-md border border-slate-200">
              {p.barcodes.map((b) => (
                <div key={b.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                  <Barcode value={b.barcode} height={30} moduleWidth={1.1} />
                  <div className="min-w-32 flex-1">
                    <p>{KIND[b.kind]}{b.isPrimary && <span className="ml-2"><Badge tone="green">Primary</Badge></span>}</p>
                    <p className="text-xs text-slate-500">{b.label ?? "No label"}</p>
                  </div>
                  <Button size="sm" variant="secondary" onClick={() => setPrinting({ barcode: b, copies: "12" })}>Print labels</Button>
                  {manage && !b.isPrimary && <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => api.patch(`/product-barcodes/${b.id}`, { isPrimary: true }), "Primary barcode changed")}>Make primary</Button>}
                  {manage && <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => api.delete(`/product-barcodes/${b.id}`), "Barcode removed")}>Remove</Button>}
                </div>
              ))}
            </div>
            {manage ? (
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <Field label="Add barcode (scan or type)"><Input className="w-56" value={code} maxLength={60} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && code.trim().length >= 3) { e.preventDefault(); void add(); } }} /></Field>
                <Field label="Label (flavour / variant / pack)"><Input className="w-56" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} placeholder="optional" /></Field>
                <Button variant="secondary" disabled={busy || code.trim().length < 3} onClick={() => void add()}>Add</Button>
                <Button variant="secondary" disabled={busy} onClick={() => run(() => api.post(`/products/${id}/barcodes/generate`, { label: label.trim() || undefined }), "Barcode generated")}>Generate barcode</Button>
              </div>
            ) : <p className="mt-2 text-xs text-slate-500">You can view and print barcodes; managing them needs the barcode permission.</p>}
          </div>

          {p.lots && (
            <div>
              <p className="mb-1 font-semibold">Stock by lot at this branch</p>
              {p.lots.length === 0 ? <p className="text-slate-500">No stock at this branch.</p> : (
                <div className="overflow-x-auto rounded-md border border-slate-200">
                  <table className="w-full text-sm">
                    <thead><tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
                      <th className="px-3 py-1.5">Lot</th><th className="px-3 py-1.5">Expiry</th><th className="px-3 py-1.5 text-right">Quantity</th>{p.lots.some((l) => l.unitCost !== undefined) && <th className="px-3 py-1.5 text-right">Lot cost</th>}
                    </tr></thead>
                    <tbody>
                      {p.lots.map((l) => (
                        <tr key={l.lotId} className="border-b border-slate-100 last:border-0">
                          <td className="px-3 py-1.5">{l.isDefault ? <span className="text-slate-500">No lot recorded</span> : l.lotNo}</td>
                          <td className="px-3 py-1.5">{l.expiryDate ? dateOnly(l.expiryDate) : "—"}{l.expired && <span className="ml-2"><Badge tone="red">Expired</Badge></span>}</td>
                          <td className="num px-3 py-1.5">{qty(l.quantity)} {p.unitCode}</td>
                          {l.unitCost !== undefined && <td className="num px-3 py-1.5">{money(l.unitCost)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function Products() {
  const { branch, can } = useAuth();
  const categories = useOptions<Named>("/categories?status=ACTIVE&pageSize=500", (c) => c.name);
  const brands = useOptions<Named>("/brands?status=ACTIVE&pageSize=500", (b) => b.name);
  const units = useOptions<Named & { shortCode: string }>("/units?status=ACTIVE&pageSize=500", (u) => `${u.name} (${u.shortCode})`);
  const [categoryId, setCategoryId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [status, setStatus] = useState("ACTIVE");
  const [version, setVersion] = useState(0);
  const [form, setForm] = useState<{ product: Product | null } | null>(null);
  const [viewId, setViewId] = useState<string | null>(null);
  const showCost = can("products.cost_view");
  const refresh = () => setVersion((v) => v + 1);
  return (
    <>
      <PageHeader title="Products" description={`Product master. Stock shown is for ${branch?.name ?? "the selected branch"}. Click a product for barcodes, labels and lots.`}
        actions={can("products.create") && <Button onClick={() => setForm({ product: null })}>+ New product</Button>} />
      <DataTable<Product>
        url="/products"
        query={{ branchId: branch?.id, categoryId, brandId, status }}
        reloadKey={version}
        searchPlaceholder="Name, Product ID, SKU or barcode…"
        onRowClick={(p) => setViewId(p.id)}
        filters={
          <>
            <Field label="Category">
              <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">All</option>
                {categories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </Select>
            </Field>
            <Field label="Brand">
              <Select value={brandId} onChange={(e) => setBrandId(e.target.value)}>
                <option value="">All</option>
                {brands.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </Select>
            </Field>
            <Field label="Status">
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                <option value="ACTIVE">Active</option>
                <option value="INACTIVE">Inactive</option>
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "productCode", header: "Product ID", render: (p) => <span className="font-medium text-brand-800">{p.productCode}</span> },
          {
            key: "name", header: "Product",
            render: (p) => (
              <span>{p.name}
                <span className="block text-xs text-slate-500">
                  {p.sku} · {p.barcode ?? "no barcode"}{p.barcodes.length > 1 ? ` (+${p.barcodes.length - 1})` : ""}{p.trackLots ? " · lots" : ""}{p.taxType ? ` · ${p.taxType} ${Number(p.vatRate)}%` : ""}
                </span>
              </span>
            ),
          },
          { key: "categoryName", header: "Category", render: (p) => <span>{p.categoryName}<span className="block text-xs text-slate-500">{p.brandName ?? ""}</span></span> },
          { key: "unitCode", header: "Unit" },
          { key: "mrp", header: "MRP", align: "right", render: (p) => money(p.mrp) },
          { key: "sellingPrice", header: "Sale price", align: "right", render: (p) => <span className="font-semibold">{money(p.sellingPrice)}</span> },
          ...(showCost ? [{ key: "purchaseCost", header: "Cost price", align: "right" as const, render: (p: Product) => money(p.purchaseCost) }] : []),
          {
            key: "stockQuantity", header: "Stock", align: "right",
            render: (p) => p.stockQuantity === undefined ? "" : (
              <span className={Number(p.stockQuantity) <= Number(p.reorderLevel) ? "font-semibold text-red-700" : ""}>{qty(p.stockQuantity)}</span>
            ),
          },
          { key: "status", header: "Status", render: (p) => <Badge>{p.status}</Badge> },
          {
            key: "_a", header: "", align: "right",
            render: (p) => can("products.edit") ? <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); setForm({ product: p }); }}>Edit</Button> : null,
          },
        ]}
      />
      {form && (
        <ProductForm key={form.product?.id ?? "new"} product={form.product} categories={categories} brands={brands} units={units}
          onClose={() => setForm(null)} onSaved={(id) => { refresh(); if (!form.product) setViewId(id); }} />
      )}
      {viewId && !form && (
        <ProductView key={viewId} id={viewId} branchId={branch?.id} onClose={() => setViewId(null)} onChanged={refresh}
          onEdit={(p) => setForm({ product: p })} />
      )}
    </>
  );
}

export default function ProductsPage() {
  return <Require any={["products.view"]}><Products /></Require>;
}
