# Employee Salary Credit — design (2026-10-19)

Draft design for the Salary Credit feature. Produced after reading the existing
`employee-credit`, `sales`, `accounting`, `permission-catalog`, `seed` and migration code.

## Guiding principle

**Salary Credit is a NEW system distinct from the existing Ordinary Due.** It does not
touch `employee_credit_accounts.current_due` or `employee_due_transactions`. All existing
screens, reports, reconciliation triggers, HR salary-deduction batches and journals that
operate on Ordinary Due keep working exactly as today.

| Concept | Ordinary Due (existing) | Salary Credit (new) |
|---|---|---|
| Purpose | Receivable until paid or deducted | Monthly salary-linked spending allowance |
| Limit | `salary × creditPercentage` (one running cap) | `salary × salaryCreditPercentage` per cycle (allowance refreshes) |
| Store | `employee_credit_accounts.current_due`, `employee_due_transactions` | `salary_credit_cycles`, `salary_credit_usages` |
| Payment-method `type` | `EMPLOYEE_DUE` | `SALARY_CREDIT` (new) |
| GL account | `EMPLOYEE_RECEIVABLE` (1100) | `SALARY_CREDIT_RECEIVABLE` (1105, new) |
| Deduction journal | `Dr SALARY_DEDUCTION_CLEARING / Cr EMPLOYEE_RECEIVABLE` (existing) | `Dr SALARY_DEDUCTION_CLEARING / Cr SALARY_CREDIT_RECEIVABLE` (new) |
| Permission to use at POS | `sales.due` (NEW — see below) | implicit for any eligible employee |

Both receivables eventually clear through the same payroll clearing account, keeping the
chart of accounts tidy.

## Data model (new tables)

### `employees` — two columns added
- `salary_credit_percentage` NUMERIC(7,4) DEFAULT 0 — admin-set per employee.
- `salary_credit_enabled` BOOLEAN DEFAULT false — admin opt-in.

### `salary_credit_cycles`
A cycle per employee per month. The 5th → 4th window in `Asia/Dhaka`.
| Column | Type | Notes |
|---|---|---|
| id | UUID | pk |
| employee_id | UUID FK | |
| cycle_start | DATE | always the 5th of a month |
| cycle_end | DATE | 4th of the following month |
| salary_amount | NUMERIC(14,2) | snapshot at cycle creation |
| credit_percentage | NUMERIC(7,4) | snapshot at cycle creation |
| allowance | NUMERIC(14,2) | `salary × pct` snapshot |
| used | NUMERIC(14,2) | `SUM(usages.amount)`; starts 0 |
| status | VARCHAR(20) | `OPEN` | `CLOSED` |
| closed_at | TIMESTAMPTZ nullable | set when a new cycle is opened for the same employee |
| pending_deduction | NUMERIC(14,2) | `used` snapshot at close (freezes against later returns) |
| created_by, created_at, updated_at | | audit |

Unique `(employee_id, cycle_start)` prevents duplicate cycles. Check `used <= allowance`.

### `salary_credit_usages` (append-only)
| Column | Type | Notes |
|---|---|---|
| id | UUID | |
| cycle_id | UUID FK | |
| employee_id | UUID | denormalised for queries |
| branch_id | UUID | branch of the invoice |
| invoice_id | UUID FK → sales_invoices | the sale (or its return) that caused the entry |
| return_id | UUID FK → sales_returns nullable | for reversals |
| type | VARCHAR(20) | `PURCHASE` | `RETURN_REVERSAL` |
| amount | NUMERIC(14,2) | signed; `>0` consumes allowance, `<0` restores it |
| balance_after | NUMERIC(14,2) | `used` after this entry |
| business_date | DATE | |
| created_by, created_at | | |

Unique `(cycle_id, invoice_id, type)` (partial on return_id null for the sale; return_id-based for reversals). Immutable (triggered).

### `salary_credit_deduction_batches` / `_items`
Mirror of the existing `salary_deduction_batches` / `_items`, but for Salary Credit cycles.
Status: `EXPORTED` → `CONFIRMED` | `CANCELLED`.

### Accounting
- New account `1105 Salary Credit Receivable` (ASSET, child of 1000).
- New mapping key `SALARY_CREDIT_RECEIVABLE` → account 1105.
- New payment method `SALARY_CREDIT` type `SALARY_CREDIT`, accountId = account 1105.

### Payment-method type enum
Add `SALARY_CREDIT` to the existing `('CASH','BANK','EMPLOYEE_DUE','OTHER')` check.

## Permission

New `sales.due` permission in module `sales`.

- **Required** to create a sale that leaves any employee-due remainder (ordinary Due).
- Not required to use Salary Credit; eligibility is per-employee (`salary_credit_enabled`).
- Not required to collect existing dues or view them — those stay on `employee_due.*`.
- Default grants: SUPER_ADMIN (automatic); MANAGER included in defaults; SALESMAN **not**
  granted by default. Admin can tick it in Roles → Permissions.
- **Breaking-change note for existing deployments**: Salesmen currently create ordinary Due
  sales as a side-effect of unpaid invoices. The migration keeps the catalog addition
  idempotent and seeds `sales.due` into the current MANAGER default only; existing
  Salesmen will stop being able to leave invoices unpaid until an admin grants `sales.due`
  explicitly. This matches the spec's stated intent.

## Monthly cycle (5th → 4th, Asia/Dhaka)

The applicable cycle at business date `D` is:
- `cycle_start = D >= 5th ? 5th-of-D's-month : 5th-of-previous-month`
- `cycle_end = cycle_start + 1 month − 1 day`

### Idempotent "ensure current cycle"
Runs lazily:
- when loading an employee's Salary Credit summary
- when a POS sale uses Salary Credit
- via admin endpoint `POST /salary-credit/cycles/ensure` (also safe to call from a scheduler)

Algorithm (per employee):
1. In a transaction, lock the employee row.
2. Find the latest cycle for the employee. If none, start from the cycle covering today.
3. For every cycle_start between `latest.cycle_start + 1 month` (or today's applicable
   cycle_start if no prior) up to today's applicable cycle_start, insert a new cycle,
   setting the previous one to `CLOSED` with `pending_deduction = used`.
4. Snapshot `salary_amount` and `salary_credit_percentage` from the employee at creation;
   `allowance = salary × pct` (0 if `salary_credit_enabled = false` → still create cycle
   with allowance 0 to simplify queries, but the UI reads `enabled` and refuses sale).
5. Unique index on `(employee_id, cycle_start)` makes concurrent calls safe.

Downtime handling: multiple missing months are opened in order, each previous one closed
with the usage it carried.

## POS flow (changes to `sales.service.ts`)

Settlement is extended to accept a `SALARY_CREDIT` tender type:

```
tenders: [
  { paymentMethodCode: 'SALARY_CREDIT', amount: '8.00' },
  { paymentMethodCode: 'CASH',          amount: '2.00' },
]
```

Rules:
- `SALARY_CREDIT` behaves like a non-cash tender in `settlePayments`: never over-tendered,
  summed with other non-cash tenders. The settlement already enforces
  `nonCash ≤ payable`.
- Before applying, the service loads the employee's current cycle and verifies:
  - employee is eligible (`salary_credit_enabled = true` and `allowance > 0`),
  - amount ≤ `allowance − used`,
  - amount > 0.
  Error codes: `SALARY_CREDIT_NOT_AVAILABLE`, `SALARY_CREDIT_EXHAUSTED`.
- The sale posts an additional usage row in `salary_credit_usages` and updates
  `salary_credit_cycles.used`. Journal gains `Dr SALARY_CREDIT_RECEIVABLE` for the
  Salary Credit portion (replaces part of the usual Cash/Bank/Receivable debits).
- `sales.due` enforcement: if `split.dueAmount > 0`, require `user.can('sales.due')` —
  this is the backend enforcement called for in the spec. UI hides the tender.

## Returns

A return on an invoice that used Salary Credit reverses the usage against the applicable
cycle:
- **Cycle still OPEN**: usage reversed (`RETURN_REVERSAL`, negative amount). `used`
  decreases, allowance effectively restored. GL: `Cr SALARY_CREDIT_RECEIVABLE` for the
  salary-credit portion.
- **Cycle CLOSED, not yet in a CONFIRMED deduction**: reverse against the closed cycle;
  `used` and `pending_deduction` both decrease. GL: same.
- **Cycle already in a CONFIRMED deduction batch**: the money has already left payroll.
  Treat the Salary Credit portion as unavailable for in-cycle reversal; refund via the
  chosen refund tender (CASH by default). GL: `Dr SALARY_RETURNS / Cr Cash` as a normal
  refund — the receivable has already been settled. **This is one of the business
  decisions below.**

Branch attribution preserved via `salary_credit_usages.branch_id = invoice.branch_id`.

## HR salary-deduction (new "Salary Credit deduction" batch)

Parallel to existing `salary_deduction_batches` for Ordinary Due.

Workflow:
1. Admin exports: all employees whose latest-closed cycle has `pending_deduction > 0` and
   is not already in a confirmed batch.
2. The batch holds one item per employee × cycle.
3. HR confirms the actual deducted amount per employee. Partial deductions supported
   (confirmed < proposed; remainder stays as pending for the next batch).
4. On confirm:
   - For each item, reduce the cycle's `pending_deduction` by the confirmed amount.
   - Post journal per branch (allocated proportionally by the cycle's usages at each
     branch, same approach the existing `confirmBatch` uses):
     `Dr SALARY_DEDUCTION_CLEARING / Cr SALARY_CREDIT_RECEIVABLE`.
5. Payroll reference is unique across both batch tables.

No cashbook, no bank entry — ever.

## Accounting invariants added

- `SUM(salary_credit_cycles.used)` = `−SUM(cycle salary_credit_usages.amount)` net of
  reversals (deferred constraint trigger).
- GL `SALARY_CREDIT_RECEIVABLE` balance = `SUM(cycles.used − confirmed_deductions)`.
- The existing `EMPLOYEE_RECEIVABLE` reconciliation is untouched.

## Business decisions that need user approval

1. **Returns after a Salary Credit cycle's deduction has been CONFIRMED by HR**: I will
   refund the Salary Credit portion via the chosen refund tender (CASH/BANK), treating the
   old cycle as settled. The alternative is to refuse the return or to post a negative
   adjustment that nets against the next deduction. Default chosen: **refund via tender**.

2. **Breaking change for existing Salesmen**: I will NOT auto-grant `sales.due` to roles
   that currently have `sales.create`. Admins must grant explicitly in Roles & Permissions.
   The alternative is to grandfather. Default chosen: **no grandfathering**.

Both are flagged in commit messages and the migration log.

## Phased delivery

1. Migration + entities + seed updates + permission catalog (this turn)
2. Salary-credit service (cycle manager, usage, breakdown) (this turn)
3. Sale integration + `sales.due` enforcement (this turn)
4. Deduction-batch service + controller (this turn)
5. API controllers for Salary Credit + Employees extensions (this turn)
6. Tests covering all 22 scenarios in the spec (this turn — core subset; follow-up polish)
7. Frontend POS + Employee + HR screens (follow-up turn)
