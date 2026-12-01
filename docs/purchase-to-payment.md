# Purchase → payment → vendor due

How a purchase and the payments for it move through the system: every table, ledger,
journal and cashbook entry. Written from the code as it runs
(`backend/src/purchases/purchases.service.ts`); the regression suite
`backend/test/purchase-payments.e2e-spec.ts` asserts each statement below.

## The figures of one purchase

| Figure | Where it comes from |
|---|---|
| Purchase total | `purchase_invoices.total` — goods value + landed cost = value added to inventory |
| Owed to vendor | `purchase_invoices.vendor_amount` — the total, less landed cost paid directly to someone else |
| Initial payment | `purchase_invoices.paid_amount` — paid while receiving the goods; never changes afterwards |
| Initial due | owed to vendor − initial payment |
| Subsequent payments | `purchase_settlements` rows of type `PAYMENT` for the purchase |
| Return credits | `purchase_settlements` rows of type `RETURN_CREDIT` (vendor credit notes applied to it) |
| Vendor credit used | `purchase_settlements` rows of type `CREDIT_APPLIED` (credit the vendor already owed us) |
| Remaining due | initial due − subsequent payments − return credits − vendor credit used |
| Total paid to date | initial payment + subsequent payments |

```
Initial Due    = Owed to vendor − Initial Payment
Remaining Due  = Initial Due − Subsequent Payments − Return Credits − Vendor Credit Used
Owed to vendor = Initial Payment + Subsequent Payments + Return Credits + Vendor Credit Used + Remaining Due
```

`purchase_invoices.due_settled` holds subsequent payments + credits and is always the sum
of the purchase's `purchase_settlements` rows — the database checks this at every commit and
refuses a value below 0 or above the initial due. One pure function, `purchaseSettlement()`,
produces these figures for the purchase screen, Purchase History, the open-purchase list and
the tests; the Purchase Register report computes the same in SQL.

Vendor payment reversal and manual vendor adjustments are **not implemented** (no workflow
exists for them), so "reversed payments / adjustments" never occur in the formula. A wrong
payment is corrected today by a vendor refund through a purchase return, or by a manual
journal; see "Not covered" at the end.

## Tables

| Table | Role | Written when |
|---|---|---|
| `purchase_invoices`, `purchase_invoice_items` | the purchase document; only `status`, `returned_total`, `due_settled` may change after posting | purchase |
| `stock_movements`, `branch_stocks`, `lot_stocks`, `product_lots` | stock ledger and balances (weighted-average cost) | purchase, purchase return |
| `vendor_transactions` | **vendor ledger** (append-only): `PURCHASE` +, `PAYMENT` −, `PURCHASE_RETURN` −, `REFUND` +; `balance_after` is the running balance | purchase, payment, return |
| `vendors.payable_balance` | cached vendor balance = sum of the vendor ledger (updated under a row lock) | with every ledger row |
| `vendor_payments` | the payment document (append-only): number, method, amount, reference, user | initial payment, later payment |
| `purchase_settlements` | how each later reduction of the payable was applied to purchases (append-only) | later payment, credit return, purchase by a vendor in credit |
| `journal_entries`, `journal_entry_lines` | general ledger; one balanced entry per document | purchase, payment, return |
| `cash_transactions` | **cashbook** — physical cash only | cash payment, cash refund, landed cost paid in cash |
| `audit_logs` | who did what | every posting |

There is one source of truth per fact: the vendor ledger for what is owed to a vendor, the
settlement rows for what is still due on a purchase, the journal for the accounts, the
cashbook for physical cash. Nothing is kept twice except the two cached totals, and both are
verified by the database against their ledgers.

## A. Purchase created — `POST /purchases`

Example: total ৳10,000, paid at once ৳4,000 in cash, vendor due ৳6,000.

One database transaction (`PurchasesService.receive`):

1. Business day of the branch (opened automatically if needed); vendor row locked.
2. Stock in per line at landed cost → `stock_movements` (`PURCHASE`), `branch_stocks` (new
   weighted average), lot.
3. Vendor ledger: `PURCHASE +10,000` (balance 10,000), then `PAYMENT −4,000` (balance 6,000),
   both referencing the purchase; the payment's number is in `remarks`.
4. `vendor_payments`: one row per initial payment, linked to the purchase (`purchase_invoice_id`).
5. Cashbook: `OUT 4,000`, source `VENDOR_PAYMENT`, reference = purchase number — **only**
   because the method is cash. A bank or card payment writes no cashbook row.
6. One journal entry, reference = the purchase:

| Account | Debit | Credit |
|---|---:|---:|
| 1200 Inventory | 10,000 | |
| 2010 Vendor Payable (the liability) | | 10,000 |
| 2010 Vendor Payable (initial payment) | 4,000 | |
| 1010 Cash in Hand — or 1020 Bank Account / 1030 Card & Mobile Payment Clearing, per method | | 4,000 |

   Net effect: Inventory +10,000, Cash −4,000, Vendor Payable +6,000.
7. `purchase_invoices` row: `total` 10,000, `vendor_amount` 10,000, `paid_amount` 4,000,
   `due_settled` 0 → remaining due 6,000.

Policy notes that already applied and still do:

- Inventory is debited directly (perpetual inventory, weighted-average cost); there is no
  separate "purchases expense" account.
- Landed cost billed by the vendor is part of what is owed to the vendor. Landed cost paid
  directly to a third party (`additionalCostPaymentMethodCode`) is credited to that cash or
  bank account instead and is not part of `vendor_amount`.
- Payments at purchase may not exceed `vendor_amount` (`PAYMENT_EXCEEDS_TOTAL`).
- If the vendor already owed us money (a negative balance after returning paid goods), that
  credit is used by the new purchase first: a `CREDIT_APPLIED` settlement row, no journal
  needed (the payable account already holds the credit).

## B. Remaining due paid later — `POST /vendors/:id/payments`

Example: the remaining ৳6,000 paid in cash, naming the purchase (`purchaseInvoiceId`).

One database transaction (`PurchasesService.postPayment`):

1. Vendor row locked. Refused if the amount exceeds the vendor's balance
   (`PAYMENT_EXCEEDS_PAYABLE`) or, when a purchase is named, that purchase's remaining due
   (`PAYMENT_EXCEEDS_PURCHASE_DUE`, `PURCHASE_ALREADY_SETTLED`). There is no advance-payment
   workflow, so overpayment is never accepted.
2. Vendor ledger: `PAYMENT −6,000` (balance 0), reference = the new payment number.
3. `vendor_payments`: the payment document (method, reference, user).
4. Cashbook: `OUT 6,000` for a cash method; nothing for bank or card.
5. Journal entry, reference = the payment:

| Account | Debit | Credit |
|---|---:|---:|
| 2010 Vendor Payable | 6,000 | |
| 1010 Cash in Hand — or 1020 Bank Account / 1030 clearing, per method | | 6,000 |

6. Allocation → `purchase_settlements` (type `PAYMENT`) and `purchase_invoices.due_settled`:
   to the named purchase, or — when none is named — to the paying branch's oldest open
   purchase first, then the vendor's open purchases at other branches, oldest first. One
   payment may settle several purchases; every taka of it is traceable.

What it does **not** touch: `purchase_invoices.total`, stock, `stock_movements`, the
inventory account. Paying later settles the liability only.

## Purchase returns — `POST /purchase-returns`, `POST /purchases/:id/cancel`

Existing rules, unchanged:

- Stock leaves at the branch weighted-average cost; the vendor credit is quantity × vendor
  price; the difference goes to 5020 Purchase Price Variance.
- **Credit note** (no refund method): vendor ledger `PURCHASE_RETURN −value`; journal
  Dr Vendor Payable / Cr Inventory (± variance). New: the credit is applied to purchases as
  `RETURN_CREDIT` settlement rows — first to the returned purchase's remaining due; whatever
  that purchase no longer owes goes to the vendor's other open purchases; anything left
  remains vendor credit (negative balance) for the next purchase.
- **Refund** (refund method given): vendor ledger `PURCHASE_RETURN −value` and `REFUND +value`
  (balance unchanged); journal Dr Cash/Bank / Cr Inventory; cashbook `IN` for a cash refund.
  No purchase's due changes.

## Vendor ledger — `GET /vendors/:id/ledger`

Each row: business date and posting time, type, amount, running balance, branch, user,
reference number, payment number / method / reference, the purchase it belongs to
(`purchaseId`, `purchaseNo`) and the purchases it was applied to (`appliedTo`). `from` / `to`
give a period with its opening and closing balance.

## Duplicate requests and concurrency

- Purchases and vendor payments accept an `idempotencyKey` (sent by the screens). The same
  key returns the first result; the same key with a different request is refused
  (`IDEMPOTENCY_KEY_REUSED`). Unique indexes back this up when two requests race.
- Lock order for anything touching a vendor: business day → vendor → purchases → stock. Two
  payments for the same due cannot both succeed.

## Reconciliation — `GET /vendor-payable/reconciliation`

```
Σ vendors.payable_balance = Σ vendor_transactions.amount = balance of 2010 Vendor Payable
per vendor: balance = Σ remaining due of its purchases − credit not yet used
per purchase: due_settled = Σ its settlement rows
```

Also enforced or checked elsewhere: every journal balances (database trigger); the cashbook
equals the cash account (`GET /cashbook`, `reconciliation`); purchase and dashboard figures
count purchases only, never payments.

## Existing data (migration `PurchaseSettlements`)

Before this migration a later payment reduced the vendor's balance but was not applied to any
purchase. The migration replays each vendor's ledger in order and writes the settlement rows
the rules above would have produced. It adds rows and sets `due_settled`; it does not modify
or delete any ledger, journal, cashbook or payment row, and no date changes.

## Not covered

- Reversing or editing a posted vendor payment (no workflow; the ledgers are append-only).
- Manual vendor adjustments and vendor opening balances (the ledger type exists, no screen
  or endpoint posts it).
- Advance payments to vendors (a payment may never exceed what is owed).
