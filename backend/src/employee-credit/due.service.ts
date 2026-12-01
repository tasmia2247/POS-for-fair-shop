import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { JournalService } from '../accounting/journal.service.js';
import { Account } from '../accounting/entities.js';
import { assertBranch, AuthUser, branchScope } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { D, money, sum } from '../common/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, PageQueryDto, paginate, toPage } from '../common/pagination.js';
import { env } from '../config/env.js';
import { AuditService, DOC, SequenceService } from '../core/core.services.js';
import { CashService, DayService } from '../day-close/day.service.js';
import {
  DueCollection,
  Employee,
  EmployeeDueTransaction,
  SalaryDeductionBatch,
  SalaryDeductionItem,
} from '../employees/entities.js';
import type { TableData } from '../exports/export.util.js';
import { Branch } from '../organizations/entities.js';
import { loadPaymentMethods, settlementAccount } from '../sales/payment-method.util.js';
import { allocateSettlement, availableCredit, dueReconciliation, EmployeeCreditService, OPEN_DUE, outstandingTotals } from './credit.service.js';

export interface CollectDueInput {
  branchId: string;
  amount: string;
  paymentMethodCode: string;
  reference?: string | null;
  remarks?: string | null;
  idempotencyKey?: string;
  /** Invoices of the collecting branch this payment settles; without it, its invoices oldest first. */
  allocations?: { invoiceId: string; amount: string }[];
}

/** How a due-ledger entry reduced or raised the due, as the ledger shows it. */
export function dueEntryKind(type: string, paymentMethodType: string | null): string {
  switch (type) {
    case 'DUE_SALE': return 'CREDIT_SALE';
    case 'COLLECTION': return paymentMethodType === 'CASH' ? 'CASH_COLLECTION' : paymentMethodType === 'BANK' ? 'BANK_COLLECTION' : 'OTHER_COLLECTION';
    case 'SALARY_SETTLEMENT': return 'SALARY_DEDUCTION';
    case 'SALE_RETURN': return 'SALES_RETURN_ADJUSTMENT';
    default: return 'ADJUSTMENT';
  }
}

interface InvoiceDueRow {
  id: string; invoice_no: string; business_date: string; branch_id: string; branch_code: string; branch_name: string; status: string;
  total: string; due_amount: string; due_reversed: string; cash: string; bank: string; other: string; salary: string;
  adjustment: string; return_moved: string; outstanding: string;
}

const ZERO_BUCKET = () => ({
  originalDue: D(0), cashCollected: D(0), bankCollected: D(0), otherCollected: D(0), salaryDeducted: D(0),
  returnAdjustment: D(0), otherAdjustment: D(0), remainingDue: D(0), invoices: 0, openInvoices: 0,
});
type Bucket = ReturnType<typeof ZERO_BUCKET>;
const bucketOut = (b: Bucket) => ({
  originalDue: money(b.originalDue), cashCollected: money(b.cashCollected), bankCollected: money(b.bankCollected),
  otherCollected: money(b.otherCollected), collected: money(b.cashCollected.plus(b.bankCollected).plus(b.otherCollected)),
  salaryDeducted: money(b.salaryDeducted), returnAdjustment: money(b.returnAdjustment), otherAdjustment: money(b.otherAdjustment),
  remainingDue: money(b.remainingDue), invoices: b.invoices, openInvoices: b.openInvoices,
});

@Injectable()
export class DueService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly credit: EmployeeCreditService,
    private readonly day: DayService,
    private readonly cash: CashService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly audit: AuditService,
  ) {}

  async creditSummary(employeeId: string) {
    const emp = await this.dataSource.getRepository(Employee).findOne({ where: { id: employeeId }, relations: { creditAccount: true } });
    if (!emp) throw notFound('Employee');
    const acc = emp.creditAccount!;
    return {
      employeeId: emp.id, employeeCode: emp.employeeCode, name: emp.name, status: emp.status,
      salaryAmount: emp.salaryAmount, creditPercentage: emp.creditPercentage,
      creditLimit: money(acc.creditLimit), currentDue: money(acc.currentDue),
      availableCredit: availableCredit(acc.creditLimit, acc.currentDue),
    };
  }

  /**
   * The employee's due ledger with the running company-wide balance. Each entry says what kind
   * of movement it was (cash / bank collection, salary deduction, return, adjustment) and which
   * invoices it settled. A user without all-branch access sees only the entries of the branches
   * granted to them; the running balance stays the employee's one company-wide balance.
   */
  async ledger(user: AuthUser, employeeId: string, q: PageQueryDto & { branchId?: string }) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(EmployeeDueTransaction).createQueryBuilder('t')
      .leftJoinAndSelect('t.branch', 'b')
      .where('t.employee_id = :employeeId', { employeeId })
      .orderBy('t.createdAt', 'DESC').addOrderBy('t.id', 'DESC');
    if (scope) qb.andWhere('t.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    const page = await paginate(qb, q);
    const ids = page.data.map((t) => t.id);
    const methods: { id: string; type: string; name: string }[] = await this.dataSource.query(`SELECT id, type, name FROM payment_methods`);
    const settlements: { due_transaction_id: string; invoice_id: string; invoice_no: string; branch_code: string; amount: string }[] = ids.length
      ? await this.dataSource.query(
          `SELECT s.due_transaction_id, s.invoice_id, i.invoice_no, b.code AS branch_code, s.amount
             FROM invoice_due_settlements s JOIN sales_invoices i ON i.id = s.invoice_id JOIN branches b ON b.id = i.branch_id
            WHERE s.due_transaction_id = ANY($1::uuid[]) ORDER BY s.created_at, i.invoice_no`, [ids])
      : [];
    return {
      ...page,
      data: page.data.map((t) => {
        const pm = methods.find((x) => x.id === t.paymentMethodId);
        return {
          ...t,
          kind: dueEntryKind(t.type, pm?.type ?? null), paymentMethodType: pm?.type ?? null, paymentMethodName: pm?.name ?? null,
          invoices: settlements.filter((s) => s.due_transaction_id === t.id)
            .map((s) => ({ invoiceId: s.invoice_id, invoiceNo: s.invoice_no, branchCode: s.branch_code, amount: money(s.amount) })),
        };
      }),
    };
  }

  /**
   * Company-wide outstanding due of one employee and where it comes from: per branch and per
   * invoice, what was sold on credit, collected in cash / by bank, deducted from salary,
   * reversed by returns or adjusted, and what remains. Balance no invoice explains (opening
   * balances, debit adjustments) is shown on its own line — it is never attributed to a branch.
   * A user without all-branch access gets their branches in detail and the rest as one total.
   */
  async breakdown(user: AuthUser, employeeId: string, branchId?: string) {
    if (branchId) assertBranch(user, branchId);
    const m = this.dataSource.manager;
    const emp = await m.findOne(Employee, { where: { id: employeeId }, relations: { creditAccount: true, branch: true } });
    if (!emp) throw notFound('Employee');
    const rows: InvoiceDueRow[] = await m.query(
      `SELECT i.id, i.invoice_no, i.business_date::text, i.branch_id, b.code AS branch_code, b.name AS branch_name, i.status,
              i.total, i.due_amount, i.due_reversed, ${OPEN_DUE()} AS outstanding,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'COLLECTION' AND pm.type = 'CASH'), 0) AS cash,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'COLLECTION' AND pm.type = 'BANK'), 0) AS bank,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'COLLECTION' AND COALESCE(pm.type, '') NOT IN ('CASH', 'BANK')), 0) AS other,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'SALARY_SETTLEMENT'), 0) AS salary,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'ADJUSTMENT'), 0) AS adjustment,
              COALESCE(SUM(s.amount) FILTER (WHERE t.type = 'SALE_RETURN'), 0) AS return_moved
         FROM sales_invoices i JOIN branches b ON b.id = i.branch_id
         LEFT JOIN invoice_due_settlements s ON s.invoice_id = i.id
         LEFT JOIN employee_due_transactions t ON t.id = s.due_transaction_id
         LEFT JOIN payment_methods pm ON pm.id = t.payment_method_id
        WHERE i.employee_id = $1 AND i.due_amount > 0
        GROUP BY i.id, b.code, b.name ORDER BY i.created_at, i.invoice_no`,
      [employeeId],
    );
    const visible = (id: string) => user.hasBranch(id);
    const branches = new Map<string, { branchId: string | null; code: string; name: string; b: Bucket }>();
    const company = ZERO_BUCKET();
    const invoices = [];
    for (const r of rows) {
      const own = visible(r.branch_id);
      const key = own ? r.branch_id : 'OTHER';
      const entry = branches.get(key) ?? { branchId: own ? r.branch_id : null, code: own ? r.branch_code : '', name: own ? r.branch_name : 'Other branches', b: ZERO_BUCKET() };
      // Return adjustment = due reversed on the invoice, net of collection money a return moved off or onto it.
      const returnAdjustment = D(r.due_reversed).plus(D(r.return_moved));
      for (const b of [entry.b, company]) {
        b.originalDue = b.originalDue.plus(D(r.due_amount));
        b.cashCollected = b.cashCollected.plus(D(r.cash));
        b.bankCollected = b.bankCollected.plus(D(r.bank));
        b.otherCollected = b.otherCollected.plus(D(r.other));
        b.salaryDeducted = b.salaryDeducted.plus(D(r.salary));
        b.returnAdjustment = b.returnAdjustment.plus(returnAdjustment);
        b.otherAdjustment = b.otherAdjustment.plus(D(r.adjustment));
        b.remainingDue = b.remainingDue.plus(D(r.outstanding));
        b.invoices += 1;
        if (D(r.outstanding).greaterThan(0)) b.openInvoices += 1;
      }
      branches.set(key, entry);
      if (own) {
        invoices.push({
          invoiceId: r.id, invoiceNo: r.invoice_no, invoiceDate: r.business_date, status: r.status,
          branchId: r.branch_id, branchCode: r.branch_code, branchName: r.branch_name, invoiceTotal: money(r.total),
          originalDue: money(r.due_amount), cashCollected: money(r.cash), bankCollected: money(r.bank), otherCollected: money(r.other),
          collected: money(D(r.cash).plus(D(r.bank)).plus(D(r.other))), salaryDeducted: money(r.salary),
          returnAdjustment: money(returnAdjustment), otherAdjustment: money(r.adjustment), remainingDue: money(r.outstanding),
        });
      }
    }
    const currentDue = D(emp.creditAccount!.currentDue);
    const notLinked = currentDue.minus(company.remainingDue);
    const branchRows = [...branches.values()]
      .sort((a, b) => (a.branchId === null ? 1 : b.branchId === null ? -1 : a.code.localeCompare(b.code)))
      .map((x) => ({ branchId: x.branchId, branchCode: x.code, branchName: x.name, ...bucketOut(x.b) }));
    const selected = branchId ? branchRows.find((r) => r.branchId === branchId) : undefined;
    return {
      employeeId: emp.id, employeeCode: emp.employeeCode, name: emp.name, homeBranchId: emp.branchId, homeBranchName: emp.branch?.name ?? null,
      creditLimit: money(emp.creditAccount!.creditLimit), currentDue: money(currentDue),
      availableCredit: availableCredit(emp.creditAccount!.creditLimit, currentDue),
      branches: branchRows,
      /** Balance with no invoice behind it (opening balance / debit adjustment) — not attributed to any branch. */
      notLinkedToInvoice: money(notLinked),
      companyTotal: { ...bucketOut(company), remainingDue: money(company.remainingDue), totalDue: money(currentDue) },
      invoices,
      /** With `branchId`: what that branch may collect — only its own open invoices. */
      selectedBranch: branchId ? {
        branchId, eligibleDue: selected?.remainingDue ?? '0.00',
        eligibleInvoices: invoices.filter((i) => i.branchId === branchId && D(i.remainingDue).greaterThan(0)),
      } : null,
      reconciled: notLinked.greaterThanOrEqualTo(0),
    };
  }

  /**
   * Employee-wise outstanding summary for the collection screen. `currentDue` is always the
   * employee's one company-wide balance. Without a search the list covers the caller's branch
   * scope: employees whose home branch is in it, and employees with open invoices there; for a
   * branch scope `branchDue` is the part of the balance owed on that scope's invoices — what
   * can be collected there — and the summary totals that. A search finds any employee, because
   * an employee may pay at whichever shop they visit.
   */
  async outstanding(user: AuthUser, q: PageQueryDto & { branchId?: string; withDue?: string }) {
    const scope = branchScope(user, q.branchId);
    const ids = scope ? (scope.length ? scope : [randomUUID()]) : null;
    const base = () => {
      const qb = this.dataSource.getRepository(Employee).createQueryBuilder('e').innerJoin('e.creditAccount', 'ca');
      if (ids) {
        qb.andWhere(`(e.branch_id IN (:...scope) OR EXISTS (SELECT 1 FROM sales_invoices si WHERE si.employee_id = e.id
                       AND si.branch_id IN (:...scope) AND ${OPEN_DUE('si')} > 0))`, { scope: ids });
      }
      return qb;
    };
    const list = q.search
      ? this.dataSource.getRepository(Employee).createQueryBuilder('e').innerJoin('e.creditAccount', 'ca')
          .andWhere('(e.employee_code ILIKE :t OR e.name ILIKE :t OR e.phone ILIKE :t)', { t: likeTerm(q.search) })
      : base();
    if (q.status) list.andWhere('e.status = :status', { status: q.status });
    if (q.withDue === 'true') list.andWhere('ca.current_due > 0');
    const total = await list.getCount();
    const rows: Record<string, string | null>[] = await list
      .leftJoin('e.branch', 'b')
      .select('e.id', 'id').addSelect('e.employeeCode', 'employeeCode').addSelect('e.name', 'name')
      .addSelect('e.department', 'department').addSelect('e.designation', 'designation')
      .addSelect('e.branchId', 'branchId').addSelect('b.name', 'branchName').addSelect('e.status', 'status')
      .addSelect('ca.creditLimit', 'creditLimit').addSelect('ca.currentDue', 'currentDue')
      .addSelect((sq) => sq.select('MAX(t.business_date)::text').from(EmployeeDueTransaction, 't').where('t.employee_id = e.id'), 'lastActivity')
      .addSelect(
        `(SELECT COALESCE(SUM(${OPEN_DUE('si')}), 0) FROM sales_invoices si WHERE si.employee_id = e.id AND ${OPEN_DUE('si')} > 0
           AND (CAST(:branchIds AS uuid[]) IS NULL OR si.branch_id = ANY(CAST(:branchIds AS uuid[]))))`, 'branchDue')
      .setParameter('branchIds', ids)
      .orderBy('ca.currentDue', 'DESC').addOrderBy('e.employeeCode', 'ASC')
      .offset((q.page - 1) * q.pageSize).limit(q.pageSize)
      .getRawMany();
    const totals = await outstandingTotals(this.dataSource.manager, scope);
    return {
      ...toPage(rows.map((r) => ({
        ...r, creditLimit: money(r.creditLimit), currentDue: money(r.currentDue), availableCredit: availableCredit(r.creditLimit, r.currentDue),
        // Due on invoices of the branch scope (null = all branches: equals the invoice-linked part of currentDue).
        branchDue: money(r.branchDue),
      })), total, q),
      summary: totals,
      reconciliation: await dueReconciliation(this.dataSource.manager),
    };
  }

  /** A collection receipt together with the invoices it settled (oldest first). */
  private async receipt(m: EntityManager, c: DueCollection) {
    const allocations: { invoice_id: string; invoice_no: string; amount: string; outstanding: string }[] = await m.query(
      `SELECT s.invoice_id, i.invoice_no, s.amount, (i.due_amount - i.due_reversed - i.due_settled) AS outstanding
         FROM invoice_due_settlements s JOIN employee_due_transactions t ON t.id = s.due_transaction_id
         JOIN sales_invoices i ON i.id = s.invoice_id
        WHERE t.reference_type = 'DUE_COLLECTION' AND t.reference_id = $1 ORDER BY i.created_at, i.invoice_no`, [c.id]);
    const [pm]: { type: string; name: string }[] = await m.query(`SELECT type, name FROM payment_methods WHERE id = $1`, [c.paymentMethodId]);
    return {
      ...c,
      paymentMethodType: pm?.type ?? null, paymentMethodName: pm?.name ?? null, kind: dueEntryKind('COLLECTION', pm?.type ?? null),
      // Every invoice is the collecting branch's own (`branch` above), so no branch per line.
      allocations: allocations.map((a) => ({ invoiceId: a.invoice_id, invoiceNo: a.invoice_no, amount: money(a.amount), invoiceOutstanding: money(a.outstanding) })),
    };
  }

  /** A repeated request gets the original receipt back — but only if it really is the same payment. */
  private async replay(m: EntityManager, employeeId: string, dto: CollectDueInput) {
    const existing = await m.findOne(DueCollection, { where: { idempotencyKey: dto.idempotencyKey }, relations: { employee: true, branch: true } });
    if (!existing) return null;
    if (existing.employeeId !== employeeId || existing.branchId !== dto.branchId || !D(existing.amount).equals(D(dto.amount))) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different payment');
    }
    return this.receipt(m, existing);
  }

  /** SRS §55.3 — employee pays outstanding due; settlement is employee-wise, not per invoice. */
  async collect(user: AuthUser, employeeId: string, dto: CollectDueInput) {
    assertBranch(user, dto.branchId);
    if (D(dto.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Payment amount must be greater than zero');
    if (dto.idempotencyKey) {
      const existing = await this.replay(this.dataSource.manager, employeeId, dto);
      if (existing) return existing;
    }
    try {
      return await this.collectInTransaction(user, employeeId, dto);
    } catch (err) {
      // Two identical requests raced: the unique idempotency index let only one through.
      const constraint = (err as { driverError?: { constraint?: string } }).driverError?.constraint;
      if (err instanceof QueryFailedError && constraint === 'uq_due_collections_idem' && dto.idempotencyKey) {
        const existing = await this.replay(this.dataSource.manager, employeeId, dto);
        if (existing) return existing;
      }
      throw err;
    }
  }

  private collectInTransaction(user: AuthUser, employeeId: string, dto: CollectDueInput) {
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const emp = await m.findOne(Employee, { where: { id: employeeId } });
      if (!emp) throw notFound('Employee');
      const pm = (await loadPaymentMethods(m, [dto.paymentMethodCode])).get(dto.paymentMethodCode)!;
      if (pm.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Due cannot be paid with employee due');

      const id = randomUUID();
      const receiptNo = await this.sequences.documentNo(m, DOC.DUE_COLLECTION, branch.code, day.businessDate);
      // A branch collects only its own invoices: the selected ones, or its oldest open ones. Due
      // owed to another branch, or not linked to any invoice, cannot be collected here.
      const { before, after, allocations } = await this.credit.apply(m, {
        employeeId, branchId: branch.id, amount: D(dto.amount).negated(), type: 'COLLECTION',
        referenceType: 'DUE_COLLECTION', referenceId: id, referenceNo: receiptNo, businessDate: day.businessDate,
        paymentMethodId: pm.id, remarks: dto.remarks ?? null, userId: user.id,
        settleBranchId: branch.id, allocations: dto.allocations?.length ? dto.allocations : undefined, allowUnlinked: false,
      });
      const cashSessionId = pm.type === 'CASH'
        ? await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'IN', amount: dto.amount,
            sourceType: 'DUE_COLLECTION', sourceId: id, referenceNo: receiptNo,
            description: `Due collection from ${emp.employeeCode}`,
          })
        : null;
      await this.journal.post(m, {
        branch, businessDate: day.businessDate, referenceType: 'DUE_COLLECTION', referenceId: id, referenceNo: receiptNo,
        description: `Due collection — ${emp.employeeCode} ${emp.name}`, createdBy: user.id,
        lines: [
          { accountId: settlementAccount(pm), debit: dto.amount, description: pm.name },
          { key: 'EMPLOYEE_RECEIVABLE', credit: dto.amount, description: emp.employeeCode },
        ],
      });
      await m.insert(DueCollection, {
        id, receiptNo, employeeId, branchId: branch.id, paymentMethodId: pm.id, amount: money(dto.amount),
        dueBefore: before, dueAfter: after, reference: dto.reference ?? null, remarks: dto.remarks ?? null,
        businessDate: day.businessDate, cashSessionId, idempotencyKey: dto.idempotencyKey ?? null, createdBy: user.id,
      });
      await this.audit.log(m, user, {
        action: 'DUE_COLLECTED', module: 'employee_due', branchId: branch.id, entityType: 'due_collection', entityId: id,
        reference: receiptNo, before: { due: before },
        after: { due: after, amount: money(dto.amount), method: pm.code, invoices: allocations.map((a) => `${a.invoiceNo}: ${a.amount}`) },
      });
      return this.receipt(m, await m.findOneOrFail(DueCollection, { where: { id }, relations: { employee: true, branch: true } }));
    });
  }

  async collections(user: AuthUser, q: BranchPageQueryDto & { employeeId?: string }) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(DueCollection).createQueryBuilder('c')
      .leftJoinAndSelect('c.employee', 'e')
      .leftJoinAndSelect('c.branch', 'b');
    if (scope) qb.andWhere('c.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.employeeId) qb.andWhere('c.employee_id = :e', { e: q.employeeId });
    if (q.from) qb.andWhere('c.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('c.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(c.receipt_no ILIKE :t OR e.employee_code ILIKE :t OR e.name ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('c.createdAt', 'DESC'), q);
  }

  async collection(user: AuthUser, id: string) {
    const c = await this.dataSource.getRepository(DueCollection).findOne({ where: { id }, relations: { employee: true, branch: true } });
    if (!c) throw notFound('Due collection');
    assertBranch(user, c.branchId);
    return this.receipt(this.dataSource.manager, c);
  }

  /**
   * Authorised correction / opening balance. Positive amounts increase the due, negative
   * amounts reduce it. Posts against a contra account (default: opening balance equity).
   */
  async adjust(user: AuthUser, employeeId: string, dto: { branchId: string; amount: string; reason: string; contraAccountId?: string }) {
    assertBranch(user, dto.branchId);
    const amount = D(dto.amount);
    if (amount.isZero()) throw badRequest('INVALID_AMOUNT', 'Adjustment amount cannot be zero');
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const businessDate = await this.day.postingDate(m, branch);
      const emp = await m.findOne(Employee, { where: { id: employeeId } });
      if (!emp) throw notFound('Employee');
      const contra = dto.contraAccountId
        ? await m.findOne(Account, { where: { id: dto.contraAccountId } })
        : await m.findOneOrFail(Account, { where: { id: await this.journal.accountIdFor('OPENING_BALANCE_EQUITY', m) } });
      if (!contra) throw notFound('Contra account');
      const refId = randomUUID();
      const { before, after } = await this.credit.apply(m, {
        employeeId, branchId: branch.id, amount, type: 'ADJUSTMENT', referenceType: 'DUE_ADJUSTMENT', referenceId: refId,
        businessDate, remarks: dto.reason, userId: user.id, enforceLimit: false,
        // A reduction settles this branch's invoices (or balance not linked to an invoice), never another branch's.
        settleBranchId: branch.id,
      });
      const abs = amount.abs();
      await this.journal.post(m, {
        branch, businessDate, referenceType: 'DUE_ADJUSTMENT', referenceId: refId,
        description: `Employee due adjustment — ${emp.employeeCode}: ${dto.reason}`, createdBy: user.id,
        lines: amount.greaterThan(0)
          ? [{ key: 'EMPLOYEE_RECEIVABLE', debit: abs }, { accountId: contra.id, credit: abs }]
          : [{ accountId: contra.id, debit: abs }, { key: 'EMPLOYEE_RECEIVABLE', credit: abs }],
      });
      await this.audit.log(m, user, {
        action: 'DUE_ADJUSTED', module: 'employee_due', branchId: branch.id, entityType: 'employee', entityId: employeeId,
        reference: emp.employeeCode, before: { due: before }, after: { due: after, amount: money(amount), contra: contra.code },
        remarks: dto.reason,
      });
      return { employeeId, dueBefore: before, dueAfter: after };
    });
  }

  // ---- HR salary deduction (SRS §12, TDS §6) ---------------------------------

  /**
   * Creates an export batch listing each employee's outstanding due as the proposed
   * deduction. Exporting NEVER changes a balance — only confirmBatch() does.
   */
  async exportHrDue(user: AuthUser, dto: { branchId?: string; periodStart: string; periodEnd: string; remarks?: string }) {
    if (dto.periodEnd < dto.periodStart) throw badRequest('INVALID_PERIOD', 'periodEnd must not be before periodStart');
    const scope = branchScope(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const qb = m.getRepository(Employee).createQueryBuilder('e')
        .innerJoinAndSelect('e.creditAccount', 'ca')
        .where('ca.current_due > 0');
      if (scope) qb.andWhere('e.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
      const employees = await qb.orderBy('e.employeeCode').getMany();
      if (employees.length === 0) throw conflict('NOTHING_TO_EXPORT', 'No employees have outstanding due for the selected scope');
      const today = businessDateIn(env().defaultTimezone);
      const batchNo = await this.sequences.documentNo(m, DOC.SALARY_BATCH, 'HR', today);
      const items = employees.map((e) =>
        m.create(SalaryDeductionItem, {
          employeeId: e.id, salaryAmount: e.salaryAmount, creditLimit: money(e.creditAccount!.creditLimit),
          outstandingDue: money(e.creditAccount!.currentDue), proposedDeduction: money(e.creditAccount!.currentDue),
        }),
      );
      const batch = await m.save(
        m.create(SalaryDeductionBatch, {
          batchNo, branchId: dto.branchId ?? null, periodStart: dto.periodStart, periodEnd: dto.periodEnd, status: 'EXPORTED',
          totalProposed: money(sum(items.map((i) => i.proposedDeduction))), totalConfirmed: '0',
          remarks: dto.remarks ?? null, exportedBy: user.id,
        }),
      );
      await m.insert(SalaryDeductionItem, items.map((i) => ({ ...i, batchId: batch.id })));
      await this.audit.log(m, user, {
        action: 'HR_DUE_EXPORTED', module: 'employee_due', branchId: dto.branchId ?? null, entityType: 'salary_deduction_batch',
        entityId: batch.id, reference: batchNo, after: { employees: items.length, totalProposed: batch.totalProposed, period: `${dto.periodStart}..${dto.periodEnd}` },
      });
      return batch.id;
    });
  }

  private async assertBatchScope(user: AuthUser, batch: SalaryDeductionBatch) {
    if (batch.branchId) assertBranch(user, batch.branchId);
    else if (!user.allBranches) throw forbidden('BRANCH_ACCESS_DENIED', 'This batch covers all branches');
  }

  async batches(user: AuthUser, q: PageQueryDto) {
    const qb = this.dataSource.getRepository(SalaryDeductionBatch).createQueryBuilder('b');
    if (!user.allBranches) qb.where('b.branch_id IN (:...ids)', { ids: user.branchIds.length ? user.branchIds : [randomUUID()] });
    if (q.status) qb.andWhere('b.status = :s', { s: q.status });
    return paginate(qb.orderBy('b.exportedAt', 'DESC'), q);
  }

  async batch(user: AuthUser, id: string) {
    const batch = await this.dataSource.getRepository(SalaryDeductionBatch).findOne({
      where: { id }, relations: { items: { employee: { branch: true, creditAccount: true } } },
    });
    if (!batch) throw notFound('Salary deduction batch');
    await this.assertBatchScope(user, batch);
    batch.items!.sort((a, b) => a.employee!.employeeCode.localeCompare(b.employee!.employeeCode));
    return batch;
  }

  /** HR export layout (SRS §12). */
  async batchTable(user: AuthUser, id: string): Promise<TableData> {
    const batch = await this.batch(user, id);
    const exportDate = businessDateIn(env().defaultTimezone, batch.exportedAt);
    return {
      title: 'Employee Due — Salary Deduction',
      subtitle: `Batch ${batch.batchNo} | Period ${batch.periodStart} to ${batch.periodEnd} | Exported ${exportDate}`,
      columns: [
        { key: 'employeeCode', label: 'Employee ID' },
        { key: 'name', label: 'Employee Name' },
        { key: 'department', label: 'Department' },
        { key: 'branch', label: 'Branch' },
        { key: 'salaryAmount', label: 'Reference Salary', type: 'money' },
        { key: 'creditLimit', label: 'Credit Limit', type: 'money' },
        { key: 'outstandingDue', label: 'Outstanding Due', type: 'money' },
        { key: 'proposedDeduction', label: 'Proposed Deduction', type: 'money' },
        { key: 'period', label: 'Reporting Period' },
        { key: 'exportDate', label: 'Export Date', type: 'date' },
      ],
      rows: batch.items!.map((i) => ({
        employeeCode: i.employee!.employeeCode, name: i.employee!.name, department: i.employee!.department ?? '',
        branch: i.employee!.branch?.name ?? '', salaryAmount: i.salaryAmount, creditLimit: i.creditLimit,
        outstandingDue: i.outstandingDue, proposedDeduction: i.proposedDeduction,
        period: `${batch.periodStart} to ${batch.periodEnd}`, exportDate,
      })),
      totals: { employeeCode: 'TOTAL', outstandingDue: batch.totalProposed, proposedDeduction: batch.totalProposed },
    };
  }

  /**
   * Records the amounts HR actually deducted from salary. Only now are employee balances
   * reduced: Dr Salary Deduction Clearing / Cr Employee Receivable — never cash or bank, and no
   * cashbook entry. The payroll module is not integrated: this is the permission-controlled
   * (employee_due.settle) salary-deduction transaction, linked to its batch and, when given,
   * to the payroll reference it was deducted under.
   *
   * Each employee's deduction is allocated to explicit invoices: those HR/accounts named for
   * the employee, otherwise the employee's open invoices oldest first across all branches —
   * the same order every settlement has always used. Anything beyond the open invoices reduces
   * balance not linked to an invoice. The deduction is recorded once per branch it reduced
   * (ledger entry and journal at that branch), so each branch's receivable falls by exactly
   * what was deducted against its invoices.
   */
  async confirmBatch(
    user: AuthUser, id: string,
    overrides: { employeeId: string; confirmedAmount: string; allocations?: { invoiceId: string; amount: string }[] }[] = [],
    payrollReference?: string | null,
  ) {
    return this.dataSource.transaction(async (m) => {
      const batch = await m.createQueryBuilder(SalaryDeductionBatch, 'b').setLock('pessimistic_write').where('b.id = :id', { id }).getOne();
      if (!batch) throw notFound('Salary deduction batch');
      await this.assertBatchScope(user, batch);
      if (batch.status !== 'EXPORTED') throw conflict('INVALID_STATUS', `Batch is already ${batch.status.toLowerCase()}`);
      const reference = payrollReference?.trim() || null;
      if (reference) {
        const [used]: { batch_no: string }[] = await m.query(
          `SELECT batch_no FROM salary_deduction_batches WHERE UPPER(payroll_reference) = UPPER($1) AND id <> $2`, [reference, id]);
        if (used) throw conflict('DUPLICATE_PAYROLL_REFERENCE', `Payroll reference ${reference} was already applied by batch ${used.batch_no}`);
      }
      const items = await m.find(SalaryDeductionItem, { where: { batchId: id } });
      const byEmployee = new Map(overrides.map((o) => [o.employeeId, o]));
      const unknown = overrides.filter((o) => !items.some((i) => i.employeeId === o.employeeId));
      if (unknown.length) throw badRequest('UNKNOWN_EMPLOYEE', 'Some employees are not part of this batch');

      const employees = await m.find(Employee, { where: { id: In(items.map((i) => i.employeeId)) } });
      const branches = new Map<string, Branch>();
      const dates = new Map<string, string>();
      const branchOf = async (branchId: string) => {
        if (!branches.has(branchId)) {
          const b = await m.findOneOrFail(Branch, { where: { id: branchId } });
          branches.set(branchId, b);
          dates.set(branchId, await this.day.postingDate(m, b));
        }
        return branches.get(branchId)!;
      };

      const perBranch = new Map<string, ReturnType<typeof D>>();
      let total = D(0);
      // Lock order by employee id keeps concurrent POS due sales deadlock-free.
      for (const item of [...items].sort((a, b) => a.employeeId.localeCompare(b.employeeId))) {
        const emp = employees.find((e) => e.id === item.employeeId)!;
        const override = byEmployee.get(item.employeeId);
        const amount = D(override?.confirmedAmount ?? item.proposedDeduction).toDecimalPlaces(2);
        await m.update(SalaryDeductionItem, item.id, { confirmedAmount: money(amount) });
        if (amount.isZero()) continue;
        const acc = await this.credit.lockAccount(m, emp.id);
        if (amount.greaterThan(D(acc.currentDue))) {
          throw conflict('DEDUCTION_EXCEEDS_DUE', `Confirmed deduction for ${emp.employeeCode} exceeds the current outstanding due`, {
            employeeCode: emp.employeeCode, currentDue: money(acc.currentDue), confirmedAmount: money(amount),
          });
        }
        // The same salary period cannot be deducted twice for one employee.
        const [dup]: { batch_no: string }[] = await m.query(
          `SELECT b.batch_no FROM salary_deduction_items i JOIN salary_deduction_batches b ON b.id = i.batch_id
            WHERE i.employee_id = $1 AND b.id <> $2 AND b.status = 'CONFIRMED' AND COALESCE(i.confirmed_amount, 0) > 0
              AND b.period_start <= $4 AND b.period_end >= $3 LIMIT 1`,
          [emp.id, batch.id, batch.periodStart, batch.periodEnd]);
        if (dup) {
          throw conflict('DUPLICATE_SALARY_DEDUCTION', `${emp.employeeCode} already has a confirmed salary deduction for this period (batch ${dup.batch_no})`, {
            employeeCode: emp.employeeCode, batchNo: dup.batch_no,
          });
        }
        // Invoice allocation: as named, or oldest open invoice first across the company.
        const open: { id: string; invoice_no: string; branch_id: string; outstanding: string }[] = await m.query(
          `SELECT id, invoice_no, branch_id, ${OPEN_DUE('sales_invoices')} AS outstanding FROM sales_invoices
            WHERE employee_id = $1 AND ${OPEN_DUE('sales_invoices')} > 0 ORDER BY created_at, invoice_no FOR UPDATE`, [emp.id]);
        let planned: { invoiceId: string; amount: string }[];
        if (override?.allocations?.length) {
          for (const a of override.allocations) {
            if (!open.some((o) => o.id === a.invoiceId)) {
              throw badRequest('INVALID_ALLOCATION', `An allocated invoice is not an open invoice of ${emp.employeeCode}`);
            }
          }
          planned = override.allocations;
          if (sum(planned.map((a) => a.amount)).greaterThan(amount)) {
            throw badRequest('ALLOCATION_MISMATCH', `Invoice allocations for ${emp.employeeCode} add up to more than the deduction`);
          }
        } else {
          planned = allocateSettlement(amount, open.map((o) => ({ id: o.id, invoiceNo: o.invoice_no, outstanding: o.outstanding }))).allocations;
        }
        // One ledger entry per branch reduced; the part with no invoice stays at the home branch.
        const groups = new Map<string, { invoiceId: string; amount: string }[]>();
        for (const a of planned) {
          const branchId = open.find((o) => o.id === a.invoiceId)!.branch_id;
          groups.set(branchId, [...(groups.get(branchId) ?? []), a]);
        }
        const unlinked = amount.minus(sum(planned.map((a) => a.amount)));
        if (unlinked.greaterThan(0) && !groups.has(emp.branchId)) groups.set(emp.branchId, []);
        for (const [branchId, allocations] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          await branchOf(branchId);
          const part = sum(allocations.map((a) => a.amount)).plus(branchId === emp.branchId ? unlinked : 0);
          await this.credit.apply(m, {
            employeeId: emp.id, branchId, amount: part.negated(), type: 'SALARY_SETTLEMENT',
            referenceType: 'SALARY_DEDUCTION', referenceId: batch.id, referenceNo: batch.batchNo,
            businessDate: dates.get(branchId)!, userId: user.id,
            remarks: `Salary deduction ${batch.periodStart}..${batch.periodEnd}${reference ? ` · payroll ref ${reference}` : ''}`,
            settleBranchId: branchId, allocations,
            allowUnlinked: branchId === emp.branchId,
          });
          perBranch.set(branchId, (perBranch.get(branchId) ?? D(0)).plus(part));
        }
        total = total.plus(amount);
      }
      for (const [branchId, amount] of perBranch) {
        const branch = branches.get(branchId)!;
        await this.journal.post(m, {
          branch, businessDate: dates.get(branchId)!, referenceType: 'SALARY_DEDUCTION', referenceId: batch.id,
          referenceNo: batch.batchNo, description: `Confirmed salary deduction ${batch.batchNo}`, createdBy: user.id,
          lines: [{ key: 'SALARY_DEDUCTION_CLEARING', debit: amount }, { key: 'EMPLOYEE_RECEIVABLE', credit: amount }],
        });
      }
      await m.update(SalaryDeductionBatch, id, {
        status: 'CONFIRMED', totalConfirmed: money(total), confirmedBy: user.id, confirmedAt: new Date(), payrollReference: reference,
      });
      const byBranch = Object.fromEntries([...perBranch].map(([b, v]) => [branches.get(b)!.code, money(v)]));
      await this.audit.log(m, user, {
        action: 'SALARY_DEDUCTION_CONFIRMED', module: 'employee_due', branchId: batch.branchId, entityType: 'salary_deduction_batch',
        entityId: id, reference: batch.batchNo, before: { totalProposed: batch.totalProposed },
        after: { totalConfirmed: money(total), payrollReference: reference, byBranch },
      });
      return { id, status: 'CONFIRMED', totalConfirmed: money(total), payrollReference: reference, byBranch };
    });
  }

  async cancelBatch(user: AuthUser, id: string) {
    return this.dataSource.transaction(async (m: EntityManager) => {
      const batch = await m.findOne(SalaryDeductionBatch, { where: { id } });
      if (!batch) throw notFound('Salary deduction batch');
      await this.assertBatchScope(user, batch);
      if (batch.status !== 'EXPORTED') throw conflict('INVALID_STATUS', 'Only an exported, unconfirmed batch can be cancelled');
      await m.update(SalaryDeductionBatch, id, { status: 'CANCELLED' });
      await this.audit.log(m, user, {
        action: 'SALARY_DEDUCTION_CANCELLED', module: 'employee_due', entityType: 'salary_deduction_batch', entityId: id, reference: batch.batchNo,
      });
      return { id, status: 'CANCELLED' };
    });
  }
}
