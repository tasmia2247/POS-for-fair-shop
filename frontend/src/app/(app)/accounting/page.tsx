"use client";

import Link from "next/link";
import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, FormModal, useFetch } from "@/components/data";
import { DateCell } from "@/components/dates";
import { Alert, Badge, Button, Card, DateRange, Field, Input, Modal, PageHeader, ReasonModal, Select, Spinner, Table, Tabs, Textarea, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, money, monthStart, titleCase, today } from "@/lib/format";
import type { Account } from "@/lib/types";

interface Journal {
  id: string; entryNo: string; businessDate: string; createdAt?: string; referenceType: string; referenceNo: string | null; description: string | null; source: string;
  totalAmount: string; reversesEntryId: string | null; branch: { code: string; name: string };
  lines?: { id: string; lineNo: number; debit: string; credit: string; description: string | null; account: { code: string; name: string } }[];
  reversedBy?: { id: string; entryNo: string } | null;
}
interface Mapping { key: string; accountId: string; description: string | null; account: { code: string; name: string } }
const TYPES = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

function ChartOfAccounts() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useFetch<Account[]>("/accounting/accounts");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null);
  const accounts = data ?? [];
  const parents = accounts.filter((a) => a.isGroup).map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  return (
    <>
      <div className="mb-3 flex justify-end">{can("accounting.setup") && <Button onClick={() => setCreating(true)}>+ New account</Button>}</div>
      <Card>
        <Table<Account>
          rows={accounts}
          rowKey={(a) => a.id}
          columns={[
            { key: "code", header: "Code", render: (a) => <span className={a.isGroup ? "font-bold" : "pl-4 font-medium"}>{a.code}</span> },
            { key: "name", header: "Account", render: (a) => <span className={a.isGroup ? "font-bold" : ""}>{a.name}</span> },
            { key: "accountType", header: "Type", render: (a) => titleCase(a.accountType) },
            { key: "flags", header: "", render: (a) => <span className="flex gap-1">{a.isGroup && <Badge tone="slate">GROUP</Badge>}{a.isCashEquivalent && <Badge tone="blue">CASH / BANK</Badge>}{a.isSystem && <Badge tone="slate">SYSTEM</Badge>}</span> },
            { key: "status", header: "Status", render: (a) => <Badge>{a.status}</Badge> },
            { key: "_a", header: "", align: "right", render: (a) => (can("accounting.setup") ? <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>Edit</Button> : null) },
          ]}
        />
      </Card>
      <FormModal open={creating} title="New account" onClose={() => setCreating(false)}
        fields={[
          { name: "code", label: "Account code", required: true },
          { name: "name", label: "Account name", required: true },
          { name: "accountType", label: "Type", type: "select", required: true, options: TYPES.map((t) => ({ value: t, label: titleCase(t) })) },
          { name: "parentId", label: "Parent group", type: "select", options: parents, hint: "Expense accounts under 5000 Cost of Sales are reported as COGS" },
          { name: "isGroup", label: "Group account", type: "checkbox", placeholder: "Group (cannot be posted to)" },
          { name: "isCashEquivalent", label: "Cash flow", type: "checkbox", placeholder: "Cash or bank account" },
        ]}
        onSubmit={async (v) => {
          await api.post("/accounting/accounts", { code: v.code, name: v.name, accountType: v.accountType, parentId: v.parentId || undefined, isGroup: !!v.isGroup, isCashEquivalent: !!v.isCashEquivalent });
          toast("Account created");
          reload();
        }} />
      <FormModal open={!!editing} title={`Edit account ${editing?.code ?? ""}`} initial={editing as unknown as Record<string, unknown>} onClose={() => setEditing(null)}
        fields={[
          { name: "name", label: "Account name", required: true, span: 2 },
          { name: "parentId", label: "Parent group", type: "select", options: parents },
          { name: "status", label: "Status", type: "select", required: true, options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { name: "isCashEquivalent", label: "Cash flow", type: "checkbox", placeholder: "Cash or bank account" },
        ]}
        onSubmit={async (v) => {
          await api.patch(`/accounting/accounts/${editing!.id}`, { name: v.name, parentId: v.parentId || null, status: v.status, isCashEquivalent: !!v.isCashEquivalent });
          toast("Account updated");
          reload();
        }} />
    </>
  );
}

function Mappings() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useFetch<Mapping[]>("/accounting/mappings");
  const accounts = useFetch<Account[]>("/accounting/accounts?status=ACTIVE");
  const postable = (accounts.data ?? []).filter((a) => !a.isGroup);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const change = async (key: string, accountId: string) => {
    try {
      await api.put(`/accounting/mappings/${key}`, { accountId });
      toast("Mapping updated");
      reload();
    } catch (e) {
      toast(errorMessage(e), "red");
    }
  };
  return (
    <>
      <div className="mb-3"><Alert tone="blue">These mappings decide which account each business event posts to. They are a baseline and must be approved by Accounts before go-live.</Alert></div>
      <Card>
        <Table<Mapping>
          rows={data}
          rowKey={(m) => m.key}
          columns={[
            { key: "key", header: "Business event", render: (m) => <span className="font-medium">{titleCase(m.key)}</span> },
            { key: "description", header: "Used for", render: (m) => m.description ?? "" },
            {
              key: "account", header: "Account",
              render: (m) => can("accounting.setup") ? (
                <Select aria-label={`Account for ${m.key}`} className="w-80 py-1" value={m.accountId} onChange={(e) => void change(m.key, e.target.value)}>
                  {postable.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                </Select>
              ) : `${m.account.code} ${m.account.name}`,
            },
          ]}
        />
      </Card>
    </>
  );
}

interface ManualLine { accountId: string; debit: string; credit: string; description: string }
const blank = (): ManualLine => ({ accountId: "", debit: "", credit: "", description: "" });

function ManualJournal({ branchId, open, onClose, onDone }: { branchId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const accounts = useFetch<Account[]>(open ? "/accounting/accounts?status=ACTIVE" : null);
  const [description, setDescription] = useState("");
  const [lines, setLines] = useState<ManualLine[]>([blank(), blank()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const debit = lines.reduce((s, l) => s + Math.round(Number(l.debit || 0) * 100), 0);
  const credit = lines.reduce((s, l) => s + Math.round(Number(l.credit || 0) * 100), 0);
  const set = (i: number, patch: Partial<ManualLine>) => setLines((ls) => ls.map((l, x) => (x === i ? { ...l, ...patch } : l)));
  const used = lines.filter((l) => l.accountId && (Number(l.debit) > 0 || Number(l.credit) > 0));
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/accounting/journals", {
        branchId, description,
        lines: used.map((l) => ({ accountId: l.accountId, ...(Number(l.debit) > 0 ? { debit: Number(l.debit).toFixed(2) } : { credit: Number(l.credit).toFixed(2) }), description: l.description || undefined })),
      });
      toast("Journal entry posted");
      setLines([blank(), blank()]);
      setDescription("");
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="Manual journal entry" onClose={onClose} size="lg" footer={
      <>
        <span className={`mr-auto self-center text-sm font-semibold ${debit === credit && debit > 0 ? "text-emerald-700" : "text-red-700"}`}>
          Debit {money(debit / 100)} · Credit {money(credit / 100)} {debit === credit && debit > 0 ? "· balanced" : "· not balanced"}
        </span>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={debit !== credit || debit === 0 || used.length < 2 || description.trim().length < 3} onClick={submit}>Post journal</Button>
      </>
    }>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <Field label="Description" required><Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="e.g. Opening bank balance" /></Field>
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs font-semibold uppercase text-slate-500"><th className="py-1">Account</th><th className="py-1 text-right">Debit</th><th className="py-1 text-right">Credit</th><th className="py-1">Note</th><th /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td className="py-1 pr-2">
                  <Select aria-label={`Account for line ${i + 1}`} className="py-1.5" value={l.accountId} onChange={(e) => set(i, { accountId: e.target.value })}>
                    <option value="">Select account…</option>
                    {(accounts.data ?? []).filter((a) => !a.isGroup).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                  </Select>
                </td>
                <td className="py-1 pr-2"><Input aria-label={`Debit for line ${i + 1}`} className="w-28 py-1.5 text-right" type="number" min={0} step="0.01" value={l.debit} onChange={(e) => set(i, { debit: e.target.value, credit: "" })} /></td>
                <td className="py-1 pr-2"><Input aria-label={`Credit for line ${i + 1}`} className="w-28 py-1.5 text-right" type="number" min={0} step="0.01" value={l.credit} onChange={(e) => set(i, { credit: e.target.value, debit: "" })} /></td>
                <td className="py-1 pr-2"><Input aria-label={`Note for line ${i + 1}`} className="py-1.5" value={l.description} onChange={(e) => set(i, { description: e.target.value })} maxLength={300} /></td>
                <td className="py-1">{lines.length > 2 && <button type="button" aria-label="Remove line" className="rounded px-2 py-1 text-slate-400 hover:text-red-700" onClick={() => setLines((ls) => ls.filter((_, x) => x !== i))}>✕</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Button size="sm" variant="secondary" onClick={() => setLines((ls) => [...ls, blank()])}>+ Add line</Button>
      </div>
    </Modal>
  );
}

function Journals({ branchId }: { branchId: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [version, setVersion] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [reversing, setReversing] = useState(false);
  const entry = useFetch<Journal>(openId ? `/accounting/journals/${openId}` : null);
  const j = entry.data;
  return (
    <>
      <div className="mb-3 flex justify-end">{can("accounting.journal_create") && <Button onClick={() => setCreating(true)}>+ Manual journal</Button>}</div>
      <DataTable<Journal>
        url="/accounting/journals"
        query={{ branchId, from, to }}
        reloadKey={version}
        searchPlaceholder="Journal no, reference, description…"
        onRowClick={(r) => setOpenId(r.id)}
        filters={<DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />}
        columns={[
          { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
          { key: "entryNo", header: "Journal", render: (r) => <span className="font-medium text-brand-800">{r.entryNo}</span> },
          { key: "referenceType", header: "Source", render: (r) => titleCase(r.referenceType) },
          { key: "referenceNo", header: "Reference", render: (r) => r.referenceNo ?? "" },
          { key: "description", header: "Description", render: (r) => r.description ?? "" },
          { key: "totalAmount", header: "Amount", align: "right", render: (r) => money(r.totalAmount) },
          { key: "source", header: "", render: (r) => (r.source === "MANUAL" ? <Badge tone="blue">MANUAL</Badge> : null) },
        ]}
      />
      <Modal open={!!openId} title={j ? `Journal ${j.entryNo}` : "Journal"} onClose={() => setOpenId(null)} size="lg" footer={
        j && j.source === "MANUAL" && !j.reversesEntryId && !j.reversedBy && can("accounting.journal_reverse") && <Button variant="danger" onClick={() => setReversing(true)}>Reverse entry</Button>
      }>
        {entry.loading || !j ? <Spinner /> : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
              <span>{dateOnly(j.businessDate)}</span><span>{j.branch.name}</span><span>{titleCase(j.referenceType)} {j.referenceNo ?? ""}</span>
            </div>
            {j.description && <p className="text-sm text-slate-600">{j.description}</p>}
            {j.reversedBy && <Alert tone="amber">Reversed by {j.reversedBy.entryNo}.</Alert>}
            {j.reversesEntryId && <Alert tone="blue">This is a reversing entry.</Alert>}
            <Table
              rows={j.lines ?? []}
              rowKey={(l) => l.id}
              columns={[
                { key: "account", header: "Account", render: (l) => `${l.account.code} ${l.account.name}` },
                { key: "description", header: "Note", render: (l) => l.description ?? "" },
                { key: "debit", header: "Debit", align: "right", render: (l) => (Number(l.debit) ? money(l.debit) : "") },
                { key: "credit", header: "Credit", align: "right", render: (l) => (Number(l.credit) ? money(l.credit) : "") },
              ]}
              footer={<tr><td colSpan={2} className="px-3 py-2 text-right">Total</td><td className="num px-3 py-2">{money(j.totalAmount)}</td><td className="num px-3 py-2">{money(j.totalAmount)}</td></tr>}
            />
            <p className="text-xs text-slate-500">Posted journals are immutable. Corrections are made with a reversing entry.</p>
          </div>
        )}
      </Modal>
      <ManualJournal branchId={branchId} open={creating} onClose={() => setCreating(false)} onDone={() => setVersion((v) => v + 1)} />
      <ReasonModal open={reversing} title="Reverse journal entry" danger confirmLabel="Post reversal" onClose={() => setReversing(false)}
        onConfirm={async (reason) => {
          try {
            await api.post(`/accounting/journals/${openId}/reverse`, { reason });
            toast("Reversing entry posted");
            entry.reload();
            setVersion((v) => v + 1);
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

const STATEMENTS = [
  ["general-ledger", "General Ledger"], ["trial-balance", "Trial Balance"], ["profit-loss", "Profit & Loss"], ["balance-sheet", "Balance Sheet"],
  ["cash-flow", "Cash Flow"], ["accounts-receivable", "Accounts Receivable"], ["accounts-payable", "Accounts Payable"],
];

export default function AccountingPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<"journals" | "accounts" | "mappings">("journals");
  return (
    <Require any={["accounting.view"]}>
      <PageHeader title="Accounting" description="Double-entry general ledger. Every sale, purchase, payment, expense, transfer and adjustment posts a balanced journal automatically." />
      {can("reports.financial") && (
        <div className="no-print mb-4 flex flex-wrap gap-2">
          {STATEMENTS.map(([key, label]) => (
            <Link key={key} href={`/reports/${key}`} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium hover:border-brand-500 hover:bg-brand-50">{label}</Link>
          ))}
        </div>
      )}
      <Tabs tabs={[{ key: "journals", label: "Journal entries" }, { key: "accounts", label: "Chart of accounts" }, { key: "mappings", label: "Event → account mapping" }]} value={tab} onChange={setTab} />
      {tab === "journals" && <NeedBranch>{(branchId) => <Journals branchId={branchId} />}</NeedBranch>}
      {tab === "accounts" && <ChartOfAccounts />}
      {tab === "mappings" && <Mappings />}
    </Require>
  );
}
