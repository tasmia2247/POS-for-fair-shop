"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { FormModal, useFetch } from "@/components/data";
import { Alert, Badge, Button, Card, PageHeader, Spinner, Table, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { BranchRow } from "@/lib/types";

const TYPES = [{ value: "SHOP", label: "Shop (issues invoices)" }, { value: "CENTRAL", label: "Central store (purchasing & distribution only)" }];

function Branches() {
  const toast = useToast();
  const { reload: reloadProfile } = useAuth();
  const { data, error, reload } = useFetch<BranchRow[]>("/branches?scope=all");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<BranchRow | null>(null);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Spinner />;
  const done = async (message: string) => {
    toast(message);
    reload();
    await reloadProfile();
  };
  return (
    <>
      <PageHeader title="Branches" description="Each branch keeps its own stock, cash, business days and document numbers. New branches can be added without redesign."
        actions={<Button onClick={() => setCreating(true)}>+ New branch</Button>} />
      <Card>
        <Table<BranchRow>
          rows={data}
          rowKey={(b) => b.id}
          columns={[
            { key: "code", header: "Code", render: (b) => <span className="font-semibold">{b.code}</span> },
            { key: "name", header: "Branch" },
            { key: "branchType", header: "Type", render: (b) => <Badge tone={b.branchType === "CENTRAL" ? "blue" : "slate"}>{b.branchType}</Badge> },
            { key: "shopType", header: "Shop type", render: (b) => b.shopType.replace(/_/g, " ") },
            { key: "address", header: "Address", render: (b) => b.address ?? "" },
            { key: "timezone", header: "Timezone" },
            { key: "status", header: "Status", render: (b) => <Badge>{b.status}</Badge> },
            { key: "_a", header: "", align: "right", render: (b) => <Button size="sm" variant="ghost" onClick={() => setEditing(b)}>Edit</Button> },
          ]}
        />
      </Card>
      <FormModal open={creating} title="New branch" onClose={() => setCreating(false)}
        fields={[
          { name: "code", label: "Branch code", required: true, hint: "2-10 upper-case letters/digits; used in document numbers and cannot be changed" },
          { name: "name", label: "Branch name", required: true },
          { name: "branchType", label: "Type", type: "select", options: TYPES, required: true, default: "SHOP" },
          { name: "shopType", label: "Shop type", default: "FAIR_PRICE_SHOP", required: true },
          { name: "phone", label: "Phone" },
          { name: "timezone", label: "Timezone", default: "Asia/Dhaka", required: true, hint: "Decides the branch business date" },
          { name: "address", label: "Address", type: "textarea" },
        ]}
        onSubmit={async (v) => {
          await api.post("/branches", { code: String(v.code ?? "").toUpperCase(), name: v.name, branchType: v.branchType, shopType: v.shopType, phone: v.phone || undefined, timezone: v.timezone, address: v.address || undefined });
          await done("Branch created");
        }} />
      <FormModal open={!!editing} title={`Edit branch ${editing?.code ?? ""}`} initial={editing as unknown as Record<string, unknown>} onClose={() => setEditing(null)}
        fields={[
          { name: "name", label: "Branch name", required: true },
          { name: "status", label: "Status", type: "select", required: true, options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { name: "shopType", label: "Shop type", required: true },
          { name: "phone", label: "Phone" },
          { name: "timezone", label: "Timezone", required: true },
          { name: "address", label: "Address", type: "textarea" },
        ]}
        onSubmit={async (v) => {
          await api.patch(`/branches/${editing!.id}`, { name: v.name, status: v.status, shopType: v.shopType, phone: v.phone || null, timezone: v.timezone, address: v.address || null });
          await done("Branch updated");
        }} />
    </>
  );
}

export default function BranchesPage() {
  return <Require any={["branches.manage"]}><Branches /></Require>;
}
