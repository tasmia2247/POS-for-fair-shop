"use client";

import { useState } from "react";
import { NeedBranch, Require } from "@/components/app-shell";
import { DataTable, FormModal, useFetch, useOptions } from "@/components/data";
import { Badge, Button, DateRange, Field, PageHeader, ReasonModal, Select, useToast } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateOnly, dateTime, money, monthStart, today } from "@/lib/format";
import type { Named, PaymentMethod } from "@/lib/types";

interface Expense {
  id: string; expenseNo: string; amount: string; description: string | null; reference: string | null; status: string; expenseDate: string | null;
  createdAt: string; closeReason: string | null; categoryId: string; category: { name: string }; paymentMethod: { code: string; name: string };
}

function Expenses({ branchId }: { branchId: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const categories = useOptions<Named>("/expense-categories?status=ACTIVE&pageSize=200", (c) => c.name);
  const methods = useFetch<PaymentMethod[]>("/payment-methods?status=ACTIVE");
  const tenders = (methods.data ?? []).filter((m) => m.type !== "EMPLOYEE_DUE").map((m) => ({ value: m.code, label: m.name }));
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [status, setStatus] = useState("");
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Expense | null>(null);
  const [reasonFor, setReasonFor] = useState<{ expense: Expense; action: "reject" | "cancel" } | null>(null);
  const reload = () => setVersion((v) => v + 1);
  const fields = [
    { name: "categoryId", label: "Category", type: "select" as const, options: categories, required: true },
    { name: "amount", label: "Amount (৳)", type: "money" as const, required: true },
    { name: "paymentMethodCode", label: "Paid by", type: "select" as const, options: tenders, required: true, default: "CASH" },
    { name: "reference", label: "Reference / voucher no" },
    { name: "description", label: "Description", type: "textarea" as const },
  ];
  const approve = async (e: Expense) => {
    try {
      await api.post(`/expenses/${e.id}/approve`);
      toast("Expense approved and posted");
      reload();
    } catch (err) {
      toast(errorMessage(err), "red");
    }
  };
  return (
    <>
      <PageHeader title="Expenses" description="Branch expenses by category. A posted expense is corrected by cancelling it, which posts a reversal."
        actions={can("expenses.create") && <Button onClick={() => setCreating(true)}>+ New expense</Button>} />
      <DataTable<Expense>
        url="/expenses"
        query={{ branchId, from, to, status }}
        reloadKey={version}
        searchPlaceholder="Expense no, description…"
        filters={
          <>
            <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
            <Field label="Status">
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {["PENDING", "APPROVED", "REJECTED", "CANCELLED"].map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "date", header: "Date", render: (e) => (e.expenseDate ? dateOnly(e.expenseDate) : dateTime(e.createdAt)) },
          { key: "expenseNo", header: "Expense", render: (e) => <span className="font-medium">{e.expenseNo}</span> },
          { key: "category", header: "Category", render: (e) => e.category?.name },
          { key: "description", header: "Description", render: (e) => <span>{e.description ?? ""}{e.closeReason && <span className="block text-xs text-red-700">{e.closeReason}</span>}</span> },
          { key: "method", header: "Paid by", render: (e) => e.paymentMethod?.name },
          { key: "amount", header: "Amount", align: "right", render: (e) => <span className="font-semibold">{money(e.amount)}</span> },
          { key: "status", header: "Status", render: (e) => <Badge>{e.status}</Badge> },
          {
            key: "_actions", header: "", align: "right",
            render: (e) => (
              <span className="flex justify-end gap-1">
                {e.status === "PENDING" && can("expenses.edit") && <Button size="sm" variant="ghost" onClick={() => setEditing(e)}>Edit</Button>}
                {e.status === "PENDING" && can("expenses.approve") && <Button size="sm" onClick={() => void approve(e)}>Approve</Button>}
                {e.status === "PENDING" && can("expenses.approve") && <Button size="sm" variant="secondary" onClick={() => setReasonFor({ expense: e, action: "reject" })}>Reject</Button>}
                {e.status === "APPROVED" && can("expenses.cancel") && <Button size="sm" variant="secondary" onClick={() => setReasonFor({ expense: e, action: "cancel" })}>Cancel</Button>}
              </span>
            ),
          },
        ]}
      />
      <FormModal open={creating} title="New expense" fields={fields} onClose={() => setCreating(false)} onSubmit={async (v) => {
        const e = await api.post<Expense>("/expenses", {
          branchId, categoryId: v.categoryId, amount: Number(v.amount || 0).toFixed(2), paymentMethodCode: v.paymentMethodCode,
          reference: v.reference || undefined, description: v.description || undefined,
        });
        toast(e.status === "APPROVED" ? "Expense posted" : "Expense submitted for approval");
        reload();
      }} />
      <FormModal open={!!editing} title={`Edit expense ${editing?.expenseNo ?? ""}`} fields={fields}
        initial={editing ? { categoryId: editing.categoryId, amount: editing.amount, paymentMethodCode: editing.paymentMethod.code, reference: editing.reference ?? "", description: editing.description ?? "" } : undefined}
        onClose={() => setEditing(null)} onSubmit={async (v) => {
          await api.patch(`/expenses/${editing!.id}`, {
            categoryId: v.categoryId, amount: Number(v.amount || 0).toFixed(2), paymentMethodCode: v.paymentMethodCode,
            reference: v.reference || null, description: v.description || null,
          });
          toast("Expense updated");
          reload();
        }} />
      <ReasonModal open={!!reasonFor} danger title={reasonFor?.action === "reject" ? "Reject expense" : "Cancel posted expense"}
        confirmLabel={reasonFor?.action === "reject" ? "Reject" : "Cancel expense"} onClose={() => setReasonFor(null)}
        onConfirm={async (reason) => {
          try {
            await api.post(`/expenses/${reasonFor!.expense.id}/${reasonFor!.action}`, { reason });
            toast(reasonFor!.action === "reject" ? "Expense rejected" : "Expense cancelled — reversal posted");
            reload();
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }} />
    </>
  );
}

export default function ExpensesPage() {
  return <Require any={["expenses.view"]}><NeedBranch>{(branchId) => <Expenses branchId={branchId} />}</NeedBranch></Require>;
}
