"use client";

import Link from "next/link";
import { useState } from "react";
import { Require } from "@/components/app-shell";
import { CrudPage, FieldDef, useOptions } from "@/components/data";
import { Badge, Field, Select } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { money } from "@/lib/format";
import type { BranchRow, Employee } from "@/lib/types";

const EMPLOYMENT = ["ACTIVE", "ON_LEAVE", "RESIGNED", "TERMINATED"].map((v) => ({ value: v, label: v.replace(/_/g, " ") }));

export default function EmployeesPage() {
  const { can } = useAuth();
  const canEditSalaryCredit = can("employees.salary_credit_edit");
  const branches = useOptions<BranchRow>("/branches?scope=all", (b) => `${b.code} — ${b.name}`);
  const [branchId, setBranchId] = useState("");
  const [withDue, setWithDue] = useState("");
  const fields: FieldDef[] = [
    { name: "employeeCode", label: "Employee ID", required: true, createOnly: true, hint: "HR employee ID — must be unique" },
    { name: "name", label: "Employee name", required: true },
    { name: "company", label: "Company / organization" },
    { name: "department", label: "Department" },
    { name: "designation", label: "Designation" },
    { name: "phone", label: "Phone" },
    { name: "branchId", label: "Home branch", type: "select", options: branches, required: true },
    { name: "employmentStatus", label: "Employment status", type: "select", options: EMPLOYMENT, required: true, default: "ACTIVE" },
    { name: "salaryAmount", label: "Salary basis for credit (৳)", type: "money", required: true, hint: "Credit limit = salary × credit %" },
    { name: "creditPercentage", label: "Credit percentage (%)", type: "number", hint: "Leave empty to use the system default" },
    ...(canEditSalaryCredit ? ([
      { name: "salaryCreditEnabled", label: "Enable Salary Credit at POS", type: "checkbox", placeholder: "Allow using Salary Credit tender", span: 2 },
      { name: "salaryCreditPercentage", label: "Salary Credit percentage (%)", type: "number", hint: "0 to disable. Monthly allowance = salary × this %", default: "0" },
    ] as FieldDef[]) : []),
  ];
  return (
    <Require any={["employees.view"]}>
      <CrudPage<Employee>
        title="Employees"
        description="Employee master with salary-based credit limits. Changing salary or credit % requires the credit-edit permission and is audited."
        endpoint="/employees"
        query={{ branchId, withDue }}
        fields={fields}
        createPermission="employees.create"
        editPermission="employees.edit"
        searchPlaceholder="Employee ID, name, phone…"
        filters={
          <>
            <Field label="Home branch">
              <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">All</option>
                {branches.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
              </Select>
            </Field>
            <Field label="Outstanding due">
              <Select value={withDue} onChange={(e) => setWithDue(e.target.value)}>
                <option value="">All employees</option>
                <option value="true">With due only</option>
              </Select>
            </Field>
          </>
        }
        columns={[
          { key: "employeeCode", header: "Employee ID", render: (e) => <Link className="font-medium text-brand-700 hover:underline" href={`/employees/${e.id}`}>{e.employeeCode}</Link> },
          { key: "name", header: "Name", render: (e) => <span>{e.name}<span className="block text-xs text-slate-500">{[e.department, e.designation].filter(Boolean).join(" · ")}</span></span> },
          { key: "branchName", header: "Home branch" },
          { key: "salaryAmount", header: "Salary basis", align: "right", render: (e) => money(e.salaryAmount) },
          { key: "creditPercentage", header: "Credit %", align: "right", render: (e) => `${Number(e.creditPercentage)}%` },
          { key: "creditLimit", header: "Credit limit", align: "right", render: (e) => money(e.creditLimit) },
          { key: "currentDue", header: "Current due", align: "right", render: (e) => (Number(e.currentDue) ? <span className="font-semibold text-amber-700">{money(e.currentDue)}</span> : "0.00") },
          { key: "availableCredit", header: "Available", align: "right", render: (e) => money(e.availableCredit) },
          { key: "status", header: "Status", render: (e) => <Badge>{e.status}</Badge> },
        ]}
      />
    </Require>
  );
}
