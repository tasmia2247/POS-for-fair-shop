"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { NAV } from "@/lib/nav";
import { titleCase } from "@/lib/format";
import { FormModal, useFetch } from "./data";
import { Alert, cx, Select, useToast } from "./ui";

/**
 * Says so, on every page, when the API server and the database are on different versions —
 * the one situation in which figures added by an update are missing from the API's answers.
 */
function ApiVersionNotice() {
  const { data } = useFetch<{ status: string; schema?: "IN_STEP" | "DATABASE_AHEAD" | "BUILD_AHEAD" }>("/health");
  if (data?.schema === "DATABASE_AHEAD") {
    return (
      <div className="mb-3"><Alert tone="red">
        The API server is running an older version than the database: it was not restarted after the last update. Newer figures are not sent until it is
        restarted (stop it, then run <code>npm.cmd run start:prod</code> in the backend folder). No data is affected.
      </Alert></div>
    );
  }
  if (data?.status === "ok" && data.schema === undefined) {
    // An API from before this check existed: older than this web app, whatever the database says.
    return (
      <div className="mb-3"><Alert tone="amber">
        The API server is running an older version of the software than this web app, so some newer figures are not sent and are shown as &quot;not available&quot;.
        Restart the API (stop it, then run <code>npm.cmd run start:prod</code> in the backend folder). No data is affected.
      </Alert></div>
    );
  }
  if (data?.schema === "BUILD_AHEAD") {
    return <div className="mb-3"><Alert tone="amber">A database update is waiting to be applied (<code>npm run db:migrate</code>). Some screens may not work until it is.</Alert></div>;
  }
  return null;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { profile, can, branch, setBranchId, logout } = useAuth();
  const pathname = usePathname();
  const toast = useToast();
  const [menuOpen, setMenuOpen] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const groups = NAV.map((g) => ({ ...g, items: g.items.filter((i) => can(...i.permissions)) })).filter((g) => g.items.length);
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`));

  return (
    <div className="flex min-h-screen">
      <aside className={cx(
        "no-print fixed inset-y-0 left-0 z-40 w-60 shrink-0 overflow-y-auto bg-brand-900 text-brand-50 transition-transform lg:static lg:translate-x-0",
        menuOpen ? "translate-x-0" : "-translate-x-full",
      )}>
        <div className="px-5 py-4">
          <p className="text-lg font-bold tracking-wide text-white">ANANTA</p>
          <p className="text-xs text-brand-100/80">Fair Price Shop</p>
        </div>
        <nav className="px-2 pb-6" aria-label="Main">
          {groups.map((g) => (
            <div key={g.label} className="mb-3">
              <p className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-widest text-brand-100/60">{g.label}</p>
              {g.items.map((i) => (
                <Link
                  key={i.href}
                  href={i.href}
                  onClick={() => setMenuOpen(false)}
                  aria-current={isActive(i.href) ? "page" : undefined}
                  className={cx(
                    "block rounded-md px-3 py-1.5 text-sm",
                    isActive(i.href) ? "bg-brand-700 font-semibold text-white" : "text-brand-50/90 hover:bg-brand-800",
                  )}
                >
                  {i.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      {menuOpen && <div className="no-print fixed inset-0 z-30 bg-slate-900/40 lg:hidden" onClick={() => setMenuOpen(false)} />}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="no-print sticky top-0 z-20 flex items-center gap-3 border-b border-slate-200 bg-white px-4 py-2">
          <button type="button" className="rounded p-2 text-slate-600 hover:bg-slate-100 lg:hidden" aria-label="Open menu" onClick={() => setMenuOpen(true)}>☰</button>
          <div className="flex items-center gap-2">
            <span className="hidden text-xs font-medium text-slate-500 sm:inline">Branch</span>
            {profile.branches.length === 0 ? (
              <span className="text-sm text-red-700">No branch assigned</span>
            ) : (
              <Select aria-label="Active branch" className="w-56 py-1.5" value={branch?.id ?? ""} onChange={(e) => setBranchId(e.target.value)}>
                {profile.branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
                ))}
              </Select>
            )}
          </div>
          <div className="ml-auto flex items-center gap-3 text-sm">
            <div className="text-right leading-tight">
              <p className="font-medium text-slate-900">{profile.user.name}</p>
              <p className="text-xs text-slate-500">{titleCase(profile.user.role)}</p>
            </div>
            <button type="button" className="rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-100" onClick={() => setChangingPassword(true)}>Password</button>
            <button type="button" className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50" onClick={() => void logout()}>Sign out</button>
          </div>
        </header>
        <main className="min-w-0 flex-1 p-4 lg:p-6"><ApiVersionNotice />{children}</main>
      </div>

      <FormModal
        open={changingPassword}
        title="Change password"
        size="sm"
        fields={[
          { name: "currentPassword", label: "Current password", type: "password", required: true, span: 2 },
          { name: "newPassword", label: "New password", type: "password", required: true, span: 2, hint: "At least 8 characters with letters and numbers" },
        ]}
        onClose={() => setChangingPassword(false)}
        onSubmit={async (v) => {
          try {
            await api.post("/auth/change-password", v);
            toast("Password changed. Other sessions were signed out.");
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }}
      />
    </div>
  );
}

/** Message shown when the signed-in user reaches a page they hold no permission for. */
export function NoAccess() {
  return (
    <div className="mx-auto mt-16 max-w-md rounded-lg border border-slate-200 bg-white p-6 text-center">
      <p className="text-base font-semibold">You do not have access to this page</p>
      <p className="mt-1 text-sm text-slate-500">Ask a Super Admin to grant the required permission.</p>
    </div>
  );
}

/** Guards a page in the UI; the API enforces the same permission on every call. */
export function Require({ any, children }: { any: string[]; children: React.ReactNode }) {
  const { can } = useAuth();
  return can(...any) ? <>{children}</> : <NoAccess />;
}

/** Most operational pages act on the active branch selected in the top bar. */
export function useBranch() {
  const { branch } = useAuth();
  return branch;
}

export function NeedBranch({ children }: { children: (branchId: string) => React.ReactNode }) {
  const branch = useBranch();
  if (!branch) {
    return <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">No branch is assigned to your account. Ask a Super Admin to grant branch access.</div>;
  }
  return <>{children(branch.id)}</>;
}
