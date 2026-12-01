import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { ToastProvider } from "@/components/ui";
import { AuthProvider } from "@/lib/auth";

// Everything under (app) requires a signed-in user. AuthProvider loads the profile
// (redirecting to /login on 401); the shell reads the URL, so it sits under Suspense.
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center text-sm text-slate-500">Loading…</div>}>
      <AuthProvider>
        <ToastProvider>
          <AppShell>{children}</AppShell>
        </ToastProvider>
      </AuthProvider>
    </Suspense>
  );
}
