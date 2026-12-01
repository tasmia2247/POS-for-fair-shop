"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable, useFetch } from "@/components/data";
import { DocLine, LineEditor } from "@/components/lines";
import { Alert, Badge, Button, Field, Modal, PageHeader, ReasonModal, Select, Spinner, Table, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, qty } from "@/lib/format";
import type { BranchRow } from "@/lib/types";

interface Transfer {
  id: string; transferNo: string; status: string; fromBranchId: string; toBranchId: string; remarks: string | null; totalCost: string;
  requestedAt: string; dispatchDate: string | null; receiveDate: string | null; closeReason: string | null;
  fromBranch: { code: string; name: string }; toBranch: { code: string; name: string };
  items?: { id: string; quantity: string; unitCost: string; totalCost: string; product: { sku: string; name: string; unit?: { shortCode: string } } }[];
}

function CreateTransfer({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { branch } = useAuth();
  const toast = useToast();
  // Any active branch can be the other side of a transfer.
  const all = useFetch<BranchRow[]>(open ? "/branches?scope=all" : null);
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [lines, setLines] = useState<DocLine[]>([]);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const branches = (all.data ?? []).filter((b) => b.status === "ACTIVE");
  const from = fromId || branch?.id || "";
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/stock-transfers", {
        fromBranchId: from, toBranchId: toId, remarks: remarks || undefined,
        items: lines.filter((l) => Number(l.quantity) > 0).map((l) => ({ productId: l.product.id, quantity: l.quantity })),
      });
      toast("Transfer requested");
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
    <Modal open={open} title="New stock transfer" onClose={onClose} size="lg" footer={
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={!from || !toId || from === toId || !lines.some((l) => Number(l.quantity) > 0)} onClick={submit}>Request transfer</Button>
      </>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="From (source) branch" required>
            <Select value={from} onChange={(e) => { setFromId(e.target.value); setLines([]); }}>
              <option value="">Select…</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </Select>
          </Field>
          <Field label="To (destination) branch" required>
            <Select value={toId} onChange={(e) => setToId(e.target.value)}>
              <option value="">Select…</option>
              {branches.filter((b) => b.id !== from).map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </Select>
          </Field>
        </div>
        <LineEditor lines={lines} onChange={setLines} />
        <Field label="Remarks"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} maxLength={500} /></Field>
        <p className="text-xs text-slate-500">Stock leaves the source branch at dispatch and enters the destination at receipt, carrying the source weighted-average cost.</p>
      </div>
    </Modal>
  );
}

function TransferDetail({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { can, profile } = useAuth();
  const toast = useToast();
  const { data: t, loading, reload } = useFetch<Transfer>(id ? `/stock-transfers/${id}` : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<"reject" | "cancel" | null>(null);
  const has = (branchId: string) => profile.allBranches || profile.branches.some((b) => b.id === branchId);
  const act = async (action: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/stock-transfers/${id}/${action}`, body);
      toast(`Transfer ${action}${action.endsWith("e") ? "d" : "ed"}`);
      reload();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const run = (action: string) => void act(action).catch(() => undefined);
  return (
    <>
      <Modal open={!!id} title={t ? `Transfer ${t.transferNo}` : "Transfer"} onClose={onClose} size="lg" footer={t && (
        <>
          {t.status === "REQUESTED" && can("stock_transfers.approve") && has(t.fromBranchId) && <Button variant="danger" disabled={busy} onClick={() => setReasonFor("reject")}>Reject</Button>}
          {["REQUESTED", "APPROVED"].includes(t.status) && can("stock_transfers.cancel") && <Button variant="secondary" disabled={busy} onClick={() => setReasonFor("cancel")}>Cancel transfer</Button>}
          {t.status === "REQUESTED" && can("stock_transfers.approve") && has(t.fromBranchId) && <Button loading={busy} onClick={() => run("approve")}>Approve</Button>}
          {t.status === "APPROVED" && can("stock_transfers.dispatch") && has(t.fromBranchId) && <Button loading={busy} onClick={() => run("dispatch")}>Dispatch from {t.fromBranch.code}</Button>}
          {t.status === "DISPATCHED" && can("stock_transfers.receive") && has(t.toBranchId) && <Button loading={busy} onClick={() => run("receive")}>Receive at {t.toBranch.code}</Button>}
        </>
      )}>
        {loading || !t ? <Spinner /> : (
          <div className="space-y-3">
            {error && <Alert>{error}</Alert>}
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
              <span><b>{t.fromBranch.name}</b> → <b>{t.toBranch.name}</b></span>
              <Badge>{t.status}</Badge>
              <span className="text-slate-500">Requested {dateTime(t.requestedAt)}</span>
              {t.dispatchDate && <span className="text-slate-500">Dispatched {dateOnly(t.dispatchDate)}</span>}
              {t.receiveDate && <span className="text-slate-500">Received {dateOnly(t.receiveDate)}</span>}
            </div>
            {t.remarks && <p className="text-sm text-slate-600">{t.remarks}</p>}
            {t.closeReason && <Alert tone="amber">{t.closeReason}</Alert>}
            <Table
              rows={t.items ?? []}
              rowKey={(i) => i.id}
              columns={[
                { key: "product", header: "Product", render: (i) => <span>{i.product.name}<span className="block text-xs text-slate-500">{i.product.sku}</span></span> },
                { key: "quantity", header: "Quantity", align: "right", render: (i) => `${qty(i.quantity)} ${i.product.unit?.shortCode ?? ""}` },
                { key: "unitCost", header: "Unit cost", align: "right", render: (i) => (Number(i.unitCost) ? money(i.unitCost) : "—") },
                { key: "totalCost", header: "Value", align: "right", render: (i) => (Number(i.totalCost) ? money(i.totalCost) : "—") },
              ]}
              footer={Number(t.totalCost) > 0 ? <tr><td colSpan={3} className="px-3 py-2 text-right">Transfer value</td><td className="num px-3 py-2">{money(t.totalCost)}</td></tr> : undefined}
            />
          </div>
        )}
      </Modal>
      <ReasonModal open={!!reasonFor} title={reasonFor === "reject" ? "Reject transfer" : "Cancel transfer"} danger required={reasonFor === "cancel"}
        confirmLabel={reasonFor === "reject" ? "Reject" : "Cancel transfer"} onClose={() => setReasonFor(null)}
        onConfirm={async (reason) => {
          try {
            await act(reasonFor!, { reason: reason || undefined });
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

function Transfers() {
  const { can, branch } = useAuth();
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [version, setVersion] = useState(0);
  return (
    <>
      <PageHeader title="Stock Transfers" description="Request → approval → dispatch → receive. Transfers involving the selected branch are shown."
        actions={can("stock_transfers.create") && <Button onClick={() => setCreating(true)}>+ New transfer</Button>} />
      <DataTable<Transfer>
        url="/stock-transfers"
        query={{ branchId: branch?.id, status }}
        reloadKey={version}
        searchPlaceholder="Transfer no…"
        onRowClick={(t) => setOpenId(t.id)}
        filters={
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              {["REQUESTED", "APPROVED", "DISPATCHED", "RECEIVED", "REJECTED", "CANCELLED"].map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
          </Field>
        }
        columns={[
          { key: "transferNo", header: "Transfer", render: (t) => <span className="font-medium text-brand-800">{t.transferNo}</span> },
          { key: "requestedAt", header: "Requested", render: (t) => dateTime(t.requestedAt) },
          { key: "from", header: "From", render: (t) => t.fromBranch?.name },
          { key: "to", header: "To", render: (t) => t.toBranch?.name },
          { key: "dispatchDate", header: "Dispatched", render: (t) => dateOnly(t.dispatchDate) },
          { key: "receiveDate", header: "Received", render: (t) => dateOnly(t.receiveDate) },
          { key: "totalCost", header: "Value", align: "right", render: (t) => (Number(t.totalCost) ? money(t.totalCost) : "") },
          { key: "status", header: "Status", render: (t) => <Badge>{t.status}</Badge> },
        ]}
      />
      <CreateTransfer open={creating} onClose={() => setCreating(false)} onDone={() => setVersion((v) => v + 1)} />
      <TransferDetail id={openId} onClose={() => setOpenId(null)} onChanged={() => setVersion((v) => v + 1)} />
    </>
  );
}

export default function TransfersPage() {
  return <Require any={["stock_transfers.view"]}><Transfers /></Require>;
}
