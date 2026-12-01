"use client";

import { useState } from "react";
import { Require, useBranch } from "@/components/app-shell";
import { CrudPage, DataTable } from "@/components/data";
import { DateCell } from "@/components/dates";
import { VendorPaymentModal } from "@/components/vendor-pay";
import { Badge, Button, Modal } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { money, titleCase } from "@/lib/format";
import type { Vendor } from "@/lib/types";

interface LedgerRow {
  id: string; type: string; amount: string; balanceAfter: string; referenceNo: string | null; businessDate: string; createdAt: string; branch?: { code: string }; remarks: string | null;
  userName: string | null; paymentNo: string | null; paymentMethod: string | null; paymentReference: string | null; purchaseNo: string | null;
  appliedTo?: { purchaseNo: string; amount: string }[];
}

export default function VendorsPage() {
  const { can } = useAuth();
  const branch = useBranch();
  const [paying, setPaying] = useState<{ vendor: Vendor; reload: () => void } | null>(null);
  const [ledgerOf, setLedgerOf] = useState<Vendor | null>(null);
  return (
    <Require any={["vendors.view"]}>
      <CrudPage<Vendor>
        title="Vendors"
        description="Vendor master with the outstanding payable. Payments can be made in parts and are applied to the vendor's purchases."
        endpoint="/vendors"
        createPermission="vendors.create"
        editPermission="vendors.edit"
        searchPlaceholder="Name, vendor ID, phone…"
        fields={[
          { name: "vendorCode", label: "Vendor ID", createOnly: true, hint: "Leave empty to generate automatically" },
          { name: "name", label: "Vendor name", required: true },
          { name: "contactPerson", label: "Contact person" },
          { name: "phone", label: "Phone" },
          { name: "email", label: "Email" },
          { name: "paymentTerms", label: "Payment terms", placeholder: "e.g. Net 30" },
          { name: "address", label: "Address", type: "textarea" },
        ]}
        rowActions={(v, reload) => (
          <>
            {can("vendor_payments.view", "vendors.view") && <Button size="sm" variant="ghost" onClick={() => setLedgerOf(v)}>Ledger</Button>}
            {can("vendor_payments.create") && branch && Number(v.payableBalance) > 0 && <Button size="sm" variant="secondary" onClick={() => setPaying({ vendor: v, reload })}>Pay</Button>}
          </>
        )}
        columns={[
          { key: "vendorCode", header: "Vendor ID", render: (v) => <span className="font-medium">{v.vendorCode}</span> },
          { key: "name", header: "Vendor", render: (v) => <span>{v.name}<span className="block text-xs text-slate-500">{[v.contactPerson, v.phone].filter(Boolean).join(" · ")}</span></span> },
          { key: "paymentTerms", header: "Terms", render: (v) => v.paymentTerms ?? "" },
          { key: "payableBalance", header: "Outstanding payable", align: "right", render: (v) => <span className={Number(v.payableBalance) > 0 ? "font-semibold text-amber-700" : ""}>{money(v.payableBalance)}</span> },
          { key: "status", header: "Status", render: (v) => <Badge>{v.status}</Badge> },
        ]}
      />
      {paying && branch && <VendorPaymentModal vendor={paying.vendor} branch={branch} onClose={() => setPaying(null)} onDone={paying.reload} />}
      <Modal open={!!ledgerOf} title={ledgerOf ? `Vendor ledger — ${ledgerOf.name}` : ""} onClose={() => setLedgerOf(null)} size="lg">
        {ledgerOf && (
          <DataTable<LedgerRow>
            url={`/vendors/${ledgerOf.id}/ledger`}
            searchable={false}
            pageSize={15}
            empty="No transactions with this vendor yet."
            columns={[
              { key: "businessDate", header: "Date", render: (r) => <DateCell date={r.businessDate} at={r.createdAt} /> },
              { key: "type", header: "Type", render: (r) => <Badge tone={Number(r.amount) > 0 ? "amber" : "green"}>{titleCase(r.type)}</Badge> },
              { key: "referenceNo", header: "Reference", render: (r) => (
                <span>{r.paymentNo ?? r.referenceNo ?? ""}
                  <span className="block text-xs text-slate-500">
                    {[r.purchaseNo && r.purchaseNo !== (r.paymentNo ?? r.referenceNo) ? `for ${r.purchaseNo}` : null, r.paymentMethod, r.paymentReference].filter(Boolean).join(" · ")}
                    {(() => { const applied = r.appliedTo ?? []; return applied.length > 0 && (applied.length > 1 || applied[0].purchaseNo !== r.purchaseNo) ? `${r.paymentMethod || r.purchaseNo ? " · " : ""}applied to ${applied.map((a) => `${a.purchaseNo} ${money(a.amount)}`).join(", ")}` : ""; })()}
                  </span></span>
              ) },
              { key: "branch", header: "Branch / user", render: (r) => <span>{r.branch?.code ?? ""}<span className="block text-xs text-slate-500">{r.userName ?? ""}</span></span> },
              { key: "amount", header: "Amount", align: "right", render: (r) => money(r.amount) },
              { key: "balanceAfter", header: "Payable after", align: "right", render: (r) => <span className="font-semibold">{money(r.balanceAfter)}</span> },
            ]}
          />
        )}
      </Modal>
    </Require>
  );
}
