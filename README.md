# Ananta Fair Price Shop — POS & Management System

Multi-branch Fair Price Shop POS with employee credit, inventory, purchasing, cash, daily
closing and double-entry accounting. Built from `POS_SRS.docx` (SRS v1.0) and the Technical
Design Specification v1.0.

| Layer    | Technology                                                             |
|----------|------------------------------------------------------------------------|
| Web app  | Next.js 16 (App Router, TypeScript, Tailwind CSS 4) — `frontend/`      |
| API      | NestJS 12 (TypeScript, class-validator) — `backend/`                   |
| Database | PostgreSQL 14+ via TypeORM with versioned migrations                   |
| Tests    | Vitest + Supertest against real PostgreSQL (throw-away databases)      |

## Setup (development)

Prerequisites:

- Node.js 22+ and npm.
- A standard PostgreSQL installation, version 14 or newer (developed and verified on
  **PostgreSQL 18.6 for Windows**, service `postgresql-x64-18`, `localhost:5432`).
  The client tools `psql`, `pg_dump` and `pg_restore` are found automatically on `PATH` or in
  `C:\Program Files\PostgreSQL\<version>\bin`; otherwise set `PG_BIN_DIR` in `backend/.env`.

```bash
npm run setup          # install dependencies; create backend/.env with random app secrets
npm run db:provision   # create database + least-privilege roles (asks for the postgres password)
npm run db:migrate     # create the schema (as the owner role) and grant row access to the API role
npm run db:seed        # reference data + initial Super Admin (+ demo masters when SEED_DEMO_DATA=true)
```

`npm run db:provision` is the only step that needs a PostgreSQL superuser. Run it in a
terminal and type the `postgres` password when asked (each character shows as `*`); the
password is used for that one connection and is never stored or printed. The script:

- creates database `afps` and three roles with randomly generated passwords — the
  passwords are written only to `backend/.env` (git-ignored) and reach the server as SCRAM
  verifiers, never as clear text;
- verifies that each new login works, and only then points `backend/.env` at the database;
- is safe to re-run (existing roles keep their passwords; add `--rotate` to change them).

| Role | Used by | Privileges |
|---|---|---|
| `afps_owner` (`DB_MIGRATION_USERNAME`) | migrations, seed, backup, restore, `set-password` | owns the tables of database `afps`; no superuser / createdb / createrole |
| `afps_app` (`DB_USERNAME`) | the running API | `SELECT/INSERT/UPDATE/DELETE` on the tables only — cannot create, alter, drop or truncate anything, so it cannot remove the integrity triggers; read-only on the migration history |
| `afps_test` (`TEST_DB_USERNAME`) | `npm test` | may create and drop its own throw-away databases; cannot connect to `afps`. Skip it with `npm run db:provision -- --no-test-role` (e.g. on a production server) |

Other options: `--host`, `--port`, `--superuser`, `--database` (role names follow the
database name), e.g. `npm run db:provision -- --database afps_staging`.

## Startup

The PostgreSQL service must be running (on Windows it starts automatically; check with
`pg_isready -h localhost -p 5432`).

```bash
npm run dev:api      # terminal 1 — API on http://127.0.0.1:4000/api/v1
npm run dev:web      # terminal 2 — web app on http://localhost:3000
```

For a production-style run use `npm run build`, then `npm run start:api` and
`npm run start:web`.

### Keeping the servers running (Windows)

Both servers are ordinary foreground processes: each lives exactly as long as the
terminal window (or tab) it was started in. Closing that window stops the server — that,
not a crash, is what "Failed to connect to localhost port 4000" has meant so far. Start
each in its own window and leave the windows open:

```bat
:: window 1 — backend API, from D:\pos\backend   (needs a build: npm.cmd run build)
npm.cmd run start:prod

:: window 2 — web app, from D:\pos\frontend      (needs a build: npm.cmd run build)
npm.cmd run start
```

- **Use `npm.cmd`, not `npm`, in Windows PowerShell.** With PowerShell's default execution
  policy, `npm` resolves to `npm.ps1` and fails with *"running scripts is disabled on this
  system"* before anything starts. `npm.cmd` (or Command Prompt) works without changing
  that security setting.
- A successful build does not start anything; check with
  `curl.exe http://localhost:4000/api/v1/health` (expect `{"status":"ok",…}`) and
  `curl.exe http://localhost:3000/api/v1/health` (the same answer through the web app's
  proxy — this proves the web app can reach the API).
- If the web app shows errors while the API is down, start the API; the web app does not
  need to be restarted.
- **After every update, restart the API.** A running API keeps the code it was started with;
  the web app in dev mode (`npm run dev`) picks up new code at once. An API left running
  across an update answers without the newer fields (this is what made Purchases fail with
  "Cannot read properties of undefined (reading 'initialPayment')"). The health check now
  reports it — `"schema": "DATABASE_AHEAD"` means the database has been migrated past the
  running API — and the web app shows a warning on every page and marks the affected figures
  "not available" instead of failing or guessing them.
- Neither server survives logging off or restarting the PC. To have them start
  automatically, register them as Windows services or a logon task (not set up here).

Checking the API directly:

| URL | Response |
|---|---|
| `http://localhost:4000/` | `200` — a small JSON index (`name`, `status`, `api`, `health`); it confirms the process is up and nothing more |
| `http://localhost:4000/api/v1/health` | `200 {"status":"ok","schema":"IN_STEP",…}` only if the database answers — use this for monitoring. `schema` is `DATABASE_AHEAD` when the API was not restarted after an update, `BUILD_AHEAD` when migrations are pending |
| `http://localhost:4000/api/v1/auth/me` (any business route) | `401` until signed in — the API is working, it just requires authentication |
| anything else outside `/api/v1` | `404` in the standard JSON error format |

Every business endpoint lives under `/api/v1`. The API binds to the loopback addresses
only (`API_HOST`, default `127.0.0.1`, which also serves IPv6 `::1`), so it answers on
`localhost` but is not reachable from other machines; browsers use the web app on port
3000, which proxies `/api/v1` to it.

Sign in at <http://localhost:3000> with the username in `SEED_ADMIN_USERNAME` (default
`admin`) and the password in `SEED_ADMIN_PASSWORD`, both in `backend/.env`. With
`SEED_DEMO_DATA=true` the seed also creates demo users `manager1`, `sales1`, `sales2`
(password `SEED_DEMO_USER_PASSWORD`), 12 products, 8 employees and 3 vendors. It never
creates transactions. Change the admin password after first sign-in.

First run in the app: **Purchases → New purchase** to bring in stock, then **Invoice** (the
selling screen, at `/pos`). The business day opens by itself with the first transaction; a
new branch that already has cash in the drawer records it once under **Daily Closing**.

### Invoice payments and employee due

On the Invoice screen the salesman enters what the customer actually pays, per payment
method. Nothing is typed for employee due. The API recalculates everything:

- `Payable amount = Subtotal − Discounts (+ VAT where a product carries it)`
- Bank/card amounts must not exceed the payable amount; cash covers the rest and only cash
  may be over-paid — the excess is **change**, which is recorded but is never a payment.
- `Outstanding due = Payable − valid payments` (never negative). An unpaid balance becomes
  the employee's due automatically, and the invoice is refused if it would exceed the
  employee's available credit (`CREDIT_LIMIT_EXCEEDED`).

`POST /api/v1/sales` takes `payments: [{ paymentMethodCode, amount, reference? }]` (may be
empty) and an optional `expectedTotal`; the invoice returns `paidAmount`, `dueAmount`,
`cashReceived` and `changeAmount`.

Each employee has **one** outstanding balance (`employee_credit_accounts.current_due`),
which can only change together with a row in the append-only `employee_due_transactions`
ledger — the database checks at every commit that the two agree. The Invoice screen,
**Due Collection** (employee-wise outstanding list, collection dialog, per-employee history
and receipt reprint), employee details, the dashboard and the employee reports all read
that balance. Branch slices of it go by the employee's home branch; the general ledger
(account 1100) records the receivable at the branch that sold, and the totals always agree
— the Due Collection screen shows this reconciliation.

### What is still owed on an invoice (Sales History)

An invoice keeps what was paid at checkout and what was put on due. Afterwards:

- A **due collection**, salary deduction or credit adjustment reduces the employee's one
  balance and is applied to the employee's open invoices, **oldest first**
  (`invoice_due_settlements`). A partial collection leaves the invoice open.
- A **return** takes its value off the due first — up to the part of that invoice sold on
  credit and not yet returned, and never more than the employee still owes — and refunds
  only the remainder through the chosen tender. If collections had already paid for the
  returned goods, that money moves to the employee's other open invoices.
- `Remaining invoice due = due at checkout − reversed by returns − collected since`.
  Sales History shows all of these per invoice, with totals and a "remaining due" filter;
  the sum over an employee's invoices always equals the employee's balance.

### Dates, times and the business day

- **Two values per record.** `created_at` (`timestamptz`) is the instant the record was
  written, taken from the database clock. `business_date` (`date`) is the business day it
  belongs to. Lists show the business date with the posting time; filters and reports work on
  the business date.
- **The business date follows the calendar** of the branch timezone (`Asia/Dhaka`): it is the
  calendar date at the moment of posting and changes at midnight by itself. Nothing is ever
  dated by a day somebody forgot to close.
  - No day open → the first transaction of the date opens it, carrying the previous closing
    balance forward (`auto_opened`).
  - An earlier day still open → it is ended at its book balance and flagged **not counted**
    (`auto_closed`, `actual_cash` stays null), then the new date opens. Until that first
    transaction the earlier day can still be counted and closed properly in Daily Closing.
    With the setting `day.auto_rollover` switched off, postings are refused instead
    (`PREVIOUS_DAY_OPEN`) until an authorised user has counted and closed it.
  - Today already closed → refused (`DAY_CLOSED`) until tomorrow or an authorised reopen.
- **Backdating is explicit.** The only way to post into a past date is a day that a user
  with `day_close.open` / `day_close.reopen` opened or reopened for it (`backdated`). It is
  audited, shown as a warning on the Invoice, Cashbook, Daily Closing and Dashboard screens,
  and ends when that day is closed again. Closed dates are locked by a database trigger.
- **One clock, one timezone.** Every "what is today" decision uses one application clock
  (`common/business-date.ts`); database sessions run in `DEFAULT_TIMEZONE`; `DATE` values travel
  as plain `YYYY-MM-DD` text and are never converted through UTC; exports and printed reports
  show instants in the business timezone. The web app formats every date and time in
  `NEXT_PUBLIC_BUSINESS_TIMEZONE` (default `Asia/Dhaka`), whatever the computer's own zone.
- **Filters** take a specific date (`from` = `to`) or a range, inclusive on business dates.
  The dashboard shows today and accepts `?date=YYYY-MM-DD` for any other date; it refreshes by
  itself every 30 seconds and when the window regains focus.

### Cash and the cashbook

Selling never needs a cashier session or an opening float. A cash sale, cash due collection,
cash refund, expense, vendor payment or manual cash movement is written to the branch
**cashbook** for the business day, in the same transaction as its journal entry; bank and
card payments are not cash and never appear there.

- **Opening balance** — never typed in. It is the previous business day's **counted**
  closing balance, carried forward when the next day opens. If the previous day ended by the
  date change without a count, its **book balance** is carried instead and both days say so
  ("not counted"); any difference then surfaces at the next count.
- **Exception** — a branch's first business day has nothing to carry forward and opens at
  zero, unless a user holding `cash.movement` records the initial balance with an
  explanation (posted to the ledger and audited).
- **Closing balance** = opening + cash receipts − cash payments. Counting it is done in
  Daily Closing; a difference needs an explanation and is posted to Cash Short / Over.
- **Cashbook** (`/cash`) shows the day's entries with a running balance, the daily balances,
  manual movements and a reconciliation to the general-ledger cash account. Optional
  per-person tills remain available there for managers; they are never required.
- **Access** — cashbook and daily-closing permissions (`cash.*`, `day_close.*`) and the cash
  reports can never be held by the Salesman role: the API ignores and refuses such grants,
  the menu hides the pages and direct URLs are denied. Manager access follows the
  permission matrix; Super Admin has everything. The Invoice screen only learns whether it
  can post and under which business date (`GET /business-day`).

### Products, prices and tax

- **Product ID** (`P000001`…) is assigned by the system and never changes; **SKU** is the shop's
  own unique code.
- **MRP**, **Sale Price** and **Cost Price** are three separate required values, all above
  zero; the Sale Price can never be above MRP (checked by the API and by the database).
  The Sale Price is what the Invoice charges. The Cost Price is a master reference value and
  is **not** overwritten by purchases — stock valuation and COGS use the branch moving
  weighted-average cost built from actual purchase costs.
- Changing any of the three prices needs `products.price_edit`; seeing the Cost Price (and
  average cost, stock value, lot cost) needs `products.cost_view`. Invoices keep the price,
  MRP and tax they were issued with.
- **Tax is optional.** A product has no tax unless a type (VAT / SD / other) and a rate are
  set by a user holding `products.tax_edit`. Tax is **exclusive**: calculated on the net
  line amount and added on top, shown separately on the invoice and receipt, credited to the
  tax liability account, and frozen on each invoice line (type, rate, amount).

### Barcodes and scanning

- A product can have any number of barcodes (`product_barcodes`): the manufacturer's code,
  additional codes for another pack, flavour or variant (each with a label), and codes
  generated in-house. A barcode belongs to one product only (unique index) and may not be
  another product's SKU. Managing them needs `products.barcode_manage`.
- **Generated barcodes** are EAN-13 numbers in the in-store range (prefix `20` + sequence +
  check digit). Labels are printed from the product screen as EAN-13 (valid 13-digit codes)
  or Code 128 (everything else), drawn as SVG.
- **Scanning**: `GET /products/lookup?code=&branchId=` resolves a barcode, SKU or Product ID
  and answers `UNKNOWN_BARCODE`, `PRODUCT_INACTIVE` or the product with its stock and lots.
  On the Invoice screen a USB scanner works anywhere on the page (it is caught even when no
  field has focus); scans are processed strictly one after another, a repeated scan raises
  the quantity, and a product with several lots asks which lot.
- Variants are not separate stock items: a flavour or size that needs its own stock, price
  or lots must be its own product. Additional barcodes only identify the same product.

### Lots and expiry

- Every unit of stock belongs to a lot (`product_lots`, `lot_stocks`). Products that are not
  lot-tracked — and all stock that existed before lot tracking — sit in a `DEFAULT` lot per
  product with **no expiry date**; none is ever invented. The lots of a product at a branch
  always add up to its branch stock (checked by the database at every commit).
- A product can be set to **track lots** and optionally **track expiry**. Purchases then
  record a lot number (generated from the purchase number if left empty) and, with expiry
  tracking, a mandatory expiry date; goods already expired cannot be received.
- An invoice line is sold from exactly one lot. If a lot-tracked product has several sellable
  lots the cashier must choose (`LOT_SELECTION_REQUIRED`); a lot never goes negative; an
  expired lot cannot be sold while `inventory.block_expired_sales` is on (`LOT_EXPIRED`).
- Returns go back into the lot they came from; purchase returns leave from the lot they were
  received into; transfers move the earliest-expiring lots and the same lots arrive;
  adjustments can target a lot or name a new one; stock-count gains go to the default lot.
- Costing is unchanged: weighted average per branch and product. Lots carry quantity and
  expiry, not a separate cost layer or price.

### MRP savings and invoice comments

- `MRP savings = Σ (MRP − actual selling price) × quantity`, where the actual selling price is
  the net amount per unit — a price below MRP and a discount are each counted once. Shown per
  line and in total on the Invoice screen, the invoice and the receipt.
- An invoice can carry a comment of up to 500 characters. It is stored as plain text, shown
  in Sales History, the invoice, the receipt and the invoice register export (where a leading
  `=`, `+`, `-` or `@` is neutralised so it can never run as a spreadsheet formula).

### Purchases, vendor payments and vendor due

The full flow — every table, ledger, journal and cashbook entry — is documented in
[`docs/purchase-to-payment.md`](docs/purchase-to-payment.md). In short:

- A purchase stores its **total**, what is **owed to the vendor** and the **initial payment**.
  `Initial due = owed − initial payment`.
- A later vendor payment is Dr Vendor Payable / Cr Cash or Bank — it settles the liability and
  never touches stock or the purchase total. It is applied to purchases
  (`purchase_settlements`): to the purchase named, or to the paying branch's oldest open
  purchase first. `Remaining due = initial due − later payments − return credits`.
- Overpayment is refused (there is no advance-payment workflow); a repeated request with the
  same `idempotencyKey` posts once.
- Cash payments appear in the cashbook; bank and card payments do not.
- `GET /vendor-payable/reconciliation` proves vendor balances = vendor ledger = the Vendor
  Payable account, and that every purchase's due equals its settlement entries.

### Dashboard by role

- **Today's summary** (`GET /dashboard/today`): sales figures of today for the user's own
  branches — nothing else. This is all a **Salesman** sees; no date, range or other branch
  can be requested, and the permission `dashboard.history` can never be granted to that role.
- **Dashboard** (`dashboard.view`): today's full dashboard. With **`dashboard.history`**
  (Super Admin, and Managers by default) it also shows any other date, the month to date,
  trends, and the **sales summary**: `GET /dashboard/sales-summary?view=daily|monthly|yearly`
  — day by day for a date range or a chosen month, month by month for a chosen year, per
  branch or for all the user's branches.
- One definition everywhere, by posting date: **gross sales** = invoices issued;
  **cancellations** = invoices cancelled; **sales returns** = goods returned;
  **net sales** = gross − cancellations − returns. **Due collections** are receipts on
  earlier credit sales and are shown beside sales, never inside them.

### Dashboard definitions

- **Date**: today in the branch timezone — the date transactions are being posted to — or
  the business date chosen in the date box (`?date=`).
- **Gross sales**: invoices posted that day. **Returns** and **cancellations** count on the
  day they are posted. **Net sales** = gross − returns − cancellations.
- **Due collections** are money received against earlier credit sales, never sales.
- **Received per payment method** = sales receipts − refunds + due collections.
- **Employee due** = sum of employee balances (home branch in scope); **cash in hand** =
  cashbook balance (only for users who may view the cashbook); **stock value** at
  weighted-average cost; **profit** month to date from the general ledger.

## Database operations

All of these read the connection from `backend/.env` and never print passwords.

### Migrations

```bash
npm run db:migrate                                # apply pending migrations, then re-grant row access to the API role
npm --prefix backend run db:status                # are there pending migrations?
npm --prefix backend run db:revert                # undo the most recent migration
npm --prefix backend run db:generate -- <Name>    # create a migration from entity changes
```

Migrations connect as the owner role (`DB_MIGRATION_USERNAME`); the API itself has no
right to change the schema. Schema changes only ever happen through migration files in
`backend/src/database/migrations` (`synchronize` is off). No PostgreSQL extension is
required — `gen_random_uuid()` is built in. Take a backup before applying migrations to a
database that holds real data.

### Backup

```bash
npm run db:backup                             # compressed archive of schema + data in ./backups
npm run db:backup -- --label before-upgrade   # labelled backups are kept until you delete them
```

Each backup is a `pg_dump` custom-format archive that is immediately read back with
`pg_restore --list` and checked for the core ledgers; the command fails loudly if that
verification fails. Unlabelled backups older than `BACKUP_RETENTION_DAYS` (default 30) are
removed; `BACKUP_DIR` sets the folder. For real data, schedule it (Windows Task Scheduler /
cron) and copy `backups/` to encrypted off-host storage — a backup on the same disk as
the database does not protect against losing the machine.

### Restore

```bash
# Stop the API first.
npm run db:restore -- ../backups/<file>.dump             # into an empty database
npm run db:restore -- ../backups/<file>.dump --replace   # overwrite the current contents
npm run db:migrate                                       # apply migrations newer than the backup
```

(The path is relative to `backend/`; an absolute path works too.) The restore runs as the
owner role in a single transaction — it either completes or leaves the database as it
was. Without `--replace` it refuses to touch a database that already has tables; with
`--replace` it first takes a verified `before-restore` backup of the current contents.
Afterwards it re-applies the API role's row-level grants. To restore onto a new server,
run `npm run db:provision` there first.

Recovering a lost application password (run on the server, as the owner role):
`NEW_PASSWORD=… node backend/dist/database/cli.js set-password <username>`
(PowerShell: `$env:NEW_PASSWORD='…'; node backend/dist/database/cli.js set-password <username>`).

### Moved from the project-local database (October 2026)

Development originally used a PostgreSQL bundled through npm (`embedded-postgres`,
18.4, port 5433, data in `backend/.pgdata`). It was migrated to the standard server by:
backup with `pg_dump` 18.6 → `npm run db:provision` → `npm run db:restore` → table-by-table
comparison (54 tables / 385 rows, content checksums and all constraints, indexes, triggers
and functions identical) → `npm run db:migrate` (already up to date). What remains of it:

- `backend/.pgdata/` — the old data directory, untouched and no longer used;
- `backend/.env.embedded` — its connection settings (git-ignored);
- `backups/*local-pg*.dump` — its final contents;
- `npm run db:start:embedded` — starts that old server again on port 5433 if you ever need
  to look at it (it never uses port 5432). It also remains a fallback for a machine with
  no PostgreSQL installed: delete the `DB_MIGRATION_*` / `TEST_DB_*` values, point `DB_*`
  at it, and run `db:migrate` + `db:seed`.

Once you are sure you no longer need them, `backend/.pgdata` and `backend/.env.embedded`
can be deleted by hand.

## Commands

| Command | Purpose |
|---|---|
| `npm test` | All backend tests (unit + API/integration + concurrency). With `TEST_DB_*` set (done by `db:provision`) each test file gets its own throw-away database on the standard server, cloned from a freshly migrated template and dropped afterwards; the application database is never touched. `TEST_DB=embedded npm test` (PowerShell: `$env:TEST_DB='embedded'; npm test`) uses a disposable built-in cluster instead. |
| `npm run typecheck` / `npm run lint` | Backend type check / frontend ESLint |
| `npm run build` | Production builds of API and web app |
| `npm run db:provision` · `db:migrate` · `db:seed` · `db:backup` · `db:restore` | Database setup and operations (see above) |

## Architecture

```
Browser / POS terminals
        │  same-origin HTTPS; /api/v1/* proxied by Next.js rewrites
        ▼
Next.js web app (frontend/)
        ▼
NestJS modular monolith (backend/src)
  auth · users · roles-permissions · branches · settings · employees · employee-credit
  products · inventory · stock-transfers · stock-adjustments · sales · purchases
  expenses · day-close · accounting · reports · exports
        ▼
PostgreSQL (TypeORM entities + migrations in backend/src/database/migrations)
```

Shared transactional engines (`backend/src/core/core.module.ts`): document numbering,
audit log, settings, journal poster, business-day lock, cash ledger, stock ledger
(weighted-average cost) and employee credit ledger. Each business operation runs in **one
database transaction** that calls these engines, so stock, due balances, cash and journals
commit or roll back together.

### Integrity guarantees enforced by the database itself

Migration `IntegrityRules` adds triggers that hold even if application code is wrong:

- **Append-only ledgers** — `journal_entries`, `journal_entry_lines`, `stock_movements`,
  `employee_due_transactions`, `vendor_transactions`, `cash_transactions`, `audit_logs`,
  payments, returns and receipts reject `UPDATE`/`DELETE`.
- **Posted documents** — sales and purchase invoices may only change status / returned
  counters; nothing else, and they can never be deleted.
- **Balanced journals** — a deferred constraint trigger rejects any commit in which a
  journal entry's debits ≠ credits; lines cannot be added to an already posted entry.
- **Closed-day lock** — nothing can be inserted into a ledger for a branch business date
  that has been closed.
- Unique SKU / barcode / employee ID / document numbers, non-negative stock and due,
  one open business day per branch, one open till per cashier, valid status values.

Migration `InvoiceSettlement` adds:

- **No duplicate postings** — a sale, return, due collection, due adjustment or salary
  batch can be posted to the general ledger once per branch and charged to an employee's
  due ledger once (unique indexes); retried requests return the original document.
- **Balance = ledger** — a deferred constraint trigger rejects any commit in which an
  employee's balance differs from the sum of that employee's due ledger.
- Change can only exist on a fully paid invoice; cash tendered is never below the amount applied.

Migration `PurchaseSettlements` adds `purchase_settlements`, `purchase_invoices.due_settled`,
idempotency keys for purchases and vendor payments, and the permission `dashboard.history`.
It replays the vendor ledger already on file and applies earlier payments and return credits
to their purchases; it modifies no ledger, journal, cashbook or payment row and no date.

Migration `BusinessDayRollover` adds three flags to `daily_closings` (`auto_opened`,
`auto_closed`, `backdated`) and lets `opened_by` be empty for a day opened automatically.
It rewrites no row: every business day and transaction keeps its date and timestamp.

Migration `ProductCatalogLots` adds Product IDs, MRP, tax type, the barcode table and lot-wise
stock. Existing products keep their prices (MRP is set equal to the Sale Price, so no saving
is implied), existing barcodes become primary barcode records, and existing stock is placed in
a legacy `DEFAULT` lot per product without an expiry date. Posted invoices, purchases and stock
movements are not rewritten. It adds a commit-time check that lots add up to branch stock.

Migration `DueSettlementAndCashbook` adds per-invoice due settlement (existing history is
allocated oldest-first without rewriting any posted row) and two more commit-time checks: an
invoice's settled amount must equal its settlement entries, and an employee's open invoices
can never exceed the employee's balance. It also removes cashbook permissions from the
Salesman role.

### Key business rules and where they live

| Rule | Implementation |
|---|---|
| Credit limit = salary × % ; available = limit − due; due ≤ limit | `employee-credit/credit.service.ts` (row-locked per employee) |
| Employee-wise due settlement (not per invoice) | `employee_due_transactions` ledger + `due.service.ts` |
| HR export never settles; confirmation does | `due.service.ts` (`exportHrDue`, `confirmBatch`) |
| Moving weighted-average cost per branch + SKU, no negative stock | `inventory/inventory.service.ts` |
| Atomic sale: stock, payments, due, journals | `sales/sales.service.ts` |
| Payable, valid payments, change and due calculated on the server (`settlePayments`); server-side prices and totals | `sales/sales.service.ts` |
| One outstanding balance per employee for every screen and report | `employee-credit/credit.service.ts` (`outstandingTotals`, `dueReconciliation`), `GET /employee-due` |
| Purchase with landed cost (allocated by value), payable, payments | `purchases/purchases.service.ts` |
| Transfer: request → approve → dispatch → receive | `stock-transfers/transfers.ts` |
| Day open/close/reopen, cash reconciliation, variance posting | `day-close/day-close.service.ts` |
| Journal mapping per business event (configurable) | `accounting/journal.service.ts`, Accounting → mapping |
| Permissions per role (configurable), branch grants per user | `auth/auth.guard.ts`, `auth/auth-user.ts` |

## Security

- Passwords hashed with bcrypt (`BCRYPT_ROUNDS`, default 12); login lockout after
  `LOGIN_MAX_ATTEMPTS` failures; password policy on every change.
- Short-lived JWT access token (15 min) + rotating refresh token backed by a server-side
  session row — revoking the session (sign-out, deactivation, password reset, role change)
  ends access immediately. Cookies are HttpOnly, SameSite=Lax and `Secure` in production;
  state-changing cookie-authenticated requests require a double-submit CSRF token.
- Every API route is authenticated and permission-checked on the server; the UI only
  hides what the API would refuse anyway. Branch access is checked for every branch id.
- Only a Super Admin can create or modify Super Admin accounts.
- The API connects to PostgreSQL as a role with row access only; schema changes need the
  separate owner role, so a compromised API process cannot drop the integrity triggers.
- Global validation: unknown properties rejected, all inputs typed; SQL is parameterised.
- Secrets live only in `backend/.env` (git-ignored); `.env.example` holds placeholders.

## Tests

`npm test` runs 202 tests: pure business-rule tests, auth/session security, the full POS
workflow (TDS §16.1 acceptance scenarios), permissions and branch isolation, concurrency
(last-unit races, credit-limit races, duplicate retries, close-vs-sale race), inventory
and purchasing workflows, and every report plus CSV/XLSX/PDF export.
`invoice-payments.e2e-spec.ts` covers invoice settlement (full, partial, zero and mixed
payments, cash change, discounts, credit limit, duplicate submission), due collection,
returns on part-paid invoices, concurrent sales and collections, and that an employee's due
is identical on every screen, report and in the general ledger.
`due-cashbook-dashboard.e2e-spec.ts` covers partial and multiple collections in Sales
History, returns against open and already-paid invoices, the dashboard definitions across two
business days, the cashbook (cash-only entries, automatic carry-forward of the counted
balance, first-day exception), checkout without a cash session, and that Salesmen cannot reach
the cashbook by any route while Manager access follows the matrix.
`products-barcodes-lots.e2e-spec.ts` covers the product master and its three prices, optional
tax and tax snapshots, barcode lookup, additional and generated barcodes, duplicate rejection,
unknown / inactive / out-of-stock handling, lot receipt, lot selection, expiry blocking, lot
movement through transfers, returns, adjustments and counts, MRP savings, invoice comments in
exports, cost visibility and concurrent sales from one lot.
`dates-business-day.e2e-spec.ts` covers dates and times: real timestamps, the Dhaka midnight
boundary, automatic day rollover and opening, every transaction type carrying its own date,
the dashboard for today and for a chosen date, specific-date and range filters, exports,
returns and collections on their own dates, cashbook carry-forward (counted and uncounted),
the strict mode, authorised backdating, a race across midnight, per-date reconciliation of
the ledgers, and that existing records keep their dates.
`purchase-payments.e2e-spec.ts` covers a purchase with a partial initial payment and its later
settlement (journals, vendor ledger, cashbook, stock), installments, cash versus bank,
overpayment, duplicate and concurrent requests, failed requests leaving nothing behind,
return credits and refunds, vendor credit, payments across purchases and branches, filters,
the payable reconciliation, and that the migration applies old payments like new ones.
`dashboard-periods.e2e-spec.ts` covers the daily, monthly and yearly summaries against the
posted documents, Sales History, the sales reports and the general ledger, branch filters,
and what Super Admin, Manager and Salesman may each see. The purchase suite also asserts that
every purchase in every list, page and detail response carries a complete settlement —
including purchases with no settlement entries at all (historical shape) — and that missing
entries change no balance or ledger. The web app has unit tests of its own
(`npm test` in `frontend`, Node's built-in runner): complete, missing, null and malformed
settlement data, and that an unknown amount is shown as "not available", never as zero or a
guess. After each workflow
the suite asserts the accounting invariants: trial balance balances, GL inventory = stock
value = stock ledger, GL receivable = employee due ledger, GL payable = vendor ledger.

## Production notes

- Set `NODE_ENV=production`, a strong `JWT_ACCESS_SECRET`, `COOKIE_SECURE=true`, serve the
  web app over HTTPS, and keep PostgreSQL reachable only from the API host.
- Run `npm run db:migrate` as a controlled deployment step after taking a backup.
- Do not use the bundled development database for production data.
- Schedule `npm --prefix backend run db:backup` and copy the dumps to encrypted off-host
  storage; test `pg_restore` regularly. Backup location and retention are set with
  `BACKUP_DIR` / `BACKUP_RETENTION_DAYS`.

## Decisions taken where the documents leave a choice (confirm before go-live)

| Topic (TDS §17) | Current behaviour | Where to change |
|---|---|---|
| Salary basis | One `salaryAmount` per employee is the basis; label is a setting | Employee form, `credit.salary_basis_label` |
| Credit % | Per employee; default 30% for new employees | `credit.default_percentage` |
| HR deduction confirmation | Export creates a batch; an authorised user enters confirmed amounts; only then is due reduced (Dr Salary Deduction Clearing / Cr Employee Receivable) | Salary Deduction (HR) page |
| Central stock location | Seeded `CW — Central Store` branch (type CENTRAL): can purchase and transfer, cannot sell | Branches |
| Transfer costing | Source average cost at dispatch is carried to the destination; value sits in Inventory in Transit between dispatch and receipt | `stock-transfers/transfers.ts` |
| Landed cost | Allocated by line value; billed by vendor or paid directly | `allocateLandedCost` |
| Returns | No time limit by default; outstanding due of the invoice is reversed first, the remainder refunded by the chosen tender; stock returns at the original sale cost | `sales.return_window_days`, `sales.service.ts` |
| Purchase returns | Stock leaves at current average cost; difference to vendor price goes to Purchase Price Variance | `purchases.service.ts` |
| VAT | Per-product `vatRate` (default 0) added on top of the net line; posted to VAT Payable | Product form |
| Opening balances | Opening cash on the first day; opening stock via an `OPENING_STOCK` adjustment; opening employee due via Adjust due; other balances via manual journal | — |
| Day close authority | `day_close.open/close/reopen` permissions; a cash difference needs an explanation and is posted to Cash Short/Over; only the latest day can be reopened | Roles & Permissions |
| Business date | Branch timezone (default Asia/Dhaka); the open day's date is used for every transaction | Branches |
| Payment method "Credit" | Seeded as `CARD — Credit / Debit Card` settling to a clearing account | System Configuration |
| Chart of accounts and mappings | Baseline in `backend/src/database/seed.ts`, editable in Accounting | Accounting |

## Not implemented (listed as optional / future in the SRS)

Batch and expiry tracking, automatic unit-conversion in transactions (units and factors
are stored), bulk import of employees/products, direct HR/payroll integration, offline
POS, mobile app. Balance Sheet and Cash Flow are only meaningful once opening balances
and the account mapping have been confirmed by Accounts (TDS Appendix B).
