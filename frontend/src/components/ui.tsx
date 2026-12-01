"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");
export { cx };

// ---------------------------------------------------------------- Buttons
type Variant = "primary" | "secondary" | "danger" | "ghost";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-brand-600 text-white hover:bg-brand-700 disabled:bg-brand-600/50",
  secondary: "border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:text-slate-400",
  danger: "bg-red-600 text-white hover:bg-red-700 disabled:bg-red-600/50",
  ghost: "text-slate-700 hover:bg-slate-100 disabled:text-slate-400",
};

export function Button({
  variant = "primary", size = "md", loading, className, children, ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg"; loading?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      disabled={props.disabled || loading}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:cursor-not-allowed",
        size === "sm" ? "px-2.5 py-1 text-xs" : size === "lg" ? "px-5 py-3 text-base" : "px-3.5 py-2 text-sm",
        VARIANTS[variant],
        className,
      )}
    >
      {loading && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- Form controls
const CONTROL =
  "w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 disabled:bg-slate-100 disabled:text-slate-500";

// React 19 passes `ref` as an ordinary prop, so it reaches the <input> through the spread.
export const Input = ({ className, ...props }: React.ComponentProps<"input">) => (
  <input {...props} className={cx(CONTROL, className)} />
);
export const Select = ({ className, children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...props} className={cx(CONTROL, "pr-8", className)}>
    {children}
  </select>
);
export const Textarea = ({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <textarea rows={3} {...props} className={cx(CONTROL, className)} />
);

export function Field({ label, hint, required, children, className }: {
  label: string; hint?: string; required?: boolean; children: React.ReactNode; className?: string;
}) {
  return (
    <label className={cx("block", className)}>
      <span className="mb-1 block text-xs font-medium text-slate-600">
        {label}
        {required && <span className="text-red-600"> *</span>}
      </span>
      {children}
      {hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
    </label>
  );
}

// ---------------------------------------------------------------- Layout pieces
export const Card = ({ className, children }: { className?: string; children: React.ReactNode }) => (
  <div className={cx("rounded-lg border border-slate-200 bg-white shadow-sm", className)}>{children}</div>
);

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <div className="no-print mb-4 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
        {description && <p className="mt-0.5 text-sm text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

const TONES = {
  green: "bg-emerald-100 text-emerald-800",
  red: "bg-red-100 text-red-800",
  amber: "bg-amber-100 text-amber-800",
  blue: "bg-sky-100 text-sky-800",
  slate: "bg-slate-100 text-slate-700",
};
const STATUS_TONE: Record<string, keyof typeof TONES> = {
  ACTIVE: "green", COMPLETED: "green", APPROVED: "green", RECEIVED: "green", POSTED: "green", CONFIRMED: "green", OPEN: "green",
  PENDING: "amber", REQUESTED: "amber", DRAFT: "amber", PARTIALLY_RETURNED: "amber", EXPORTED: "amber", DISPATCHED: "blue",
  INACTIVE: "slate", CLOSED: "slate", RETURNED: "slate",
  CANCELLED: "red", REJECTED: "red", LOW: "red",
};
export function Badge({ children, tone }: { children: React.ReactNode; tone?: keyof typeof TONES }) {
  const auto = typeof children === "string" ? STATUS_TONE[children] : undefined;
  const label = typeof children === "string" ? children.replace(/_/g, " ") : children;
  return <span className={cx("inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold", TONES[tone ?? auto ?? "slate"])}>{label}</span>;
}

export function Alert({ tone = "red", children }: { tone?: "red" | "amber" | "green" | "blue"; children: React.ReactNode }) {
  const styles = {
    red: "border-red-200 bg-red-50 text-red-800",
    amber: "border-amber-200 bg-amber-50 text-amber-900",
    green: "border-emerald-200 bg-emerald-50 text-emerald-900",
    blue: "border-sky-200 bg-sky-50 text-sky-900",
  };
  return <div role="alert" className={cx("rounded-md border px-3 py-2 text-sm", styles[tone])}>{children}</div>;
}

export const Spinner = ({ label = "Loading…" }: { label?: string }) => (
  <div className="flex items-center justify-center gap-2 p-8 text-sm text-slate-500">
    <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-400 border-t-transparent" />
    {label}
  </div>
);

export function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "good" | "bad" }) {
  return (
    <Card className="p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={cx("mt-1 text-2xl font-semibold tabular-nums", tone === "bad" ? "text-red-700" : tone === "good" ? "text-emerald-700" : "text-slate-900")}>{value}</p>
      {sub && <p className="mt-1 text-xs text-slate-500">{sub}</p>}
    </Card>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { key: T; label: string }[]; value: T; onChange: (k: T) => void }) {
  return (
    <div className="no-print mb-4 flex flex-wrap gap-1 border-b border-slate-200">
      {tabs.map((t) => (
        <button
          key={t.key}
          type="button"
          onClick={() => onChange(t.key)}
          className={cx(
            "-mb-px border-b-2 px-4 py-2 text-sm font-medium",
            value === t.key ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-800",
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- Modal
export function Modal({ open, title, onClose, children, footer, size = "md" }: {
  open: boolean; title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; size?: "sm" | "md" | "lg" | "xl";
}) {
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    ref.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  const width = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-3xl", xl: "max-w-5xl" }[size];
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 pt-[6vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className={cx("w-full rounded-lg bg-white shadow-xl outline-none", width)}>
        <div className="no-print flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h2 id={titleId} className="text-base font-semibold">{title}</h2>
          <button type="button" aria-label="Close" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-slate-100">✕</button>
        </div>
        <div className="max-h-[72vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="no-print flex justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

/** Asks for a (optionally mandatory) reason before a sensitive action. */
interface ReasonModalProps {
  open: boolean; title: string; label?: string; required?: boolean; confirmLabel?: string; danger?: boolean; minLength?: number;
  onClose: () => void; onConfirm: (reason: string) => Promise<void>;
}
export function ReasonModal(props: ReasonModalProps) {
  // Mounted only while open, so each opening starts with an empty reason.
  return props.open ? <OpenReasonModal {...props} /> : null;
}

function OpenReasonModal({ title, label = "Reason", required = true, confirmLabel = "Confirm", danger, minLength = 3, onClose, onConfirm }: ReasonModalProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(reason.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={title} onClose={onClose} size="sm" footer={
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant={danger ? "danger" : "primary"} loading={busy} disabled={required && reason.trim().length < minLength} onClick={submit}>{confirmLabel}</Button>
      </>
    }>
      {error && <div className="mb-3"><Alert>{error}</Alert></div>}
      <Field label={label} required={required}>
        <Textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
    </Modal>
  );
}

// ---------------------------------------------------------------- Toasts
interface Toast { id: number; tone: "green" | "red"; text: string }
const ToastContext = createContext<(text: string, tone?: "green" | "red") => void>(() => {});

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: "green" | "red" = "green") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "red" ? 7000 : 3500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="no-print pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx("pointer-events-auto rounded-md px-4 py-3 text-sm text-white shadow-lg", t.tone === "green" ? "bg-emerald-700" : "bg-red-700")}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
export const useToast = () => useContext(ToastContext);

// ---------------------------------------------------------------- Simple table
export interface Column<T> {
  key: string;
  header: string;
  render?: (row: T) => React.ReactNode;
  align?: "right" | "center";
  className?: string;
}

export function Table<T>({ columns, rows, rowKey, onRowClick, empty = "No records found.", footer }: {
  columns: Column<T>[]; rows: T[]; rowKey: (row: T, index: number) => string; onRowClick?: (row: T) => void; empty?: string;
  footer?: React.ReactNode;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
            {columns.map((c) => (
              <th key={c.key} className={cx("px-3 py-2", c.align === "right" && "text-right", c.align === "center" && "text-center")}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={columns.length} className="px-3 py-10 text-center text-slate-500">{empty}</td></tr>
          )}
          {rows.map((row, i) => (
            <tr
              key={rowKey(row, i)}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              className={cx("border-b border-slate-100 last:border-0", onRowClick && "cursor-pointer hover:bg-brand-50/60")}
            >
              {columns.map((c) => (
                <td key={c.key} className={cx("px-3 py-2 align-middle", c.align === "right" && "num", c.align === "center" && "text-center", c.className)}>
                  {c.render ? c.render(row) : String((row as Record<string, unknown>)[c.key] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer && <tfoot className="border-t-2 border-slate-200 bg-slate-50 font-semibold">{footer}</tfoot>}
      </table>
    </div>
  );
}

export function Pager({ page, totalPages, total, onPage }: { page: number; totalPages: number; total: number; onPage: (p: number) => void }) {
  return (
    <div className="no-print flex items-center justify-between border-t border-slate-200 px-3 py-2 text-xs text-slate-600">
      <span>{total.toLocaleString()} record{total === 1 ? "" : "s"}</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
        <span>Page {page} of {totalPages}</span>
        <Button size="sm" variant="secondary" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>Next</Button>
      </div>
    </div>
  );
}

/** From/to date filter used by registers and reports. */
export function DateRange({ from, to, onChange }: { from: string; to: string; onChange: (from: string, to: string) => void }) {
  return (
    <>
      <Field label="From"><Input type="date" value={from} max={to} onChange={(e) => onChange(e.target.value, to)} /></Field>
      <Field label="To"><Input type="date" value={to} min={from} onChange={(e) => onChange(from, e.target.value)} /></Field>
    </>
  );
}