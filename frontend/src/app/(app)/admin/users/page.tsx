"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { DataTable, FieldDef, FormModal, useOptions } from "@/components/data";
import { Badge, Button, PageHeader, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateTime, titleCase } from "@/lib/format";
import type { BranchRow } from "@/lib/types";

interface UserRow {
  id: string; name: string; username: string; roleCode: string; roleName: string; allBranches: boolean; branchIds: string[]; status: string;
  lastLoginAt: string | null; lockedUntil: string | null;
}
const ROLES = [{ value: "SUPER_ADMIN", label: "Super Admin" }, { value: "MANAGER", label: "Manager" }, { value: "SALESMAN", label: "Salesman" }];

function Users() {
  const { can, profile } = useAuth();
  const toast = useToast();
  const branches = useOptions<BranchRow>("/branches?scope=all", (b) => `${b.code} — ${b.name}`);
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [resetting, setResetting] = useState<UserRow | null>(null);
  const reload = () => setVersion((v) => v + 1);
  // Only a Super Admin can hand out the Super Admin role (enforced by the API as well).
  const roles = profile.isSuperAdmin ? ROLES : ROLES.filter((r) => r.value !== "SUPER_ADMIN");
  const access: FieldDef[] = [
    { name: "roleCode", label: "Role", type: "select", options: roles, required: true, hint: "What the role may do is set under Roles & Permissions" },
    { name: "allBranches", label: "Branch scope", type: "checkbox", placeholder: "Access to all branches" },
    { name: "branchIds", label: "Branch access", type: "multiselect", options: branches, hint: "Ignored when the user has access to all branches. Super Admin always has all branches." },
  ];
  return (
    <>
      <PageHeader title="Users" description="User accounts, their role and the branches they may operate in. Role and branch access are separate."
        actions={can("users.create") && <Button onClick={() => setCreating(true)}>+ New user</Button>} />
      <DataTable<UserRow>
        url="/users"
        reloadKey={version}
        searchPlaceholder="Username or name…"
        columns={[
          { key: "username", header: "Username", render: (u) => <span className="font-medium">{u.username}</span> },
          { key: "name", header: "Name" },
          { key: "roleName", header: "Role", render: (u) => <Badge tone={u.roleCode === "SUPER_ADMIN" ? "blue" : "slate"}>{u.roleName}</Badge> },
          { key: "branches", header: "Branches", render: (u) => (u.allBranches ? "All branches" : u.branchIds.map((id) => branches.find((b) => b.value === id)?.label.split(" — ")[0] ?? "?").join(", ") || <span className="text-red-700">None</span>) },
          { key: "lastLoginAt", header: "Last sign-in", render: (u) => dateTime(u.lastLoginAt) || "Never" },
          { key: "status", header: "Status", render: (u) => <span className="flex gap-1"><Badge>{u.status}</Badge>{u.lockedUntil && new Date(u.lockedUntil) > new Date() && <Badge tone="red">LOCKED</Badge>}</span> },
          {
            key: "_a", header: "", align: "right",
            render: (u) => can("users.edit") && (
              <span className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" onClick={() => setResetting(u)}>Reset password</Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(u)}>Edit</Button>
              </span>
            ),
          },
        ]}
      />
      <FormModal open={creating} title="New user" onClose={() => setCreating(false)}
        fields={[
          { name: "name", label: "Full name", required: true },
          { name: "username", label: "Username", required: true, hint: "Letters, digits, dot, dash, underscore" },
          { name: "password", label: "Initial password", type: "password", required: true, span: 2, hint: "At least 8 characters with letters and numbers. Ask the user to change it after first sign-in." },
          ...access,
        ]}
        onSubmit={async (v) => {
          await api.post("/users", { name: v.name, username: v.username, password: v.password, roleCode: v.roleCode, allBranches: !!v.allBranches, branchIds: v.branchIds ?? [] });
          toast("User created");
          reload();
        }} />
      <FormModal open={!!editing} title={`Edit user ${editing?.username ?? ""}`} initial={editing as unknown as Record<string, unknown>} onClose={() => setEditing(null)}
        fields={[
          { name: "name", label: "Full name", required: true },
          { name: "status", label: "Status", type: "select", required: true, options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          ...access,
        ]}
        onSubmit={async (v) => {
          await api.patch(`/users/${editing!.id}`, { name: v.name, status: v.status, roleCode: v.roleCode, allBranches: !!v.allBranches, branchIds: v.branchIds ?? [] });
          toast("User updated");
          reload();
        }} />
      <FormModal open={!!resetting} title={`Reset password — ${resetting?.username ?? ""}`} size="sm" submitLabel="Reset password" onClose={() => setResetting(null)}
        fields={[{ name: "newPassword", label: "New password", type: "password", required: true, span: 2, hint: "The user is signed out everywhere and any lockout is cleared." }]}
        onSubmit={async (v) => {
          await api.post(`/users/${resetting!.id}/reset-password`, { newPassword: v.newPassword });
          toast("Password reset");
          reload();
        }} />
      <p className="mt-3 text-xs text-slate-500">Signed in as {profile.user.username} ({titleCase(profile.user.role)}).</p>
    </>
  );
}

export default function UsersPage() {
  return <Require any={["users.view"]}><Users /></Require>;
}
