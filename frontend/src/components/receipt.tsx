"use client";

import { dateOnly, dateTime, money, qty } from "@/lib/format";
import type { Invoice, Organization } from "@/lib/types";

const Row = ({ label, value, bold }: { label: string; value: string; bold?: boolean }) => (
  <div className={`flex justify-between ${bold ? "font-bold" : ""}`}>
    <span>{label}</span>
    <span className="tabular-nums">{value}</span>
  </div>
);

/** 80 mm thermal-style sales receipt with every field required by SRS §49. */
export function Receipt({ invoice, org }: { invoice: Invoice; org: Organization | null }) {
  const due = Number(invoice.dueAmount);
  const change = Number(invoice.changeAmount ?? 0);
  const savings = Number(invoice.savingsTotal ?? 0);
  // Tax is shown separately, under the type(s) it was charged as when the invoice was issued.
  const taxLabel = [...new Set(invoice.items.filter((i) => Number(i.taxAmount) > 0).map((i) => `${i.taxType ?? "VAT"} ${Number(i.taxRate)}%`))].join(", ") || "VAT";
  return (
    <div className="print-area receipt mx-auto w-[76mm] bg-white p-2 font-mono text-[11px] leading-snug text-black">
      <div className="text-center">
        <p className="text-sm font-bold">{org?.name ?? "Ananta Group"}</p>
        <p className="font-semibold">{/fair price shop/i.test(invoice.branch.name) ? invoice.branch.name : `Fair Price Shop — ${invoice.branch.name}`}</p>
        {invoice.branch.address && <p>{invoice.branch.address}</p>}
        {invoice.branch.phone && <p>Tel: {invoice.branch.phone}</p>}
      </div>
      <div className="my-1 border-t border-dashed border-black" />
      <Row label="Invoice" value={invoice.invoiceNo} bold />
      <Row label="Date" value={dateTime(invoice.createdAt)} />
      <Row label="Salesman" value={invoice.salesman.name} />
      <p>Employee: {invoice.employee.employeeCode} — {invoice.employee.name}</p>
      {invoice.status !== "COMPLETED" && <p className="font-bold">*** {invoice.status.replace(/_/g, " ")} ***</p>}
      <div className="my-1 border-t border-dashed border-black" />
      {invoice.items.map((i) => (
        <div key={i.id} className="mb-0.5">
          <p>{i.productName}</p>
          <div className="flex justify-between text-[10px]">
            <span>{i.sku} · {qty(i.quantity)} {i.unitCode} × {money(i.unitPrice)}{Number(i.discount) > 0 ? ` − ${money(i.discount)}` : ""}</span>
            <span className="tabular-nums">{money(i.netAmount)}</span>
          </div>
          {(i.lotNo || (i.mrp && Number(i.mrp) > Number(i.unitPrice)) || Number(i.taxAmount) > 0) && (
            <p className="text-[10px]">
              {[
                i.lotNo ? `Lot ${i.lotNo}${i.lotExpiry ? ` exp ${dateOnly(i.lotExpiry)}` : ""}` : "",
                i.mrp && Number(i.mrp) > Number(i.unitPrice) ? `MRP ${money(i.mrp)}` : "",
                Number(i.taxAmount) > 0 ? `+ ${i.taxType ?? "VAT"} ${Number(i.taxRate)}% ${money(i.taxAmount)}` : "",
              ].filter(Boolean).join(" · ")}
            </p>
          )}
        </div>
      ))}
      <div className="my-1 border-t border-dashed border-black" />
      <Row label="Subtotal" value={money(invoice.subtotal)} />
      {Number(invoice.discountTotal) > 0 && <Row label="Discount" value={`-${money(invoice.discountTotal)}`} />}
      {Number(invoice.taxTotal) > 0 && <Row label={taxLabel} value={money(invoice.taxTotal)} />}
      <Row label="TOTAL" value={money(invoice.total)} bold />
      {savings > 0 && <Row label="You saved on MRP" value={money(invoice.savingsTotal)} />}
      <div className="my-1 border-t border-dashed border-black" />
      {invoice.payments.filter((p) => p.type !== "EMPLOYEE_DUE").map((p) => (
        <Row key={p.id} label={`Paid — ${p.paymentMethodName}`} value={money(p.amount)} />
      ))}
      {change > 0 && (
        <>
          <Row label="Cash received" value={money(invoice.cashReceived)} />
          <Row label="Change returned" value={money(invoice.changeAmount)} />
        </>
      )}
      <Row label={due > 0 ? "Charged to employee due" : "Due amount"} value={money(invoice.dueAmount)} bold={due > 0} />
      {Number(invoice.returnedTotal) > 0 && <Row label="Returned" value={money(invoice.returnedTotal)} />}
      {invoice.remarks && (
        <>
          <div className="my-1 border-t border-dashed border-black" />
          {/* Rendered as text: whatever was typed is shown literally. */}
          <p className="whitespace-pre-wrap break-words">Note: {invoice.remarks}</p>
        </>
      )}
      <div className="my-1 border-t border-dashed border-black" />
      <p className="text-center">{org?.invoiceFooter ?? "Thank you."}</p>
    </div>
  );
}
