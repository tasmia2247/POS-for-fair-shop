"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { CrudPage, FormModal, useFetch, useOptions } from "@/components/data";
import { Alert, Badge, Button, Card, Input, PageHeader, Select, Spinner, Table, Tabs, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { titleCase } from "@/lib/format";
import type { Account, Organization, PaymentMethod } from "@/lib/types";

interface Setting { key: string; value: unknown; defaultValue: unknown; description: string }
interface ExpenseCategory { id: string; name: string; accountId: string; status: string; account?: { code: string; name: string } }

function SystemSettings() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useFetch<Setting[]>("/settings");
  const [edits, setEdits] = useState<Record<string, string>>({});
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const editable = can("settings.manage");
  const save = async (s: Setting, raw: unknown) => {
    try {
      const value = typeof s.defaultValue === "number" ? Number(raw) : raw;
      await api.put(`/settings/${s.key}`, { value });
      toast("Setting saved");
      setEdits((e) => { const n = { ...e }; delete n[s.key]; return n; });
      reload();
    } catch (e) {
      toast(errorMessage(e), "red");
    }
  };
  return (
    <Card>
      <Table<Setting>
        rows={data}
        rowKey={(s) => s.key}
        columns={[
          { key: "key", header: "Setting", render: (s) => <span><span className="font-medium">{titleCase(s.key.replace(/\./g, " · "))}</span><span className="block text-xs text-slate-500">{s.description}</span></span> },
          {
            key: "value", header: "Value",
            render: (s) => {
              if (typeof s.defaultValue === "boolean") {
                return (
                  <Select aria-label={s.key} className="w-32 py-1" disabled={!editable} value={String(s.value)} onChange={(e) => void save(s, e.target.value === "true")}>
                    <option value="true">Yes</option><option value="false">No</option>
                  </Select>
                );
              }
              const current = edits[s.key] ?? String(s.value ?? "");
              return (
                <span className="flex items-center gap-2">
                  <Input aria-label={s.key} className={typeof s.defaultValue === "number" ? "w-28 py-1 text-right" : "w-72 py-1"} disabled={!editable}
                    type={typeof s.defaultValue === "number" ? "number" : "text"} min={0} value={current} onChange={(e) => setEdits((x) => ({ ...x, [s.key]: e.target.value }))} />
                  {edits[s.key] !== undefined && edits[s.key] !== String(s.value ?? "") && <Button size="sm" onClick={() => void save(s, edits[s.key])}>Save</Button>}
                </span>
              );
            },
          },
          { key: "default", header: "Default", render: (s) => <span className="text-xs text-slate-500">{String(s.defaultValue)}</span> },
        ]}
      />
    </Card>
  );
}

function PaymentMethods() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useFetch<PaymentMethod[]>("/payment-methods");
  const accounts = useFetch<Account[]>("/accounting/accounts?status=ACTIVE");
  const assetAccounts = (accounts.data ?? []).filter((a) => a.accountType === "ASSET" && !a.isGroup).map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<PaymentMethod | null>(null);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const editable = can("settings.manage");
  return (
    <>
      <div className="mb-3 flex justify-end">{editable && <Button onClick={() => setCreating(true)}>+ New payment method</Button>}</div>
      <Card>
        <Table<PaymentMethod>
          rows={data}
          rowKey={(m) => m.id}
          columns={[
            { key: "code", header: "Code", render: (m) => <span className="font-medium">{m.code}</span> },
            { key: "name", header: "Name" },
            { key: "type", header: "Type", render: (m) => titleCase(m.type) },
            { key: "account", header: "Settles into account", render: (m) => (m.account ? `${m.account.code} ${m.account.name}` : m.type === "EMPLOYEE_DUE" ? "Employee receivable (mapping)" : "—") },
            { key: "status", header: "Status", render: (m) => <Badge>{m.status}</Badge> },
            { key: "_a", header: "", align: "right", render: (m) => (editable && m.type !== "EMPLOYEE_DUE" ? <Button size="sm" variant="ghost" onClick={() => setEditing(m)}>Edit</Button> : null) },
          ]}
        />
      </Card>
      <FormModal open={creating} title="New payment method" onClose={() => setCreating(false)}
        fields={[
          { name: "code", label: "Code", required: true, hint: "Upper-case letters, digits, underscore — e.g. BKASH" },
          { name: "name", label: "Name", required: true },
          { name: "type", label: "Type", type: "select", required: true, default: "OTHER", options: [{ value: "CASH", label: "Cash (counted in the till)" }, { value: "BANK", label: "Bank" }, { value: "OTHER", label: "Other (card, mobile…)" }] },
          { name: "accountId", label: "Settles into account", type: "select", required: true, options: assetAccounts },
        ]}
        onSubmit={async (v) => {
          await api.post("/payment-methods", { code: String(v.code ?? "").toUpperCase(), name: v.name, type: v.type, accountId: v.accountId });
          toast("Payment method created");
          reload();
        }} />
      <FormModal open={!!editing} title={`Edit ${editing?.name ?? ""}`} initial={editing as unknown as Record<string, unknown>} onClose={() => setEditing(null)}
        fields={[
          { name: "name", label: "Name", required: true },
          { name: "status", label: "Status", type: "select", required: true, options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { name: "accountId", label: "Settles into account", type: "select", required: true, options: assetAccounts, span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.patch(`/payment-methods/${editing!.id}`, { name: v.name, status: v.status, accountId: v.accountId });
          toast("Payment method updated");
          reload();
        }} />
    </>
  );
}

function OrganizationProfile() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useFetch<Organization>("/organization");
  const [editing, setEditing] = useState(false);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  return (
    <Card className="max-w-xl space-y-2 p-5 text-sm">
      <div className="flex items-center justify-between">
        <p className="text-base font-semibold">{data.name}</p>
        {can("settings.manage") && <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Edit</Button>}
      </div>
      <p><span className="text-slate-500">Address:</span> {data.address ?? "—"}</p>
      <p><span className="text-slate-500">Phone:</span> {data.phone ?? "—"}</p>
      <p><span className="text-slate-500">Email:</span> {data.email ?? "—"}</p>
      <p className="text-xs text-slate-500">The organization name is printed at the top of receipts.</p>
      <FormModal open={editing} title="Organization profile" initial={data as unknown as Record<string, unknown>} onClose={() => setEditing(false)}
        fields={[{ name: "name", label: "Organization name", required: true, span: 2 }, { name: "phone", label: "Phone" }, { name: "email", label: "Email" }, { name: "address", label: "Address", type: "textarea" }]}
        onSubmit={async (v) => {
          await api.patch("/organization", { name: v.name, phone: v.phone || null, email: v.email || null, address: v.address || null });
          toast("Organization updated");
          reload();
        }} />
    </Card>
  );
}

export default function SettingsPage() {
  const [tab, setTab] = useState<"system" | "payments" | "expenses" | "org">("system");
  const expenseAccounts = useOptions<Account>("/accounting/accounts?status=ACTIVE", (a) => `${a.code} ${a.name}`);
  return (
    <Require any={["settings.view"]}>
      <PageHeader title="System Configuration" description="Business rules, payment methods, expense categories and organization profile. Every change is audited." />
      <Tabs tabs={[{ key: "system", label: "Business rules" }, { key: "payments", label: "Payment methods" }, { key: "expenses", label: "Expense categories" }, { key: "org", label: "Organization" }]} value={tab} onChange={setTab} />
      {tab === "system" && <SystemSettings />}
      {tab === "payments" && <PaymentMethods />}
      {tab === "expenses" && (
        <CrudPage<ExpenseCategory>
          title="Expense categories" endpoint="/expense-categories" createPermission="settings.manage" editPermission="settings.manage"
          fields={[
            { name: "name", label: "Category name", required: true },
            { name: "accountId", label: "Expense account", type: "select", required: true, options: expenseAccounts, hint: "Must be an expense account" },
          ]}
          columns={[
            { key: "name", header: "Category" },
            { key: "account", header: "Posts to account", render: (c) => (c.account ? `${c.account.code} ${c.account.name}` : "") },
            { key: "status", header: "Status", render: (c) => <Badge>{c.status}</Badge> },
          ]}
        />
      )}
      {tab === "org" && <OrganizationProfile />}
    </Require>
  );
}
