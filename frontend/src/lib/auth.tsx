"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, ApiError } from "./api";

export interface BranchRef {
  id: string;
  code: string;
  name: string;
  branchType: "SHOP" | "CENTRAL";
  timezone: string;
}
export interface Profile {
  user: { id: string; username: string; name: string; role: string };
  isSuperAdmin: boolean;
  allBranches: boolean;
  permissions: string[];
  branches: BranchRef[];
}

interface AuthState {
  profile: Profile;
  /** UI convenience only — every permission is enforced again by the API. */
  can: (...codes: string[]) => boolean;
  branch: BranchRef | null;
  setBranchId: (id: string) => void;
  reload: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);
const BRANCH_KEY = "afps.branch";

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [branchId, setBranchIdState] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const apply = useCallback((p: Profile) => {
    setProfile(p);
    const saved = window.localStorage.getItem(BRANCH_KEY);
    setBranchIdState((current) => {
      const wanted = current ?? saved;
      return p.branches.some((b) => b.id === wanted) ? wanted : (p.branches[0]?.id ?? null);
    });
  }, []);

  // Re-reads the profile, e.g. after a permission or branch change.
  const load = useCallback(async () => apply(await api.get<Profile>("/auth/me")), [apply]);

  useEffect(() => {
    let cancelled = false;
    api.get<Profile>("/auth/me").then(
      (p) => !cancelled && apply(p),
      // A 401 is handled by the API client (redirect to /login); anything else is shown.
      (e) => !cancelled && !(e instanceof ApiError && e.status === 401) && setFailed(e instanceof Error ? e.message : "Unable to reach the server"),
    );
    return () => {
      cancelled = true;
    };
  }, [apply]);

  const value = useMemo<AuthState | null>(() => {
    if (!profile) return null;
    const granted = new Set(profile.permissions);
    return {
      profile,
      can: (...codes) => profile.isSuperAdmin || codes.some((c) => granted.has(c)),
      branch: profile.branches.find((b) => b.id === branchId) ?? null,
      setBranchId: (id) => {
        window.localStorage.setItem(BRANCH_KEY, id);
        setBranchIdState(id);
      },
      reload: load,
      logout: async () => {
        try {
          await api.post("/auth/logout");
        } finally {
          // Deliberate full page load (not a client-side route change): it discards every
          // piece of in-memory state belonging to the signed-out user.
          window.location.replace(new URL("/login", window.location.origin).href);
        }
      },
    };
  }, [profile, branchId, load]);

  if (failed) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="max-w-md rounded-lg border border-red-200 bg-red-50 p-6 text-sm text-red-800">
          <p className="font-semibold">Cannot connect to the server</p>
          <p className="mt-1">{failed}</p>
          <button className="mt-4 rounded bg-red-700 px-3 py-1.5 text-white" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (!value) {
    return <div className="flex min-h-screen items-center justify-center text-sm text-slate-500">Loading…</div>;
  }
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
