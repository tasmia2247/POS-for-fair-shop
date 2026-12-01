"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errorMessage, Page, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Alert, Button, Card, Column, Field, Input, Modal, PageHeader, Pager, Select, Spinner, Table, Textarea, useToast } from "./ui";

type Query = Record<string, string | number | boolean | null | undefined>;

/** Loads one resource; refetches when the URL changes or reload() is called. */
export function useFetch<T>(url: string | null) {
  // The result is stored with the request it belongs to; "loading" is derived from
  // whether the stored result matches the current request, so the effect never has to
  // set state synchronously. Previous data stays available while a refetch is running.
  const [result, setResult] = useState<{ key: string; data: T | null; error: string | null }>({ key: "", data: null, error: null });
  const [tick, setTick] = useState(0);
  const key = url ? `${tick}|${url}` : "";
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    api.get<T>(url).then(
      (data) => !cancelled && setResult({ key, data, error: null }),
      (e) => !cancelled && setResult((prev) => ({ key, data: prev.data, error: errorMessage(e) })),
    );
    return () => {
      cancelled = true;
    };
  }, [url, key]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const settled = result.key === key;
  return { data: url ? result.data : null, error: url && settled ? result.error : null, loading: !!url && !settled, reload };
}

/** Debounces fast-changing input (search boxes). */
export function useDebounced<T>(value: T, delay = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
}

// ---------------------------------------------------------------- Paginated list
export function DataTable<T>({
  url, query, columns, rowKey = (r) => (r as { id: string }).id, searchable = true, searchPlaceholder = "Search…", filters,
  onRowClick, reloadKey, pageSize = 25, empty,
}: {
  url: string; query?: Query; columns: Column<T>[]; rowKey?: (row: T) => string; searchable?: boolean; searchPlaceholder?: string;
  filters?: React.ReactNode; onRowClick?: (row: T) => void; reloadKey?: unknown; pageSize?: number; empty?: string;
}) {
  const [search, setSearch] = useState("");
  const term = useDebounced(search);
  // The page belongs to one filter/search combination; changing either starts at page 1.
  const filterKey = `${JSON.stringify(query ?? {})}|${term}`;
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  const page = pageState.key === filterKey ? pageState.page : 1;
  const setPage = (p: number) => setPageState({ key: filterKey, page: p });
  const { data, error, loading, reload } = useFetch<Page<T>>(`${url}${qs({ ...query, search: term, page, pageSize })}`);
  useEffect(() => {
    if (reloadKey !== undefined) reload();
  }, [reloadKey, reload]);

  return (
    <Card>
      {(searchable || filters) && (
        <div className="no-print flex flex-wrap items-end gap-3 border-b border-slate-200 p-3">
          {searchable && (
            <div className="w-64">
              <Input placeholder={searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search" />
            </div>
          )}
          {filters}
        </div>
      )}
      {error && <div className="p-3"><Alert>{error}</Alert></div>}
      {loading && !data ? <Spinner /> : <Table columns={columns} rows={data?.data ?? []} rowKey={rowKey} onRowClick={onRowClick} empty={empty} />}
      {data && <Pager page={data.page} totalPages={data.totalPages} total={data.total} onPage={setPage} />}
    </Card>
  );
}

// ---------------------------------------------------------------- Config-driven forms
export interface FieldDef {
  name: string;
  label: string;
  type?: "text" | "number" | "money" | "select" | "textarea" | "checkbox" | "password" | "date" | "multiselect";
  options?: { value: string; label: string }[];
  required?: boolean;
  placeholder?: string;
  hint?: string;
  /** Only shown when creating (e.g. immutable codes). */
  createOnly?: boolean;
  span?: 1 | 2;
  default?: unknown;
}
export type FormValues = Record<string, unknown>;

export function FormFields({ fields, values, onChange }: { fields: FieldDef[]; values: FormValues; onChange: (name: string, value: unknown) => void }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {fields.map((f) => {
        const v = values[f.name];
        const common = { required: f.required, placeholder: f.placeholder };
        let control: React.ReactNode;
        if (f.type === "select") {
          control = (
            <Select value={String(v ?? "")} onChange={(e) => onChange(f.name, e.target.value)} required={f.required}>
              <option value="">{f.required ? "Select…" : "— None —"}</option>
              {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          );
        } else if (f.type === "multiselect") {
          const selected = new Set((v as string[] | undefined) ?? []);
          control = (
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-slate-300 p-2">
              {f.options?.map((o) => (
                <label key={o.value} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={selected.has(o.value)} onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(o.value); else next.delete(o.value);
                    onChange(f.name, [...next]);
                  }} />
                  {o.label}
                </label>
              ))}
            </div>
          );
        } else if (f.type === "textarea") {
          control = <Textarea {...common} value={String(v ?? "")} onChange={(e) => onChange(f.name, e.target.value)} />;
        } else if (f.type === "checkbox") {
          control = (
            <label className="flex items-center gap-2 py-2 text-sm">
              <input type="checkbox" checked={!!v} onChange={(e) => onChange(f.name, e.target.checked)} />
              {f.placeholder ?? "Yes"}
            </label>
          );
        } else {
          const numeric = f.type === "number" || f.type === "money";
          control = (
            <Input
              {...common}
              type={f.type === "password" ? "password" : f.type === "date" ? "date" : numeric ? "number" : "text"}
              step={f.type === "money" ? "0.01" : numeric ? "any" : undefined}
              min={numeric ? 0 : undefined}
              inputMode={numeric ? "decimal" : undefined}
              className={numeric ? "text-right" : undefined}
              autoComplete={f.type === "password" ? "new-password" : "off"}
              value={String(v ?? "")}
              onChange={(e) => onChange(f.name, e.target.value)}
            />
          );
        }
        return (
          <Field key={f.name} label={f.label} hint={f.hint} required={f.required} className={f.span === 2 || f.type === "textarea" || f.type === "multiselect" ? "sm:col-span-2" : undefined}>
            {control}
          </Field>
        );
      })}
    </div>
  );
}

/** Empty strings become undefined (omitted) and numbers are sent as decimal strings. */
export function cleanValues(fields: FieldDef[], values: FormValues, keepEmpty = false): FormValues {
  const out: FormValues = {};
  for (const f of fields) {
    const v = values[f.name];
    if (f.type === "checkbox") out[f.name] = !!v;
    else if (f.type === "multiselect") out[f.name] = v ?? [];
    else if (v === "" || v === undefined || v === null) {
      if (keepEmpty) out[f.name] = null;
    } else out[f.name] = String(v).trim();
  }
  return out;
}

interface FormModalProps {
  open: boolean; title: string; fields: FieldDef[]; initial?: FormValues; submitLabel?: string; size?: "sm" | "md" | "lg";
  onClose: () => void; onSubmit: (values: FormValues) => Promise<void>; children?: React.ReactNode;
}

/** The form is mounted only while open, so every opening starts from the defaults / initial values. */
export function FormModal(props: FormModalProps) {
  return props.open ? <OpenFormModal {...props} /> : null;
}

function OpenFormModal({ title, fields, initial, submitLabel = "Save", onClose, onSubmit, size, children }: FormModalProps) {
  const [values, setValues] = useState<FormValues>(() => ({
    ...Object.fromEntries(fields.filter((f) => f.default !== undefined).map((f) => [f.name, f.default])),
    ...initial,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={title} onClose={onClose} size={size}>
      <form onSubmit={submit} className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {children}
        <FormFields fields={fields} values={values} onChange={(name, value) => setValues((v) => ({ ...v, [name]: value }))} />
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={busy}>{submitLabel}</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- Master-data page
export function CrudPage<T extends { id: string }>({
  title, description, endpoint, columns, fields, createPermission, editPermission, searchPlaceholder, query, filters, extraActions, rowActions,
}: {
  title: string; description?: string; endpoint: string; columns: Column<T>[]; fields: FieldDef[];
  createPermission: string; editPermission: string; searchPlaceholder?: string; query?: Query; filters?: React.ReactNode;
  extraActions?: React.ReactNode; rowActions?: (row: T, reload: () => void) => React.ReactNode;
}) {
  const { can } = useAuth();
  const toast = useToast();
  const [editing, setEditing] = useState<T | null>(null);
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);
  const canEdit = can(editPermission);
  const editFields: FieldDef[] = [
    ...fields.filter((f) => !f.createOnly && f.type !== "password"),
    { name: "status", label: "Status", type: "select", required: true, options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
  ];
  const allColumns: Column<T>[] = [
    ...columns,
    ...(canEdit || rowActions
      ? [{
          key: "_actions", header: "", align: "right" as const,
          render: (row: T) => (
            <span className="flex justify-end gap-1">
              {rowActions?.(row, reload)}
              {canEdit && <Button size="sm" variant="ghost" onClick={() => setEditing(row)}>Edit</Button>}
            </span>
          ),
        }]
      : []),
  ];
  return (
    <>
      <PageHeader title={title} description={description} actions={
        <>
          {extraActions}
          {can(createPermission) && <Button onClick={() => setCreating(true)}>+ New</Button>}
        </>
      } />
      <DataTable<T> url={endpoint} query={query} columns={allColumns} filters={filters} reloadKey={version} searchPlaceholder={searchPlaceholder} />
      <FormModal open={creating} title={`New ${title.replace(/s$/, "")}`} fields={fields} onClose={() => setCreating(false)} onSubmit={async (values) => {
        await api.post(endpoint, cleanValues(fields, values));
        toast("Created");
        reload();
      }} />
      <FormModal open={!!editing} title={`Edit ${title.replace(/s$/, "")}`} fields={editFields} initial={editing as unknown as FormValues}
        onClose={() => setEditing(null)} onSubmit={async (values) => {
          await api.patch(`${endpoint}/${editing!.id}`, cleanValues(editFields, values, true));
          toast("Saved");
          reload();
        }} />
    </>
  );
}

/** Loads all rows of a small master list as select options. */
export function useOptions<T extends { id: string }>(url: string | null, label: (row: T) => string): { value: string; label: string }[] {
  const { data } = useFetch<Page<T> | T[]>(url);
  const rows = Array.isArray(data) ? data : (data?.data ?? []);
  return rows.map((r) => ({ value: r.id, label: label(r) }));
}
