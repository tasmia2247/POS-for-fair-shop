import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { D, Decimal, money, Num, sum } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { DueTxnType, EmployeeCreditAccount, EmployeeDueTransaction } from '../employees/entities.js';
import { InvoiceDueSettlement } from '../sales/entities.js';

/** Credit Limit = Applicable Salary × Credit Percentage (SRS §10.1). */
export function computeCreditLimit(salaryAmount: Num, creditPercentage: Num): string {
  return money(D(salaryAmount).times(D(creditPercentage)).dividedBy(100));
}

/** Available Credit = Credit Limit − Current Outstanding Due (BR-003), never below zero. */
export function availableCredit(creditLimit: Num, currentDue: Num): string {
  const v = D(creditLimit).minus(D(currentDue));
  return money(v.lessThan(0) ? 0 : v);
}

/** New Outstanding Due ≤ Credit Limit (SRS §10.3 / BR-002). */
export function canTakeDue(creditLimit: Num, currentDue: Num, newDue: Num): boolean {
  return D(currentDue).plus(D(newDue)).lessThanOrEqualTo(D(creditLimit));
}

/** SQL for the due still open on an invoice (alias `i`). */
export const OPEN_DUE = (alias = 'i') => `(${alias}.due_amount - ${alias}.due_reversed - ${alias}.due_settled)`;

/**
 * Total outstanding employee due. Company-wide (`branchIds` null) it is the sum of the one
 * balance each employee has, of which `notLinkedToInvoice` is balance no invoice explains
 * (opening balances and debit adjustments). For a set of branches it is the due attributable
 * to those branches: what is still open on the invoices they issued. The dashboard and the
 * collection screen both call this, so they cannot disagree.
 */
export async function outstandingTotals(m: EntityManager, branchIds: string[] | null) {
  if (!branchIds) {
    const [row]: { total: string; with_due: string; employees: string; invoices: string }[] = await m.query(
      `SELECT COALESCE(SUM(ca.current_due), 0) AS total, COUNT(*) FILTER (WHERE ca.current_due > 0) AS with_due, COUNT(*) AS employees,
              (SELECT COALESCE(SUM(${OPEN_DUE()}), 0) FROM sales_invoices i) AS invoices
         FROM employee_credit_accounts ca`,
    );
    return {
      scope: 'COMPANY' as const, totalOutstanding: money(row.total), employeesWithDue: Number(row.with_due), employees: Number(row.employees),
      linkedToInvoices: money(row.invoices), notLinkedToInvoice: money(D(row.total).minus(D(row.invoices))),
    };
  }
  const [row]: { total: string; with_due: string; employees: string }[] = await m.query(
    `SELECT COALESCE(SUM(${OPEN_DUE()}) FILTER (WHERE ${OPEN_DUE()} > 0), 0) AS total,
            COUNT(DISTINCT i.employee_id) FILTER (WHERE ${OPEN_DUE()} > 0) AS with_due,
            (SELECT COUNT(*) FROM employees e WHERE e.branch_id = ANY($1::uuid[])) AS employees
       FROM sales_invoices i WHERE i.branch_id = ANY($1::uuid[])`,
    [branchIds],
  );
  return {
    scope: 'BRANCH' as const, totalOutstanding: money(row.total), employeesWithDue: Number(row.with_due), employees: Number(row.employees),
    linkedToInvoices: money(row.total), notLinkedToInvoice: '0.00',
  };
}

/** Due still open on an employee's invoices, optionally only those issued at one branch. */
export async function openInvoiceDue(m: EntityManager, employeeId: string, branchId?: string | null): Promise<string> {
  const [row]: { open: string }[] = await m.query(
    `SELECT COALESCE(SUM(${OPEN_DUE()}), 0) AS open FROM sales_invoices i
      WHERE i.employee_id = $1 AND ($2::uuid IS NULL OR i.branch_id = $2) AND ${OPEN_DUE()} > 0`,
    [employeeId, branchId ?? null],
  );
  return money(row.open);
}

/**
 * How much of a return on this invoice may come off the employee's due (the rest is refunded).
 * The invoice's own open due, plus collection money already applied to it — but that money may
 * only move to the employee's other open invoices AT THE SAME BRANCH, so a return never settles
 * another branch's receivable. Call with the invoice and the credit account locked.
 */
export async function returnReversalCapacity(m: EntityManager, invoiceId: string): Promise<Decimal> {
  const [row]: { own_open: string; settled: string; other_open: string }[] = await m.query(
    `SELECT GREATEST(${OPEN_DUE()}, 0) AS own_open, i.due_settled AS settled,
            (SELECT COALESCE(SUM(${OPEN_DUE('o')}), 0) FROM sales_invoices o
              WHERE o.employee_id = i.employee_id AND o.branch_id = i.branch_id AND o.id <> i.id AND ${OPEN_DUE('o')} > 0) AS other_open
       FROM sales_invoices i WHERE i.id = $1`,
    [invoiceId],
  );
  if (!row) throw notFound('Sales invoice');
  return D(row.own_open).plus(Decimal.min(D(row.settled), D(row.other_open)));
}

/** Company-wide proof that the employee balances, the due ledger and the GL control account agree. */
export async function dueReconciliation(m: EntityManager) {
  const [row]: { balances: string; ledger: string; gl: string }[] = await m.query(
    `SELECT (SELECT COALESCE(SUM(current_due), 0) FROM employee_credit_accounts) AS balances,
            (SELECT COALESCE(SUM(amount), 0) FROM employee_due_transactions) AS ledger,
            (SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_entry_lines l
               JOIN account_mappings am ON am.account_id = l.account_id AND am.key = 'EMPLOYEE_RECEIVABLE') AS gl`,
  );
  const employeeBalances = money(row.balances), dueLedger = money(row.ledger), generalLedger = money(row.gl);
  return { employeeBalances, dueLedger, generalLedger, reconciled: employeeBalances === dueLedger && dueLedger === generalLedger };
}

/** One invoice with due still open, as locked for settlement. */
export interface OpenInvoice { id: string; invoiceNo: string; outstanding: Num }

/**
 * Applies a settlement to open invoices, oldest first. Pure function. Whatever exceeds the
 * open invoices settled a balance that has no invoice (an opening balance or a debit
 * adjustment) and is returned as `unallocated`.
 */
export function allocateSettlement(amount: Num, invoices: OpenInvoice[]) {
  let left = D(amount).toDecimalPlaces(2);
  const allocations: { invoiceId: string; invoiceNo: string; amount: string }[] = [];
  for (const inv of invoices) {
    if (left.lessThanOrEqualTo(0)) break;
    const open = D(inv.outstanding);
    if (open.lessThanOrEqualTo(0)) continue;
    const used = open.lessThan(left) ? open : left;
    allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoiceNo, amount: money(used) });
    left = left.minus(used);
  }
  return { allocations, unallocated: money(left) };
}

export interface DueChange {
  employeeId: string;
  branchId: string;
  /** Signed: positive increases the employee's due, negative reduces it. */
  amount: Num;
  type: DueTxnType;
  referenceType: string;
  referenceId?: string | null;
  referenceNo?: string | null;
  businessDate: string;
  paymentMethodId?: string | null;
  remarks?: string | null;
  userId?: string | null;
  /** Enforce the credit limit (true for due sales). */
  enforceLimit?: boolean;
  /** For a SALE_RETURN: the invoice whose due is being reversed. */
  invoiceId?: string;
  /**
   * For a reduction: settle only invoices issued at this branch. Collections, returns and
   * branch adjustments set it, so one branch's money never pays another branch's invoice.
   */
  settleBranchId?: string | null;
  /** For a reduction: the exact invoices to settle and how much of each (validated here). An empty list settles no invoice. */
  allocations?: { invoiceId: string; amount: Num }[];
  /**
   * For a reduction: whether any part not settled on an invoice may reduce balance that no
   * invoice explains (opening balances, debit adjustments). False for collections — what a
   * branch collects must be allocated to its own invoices. Default true.
   */
  allowUnlinked?: boolean;
}

export interface DueResult {
  before: string;
  after: string;
  /** Invoices this entry paid off (empty for sales and debit adjustments). */
  allocations: { invoiceId: string; invoiceNo: string; amount: string }[];
}

@Injectable()
export class EmployeeCreditService {
  /** Row-locks the credit account so concurrent due sales serialise per employee. */
  async lockAccount(m: EntityManager, employeeId: string): Promise<EmployeeCreditAccount> {
    const acc = await m
      .createQueryBuilder(EmployeeCreditAccount, 'a')
      .setLock('pessimistic_write')
      .where('a.employee_id = :employeeId', { employeeId })
      .getOne();
    if (!acc) throw notFound('Employee credit account');
    return acc;
  }

  /**
   * Applies a change to the employee-level running due and appends the ledger row.
   * Must be called inside the business transaction that causes the change.
   */
  async apply(m: EntityManager, change: DueChange): Promise<DueResult> {
    const amount = D(change.amount).toDecimalPlaces(2);
    if (amount.isZero()) throw conflict('INVALID_AMOUNT', 'Due amount cannot be zero');
    const acc = await this.lockAccount(m, change.employeeId);
    const before = D(acc.currentDue);
    const after = before.plus(amount);
    if (amount.greaterThan(0) && change.enforceLimit && !canTakeDue(acc.creditLimit, before, amount)) {
      throw conflict('CREDIT_LIMIT_EXCEEDED', 'The due amount exceeds the employee\'s available credit', {
        creditLimit: money(acc.creditLimit),
        currentDue: money(before),
        availableCredit: availableCredit(acc.creditLimit, before),
        requestedDue: money(amount),
      });
    }
    if (after.lessThan(0)) {
      throw conflict('DUE_OVERPAYMENT', 'Amount exceeds the employee\'s outstanding due', {
        currentDue: money(before),
        requested: money(amount.abs()),
      });
    }
    await m.update(EmployeeCreditAccount, acc.id, { currentDue: money(after) });
    const id = randomUUID();
    await m.insert(EmployeeDueTransaction, {
      id,
      employeeId: change.employeeId,
      branchId: change.branchId,
      type: change.type,
      amount: money(amount),
      balanceAfter: money(after),
      referenceType: change.referenceType,
      referenceId: change.referenceId ?? null,
      referenceNo: change.referenceNo ?? null,
      paymentMethodId: change.paymentMethodId ?? null,
      businessDate: change.businessDate,
      remarks: change.remarks ?? null,
      createdBy: change.userId ?? null,
    });
    // A sale raises due on its own invoice. A return reverses due on its own invoice (and moves
    // any collection money that had paid for the returned goods to the employee's other
    // invoices). Every other reduction — collection, salary deduction, credit adjustment —
    // pays off open invoices, oldest first.
    let allocations: DueResult['allocations'] = [];
    if (amount.lessThan(0)) {
      allocations = change.type === 'SALE_RETURN'
        ? await this.reverseOnInvoice(m, change, id, amount.abs())
        : await this.settleInvoices(m, change, id, amount.abs(), before);
    }
    return { before: money(before), after: money(after), allocations };
  }

  /**
   * Marks the employee's open invoices as settled — the invoices named in `allocations`, or
   * otherwise oldest first — and records which invoice each part of the settlement went to.
   * With `settleBranchId` only that branch's invoices are eligible. Runs under the
   * credit-account lock; the invoices are row-locked too, so two settlements can never
   * allocate the same open amount.
   */
  private async settleInvoices(
    m: EntityManager, change: DueChange, dueTransactionId: string, amount: Decimal, dueBefore: Decimal, exceptInvoiceId?: string,
  ) {
    const branchId = change.settleBranchId ?? null;
    const open: { id: string; invoice_no: string; outstanding: string }[] = await m.query(
      `SELECT id, invoice_no, (due_amount - due_reversed - due_settled) AS outstanding
         FROM sales_invoices
        WHERE employee_id = $1 AND due_amount - due_reversed - due_settled > 0 AND ($2::uuid IS NULL OR id <> $2)
          AND ($3::uuid IS NULL OR branch_id = $3)
        ORDER BY created_at, invoice_no FOR UPDATE`,
      [change.employeeId, exceptInvoiceId ?? null, branchId],
    );
    const eligible = open.map((i) => ({ id: i.id, invoiceNo: i.invoice_no, outstanding: i.outstanding }));
    const allocations = change.allocations
      ? await this.explicitAllocations(m, change, amount, eligible)
      : allocateSettlement(amount, eligible).allocations;
    const unallocated = amount.minus(sum(allocations.map((a) => a.amount)));
    if (unallocated.greaterThan(0)) {
      const branchOpen = sum(eligible.map((i) => i.outstanding));
      if (change.allowUnlinked === false) {
        throw conflict('BRANCH_DUE_EXCEEDED', branchId
          ? `The amount exceeds the due outstanding on this branch's invoices (${money(branchOpen)}). A branch can only collect its own invoices; due from other branches must be collected there.`
          : `The amount exceeds the due outstanding on the employee's invoices (${money(branchOpen)})`, {
          branchOutstanding: money(branchOpen), requested: money(amount), companyDue: money(dueBefore),
        });
      }
      // Whatever is not settled on an invoice reduces balance that no invoice explains — never
      // another branch's invoices. There must be that much of it.
      const unlinked = dueBefore.minus(D(await openInvoiceDue(m, change.employeeId)));
      if (unallocated.greaterThan(unlinked)) {
        throw conflict('BRANCH_DUE_EXCEEDED', branchId
          ? `The amount exceeds what is outstanding at this branch (${money(branchOpen.plus(Decimal.max(unlinked, 0)))} including balance not linked to an invoice)`
          : 'The amount exceeds the outstanding due', {
          branchOutstanding: money(branchOpen), notLinkedToInvoice: money(Decimal.max(unlinked, 0)), requested: money(amount),
        });
      }
    }
    for (const a of allocations) {
      await m.query(`UPDATE sales_invoices SET due_settled = due_settled + $2 WHERE id = $1`, [a.invoiceId, a.amount]);
    }
    if (allocations.length) {
      await m.insert(InvoiceDueSettlement, allocations.map((a) => ({
        invoiceId: a.invoiceId, employeeId: change.employeeId, dueTransactionId, amount: a.amount, businessDate: change.businessDate,
      })));
    }
    return allocations;
  }

  /**
   * Validates an explicit invoice allocation: every invoice must be the employee's, issued at
   * the settling branch, still open by at least the amount allocated, and named once; the
   * allocation may not exceed the settlement. The reason for a refusal is spelled out.
   */
  private async explicitAllocations(m: EntityManager, change: DueChange, amount: Decimal, eligible: OpenInvoice[]) {
    const out: { invoiceId: string; invoiceNo: string; amount: string }[] = [];
    const seen = new Set<string>();
    for (const a of change.allocations!) {
      const value = D(a.amount).toDecimalPlaces(2);
      if (value.lessThanOrEqualTo(0)) throw badRequest('INVALID_ALLOCATION', 'Each invoice allocation must be greater than zero');
      if (seen.has(a.invoiceId)) throw badRequest('INVALID_ALLOCATION', 'An invoice may be allocated only once per payment');
      seen.add(a.invoiceId);
      const inv = eligible.find((i) => i.id === a.invoiceId);
      if (!inv) {
        const [found]: { invoice_no: string; employee_id: string; branch_id: string; branch_name: string; open: string }[] = await m.query(
          `SELECT i.invoice_no, i.employee_id, i.branch_id, b.name AS branch_name, ${OPEN_DUE()} AS open
             FROM sales_invoices i JOIN branches b ON b.id = i.branch_id WHERE i.id = $1`, [a.invoiceId]);
        if (!found || found.employee_id !== change.employeeId) {
          throw badRequest('INVALID_ALLOCATION', 'The invoice does not belong to this employee');
        }
        if (change.settleBranchId && found.branch_id !== change.settleBranchId) {
          throw conflict('BRANCH_DUE_MISMATCH', `Invoice ${found.invoice_no} was issued at ${found.branch_name}. Its due can only be collected at ${found.branch_name}.`, {
            invoiceNo: found.invoice_no, invoiceBranchId: found.branch_id, invoiceBranch: found.branch_name,
          });
        }
        throw conflict('INVOICE_NOT_OPEN', `Invoice ${found.invoice_no} has no outstanding due`, { invoiceNo: found.invoice_no });
      }
      if (value.greaterThan(D(inv.outstanding))) {
        throw conflict('ALLOCATION_EXCEEDS_INVOICE', `Invoice ${inv.invoiceNo} has only ${money(inv.outstanding)} outstanding`, {
          invoiceNo: inv.invoiceNo, outstanding: money(inv.outstanding), allocated: money(value),
        });
      }
      out.push({ invoiceId: inv.id, invoiceNo: inv.invoiceNo, amount: money(value) });
    }
    if (sum(out.map((a) => a.amount)).greaterThan(amount)) {
      throw badRequest('ALLOCATION_MISMATCH', 'The invoice allocations add up to more than the amount');
    }
    return out;
  }

  /**
   * A return takes `amount` off the employee's due. The returned invoice absorbs as much as
   * it still has open; the caller adds the whole amount to that invoice's dueReversed. If the
   * invoice's due had already been paid by collections, that money no longer has goods to pay
   * for on this invoice: it is moved off the invoice (a negative settlement entry) and applied
   * to the employee's other open invoices AT THE SAME BRANCH, oldest first — never refunded
   * twice, never lost, never used for another branch's invoice. The caller caps the reversal
   * with returnReversalCapacity(), so the moved money always fits.
   */
  private async reverseOnInvoice(m: EntityManager, change: DueChange, dueTransactionId: string, amount: Decimal) {
    if (!change.invoiceId) return [];
    const [inv]: { due_amount: string; due_reversed: string; due_settled: string; branch_id: string }[] = await m.query(
      `SELECT due_amount, due_reversed, due_settled, branch_id FROM sales_invoices WHERE id = $1 FOR UPDATE`, [change.invoiceId]);
    if (!inv) throw notFound('Sales invoice');
    const { own, moved } = splitReturnReversal(amount, inv.due_amount, inv.due_reversed, inv.due_settled);
    if (own.plus(moved).lessThan(amount)) {
      throw conflict('RETURN_EXCEEDS_DUE', 'The due reversal exceeds what was sold on credit on this invoice');
    }
    if (moved.lessThanOrEqualTo(0)) return [];
    await m.query(`UPDATE sales_invoices SET due_settled = due_settled - $2 WHERE id = $1`, [change.invoiceId, money(moved)]);
    await m.insert(InvoiceDueSettlement, {
      invoiceId: change.invoiceId, employeeId: change.employeeId, dueTransactionId, amount: money(moved.negated()), businessDate: change.businessDate,
    });
    return this.settleInvoices(
      m, { ...change, settleBranchId: inv.branch_id, allocations: undefined, allowUnlinked: false }, dueTransactionId, moved, D(0), change.invoiceId,
    );
  }
}

/**
 * Splits a return's due reversal between the returned invoice's own open due and collection
 * money already applied to it, which must move to other invoices. Pure function.
 */
export function splitReturnReversal(amount: Num, dueAmount: Num, dueReversed: Num, dueSettled: Num) {
  const reversal = D(amount);
  const open = Decimal.max(D(dueAmount).minus(D(dueReversed)).minus(D(dueSettled)), 0);
  const own = Decimal.min(reversal, open);
  const moved = Decimal.min(reversal.minus(own), Decimal.max(D(dueSettled), 0));
  return { own, moved };
}
