# Central Store dashboard, branch-wise reporting and the shared employee due

Implementation report — 19 Oct 2026.

## 1. Files and modules changed

Backend (`backend/src`)
- `employee-credit/credit.service.ts`: branch-restricted invoice settlement (`settleBranchId`), validated invoice-level allocations (`allocations`), the `allowUnlinked` rule, `returnReversalCapacity()`, `openInvoiceDue()`, and `outstandingTotals()` (company total, or the due attributable to a set of branches).
- `employee-credit/due.service.ts`: collections settle only the collecting branch's invoices. Adds the `breakdown()` (branch and invoice detail), a ledger with entry kinds and settled invoices that is scoped to the user's branches, and the `branchDue` column on the collection list. Salary deductions are allocated per invoice and per branch, take a payroll reference, and are deduplicated. Negative adjustments are branch-scoped.
- `employee-credit/due.controller.ts`: `allocations` on `POST /employees/:id/due-payments`, the new `GET /employees/:id/due-breakdown[?branchId=]`, `?branchId=` on the due ledger, and `payrollReference` plus per-employee `allocations` on the salary-deduction confirm.
- `sales/sales.service.ts`: returns and exchanges use `returnReversalCapacity()`. An exchange refunded through due settles only the same branch.
- `reports/reports.controller.ts`: the dashboard returns `branchBreakdown` (today and month to date), plus `employeeDueScope` and `employeeDueNotLinkedToInvoice`.
- `employees/entities.ts`, `sales/entities.ts`: the wider `uq_edt_reference`, `SalaryDeductionBatch.payrollReference`, and a new index.
- `database/migrations/1792100000000-BranchDueAttribution.ts` (new) and `migrations/index.ts`.

Frontend (`frontend/src`)
- `app/(app)/page.tsx` (Dashboard): a scope badge ("All branches — Central Store consolidated" or one branch), a branch-wise breakdown table for today and the month to date, and updated definitions.
- `app/(app)/sales/page.tsx` (Sales History): a branch selector with All branches, and a Branch column.
- `components/due.tsx`: ledger entry kinds (Cash collection, Bank collection, Salary deduction, Sales return adjustment, Authorised adjustment), the new `DueBreakdownPanel`, and a rewritten Collect dialog. The dialog shows the company-wide due, what this branch can collect, its open invoices, optional per-invoice amounts, and clear messages when the due belongs to another branch.
- `app/(app)/employees/[id]/page.tsx`, `app/(app)/due-collection/page.tsx`: the breakdown panel, a "Due at this branch" column, and Branch on collection receipts.
- `app/(app)/salary-deductions/page.tsx`: a payroll reference field and column, with wording that the deduction is not cash or bank money.
- `lib/types.ts`: the new types.

Tests (`backend/test`)
- `branch-due-ledger.e2e-spec.ts` (new): covers the 15 scenarios and writes evidence through `EvidenceRecorder`.
- `invoice-payments.e2e-spec.ts`: one test assumed home-branch slicing. It now expects attribution by the branch that issued the invoice, as required.

## 2. Database migrations

`BranchDueAttribution1792100000000` was applied to the dev database `afps`, after a verified backup at `backups/afps_afps_2026-10-19-03-16-09_before-branch-due-attribution.dump`. `db:status` reports no pending migrations. The migration:
- widens the due-ledger duplicate guard to (reference type, reference id, employee, **branch**), so one salary batch can record one entry per branch it reduced;
- adds `salary_deduction_batches.payroll_reference` with a unique, case-insensitive partial index;
- adds the index `idx_sales_invoices_employee_branch`.

No data is rewritten and no table is dropped. `down()` refuses to run if salary deductions have already been split across branches.

## 3. Dashboard and Sales History

- **All branches:** every figure comes from documents that each belong to one branch, so the branch rows add up exactly to the consolidated figures. The test checks this for sales, net sales, returns, collections, cash, bank, purchases and vendor payable. The central warehouse appears only when it has figures. Consolidated employee due is the company total. Any due not linked to an invoice is shown on its own line and is not credited to a branch.
- **One branch:** every card, the breakdown and the employee due cover only that branch. Employee due here means what is open on that branch's invoices.
- **Authorization** is enforced in the backend through the existing `branchScope`/`assertBranch`. A Branch B manager gets 403 when requesting Branch A through the dashboard, sales summary, sales list or detail, employee-due, due-collections, due-breakdown, due-ledger or due-payment endpoints. The Salesman's restricted dashboard is unchanged.
- **Sales History:** the backend query, totals and pagination already shared one scope. The page now has a branch selector with All branches and a Branch column. The status, outstanding, search and date filters combine with the branch filter. Sales History has no export. Report exports go through the same `branchScope`.

## 4. Shared employee due and the branch-wise ledger

- There is still one balance per employee (`employee_credit_accounts`). The credit limit is checked against it under the existing row lock. A test confirms that two concurrent credit sales at different branches cannot pass the limit.
- `GET /employees/:id/due-breakdown` returns the company-wide due and a row per branch with original due, cash collected, bank collected, salary deducted, return adjustment, other adjustment and remaining due. It also returns each invoice (number, date, branch, invoice total and the same columns), and any balance not linked to an invoice. Users without all-branch access see their own branches in detail and the rest as one "Other branches" total.
- The due ledger keeps the company running balance, labels each entry's kind, and lists the invoices each entry settled.

## 5. Branch collections and salary deductions

- **Collections:** a branch settles only its own open invoices. These are the invoices the user picks with amounts, or otherwise the oldest first. Error messages:
  - another branch's invoice: `BRANCH_DUE_MISMATCH` ("…can only be collected at Branch X");
  - more than the branch's open due: `BRANCH_DUE_EXCEEDED`;
  - more than the invoice's open due: `ALLOCATION_EXCEEDS_INVOICE`;
  - more than the company due: `DUE_OVERPAYMENT`, unchanged.

  Super Admin must also pass a branch. Duplicate submissions are blocked by the existing idempotency key. Concurrent collections are serialised by the credit-account lock plus `FOR UPDATE` on the invoices.
- **Salary deduction:** this uses the existing permission-controlled HR batch (`employee_due.settle`). The payroll module is not integrated, and nothing claims it is. A deduction:
  - is allocated to invoices oldest-first across all branches (the existing documented rule), or to invoices named per employee;
  - is recorded as one `SALARY_SETTLEMENT` ledger entry per branch reduced, with Dr Salary Deduction Clearing / Cr Employee Receivable at that branch;
  - never creates a cashbook, cash or bank entry.

  Duplicates are blocked in three ways: a batch can be confirmed once, an employee cannot be deducted twice for overlapping periods (`DUPLICATE_SALARY_DEDUCTION`), and a payroll reference can be used once (`DUPLICATE_PAYROLL_REFERENCE`).
- **Returns, exchanges and adjustments:** collection money that a return frees up moves only to the same branch's other open invoices, and the rest is refunded. Before this change it could pay another branch's invoice. An exchange refunded through due, and a negative due adjustment, settle only their own branch's invoices or balance not linked to an invoice.

## 6. Accounting reconciliation

- **Tests** (scenario 15 plus `assertBooksReconcile` after each money step): for B01, B02 and the central warehouse, GL Employee Receivable equals the due ledger, which equals the open invoices of that branch. The company GL equals the employee balances and the due ledger. Branch remaining plus the not-linked balance equals each employee's balance. The trial balance balances. Evidence: `backend/test/_evidence/reconciliation-…-branch-due-attribution-*.md`, with 89 assertions passed and 0 failed.
- **Dev database after migration** (read-only queries): balances, due ledger, GL and open invoices are all 260.00. Per branch: B01 0, B02 260.00, B03 0, CW 0 (ledger = GL = open invoices). There are no historical cross-branch settlements.

## 7. Test, lint, type check and build results

- Backend `vitest run`: 17 files, **252/252 passed** (237 existing plus 15 new).
- Backend `tsc --noEmit` passed. Backend `oxlint` exited 0, with warnings only. Those are the repository's existing `no-misused-spread` style warnings, and the new service code adds the same kind of warning.
- Frontend `tsc --noEmit` passed, `eslint` passed, `node --test` passed 13/13, and `next build` succeeded.

## 8. Remaining limitations

- **The running API is out of date.** It was started at 08:32 on port 4000, before these changes, so it still runs the old code against the migrated database. Restart it (`npm run start:api`) to get the new behaviour. The `next dev` server picks up the frontend changes on its own.
- **The screens were not clicked through in the browser.** I did not sign in with the seeded credentials. The UI is covered by the type check, lint and production build, and the API by the end-to-end tests.
- **Balance not linked to an invoice cannot be collected at a branch.** This covers opening balances and positive adjustments, because no source record establishes their branch. It is cleared by salary deduction or an authorised adjustment.
- **Branch due on the dashboard and the collection screen is now invoice-based,** following the branch that sold. Before this change it followed the employee's home branch.
- **A salary batch exported for one branch posts journals at every branch whose invoices it reduces.**
- **The project folder is not a git repository,** so there is no commit or PR. The pre-migration database backup is the rollback point.
