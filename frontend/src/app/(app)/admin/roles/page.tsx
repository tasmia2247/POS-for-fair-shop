"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { useFetch } from "@/components/data";
import { Alert, Button, Card, cx, PageHeader, Spinner, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { titleCase } from "@/lib/format";

interface Role {
  id: string; code: string; name: string; description: string | null; permissionCodes: string[]; editable: boolean;
  /** Permissions this role can never be given (the API refuses them). */
  deniedCodes?: string[];
}
const denied = (r: Role, code: string) => !!r.deniedCodes?.includes(code);
interface Module { module: string; label: string; permissions: { code: string; action: string; description: string }[] }

/** Permission matrix: Super Admin decides what Manager and Salesman may do (SRS §7). */
function Roles() {
  const { can, reload: reloadProfile } = useAuth();
  const toast = useToast();
  const roles = useFetch<Role[]>("/roles");
  const modules = useFetch<Module[]>("/permissions");
  // Unsaved edits per role; a role without edits shows what is stored on the server.
  const [edits, setEdits] = useState<Record<string, Set<string>>>({});
  const [saving, setSaving] = useState<string | null>(null);

  if (roles.error || modules.error) return <Alert>{roles.error ?? modules.error}</Alert>;
  if (!roles.data || !modules.data) return <Spinner />;
  const canManage = can("roles.manage");
  const ordered = ["SUPER_ADMIN", "MANAGER", "SALESMAN"].map((c) => roles.data!.find((r) => r.code === c)!).filter(Boolean);
  const draft: Record<string, Set<string>> = Object.fromEntries(roles.data.map((r) => [r.id, edits[r.id] ?? new Set(r.permissionCodes)]));
  const dirty = (r: Role) => {
    const d = edits[r.id];
    return !!d && (d.size !== r.permissionCodes.length || r.permissionCodes.some((c) => !d.has(c)));
  };
  const toggle = (roleId: string, codes: string[], on: boolean) => {
    const role = roles.data!.find((r) => r.id === roleId)!;
    const next = new Set(draft[roleId]);
    for (const c of codes) if (on && !denied(role, c)) next.add(c); else next.delete(c);
    setEdits((e) => ({ ...e, [roleId]: next }));
  };
  const save = async (r: Role) => {
    setSaving(r.id);
    try {
      await api.put(`/roles/${r.id}/permissions`, { permissionCodes: [...draft[r.id]] });
      toast(`${r.name} permissions saved — effective immediately`);
      setEdits((e) => {
        const rest = { ...e };
        delete rest[r.id];
        return rest;
      });
      roles.reload();
      await reloadProfile();
    } catch (e) {
      toast(errorMessage(e), "red");
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
      <PageHeader title="Roles & Permissions" description="Three roles exist. What Manager and Salesman can do is configured here. Branch access is granted per user. The cashbook and cash reconciliation are never available to Salesmen (shown as locked)." />
      <div className="mb-3 flex flex-wrap gap-2">
        {ordered.filter((r) => r.editable && canManage).map((r) => (
          <Button key={r.id} loading={saving === r.id} disabled={!dirty(r)} onClick={() => void save(r)}>Save {r.name} permissions</Button>
        ))}
      </div>
      <Card className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead className="sticky top-0 bg-slate-50">
            <tr className="border-b border-slate-200 text-left text-xs font-semibold uppercase text-slate-500">
              <th className="px-3 py-2">Permission</th>
              {ordered.map((r) => <th key={r.id} className="w-36 px-3 py-2 text-center">{r.name}</th>)}
            </tr>
          </thead>
          <tbody>
            {modules.data.map((m) => (
              <ModuleRows key={m.module} module={m} roles={ordered} draft={draft} canManage={canManage} onToggle={toggle} />
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

function ModuleRows({ module, roles, draft, canManage, onToggle }: {
  module: Module; roles: Role[]; draft: Record<string, Set<string>>; canManage: boolean; onToggle: (roleId: string, codes: string[], on: boolean) => void;
}) {
  const codes = module.permissions.map((p) => p.code);
  return (
    <>
      <tr className="border-b border-slate-200 bg-brand-50/60">
        <td className="px-3 py-1.5 font-semibold text-brand-900">{module.label}</td>
        {roles.map((r) => {
          const grantable = codes.filter((c) => !denied(r, c));
          const all = grantable.length > 0 && grantable.every((c) => draft[r.id]?.has(c));
          return (
            <td key={r.id} className="px-3 py-1.5 text-center">
              {r.editable && canManage && grantable.length === 0 && <span className="text-xs text-slate-400">Not available</span>}
              {r.editable && canManage && grantable.length > 0 && (
                <button type="button" className="text-xs font-medium text-brand-700 hover:underline" onClick={() => onToggle(r.id, codes, !all)}>{all ? "Clear all" : "Select all"}</button>
              )}
            </td>
          );
        })}
      </tr>
      {module.permissions.map((p) => (
        <tr key={p.code} className="border-b border-slate-100">
          <td className="px-3 py-1.5 pl-6">
            <span className="font-medium">{titleCase(p.action)}</span>
            <span className="ml-2 text-xs text-slate-500">{p.description}</span>
            <code className="ml-2 text-[10px] text-slate-400">{p.code}</code>
          </td>
          {roles.map((r) => (
            <td key={r.id} className="px-3 py-1.5 text-center">
              <input
                type="checkbox"
                aria-label={`${r.name}: ${p.code}`}
                title={denied(r, p.code) ? `${r.name} can never be given this permission` : undefined}
                className={cx("h-4 w-4", (!r.editable || denied(r, p.code)) && "opacity-60")}
                checked={!r.editable || (!denied(r, p.code) && !!draft[r.id]?.has(p.code))}
                disabled={!r.editable || !canManage || denied(r, p.code)}
                onChange={(e) => onToggle(r.id, [p.code], e.target.checked)}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

export default function RolesPage() {
  return <Require any={["roles.view"]}><Roles /></Require>;
}
