"use client";

import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { DocLine, LineEditor } from "@/components/lines";
import { Alert, Badge, Button, Field, Modal, PageHeader, ReasonModal, Select, Spinner, Table, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, qty, titleCase } from "@/lib/format";

const REASONS = ["DAMAGE", "EXPIRY", "LOSS", "COUNT_DIFFERENCE", "OPENING_STOCK", "OTHER"];

interface Adjustment {
  id: string; adjustmentNo: string; reason: string; status: string; remarks: string | null; totalCost: string; businessDate: string | null;
  createdAt: string; decisionNote: string | null; branch: { code: string; name: string };
  items?: { id: string; quantityDelta: string; unitCost: string; totalCost: string; product: { sku: string; name: string; unit?: { shortCode: string } } }[];
}

function CreateAdjustment({ branchId, open, onClose, onDone }: { branchId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState("DAMAGE");
  const [lines, setLines] = useState<DocLine[]>([]);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = lines.filter((l) => Number(l.quantity) !== 0 && l.quantity !== "");
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const adj = await api.post<Adjustment>("/stock-adjustments", {
        branchId, reason, remarks: remarks || undefined,
        items: valid.map((l) => ({
          productId: l.product.id, quantityDelta: l.quantity, ...(Number(l.quantity) > 0 && Number(l.value) > 0 ? { unitCost: l.value } : {}),
          ...(l.lotId ? { lotId: l.lotId } : {}),
          ...(!l.lotId && Number(l.quantity) > 0 && l.lotNo?.trim() ? { lotNo: l.lotNo.trim(), ...(l.expiryDate ? { expiryDate: l.expiryDate } : {}) } : {}),
        })),
      });
      toast(adj.status === "APPROVED" ? "Adjustment posted to stock" : "Adjustment submitted for approval");
      setLines([]);
      setRemarks("");
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="New stock adjustment" onClose={onClose} size="lg" footer={
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={valid.length === 0} onClick={submit}>Submit adjustment</Button></>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <Field label="Reason" required>
          <Select value={reason} onChange={(e) => setReason(e.target.value)}>
            {REASONS.map((r) => <option key={r} value={r}>{titleCase(r)}</option>)}
          </Select>
        </Field>
        <LineEditor branchId={branchId} lines={lines} onChange={setLines} signed valueLabel="Unit cost (increases)" lotMode="adjust" />
        <p className="text-xs text-slate-500">Use a negative quantity to remove stock (valued at the branch average cost) and a positive quantity to add stock. For lot-tracked products choose the lot; without one, a decrease takes the earliest-expiring stock and an increase goes to stock with no lot recorded.</p>
        <Field label="Remarks"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} maxLength={500} /></Field>
      </div>
    </Modal>
  );
}

function AdjustmentDetail({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: a, loading, reload } = useFetch<Adjustment>(id ? `/stock-adjustments/${id}` : null);
  const [decision, setDecision] = useState<"approve" | "reject" | null>(null);
  return (
    <>
      <Modal open={!!id} title={a ? `Adjustment ${a.adjustmentNo}` : "Adjustment"} onClose={onClose} size="lg" footer={a?.status === "PENDING" && can("stock_adjustments.approve") && (
        <><Button variant="danger" onClick={() => setDecision("reject")}>Reject</Button><Button onClick={() => setDecision("approve")}>Approve &amp; post</Button></>
      )}>
        {loading || !a ? <Spinner /> : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
              <span><b>{a.branch.name}</b></span><span>{titleCase(a.reason)}</span><Badge>{a.status}</Badge>
              <span className="text-slate-500">Created {dateTime(a.createdAt)}</span>
              {a.businessDate && <span className="text-slate-500">Posted {dateOnly(a.businessDate)}</span>}
            </div>
            {a.remarks && <p className="text-sm text-slate-600">{a.remarks}</p>}
            {a.decisionNote && <Alert tone="blue">{a.decisionNote}</Alert>}
            <Table
              rows={a.items ?? []}
              rowKey={(i) => i.id}
              columns={[
                { key: "product", header: "Product", render: (i) => <span>{i.product.name}<span className="block text-xs text-slate-500">{i.product.sku}</span></span> },
                { key: "quantityDelta", header: "Quantity", align: "right", render: (i) => <span className={Number(i.quantityDelta) < 0 ? "text-red-700" : "text-emerald-700"}>{Number(i.quantityDelta) > 0 ? "+" : ""}{qty(i.quantityDelta)} {i.product.unit?.shortCode ?? ""}</span> },
                { key: "unitCost", header: "Unit cost", align: "right", render: (i) => (Number(i.unitCost) ? money(i.unitCost) : "—") },
                { key: "totalCost", header: "Value", align: "right", render: (i) => (a.status === "APPROVED" ? money(i.totalCost) : "—") },
              ]}
            />
          </div>
        )}
      </Modal>
      <ReasonModal open={!!decision} title={decision === "approve" ? "Approve adjustment" : "Reject adjustment"} label="Note" required={decision === "reject"}
        danger={decision === "reject"} confirmLabel={decision === "approve" ? "Approve & post to stock" : "Reject"} onClose={() => setDecision(null)}
        onConfirm={async (note) => {
          try {
            await api.post(`/stock-adjustments/${id}/${decision}`, { note: note || undefined });
            toast(decision === "approve" ? "Adjustment posted to stock" : "Adjustment rejected");
            reload();
            onChanged();
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

function Adjustments({ branchId }: { branchId: string }) {
  const { can } = useAuth();
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [version, setVersion] = useState(0);
  return (
    <>
      <PageHeader title="Stock Adjustments" description="Damage, expiry, loss, count differences and opening stock. Stock only changes once an adjustment is approved."
        actions={can("stock_adjustments.create") && <Button onClick={() => setCreating(true)}>+ New adjustment</Button>} />
      <DataTable<Adjustment>
        url="/stock-adjustments"
        query={{ branchId, status }}
        reloadKey={version}
        searchPlaceholder="Adjustment no…"
        onRowClick={(a) => setOpenId(a.id)}
        filters={
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              {["PENDING", "APPROVED", "REJECTED"].map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
          </Field>
        }
        columns={[
          { key: "adjustmentNo", header: "Adjustment", render: (a) => <span className="font-medium text-brand-800">{a.adjustmentNo}</span> },
          { key: "createdAt", header: "Created", render: (a) => dateTime(a.createdAt) },
          { key: "reason", header: "Reason", render: (a) => titleCase(a.reason) },
          { key: "remarks", header: "Remarks", render: (a) => a.remarks ?? "" },
          { key: "totalCost", header: "Net value", align: "right", render: (a) => (a.status === "APPROVED" ? money(a.totalCost) : "") },
          { key: "status", header: "Status", render: (a) => <Badge>{a.status}</Badge> },
        ]}
      />
      <CreateAdjustment branchId={branchId} open={creating} onClose={() => setCreating(false)} onDone={() => setVersion((v) => v + 1)} />
      <AdjustmentDetail id={openId} onClose={() => setOpenId(null)} onChanged={() => setVersion((v) => v + 1)} />
    </>
  );
}

export default function AdjustmentsPage() {
  return <Require any={["stock_adjustments.view"]}><NeedBranch>{(branchId) => <Adjustments branchId={branchId} />}</NeedBranch></Require>;
}
