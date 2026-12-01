import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { JournalLineInput, JournalService } from '../accounting/journal.service.js';
import { assertBranch, AuthUser, branchScope } from '../auth/auth-user.js';
import { addDays } from '../common/business-date.js';
import { D, Decimal, money, Num, qty, sum } from '../common/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate } from '../common/pagination.js';
import { AuditService, DOC, SequenceService, SettingsService } from '../core/core.services.js';
import { CashService, DayService } from '../day-close/day.service.js';
import { EmployeeCreditService, openInvoiceDue, returnReversalCapacity } from '../employee-credit/credit.service.js';
import { SalaryCreditService } from '../employee-credit/salary-credit.service.js';
import { Employee, EmployeeCreditAccount } from '../employees/entities.js';
import { DEFAULT_LOT_NO } from '../inventory/entities.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { Branch } from '../organizations/entities.js';
import { Product } from '../products/entities.js';
import { User } from '../users/entities.js';
import {
  PaymentMethod,
  RETURN_ITEM_CONDITIONS,
  ReturnItemCondition,
  SalesInvoice,
  SalesInvoiceItem,
  SalesPayment,
  SalesReturn,
  SalesReturnItem,
  SalesReturnRefund,
} from './entities.js';
import { loadPaymentMethods, settlementAccount } from './payment-method.util.js';

export interface ExchangeInput {
  /** Original sales invoice being exchanged against. */
  invoiceId: string;
  /** The branch of the exchange (defaults to the original invoice's branch; used for authz). */
  branchId?: string;
  /** Lines coming back from the customer. SELLABLE goods re-enter stock; DAMAGED post to Inventory Loss. */
  returnedItems: { invoiceItemId: string; quantity: string; condition?: ReturnItemCondition }[];
  /** Lines going out to the customer (new sale). */
  replacementItems: { productId: string; quantity: string; unitPrice?: string; discount?: string; lotId?: string }[];
  /** Extra tenders the customer hands over when the replacement is more expensive than the returned value. */
  additionalPayments?: { paymentMethodCode: string; amount: string; reference?: string | null }[];
  /** True to charge any remaining positive difference to the employee's credit (limit-enforced). */
  useEmployeeCreditForDelta?: boolean;
  /** Cash/bank method used to refund when the replacement is cheaper than the returned value. */
  refundPaymentMethodCode?: string;
  /** Returned total the client expected; the exchange is refused with TOTAL_CHANGED if the server disagrees. */
  expectedReturnedTotal?: string;
  /** Replacement total the client expected; the exchange is refused with TOTAL_CHANGED if the server disagrees. */
  expectedReplacementTotal?: string;
  reason?: string | null;
  idempotencyKey?: string;
}

export interface SaleInput {
  branchId: string;
  employeeId: string;
  /** lotId: the lot handed over; needed when a lot-tracked product has several lots in stock. */
  items: { productId: string; quantity: string; unitPrice?: string; discount?: string; lotId?: string }[];
  /** What the customer actually handed over, per method. May be empty: the unpaid balance becomes employee due. */
  payments: { paymentMethodCode: string; amount: string; reference?: string | null }[];
  /** Payable amount the cashier saw; the sale is refused if the server calculates a different one. */
  expectedTotal?: string;
  idempotencyKey?: string;
  remarks?: string | null;
}

/**
 * Authoritative line maths (the client's totals are never trusted). Pure function.
 * Tax is exclusive: it is calculated on the net amount and added on top.
 * MRP savings = (MRP − actual selling price) × quantity, where the actual selling price is the
 * net amount per unit — so a price below MRP and a discount are each counted exactly once.
 */
export function computeLine(input: { quantity: Num; unitPrice: Num; discount?: Num; taxRate?: Num; mrp?: Num }) {
  const gross = D(input.quantity).times(D(input.unitPrice)).toDecimalPlaces(2);
  const discount = D(input.discount).toDecimalPlaces(2);
  const net = gross.minus(discount);
  const tax = net.times(D(input.taxRate)).dividedBy(100).toDecimalPlaces(2);
  const atMrp = input.mrp === undefined || input.mrp === null ? net : D(input.quantity).times(D(input.mrp)).toDecimalPlaces(2);
  const savings = Decimal.max(atMrp.minus(net), 0);
  return {
    gross: gross.toFixed(2), discount: discount.toFixed(2), net: net.toFixed(2), tax: tax.toFixed(2), total: net.plus(tax).toFixed(2),
    savings: savings.toFixed(2),
  };
}

export interface Settlement {
  /** Part of each tender that pays the invoice, in the order the tenders were given. */
  applied: string[];
  /** Payable amount covered by tenders (never more than the payable amount). */
  paidAmount: string;
  /** Cash handed over by the customer. */
  cashReceived: string;
  /** Cash handed back. Change is not a payment and never reduces the due. */
  changeAmount: string;
  /** Outstanding Due = Payable Amount − Valid Payments, never negative. */
  dueAmount: string;
}

/**
 * Settles an invoice from the amounts the customer actually paid (SRS §28). Pure function.
 * Non-cash tenders must be exact, so together they may not exceed the payable amount; cash
 * covers what is left and only cash can be over-tendered, the excess being returned as change.
 */
export function settlePayments(payable: Num, tenders: { amount: Num; type: string }[]): Settlement {
  const total = D(payable).toDecimalPlaces(2);
  const amounts = tenders.map((t) => D(t.amount));
  if (amounts.some((a) => a.lessThanOrEqualTo(0) || !a.equals(a.toDecimalPlaces(2)))) {
    throw badRequest('INVALID_AMOUNT', 'Payment amounts must be greater than zero with at most 2 decimals');
  }
  const isCash = (i: number) => tenders[i].type === 'CASH';
  const nonCash = sum(amounts.filter((_, i) => !isCash(i)));
  if (nonCash.greaterThan(total)) {
    throw conflict('OVERPAYMENT', 'Only cash may exceed the payable amount; other payment methods cannot be more than the invoice', {
      payable: money(total), nonCashPayments: money(nonCash),
    });
  }
  let remaining = total.minus(nonCash);
  const applied = amounts.map((amount, i) => {
    if (!isCash(i)) return amount;
    const used = Decimal.min(amount, remaining);
    remaining = remaining.minus(used);
    return used;
  });
  if (applied.some((a) => a.isZero())) {
    throw conflict('OVERPAYMENT', 'The invoice is already fully paid by the other payments; remove the extra cash', {
      payable: money(total), nonCashPayments: money(nonCash),
    });
  }
  const cashReceived = sum(amounts.filter((_, i) => isCash(i)));
  const cashApplied = sum(applied.filter((_, i) => isCash(i)));
  return {
    applied: applied.map((a) => a.toFixed(2)),
    paidAmount: money(nonCash.plus(cashApplied)),
    cashReceived: money(cashReceived),
    changeAmount: money(cashReceived.minus(cashApplied)),
    dueAmount: money(remaining),
  };
}

/** Due still open on an invoice: charged at checkout, less returns reversed and collections settled. */
export function invoiceOutstanding(inv: { dueAmount: Num; dueReversed: Num; dueSettled: Num }): Decimal {
  const open = D(inv.dueAmount).minus(D(inv.dueReversed)).minus(D(inv.dueSettled));
  return open.lessThan(0) ? D(0) : open;
}

/** Portion of a line being returned; the final return of a line takes the exact remainder. */
function proportion(lineValue: Num, lineQty: Num, returnQty: Decimal, alreadyReturnedQty: Num, alreadyReturnedValue: Num): Decimal {
  const remainingQty = D(lineQty).minus(D(alreadyReturnedQty));
  if (returnQty.equals(remainingQty)) return D(lineValue).minus(D(alreadyReturnedValue));
  return D(lineValue).times(returnQty).dividedBy(D(lineQty)).toDecimalPlaces(2);
}

@Injectable()
export class SalesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly cash: CashService,
    private readonly inventory: InventoryService,
    private readonly credit: EmployeeCreditService,
    private readonly salaryCredit: SalaryCreditService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Creates a POS invoice (SRS §26, §55.1, §55.2). Stock, payments, employee due and the
   * balanced journal are written in ONE database transaction — either all of it commits
   * or none of it does. A retried request with the same idempotency key returns the
   * original invoice instead of selling twice.
   */
  async create(user: AuthUser, dto: SaleInput) {
    assertBranch(user, dto.branchId);
    if (dto.idempotencyKey) {
      const existing = await this.dataSource.getRepository(SalesInvoice).findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) return this.replay(user, existing, dto);
    }
    try {
      return await this.dataSource.transaction((m) => this.createInTransaction(m, user, dto));
    } catch (err) {
      // Two identical requests raced: the unique idempotency index let only one through.
      const constraint = (err as { driverError?: { constraint?: string } }).driverError?.constraint;
      if (err instanceof QueryFailedError && constraint === 'uq_sales_invoices_idem' && dto.idempotencyKey) {
        const existing = await this.dataSource.getRepository(SalesInvoice).findOneOrFail({ where: { idempotencyKey: dto.idempotencyKey } });
        return this.replay(user, existing, dto);
      }
      throw err;
    }
  }

  /** A repeated request gets the original invoice back — but only if it really is the same sale. */
  private replay(user: AuthUser, existing: SalesInvoice, dto: SaleInput) {
    if (existing.employeeId !== dto.employeeId || existing.branchId !== dto.branchId) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different invoice');
    }
    return this.findOne(user, existing.id);
  }

  private async createInTransaction(m: EntityManager, user: AuthUser, dto: SaleInput) {
    const branch = await this.day.loadBranch(m, dto.branchId);
    if (branch.branchType !== 'SHOP') throw conflict('NOT_A_SHOP', 'Sales can only be made at a shop branch');
    const day = await this.day.requireOpenDay(m, branch.id);
    const employee = await m.findOne(Employee, { where: { id: dto.employeeId } });
    if (!employee) throw notFound('Employee');
    if (employee.status !== 'ACTIVE') throw conflict('EMPLOYEE_INACTIVE', 'This employee is inactive');

    const productIds = dto.items.map((i) => i.productId);
    // One line per product and lot: the same product may appear again only for a different lot.
    const lineKeys = dto.items.map((i) => `${i.productId}|${i.lotId ?? ''}`);
    if (new Set(lineKeys).size !== lineKeys.length || dto.items.some((i) => !i.lotId && productIds.filter((p) => p === i.productId).length > 1)) {
      throw badRequest('DUPLICATE_LINES', 'A product may appear only once per invoice, unless each line is for a different lot');
    }
    const products = await m.find(Product, { where: { id: In(productIds) }, relations: { unit: true } });
    const maxDiscountPct = D(await this.settings.get('sales.max_discount_percent'));

    const lines = dto.items.map((item, index) => {
      const product = products.find((p) => p.id === item.productId);
      if (!product) throw notFound('Product');
      if (product.status !== 'ACTIVE') throw conflict('PRODUCT_INACTIVE', `${product.name} is inactive`);
      const quantity = D(item.quantity);
      if (quantity.lessThanOrEqualTo(0)) throw badRequest('INVALID_QUANTITY', `Quantity for ${product.name} must be greater than zero`);
      if (!product.unit!.allowDecimal && !quantity.isInteger()) {
        throw badRequest('INVALID_QUANTITY', `${product.name} is sold in whole ${product.unit!.name} units only`);
      }
      // The price is always the product master price; a different client price means stale data.
      if (item.unitPrice !== undefined && !D(item.unitPrice).equals(D(product.sellingPrice))) {
        throw conflict('PRICE_CHANGED', `The price of ${product.name} has changed to ${product.sellingPrice}`, {
          productId: product.id, currentPrice: product.sellingPrice,
        });
      }
      const calc = computeLine({ quantity, unitPrice: product.sellingPrice, discount: item.discount, taxRate: product.vatRate, mrp: product.mrp });
      if (!D(calc.discount).isZero()) {
        if (!user.can('sales.discount')) throw forbidden('PERMISSION_DENIED', 'Missing permission: sales.discount');
        const limit = D(calc.gross).times(maxDiscountPct).dividedBy(100);
        if (D(calc.discount).greaterThan(limit)) {
          throw conflict('DISCOUNT_EXCEEDS_LIMIT', `Discount on ${product.name} exceeds the allowed ${maxDiscountPct.toString()}%`);
        }
      }
      return { index, product, quantity, calc, lotId: item.lotId };
    });

    const subtotal = sum(lines.map((l) => l.calc.gross));
    const discountTotal = sum(lines.map((l) => l.calc.discount));
    const netTotal = sum(lines.map((l) => l.calc.net));
    const taxTotal = sum(lines.map((l) => l.calc.tax));
    const total = netTotal.plus(taxTotal);
    const savingsTotal = sum(lines.map((l) => l.calc.savings));
    if (total.lessThanOrEqualTo(0)) throw badRequest('INVALID_TOTAL', 'Invoice total must be greater than zero');

    if (dto.expectedTotal !== undefined && !D(dto.expectedTotal).equals(total)) {
      throw conflict('TOTAL_CHANGED', `The payable amount is now ${money(total)}. Review the invoice and try again.`, {
        total: money(total), expectedTotal: money(dto.expectedTotal),
      });
    }

    // Payable = Subtotal − Discounts (+ VAT). The customer's payments are settled against it
    // here; whatever is left unpaid becomes employee due and is checked against the credit limit.
    const methods = await loadPaymentMethods(m, dto.payments.map((p) => p.paymentMethodCode));
    const given = dto.payments.map((p) => ({ ...p, method: methods.get(p.paymentMethodCode)! }));
    const tenders = given.filter((t) => t.method.type !== 'EMPLOYEE_DUE');
    const split = settlePayments(total, tenders.map((t) => ({ amount: t.amount, type: t.method.type })));
    // A client may state the due it expects; it is only ever a cross-check of the server's figure.
    const declared = given.filter((t) => t.method.type === 'EMPLOYEE_DUE');
    const declaredDue = sum(declared.map((t) => t.amount));
    if (declared.length && !declaredDue.equals(D(split.dueAmount))) {
      throw conflict('PAYMENT_MISMATCH', 'The employee-due amount does not match the unpaid balance of this invoice', {
        invoiceTotal: money(total), paidAmount: split.paidAmount, dueAmount: split.dueAmount, declaredDue: money(declaredDue),
      });
    }
    const hasDue = D(split.dueAmount).greaterThan(0);
    const dueMethod = hasDue ? await m.findOne(PaymentMethod, { where: { type: 'EMPLOYEE_DUE', status: 'ACTIVE' } }) : null;
    if (hasDue && !dueMethod) {
      throw conflict('CREDIT_NOT_AVAILABLE', 'Credit sales are not enabled: the invoice must be paid in full', { dueAmount: split.dueAmount });
    }
    // Any unpaid balance on a POS invoice becomes ordinary Due — that is a credit sale and
    // requires the sales.due permission. UI hiding the tender does not enforce this.
    if (hasDue && !user.can('sales.due')) {
      throw forbidden('PERMISSION_DENIED', 'Missing permission: sales.due. This user cannot create credit (due) sales — settle the invoice with cash, bank or Salary Credit.');
    }
    // Salary Credit tenders settle outside of ordinary Due and against the employee's
    // current month's allowance. Validate each one up-front; the usage ledger entry is
    // posted after the invoice row exists (invoice FK), still inside this transaction.
    // SALARY_CREDIT is a non-cash tender, so settlePayments assigns it its full input
    // amount — summing the inputs is identical to summing the applied amounts.
    const salaryCreditTenders = tenders.filter((t) => t.method.type === 'SALARY_CREDIT');
    const salaryCreditTotal = sum(salaryCreditTenders.map((t) => t.amount)).toDecimalPlaces(2);
    if (salaryCreditTenders.length > 0) {
      // Peek the employee's current cycle (purely for an early-fail message with the
      // available balance). The real deduction happens later within the same transaction.
      const peek = await this.salaryCredit.ensureCurrentCycle(m, employee.id, day.businessDate);
      if (!peek) {
        throw conflict('SALARY_CREDIT_NOT_AVAILABLE', 'This employee is not eligible for Salary Credit', {
          employeeId: employee.id,
        });
      }
      const available = D(peek.allowance).minus(D(peek.used));
      if (salaryCreditTotal.greaterThan(available)) {
        throw conflict('SALARY_CREDIT_EXHAUSTED', 'The Salary Credit amount exceeds the employee\'s remaining allowance for this cycle', {
          allowance: money(peek.allowance), used: money(peek.used), available: money(available),
          requested: money(salaryCreditTotal), cycleStart: peek.cycleStart, cycleEnd: peek.cycleEnd,
        });
      }
    }

    const id = randomUUID();
    const invoiceNo = await this.sequences.documentNo(m, DOC.SALE, branch.code, day.businessDate);
    const ref = { referenceType: 'SALE', referenceId: id, referenceNo: invoiceNo, businessDate: day.businessDate, userId: user.id };

    // Lock order is always the employee credit account, then invoices, then stock rows (by
    // product id) — the same order returns and collections use, so they cannot deadlock.
    if (hasDue) await this.credit.lockAccount(m, employee.id);
    const stocks = await this.inventory.lockStocks(m, branch.id, productIds);
    const blockExpired = !!(await this.settings.get('inventory.block_expired_sales'));
    const itemRows: SalesInvoiceItem[] = [];
    for (const line of lines) {
      // Each line leaves exactly one lot: the one selected, or the only one it can be.
      const lot = await this.inventory.saleLot(m, branch.id, line.product, line.quantity, line.lotId, day.businessDate, blockExpired);
      const out = await this.inventory.stockOut(
        m, stocks.get(line.product.id)!,
        { branchId: branch.id, productId: line.product.id, type: 'SALE', ...ref },
        line.quantity, line.product.name, { lotId: lot.lotId },
      );
      const taxed = !D(line.calc.tax).isZero() || !D(line.product.vatRate).isZero();
      itemRows.push(m.create(SalesInvoiceItem, {
        invoiceId: id, lineNo: line.index + 1, productId: line.product.id, sku: line.product.sku, productName: line.product.name,
        unitCode: line.product.unit!.shortCode, lotId: lot.lotId, lotNo: lot.lotNo, lotExpiry: lot.expiryDate,
        quantity: qty(line.quantity), mrp: line.product.mrp, unitPrice: line.product.sellingPrice,
        discount: line.calc.discount, netAmount: line.calc.net,
        // Snapshots: later changes to the product's tax or prices never alter this invoice.
        taxType: taxed ? line.product.taxType : null, taxRate: line.product.vatRate, taxAmount: line.calc.tax,
        lineTotal: line.calc.total, unitCost: out.unitCost, cogsAmount: out.totalCost, returnedQuantity: '0',
      }));
    }
    const cogsTotal = sum(itemRows.map((r) => r.cogsAmount));

    if (hasDue) {
      await this.credit.apply(m, {
        employeeId: employee.id, branchId: branch.id, amount: split.dueAmount, type: 'DUE_SALE', ...ref, enforceLimit: true,
      });
    }

    const journalLines: JournalLineInput[] = [];
    const paymentRows: Partial<SalesPayment>[] = [];
    let cashSessionId: string | null = null;
    for (const [i, t] of tenders.entries()) {
      const amount = split.applied[i];
      const cashTender = t.method.type === 'CASH';
      journalLines.push({ accountId: settlementAccount(t.method), debit: amount, description: t.method.name });
      paymentRows.push({
        invoiceId: id, paymentMethodId: t.method.id, amount, tendered: cashTender ? money(t.amount) : null, reference: t.reference ?? null,
      });
      if (cashTender) {
        // The till and the cash account receive what is kept, not what was handed over.
        cashSessionId = await this.cash.record(m, user, {
          branchId: branch.id, businessDate: day.businessDate, direction: 'IN', amount,
          sourceType: 'SALE', sourceId: id, referenceNo: invoiceNo, description: `Sale to ${employee.employeeCode}`,
        });
      }
    }
    if (hasDue) paymentRows.push({ invoiceId: id, paymentMethodId: dueMethod!.id, amount: split.dueAmount, tendered: null, reference: null });
    journalLines.push(
      { key: 'EMPLOYEE_RECEIVABLE', debit: split.dueAmount, description: `${employee.employeeCode} ${employee.name}` },
      { key: 'SALES_REVENUE', credit: netTotal, description: invoiceNo },
      { key: 'VAT_PAYABLE', credit: taxTotal, description: invoiceNo },
      { key: 'COGS', debit: cogsTotal, description: invoiceNo },
      { key: 'INVENTORY', credit: cogsTotal, description: invoiceNo },
    );
    await this.journal.post(m, { branch, ...ref, createdBy: user.id, description: `Sale ${invoiceNo}`, lines: journalLines });

    await m.insert(SalesInvoice, {
      id, invoiceNo, branchId: branch.id, employeeId: employee.id, salesmanId: user.id, cashSessionId, status: 'COMPLETED',
      subtotal: money(subtotal), discountTotal: money(discountTotal), taxTotal: money(taxTotal), total: money(total),
      paidAmount: split.paidAmount, dueAmount: split.dueAmount, changeAmount: split.changeAmount, savingsTotal: money(savingsTotal),
      cogsTotal: money(cogsTotal), returnedTotal: '0', dueReversed: '0', dueSettled: '0',
      businessDate: day.businessDate, idempotencyKey: dto.idempotencyKey ?? null, remarks: dto.remarks ?? null,
    });
    await m.insert(SalesInvoiceItem, itemRows);
    if (paymentRows.length) await m.insert(SalesPayment, paymentRows);
    // Record the Salary Credit cycle usage (now that the invoice FK exists). This is
    // charged against the employee's current cycle allowance; the deferred cycle-balance
    // trigger will reject the commit if the aggregates do not agree. The applyPurchase
    // call acquires a row-lock on the cycle, so concurrent sales serialise.
    if (salaryCreditTotal.greaterThan(0)) {
      await this.salaryCredit.applyPurchase(m, {
        employeeId: employee.id, branchId: branch.id, invoiceId: id,
        amount: salaryCreditTotal, businessDate: day.businessDate, userId: user.id,
      });
    }
    await this.audit.log(m, user, {
      action: 'SALE_CREATED', module: 'sales', branchId: branch.id, entityType: 'sales_invoice', entityId: id, reference: invoiceNo,
      after: {
        employee: employee.employeeCode, total: money(total), paid: split.paidAmount, due: split.dueAmount,
        cashReceived: split.cashReceived, change: split.changeAmount, lines: itemRows.length,
      },
    });
    return this.findOne(user, id, m);
  }

  async list(user: AuthUser, q: BranchPageQueryDto & { employeeId?: string; outstanding?: string }) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(SalesInvoice).createQueryBuilder('s')
      .leftJoinAndSelect('s.employee', 'e').leftJoinAndSelect('s.branch', 'b').leftJoinAndSelect('s.salesman', 'u');
    if (scope) qb.andWhere('s.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.employeeId) qb.andWhere('s.employee_id = :e', { e: q.employeeId });
    if (q.status) qb.andWhere('s.status = :st', { st: q.status });
    if (q.from) qb.andWhere('s.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('s.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(s.invoice_no ILIKE :t OR e.employee_code ILIKE :t OR e.name ILIKE :t)', { t: likeTerm(q.search) });
    if (q.outstanding === 'true') qb.andWhere('s.due_amount - s.due_reversed - s.due_settled > 0');
    // Totals of everything the filters match, not just the page shown.
    const totals = await qb.clone()
      .select('COUNT(*)', 'invoices').addSelect('COALESCE(SUM(s.total), 0)', 'total').addSelect('COALESCE(SUM(s.paid_amount), 0)', 'paid')
      .addSelect('COALESCE(SUM(s.due_amount), 0)', 'due').addSelect('COALESCE(SUM(s.due_settled), 0)', 'settled')
      .addSelect('COALESCE(SUM(s.due_reversed), 0)', 'reversed').addSelect('COALESCE(SUM(s.returned_total), 0)', 'returned')
      .addSelect('COALESCE(SUM(s.due_amount - s.due_reversed - s.due_settled), 0)', 'outstanding')
      .getRawOne<Record<string, string>>();
    const page = await paginate(qb.orderBy('s.createdAt', 'DESC'), q);
    return {
      ...page,
      totals: {
        invoices: Number(totals?.invoices ?? 0), total: money(totals?.total), paidAmount: money(totals?.paid), dueAmount: money(totals?.due),
        dueSettled: money(totals?.settled), dueReversed: money(totals?.reversed), returnedTotal: money(totals?.returned),
        dueOutstanding: money(totals?.outstanding),
      },
      data: page.data.map((s) => ({
        id: s.id, invoiceNo: s.invoiceNo, businessDate: s.businessDate, createdAt: s.createdAt, status: s.status,
        branchId: s.branchId, branchName: s.branch?.name, employeeId: s.employeeId, employeeCode: s.employee?.employeeCode,
        employeeName: s.employee?.name, salesmanName: s.salesman?.name, total: s.total, paidAmount: s.paidAmount,
        dueAmount: s.dueAmount, changeAmount: s.changeAmount, returnedTotal: s.returnedTotal,
        savingsTotal: s.savingsTotal, remarks: s.remarks,
        // Due at checkout, what returns reversed, what collections settled since, and what is still owed.
        dueReversed: s.dueReversed, dueSettled: s.dueSettled, dueOutstanding: money(invoiceOutstanding(s)),
      })),
    };
  }

  /** Full invoice for display/printing (SRS §49). */
  async findOne(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const inv = await m.findOne(SalesInvoice, { where: { id }, relations: { branch: true, employee: true } });
    if (!inv) throw notFound('Sales invoice');
    assertBranch(user, inv.branchId);
    // Sequential on purpose: inside a transaction all queries share one connection.
    const items = await m.find(SalesInvoiceItem, { where: { invoiceId: id }, order: { lineNo: 'ASC' } });
    const payments = await m.find(SalesPayment, { where: { invoiceId: id }, relations: { paymentMethod: true } });
    // Tenders first, the employee-due portion last.
    const isDue = (p: SalesPayment) => Number(p.paymentMethod!.type === 'EMPLOYEE_DUE');
    payments.sort((a, b) => isDue(a) - isDue(b));
    const cashKept = sum(payments.filter((p) => p.paymentMethod!.type === 'CASH').map((p) => p.amount));
    const returns = await m.find(SalesReturn, { where: { invoiceId: id }, order: { createdAt: 'ASC' } });
    // How each return was settled: due reversed on this invoice versus money refunded.
    const refunds: { return_id: string; is_due: boolean; amount: string }[] = returns.length
      ? await m.query(
          `SELECT rr.return_id, (pm.type = 'EMPLOYEE_DUE') AS is_due, SUM(rr.amount) AS amount
             FROM sales_return_refunds rr JOIN payment_methods pm ON pm.id = rr.payment_method_id
            WHERE rr.return_id = ANY($1::uuid[]) GROUP BY rr.return_id, (pm.type = 'EMPLOYEE_DUE')`, [returns.map((r) => r.id)])
      : [];
    const refundOf = (returnId: string, due: boolean) => money(refunds.find((x) => x.return_id === returnId && x.is_due === due)?.amount);
    // Collections, salary deductions and credit adjustments applied to this invoice after checkout.
    const settlements: { id: string; amount: string; business_date: string; type: string; reference_no: string | null; created_at: Date }[] = await m.query(
      `SELECT s.id, s.amount, s.business_date::text, t.type, t.reference_no, s.created_at
         FROM invoice_due_settlements s JOIN employee_due_transactions t ON t.id = s.due_transaction_id
        WHERE s.invoice_id = $1 ORDER BY s.created_at, s.id`, [id]);
    const salesman = await m.findOne(User, { where: { id: inv.salesmanId } });
    return {
      id: inv.id, invoiceNo: inv.invoiceNo, status: inv.status, businessDate: inv.businessDate, createdAt: inv.createdAt,
      branch: { id: inv.branch!.id, code: inv.branch!.code, name: inv.branch!.name, address: inv.branch!.address, phone: inv.branch!.phone },
      employee: { id: inv.employee!.id, employeeCode: inv.employee!.employeeCode, name: inv.employee!.name, department: inv.employee!.department },
      salesman: { id: inv.salesmanId, name: salesman?.name ?? '' },
      subtotal: inv.subtotal, discountTotal: inv.discountTotal, taxTotal: inv.taxTotal, total: inv.total,
      // What the customer saved against MRP on this invoice (price below MRP plus discounts, counted once).
      savingsTotal: inv.savingsTotal,
      paidAmount: inv.paidAmount, dueAmount: inv.dueAmount,
      // Cash handed over = cash kept + change returned.
      cashReceived: money(cashKept.plus(D(inv.changeAmount))), changeAmount: inv.changeAmount,
      returnedTotal: inv.returnedTotal, dueReversed: inv.dueReversed,
      // Remaining invoice due = due at checkout − due reversed by returns − due settled by collections.
      dueSettled: inv.dueSettled, dueOutstanding: money(invoiceOutstanding(inv)), remarks: inv.remarks,
      settlements: settlements.map((s) => ({
        id: s.id, type: s.type, referenceNo: s.reference_no, amount: money(s.amount), businessDate: s.business_date, createdAt: s.created_at,
      })),
      items: items.map((i) => ({
        id: i.id, lineNo: i.lineNo, productId: i.productId, sku: i.sku, productName: i.productName, unitCode: i.unitCode,
        // Lot, MRP and tax exactly as they were when the invoice was issued.
        lotId: i.lotId, lotNo: i.lotNo === DEFAULT_LOT_NO ? null : i.lotNo, lotExpiry: i.lotExpiry,
        quantity: i.quantity, mrp: i.mrp, unitPrice: i.unitPrice, discount: i.discount, netAmount: i.netAmount,
        mrpSavings: computeLine({ quantity: i.quantity, unitPrice: i.unitPrice, discount: i.discount, mrp: i.mrp }).savings,
        taxType: i.taxType ?? (D(i.taxAmount).isZero() ? null : 'VAT'), taxRate: i.taxRate,
        taxAmount: i.taxAmount, lineTotal: i.lineTotal, returnedQuantity: i.returnedQuantity,
      })),
      payments: payments.map((p) => ({
        id: p.id, paymentMethodCode: p.paymentMethod!.code, paymentMethodName: p.paymentMethod!.name,
        type: p.paymentMethod!.type, amount: p.amount, tendered: p.tendered, reference: p.reference,
      })),
      exchangedFromReturnId: inv.exchangedFromReturnId,
      returns: returns.map((r) => ({
        id: r.id, returnNo: r.returnNo, kind: r.kind, total: r.total, businessDate: r.businessDate, reason: r.reason,
        dueReversed: refundOf(r.id, true), refunded: refundOf(r.id, false),
        exchangeTotal: r.exchangeTotal, differenceAmount: r.differenceAmount, replacementInvoiceId: r.replacementInvoiceId,
      })),
    };
  }

  /**
   * Sales return / cancellation (SRS §29). Reverses sales, stock (at the original cost
   * snapshot), payment/due and accounting, and keeps the original invoice reference.
   * Settlement policy: the invoice's outstanding employee-due component is reversed
   * first; only the remainder is refunded through the chosen tender.
   */
  async createReturn(
    user: AuthUser,
    dto: {
      invoiceId: string;
      items?: { invoiceItemId: string; quantity: string; condition?: ReturnItemCondition }[];
      reason?: string | null;
      refundPaymentMethodCode?: string;
    },
    kind: 'RETURN' | 'CANCELLATION' = 'RETURN',
  ) {
    return this.dataSource.transaction(async (m) => {
      const found = await m.findOne(SalesInvoice, { where: { id: dto.invoiceId }, select: { id: true, branchId: true, employeeId: true } });
      if (!found) throw notFound('Sales invoice');
      assertBranch(user, found.branchId);
      // Account first, then the invoice: a collection settling this invoice takes the same locks in the same order.
      const account = await this.credit.lockAccount(m, found.employeeId);
      const inv = await m.createQueryBuilder(SalesInvoice, 's').setLock('pessimistic_write').where('s.id = :id', { id: dto.invoiceId }).getOneOrFail();
      if (inv.status === 'CANCELLED' || inv.status === 'RETURNED') throw conflict('INVALID_STATUS', `Invoice is already ${inv.status.toLowerCase()}`);
      const branch = await m.findOneOrFail(Branch, { where: { id: inv.branchId } });
      const day = await this.day.requireOpenDay(m, branch.id);
      const invItems = await m.find(SalesInvoiceItem, { where: { invoiceId: inv.id }, order: { lineNo: 'ASC' } });

      let requested: { item: SalesInvoiceItem; quantity: Decimal; condition: ReturnItemCondition }[];
      if (kind === 'CANCELLATION') {
        // A void is only for the still-open business day; later corrections are returns.
        if (inv.businessDate !== day.businessDate) {
          throw conflict('DAY_CLOSED', 'Only invoices of the current open business day can be cancelled. Use a sales return instead.');
        }
        if (inv.status !== 'COMPLETED') throw conflict('HAS_RETURNS', 'An invoice with returns cannot be cancelled');
        requested = invItems.map((item) => ({ item, quantity: D(item.quantity), condition: 'SELLABLE' as ReturnItemCondition }));
      } else {
        const window = Number(await this.settings.get('sales.return_window_days'));
        if (window > 0 && day.businessDate > addDays(inv.businessDate, window)) {
          throw conflict('RETURN_WINDOW_EXPIRED', `Returns are accepted within ${window} days of sale`);
        }
        if (!dto.items?.length) throw badRequest('VALIDATION_ERROR', 'At least one item is required');
        if (new Set(dto.items.map((i) => i.invoiceItemId)).size !== dto.items.length) throw badRequest('DUPLICATE_LINES', 'Duplicate return lines');
        requested = dto.items.map((r) => {
          const item = invItems.find((i) => i.id === r.invoiceItemId);
          if (!item) throw badRequest('INVALID_ITEM', 'Return line does not belong to this invoice');
          const quantity = D(r.quantity);
          const remaining = D(item.quantity).minus(D(item.returnedQuantity));
          if (quantity.lessThanOrEqualTo(0) || quantity.greaterThan(remaining)) {
            throw conflict('RETURN_EXCEEDS_SOLD', `Return quantity for ${item.productName} exceeds the remaining ${qty(remaining)}`);
          }
          const condition: ReturnItemCondition = r.condition ?? 'SELLABLE';
          if (!RETURN_ITEM_CONDITIONS.includes(condition)) {
            throw badRequest('INVALID_CONDITION', `Unknown return condition "${r.condition}"`);
          }
          return { item, quantity, condition };
        });
      }

      const prior: { invoice_item_id: string; net: string; tax: string; cost: string }[] = await m.query(
        `SELECT ri.invoice_item_id, SUM(ri.net_amount) AS net, SUM(ri.tax_amount) AS tax, SUM(ri.cost_total) AS cost
           FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.return_id
          WHERE r.invoice_id = $1 GROUP BY ri.invoice_item_id`,
        [inv.id],
      );
      const id = randomUUID();
      const returnNo = await this.sequences.documentNo(m, DOC.SALE_RETURN, branch.code, day.businessDate);
      const ref = { referenceType: 'SALE_RETURN', referenceId: id, referenceNo: returnNo, businessDate: day.businessDate, userId: user.id };

      const stocks = await this.inventory.lockStocks(m, branch.id, requested.map((r) => r.item.productId));
      const rows: SalesReturnItem[] = [];
      let damagedCost = D(0);
      for (const { item, quantity, condition } of requested) {
        const p = prior.find((x) => x.invoice_item_id === item.id);
        const net = proportion(item.netAmount, item.quantity, quantity, item.returnedQuantity, p?.net);
        const tax = proportion(item.taxAmount, item.quantity, quantity, item.returnedQuantity, p?.tax);
        const costTotal = proportion(item.cogsAmount, item.quantity, quantity, item.returnedQuantity, p?.cost);
        if (condition === 'SELLABLE') {
          // Goods go back into the lot they were sold from (the default lot for invoices older than lot tracking).
          const lotId = item.lotId ?? (await this.inventory.defaultLot(m, item.productId)).id;
          await this.inventory.stockIn(
            m, stocks.get(item.productId)!, { branchId: branch.id, productId: item.productId, type: 'SALE_RETURN', ...ref }, quantity, costTotal, lotId,
          );
        } else {
          // DAMAGED: goods never re-enter sellable stock. Their original COGS moves to Inventory
          // Loss instead of Inventory, so revenue/VAT still reverse but no sellable stock reappears.
          damagedCost = damagedCost.plus(costTotal);
        }
        rows.push(m.create(SalesReturnItem, {
          returnId: id, invoiceItemId: item.id, productId: item.productId, quantity: qty(quantity), netAmount: net.toFixed(2),
          taxAmount: tax.toFixed(2), lineTotal: net.plus(tax).toFixed(2), unitCost: item.unitCost, costTotal: costTotal.toFixed(2),
          condition,
        }));
        item.returnedQuantity = qty(D(item.returnedQuantity).plus(quantity));
        await m.update(SalesInvoiceItem, item.id, { returnedQuantity: item.returnedQuantity });
      }
      const netTotal = sum(rows.map((r) => r.netAmount));
      const taxTotal = sum(rows.map((r) => r.taxAmount));
      const costTotal = sum(rows.map((r) => r.costTotal));
      const sellableCost = costTotal.minus(damagedCost);
      const total = netTotal.plus(taxTotal);

      // Refund policy — due first: the part of this invoice that was sold on credit and not yet
      // returned comes off the employee's due, capped by what the employee still owes at all, so
      // the due can never go negative. Collection money already applied to this invoice may only
      // move to the employee's other open invoices at this same branch. Only the remainder (goods
      // paid for at checkout, or due since cleared) is refunded through the chosen tender.
      const dueReversal = Decimal.min(
        total, D(inv.dueAmount).minus(D(inv.dueReversed)), D(account.currentDue), await returnReversalCapacity(m, inv.id),
      );
      const refund = total.minus(dueReversal);
      const dueMethod = await m.findOneOrFail(PaymentMethod, { where: { type: 'EMPLOYEE_DUE' } });
      const refunds: Partial<SalesReturnRefund>[] = [];
      const lines: JournalLineInput[] = [
        { key: 'SALES_RETURNS', debit: netTotal, description: inv.invoiceNo },
        { key: 'VAT_PAYABLE', debit: taxTotal, description: inv.invoiceNo },
        // Sellable goods go back into stock; damaged goods are written off to Inventory Loss.
        ...(sellableCost.greaterThan(0) ? [{ key: 'INVENTORY' as const, debit: sellableCost, description: returnNo }] : []),
        ...(damagedCost.greaterThan(0) ? [{ key: 'INVENTORY_LOSS' as const, debit: damagedCost, description: `${returnNo} (damaged)` }] : []),
        { key: 'COGS', credit: costTotal, description: returnNo },
      ];
      if (dueReversal.greaterThan(0)) {
        await this.credit.apply(m, {
          employeeId: inv.employeeId, branchId: branch.id, amount: dueReversal.negated(), type: 'SALE_RETURN', ...ref, remarks: dto.reason,
          invoiceId: inv.id,
        });
        lines.push({ key: 'EMPLOYEE_RECEIVABLE', credit: dueReversal, description: inv.invoiceNo });
        refunds.push({ returnId: id, paymentMethodId: dueMethod.id, amount: money(dueReversal) });
      }
      // Salary Credit second: anything the invoice paid with Salary Credit that is still
      // reversible (cycle not yet confirmed) comes off the cycle; the rest is refunded as
      // cash/bank below. If the cycle has already been deducted through payroll, the
      // employee has effectively paid cash for it, so we refund the equivalent cash/bank.
      let remainingRefund = refund;
      if (remainingRefund.greaterThan(0)) {
        const [sc]: { paid: string; reversed: string }[] = await m.query(
          `SELECT COALESCE((SELECT SUM(sp.amount) FROM sales_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
                             WHERE sp.invoice_id = $1 AND pm.type = 'SALARY_CREDIT'), 0) AS paid,
                  COALESCE((SELECT -SUM(u.amount) FROM salary_credit_usages u
                             WHERE u.invoice_id = $1 AND u.type = 'RETURN_REVERSAL'), 0) AS reversed`,
          [inv.id],
        );
        const scReversible = Decimal.max(D(sc.paid).minus(D(sc.reversed)), 0);
        if (scReversible.greaterThan(0)) {
          const target = Decimal.min(remainingRefund, scReversible);
          const result = await this.salaryCredit.reverseForReturn(m, {
            invoiceId: inv.id, returnId: id, requested: target, businessDate: day.businessDate,
            employeeId: inv.employeeId, branchId: branch.id, userId: user.id,
          });
          const reversed = D(result.reversed);
          if (reversed.greaterThan(0)) {
            lines.push({ key: 'SALARY_CREDIT_RECEIVABLE', credit: reversed, description: `${inv.invoiceNo} (SC reversal)` });
            const scMethod = await m.findOneOrFail(PaymentMethod, { where: { type: 'SALARY_CREDIT' } });
            refunds.push({ returnId: id, paymentMethodId: scMethod.id, amount: money(reversed) });
            remainingRefund = remainingRefund.minus(reversed);
          }
        }
      }
      let cashSessionId: string | null = null;
      if (remainingRefund.greaterThan(0)) {
        const code = dto.refundPaymentMethodCode ?? 'CASH';
        const method = (await loadPaymentMethods(m, [code])).get(code)!;
        if (method.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Choose a tender for the refundable amount');
        if (method.type === 'SALARY_CREDIT') throw badRequest('INVALID_PAYMENT_METHOD', 'Salary Credit cannot refund a return — pick cash or bank for the refundable amount');
        lines.push({ accountId: settlementAccount(method), credit: remainingRefund, description: `Refund ${returnNo}` });
        refunds.push({ returnId: id, paymentMethodId: method.id, amount: money(remainingRefund) });
        if (method.type === 'CASH') {
          cashSessionId = await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'OUT', amount: remainingRefund,
            sourceType: 'SALE_REFUND', sourceId: id, referenceNo: returnNo, description: `Refund for ${inv.invoiceNo}`,
            fallbackSessionId: inv.cashSessionId,
          });
        }
      }
      await this.journal.post(m, { branch, ...ref, createdBy: user.id, description: `Sales ${kind.toLowerCase()} ${returnNo} — ${inv.invoiceNo}`, lines });

      const fullyReturned = invItems.every((i) => D(i.returnedQuantity).equals(D(i.quantity)));
      const status = kind === 'CANCELLATION' ? 'CANCELLED' : fullyReturned ? 'RETURNED' : 'PARTIALLY_RETURNED';
      await m.update(SalesInvoice, inv.id, {
        status, returnedTotal: money(D(inv.returnedTotal).plus(total)), dueReversed: money(D(inv.dueReversed).plus(dueReversal)),
      });
      await m.insert(SalesReturn, {
        id, returnNo, invoiceId: inv.id, branchId: branch.id, employeeId: inv.employeeId, kind, reason: dto.reason ?? null,
        netTotal: money(netTotal), taxTotal: money(taxTotal), total: money(total), costTotal: money(costTotal),
        exchangeTotal: '0', differenceAmount: '0', replacementInvoiceId: null,
        businessDate: day.businessDate, cashSessionId, createdBy: user.id,
      });
      await m.insert(SalesReturnItem, rows);
      if (refunds.length) await m.insert(SalesReturnRefund, refunds);
      await this.audit.log(m, user, {
        action: kind === 'CANCELLATION' ? 'SALE_CANCELLED' : 'SALE_RETURNED', module: 'sales', branchId: branch.id,
        entityType: 'sales_return', entityId: id, reference: returnNo,
        before: { invoiceNo: inv.invoiceNo, status: inv.status },
        after: { status, total: money(total), dueReversed: money(dueReversal), refunded: money(refund) },
        remarks: dto.reason ?? null,
      });
      return this.findReturn(user, id, m);
    });
  }

  async returns(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(SalesReturn).createQueryBuilder('r')
      .leftJoinAndSelect('r.invoice', 's').leftJoinAndSelect('r.branch', 'b');
    if (scope) qb.andWhere('r.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.from) qb.andWhere('r.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('r.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(r.return_no ILIKE :t OR s.invoice_no ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('r.createdAt', 'DESC'), q);
  }

  async findReturn(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const r = await m.findOne(SalesReturn, {
      where: { id },
      relations: { invoice: true, branch: true, items: { invoiceItem: true }, refunds: { paymentMethod: true }, replacementInvoice: true },
    });
    if (!r) throw notFound('Sales return');
    assertBranch(user, r.branchId);
    const employee = await m.findOne(Employee, { where: { id: r.employeeId } });
    return { ...r, employee: employee ? { id: employee.id, employeeCode: employee.employeeCode, name: employee.name } : null };
  }

  /**
   * Product exchange (SRS §29 extension): return items from an existing invoice and buy
   * replacement products in one atomic transaction. Reuses the return path for the
   * reversal side and the sale path's shared helpers for the replacement side, so stock,
   * employee due, cash and the ledger stay consistent with pure returns and pure sales.
   *
   *  - Returned goods behave exactly as a sales return: revenue, VAT and COGS reverse;
   *    the invoice's open due is reversed first (same rule as a pure return), the rest
   *    becomes an in-kind credit that pays for the replacement.
   *  - Damaged returned goods never re-enter sellable stock (DR Inventory Loss).
   *  - Replacement lines price and cost at today's product master and today's weighted
   *    average, create a linked COMPLETED SalesInvoice, and respect lot selection.
   *  - Net difference = exchangeDelta (replacement total − returned total) + due reversed
   *    on the original invoice. Positive = customer tenders / takes new credit;
   *    negative = customer is refunded via CASH or BANK. Zero = no cash movement.
   */
  async createExchange(user: AuthUser, dto: ExchangeInput) {
    assertBranch(user, dto.branchId ?? '');
    if (dto.idempotencyKey) {
      const existing = await this.dataSource.getRepository(SalesInvoice).findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing?.exchangedFromReturnId) {
        return this.findReturn(user, existing.exchangedFromReturnId);
      }
    }
    try {
      return await this.dataSource.transaction((m) => this.createExchangeInTransaction(m, user, dto));
    } catch (err) {
      const constraint = (err as { driverError?: { constraint?: string } }).driverError?.constraint;
      if (err instanceof QueryFailedError && constraint === 'uq_sales_invoices_idem' && dto.idempotencyKey) {
        const existing = await this.dataSource.getRepository(SalesInvoice).findOneOrFail({ where: { idempotencyKey: dto.idempotencyKey } });
        if (!existing.exchangedFromReturnId) {
          throw conflict('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different operation');
        }
        return this.findReturn(user, existing.exchangedFromReturnId);
      }
      throw err;
    }
  }

  private async createExchangeInTransaction(m: EntityManager, user: AuthUser, dto: ExchangeInput) {
    if (!dto.returnedItems?.length) throw badRequest('VALIDATION_ERROR', 'At least one returned item is required');
    if (!dto.replacementItems?.length) throw badRequest('VALIDATION_ERROR', 'At least one replacement item is required');
    if (new Set(dto.returnedItems.map((i) => i.invoiceItemId)).size !== dto.returnedItems.length) {
      throw badRequest('DUPLICATE_LINES', 'Duplicate returned lines');
    }
    const originalFound = await m.findOne(SalesInvoice, { where: { id: dto.invoiceId }, select: { id: true, branchId: true, employeeId: true } });
    if (!originalFound) throw notFound('Sales invoice');
    assertBranch(user, originalFound.branchId);

    // Locks: credit account → both invoices → stocks (same order as sale and return).
    const account = await this.credit.lockAccount(m, originalFound.employeeId);
    const inv = await m.createQueryBuilder(SalesInvoice, 's').setLock('pessimistic_write').where('s.id = :id', { id: dto.invoiceId }).getOneOrFail();
    if (inv.status === 'CANCELLED' || inv.status === 'RETURNED') {
      throw conflict('INVALID_STATUS', `Invoice is already ${inv.status.toLowerCase()}`);
    }
    const branch = await m.findOneOrFail(Branch, { where: { id: inv.branchId } });
    const day = await this.day.requireOpenDay(m, branch.id);
    const window = Number(await this.settings.get('sales.return_window_days'));
    if (window > 0 && day.businessDate > addDays(inv.businessDate, window)) {
      throw conflict('RETURN_WINDOW_EXPIRED', `Returns are accepted within ${window} days of sale`);
    }
    const employee = await m.findOneOrFail(Employee, { where: { id: inv.employeeId } });
    if (employee.status !== 'ACTIVE') throw conflict('EMPLOYEE_INACTIVE', 'This employee is inactive');

    const invItems = await m.find(SalesInvoiceItem, { where: { invoiceId: inv.id }, order: { lineNo: 'ASC' } });

    // --- RETURN SIDE -------------------------------------------------------
    const returned: { item: SalesInvoiceItem; quantity: Decimal; condition: ReturnItemCondition }[] = dto.returnedItems.map((r) => {
      const item = invItems.find((i) => i.id === r.invoiceItemId);
      if (!item) throw badRequest('INVALID_ITEM', 'Returned line does not belong to this invoice');
      const quantity = D(r.quantity);
      const remaining = D(item.quantity).minus(D(item.returnedQuantity));
      if (quantity.lessThanOrEqualTo(0) || quantity.greaterThan(remaining)) {
        throw conflict('RETURN_EXCEEDS_SOLD', `Return quantity for ${item.productName} exceeds the remaining ${qty(remaining)}`);
      }
      const condition: ReturnItemCondition = r.condition ?? 'SELLABLE';
      if (!RETURN_ITEM_CONDITIONS.includes(condition)) {
        throw badRequest('INVALID_CONDITION', `Unknown return condition "${r.condition}"`);
      }
      return { item, quantity, condition };
    });

    // --- REPLACEMENT SIDE: validate like a new sale ------------------------
    const replProductIds = dto.replacementItems.map((i) => i.productId);
    const replLineKeys = dto.replacementItems.map((i) => `${i.productId}|${i.lotId ?? ''}`);
    if (new Set(replLineKeys).size !== replLineKeys.length ||
        dto.replacementItems.some((i) => !i.lotId && replProductIds.filter((p) => p === i.productId).length > 1)) {
      throw badRequest('DUPLICATE_LINES', 'A replacement product may appear only once per exchange, unless each line is for a different lot');
    }
    const products = await m.find(Product, { where: { id: In(replProductIds) }, relations: { unit: true } });
    const maxDiscountPct = D(await this.settings.get('sales.max_discount_percent'));
    const replLines = dto.replacementItems.map((item, index) => {
      const product = products.find((p) => p.id === item.productId);
      if (!product) throw notFound('Product');
      if (product.status !== 'ACTIVE') throw conflict('PRODUCT_INACTIVE', `${product.name} is inactive`);
      const quantity = D(item.quantity);
      if (quantity.lessThanOrEqualTo(0)) throw badRequest('INVALID_QUANTITY', `Quantity for ${product.name} must be greater than zero`);
      if (!product.unit!.allowDecimal && !quantity.isInteger()) {
        throw badRequest('INVALID_QUANTITY', `${product.name} is sold in whole ${product.unit!.name} units only`);
      }
      if (item.unitPrice !== undefined && !D(item.unitPrice).equals(D(product.sellingPrice))) {
        throw conflict('PRICE_CHANGED', `The price of ${product.name} has changed to ${product.sellingPrice}`, {
          productId: product.id, currentPrice: product.sellingPrice,
        });
      }
      const calc = computeLine({ quantity, unitPrice: product.sellingPrice, discount: item.discount, taxRate: product.vatRate, mrp: product.mrp });
      if (!D(calc.discount).isZero()) {
        if (!user.can('sales.discount')) throw forbidden('PERMISSION_DENIED', 'Missing permission: sales.discount');
        const limit = D(calc.gross).times(maxDiscountPct).dividedBy(100);
        if (D(calc.discount).greaterThan(limit)) {
          throw conflict('DISCOUNT_EXCEEDS_LIMIT', `Discount on ${product.name} exceeds the allowed ${maxDiscountPct.toString()}%`);
        }
      }
      return { index, product, quantity, calc, lotId: item.lotId };
    });

    // --- Return proportions -----------------------------------------------
    const prior: { invoice_item_id: string; net: string; tax: string; cost: string }[] = await m.query(
      `SELECT ri.invoice_item_id, SUM(ri.net_amount) AS net, SUM(ri.tax_amount) AS tax, SUM(ri.cost_total) AS cost
         FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.return_id
        WHERE r.invoice_id = $1 GROUP BY ri.invoice_item_id`,
      [inv.id],
    );

    const returnId = randomUUID();
    const replacementInvoiceId = randomUUID();
    const returnNo = await this.sequences.documentNo(m, DOC.SALE_RETURN, branch.code, day.businessDate);
    const replacementInvoiceNo = await this.sequences.documentNo(m, DOC.SALE, branch.code, day.businessDate);
    const returnRef = { referenceType: 'SALE_RETURN', referenceId: returnId, referenceNo: returnNo, businessDate: day.businessDate, userId: user.id };
    const replRef = { referenceType: 'SALE', referenceId: replacementInvoiceId, referenceNo: replacementInvoiceNo, businessDate: day.businessDate, userId: user.id };

    // Lock BOTH return and replacement products' stocks together (deduped, sorted inside lockStocks).
    const stockProductIds = [...new Set([...returned.map((r) => r.item.productId), ...replLines.map((l) => l.product.id)])];
    const stocks = await this.inventory.lockStocks(m, branch.id, stockProductIds);

    // Stock-in returned goods (sellable to original lot; damaged → Inventory Loss, not restocked).
    const returnedRows: SalesReturnItem[] = [];
    let damagedCost = D(0);
    for (const { item, quantity, condition } of returned) {
      const p = prior.find((x) => x.invoice_item_id === item.id);
      const net = proportion(item.netAmount, item.quantity, quantity, item.returnedQuantity, p?.net);
      const tax = proportion(item.taxAmount, item.quantity, quantity, item.returnedQuantity, p?.tax);
      const costTotal = proportion(item.cogsAmount, item.quantity, quantity, item.returnedQuantity, p?.cost);
      if (condition === 'SELLABLE') {
        const lotId = item.lotId ?? (await this.inventory.defaultLot(m, item.productId)).id;
        await this.inventory.stockIn(
          m, stocks.get(item.productId)!,
          { branchId: branch.id, productId: item.productId, type: 'SALE_RETURN', ...returnRef },
          quantity, costTotal, lotId,
        );
      } else {
        damagedCost = damagedCost.plus(costTotal);
      }
      returnedRows.push(m.create(SalesReturnItem, {
        returnId, invoiceItemId: item.id, productId: item.productId, quantity: qty(quantity), netAmount: net.toFixed(2),
        taxAmount: tax.toFixed(2), lineTotal: net.plus(tax).toFixed(2), unitCost: item.unitCost, costTotal: costTotal.toFixed(2),
        condition,
      }));
      item.returnedQuantity = qty(D(item.returnedQuantity).plus(quantity));
      await m.update(SalesInvoiceItem, item.id, { returnedQuantity: item.returnedQuantity });
    }
    const returnedNet = sum(returnedRows.map((r) => r.netAmount));
    const returnedTax = sum(returnedRows.map((r) => r.taxAmount));
    const returnedCost = sum(returnedRows.map((r) => r.costTotal));
    const sellableCost = returnedCost.minus(damagedCost);
    const returnedTotal = returnedNet.plus(returnedTax);

    // Stock-out replacement goods (new weighted-average cost, lot selection).
    const blockExpired = !!(await this.settings.get('inventory.block_expired_sales'));
    const replItemRows: SalesInvoiceItem[] = [];
    for (const line of replLines) {
      const lot = await this.inventory.saleLot(m, branch.id, line.product, line.quantity, line.lotId, day.businessDate, blockExpired);
      const out = await this.inventory.stockOut(
        m, stocks.get(line.product.id)!,
        { branchId: branch.id, productId: line.product.id, type: 'SALE', ...replRef },
        line.quantity, line.product.name, { lotId: lot.lotId },
      );
      const taxed = !D(line.calc.tax).isZero() || !D(line.product.vatRate).isZero();
      replItemRows.push(m.create(SalesInvoiceItem, {
        invoiceId: replacementInvoiceId, lineNo: line.index + 1, productId: line.product.id, sku: line.product.sku, productName: line.product.name,
        unitCode: line.product.unit!.shortCode, lotId: lot.lotId, lotNo: lot.lotNo, lotExpiry: lot.expiryDate,
        quantity: qty(line.quantity), mrp: line.product.mrp, unitPrice: line.product.sellingPrice,
        discount: line.calc.discount, netAmount: line.calc.net,
        taxType: taxed ? line.product.taxType : null, taxRate: line.product.vatRate, taxAmount: line.calc.tax,
        lineTotal: line.calc.total, unitCost: out.unitCost, cogsAmount: out.totalCost, returnedQuantity: '0',
      }));
    }
    const replSubtotal = sum(replLines.map((l) => l.calc.gross));
    const replDiscountTotal = sum(replLines.map((l) => l.calc.discount));
    const replNet = sum(replLines.map((l) => l.calc.net));
    const replTax = sum(replLines.map((l) => l.calc.tax));
    const replSavings = sum(replLines.map((l) => l.calc.savings));
    const replTotal = replNet.plus(replTax);
    const replCogs = sum(replItemRows.map((r) => r.cogsAmount));

    if (replTotal.lessThanOrEqualTo(0)) throw badRequest('INVALID_TOTAL', 'Replacement total must be greater than zero');
    if (returnedTotal.lessThanOrEqualTo(0)) throw badRequest('INVALID_TOTAL', 'Returned total must be greater than zero');

    if (dto.expectedReturnedTotal !== undefined && !D(dto.expectedReturnedTotal).equals(returnedTotal)) {
      throw conflict('TOTAL_CHANGED', `Returned value is now ${money(returnedTotal)}`, {
        returnedTotal: money(returnedTotal), expectedReturnedTotal: money(dto.expectedReturnedTotal),
      });
    }
    if (dto.expectedReplacementTotal !== undefined && !D(dto.expectedReplacementTotal).equals(replTotal)) {
      throw conflict('TOTAL_CHANGED', `Replacement value is now ${money(replTotal)}`, {
        replacementTotal: money(replTotal), expectedReplacementTotal: money(dto.expectedReplacementTotal),
      });
    }

    // --- Due reversal (same policy as pure return) -------------------------
    const dueReversal = Decimal.min(
      returnedTotal, D(inv.dueAmount).minus(D(inv.dueReversed)), D(account.currentDue), await returnReversalCapacity(m, inv.id),
    );
    const storeCredit = returnedTotal.minus(dueReversal);
    const exchangeDelta = replTotal.minus(returnedTotal);
    // Net the customer owes the shop (positive) or the shop owes the customer (negative).
    // Derivation: tendersIn + replacementDue − refundOut must equal exchangeDelta + dueReversal.
    const netCustomerPays = exchangeDelta.plus(dueReversal);

    // --- Settlement planning ----------------------------------------------
    const additionalPayments = dto.additionalPayments ?? [];
    const refundCode = dto.refundPaymentMethodCode;
    const useCredit = !!dto.useEmployeeCreditForDelta;

    const methods = await loadPaymentMethods(m, [
      ...additionalPayments.map((p) => p.paymentMethodCode),
      ...(refundCode ? [refundCode] : []),
    ]);
    const tenderList = additionalPayments.map((p) => ({ ...p, method: methods.get(p.paymentMethodCode)! }));
    for (const t of tenderList) {
      if (t.method.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Employee due is not a tender; use the employee-credit flag');
      if (D(t.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Payment amounts must be greater than zero');
    }
    const tenderIn = sum(tenderList.map((t) => t.amount));

    let newReplacementDue = D(0);
    let refundAmount = D(0);
    const dueMethod = await m.findOneOrFail(PaymentMethod, { where: { type: 'EMPLOYEE_DUE' } });
    const activeDueMethod = dueMethod.status === 'ACTIVE' ? dueMethod : null;
    if (netCustomerPays.greaterThan(0)) {
      // Customer owes (replacement > store credit).
      const remainder = netCustomerPays.minus(tenderIn);
      if (remainder.greaterThan(0)) {
        if (!useCredit) {
          throw conflict('UNDERPAYMENT', 'Additional tenders do not cover the exchange difference', {
            netCustomerPays: money(netCustomerPays), tendered: money(tenderIn), shortBy: money(remainder),
          });
        }
        if (!activeDueMethod) {
          throw conflict('CREDIT_NOT_AVAILABLE', 'Credit sales are not enabled; the exchange must be paid in full', { shortBy: money(remainder) });
        }
        newReplacementDue = remainder;
      } else if (remainder.lessThan(0)) {
        throw conflict('OVERPAYMENT', 'Tendered amount exceeds the exchange difference', {
          netCustomerPays: money(netCustomerPays), tendered: money(tenderIn), overBy: money(remainder.abs()),
        });
      }
    } else if (netCustomerPays.lessThan(0)) {
      // Shop refunds.
      if (tenderIn.greaterThan(0)) {
        throw badRequest('INVALID_PAYMENTS', 'Do not tender additional cash when the replacement is cheaper; use the refund method only');
      }
      if (useCredit) throw badRequest('INVALID_SETTLEMENT', 'Employee credit cannot absorb a refund; choose a cash or bank refund method');
      if (!refundCode) throw badRequest('REFUND_METHOD_REQUIRED', 'Choose a refund method for the exchange difference');
      refundAmount = netCustomerPays.abs();
    } else {
      // Zero net: no settlement.
      if (tenderIn.greaterThan(0)) throw badRequest('INVALID_PAYMENTS', 'No payment is needed for an even exchange');
    }

    // Replacement invoice's paidAmount/dueAmount: tenders+credit cover the exchange delta plus
    // the dueReversal (which the customer "returned" to the shop by giving back credit goods).
    // From the replacement invoice's own perspective, what is paid is the whole replacement
    // minus any new due.
    const replPaid = replTotal.minus(newReplacementDue);

    // --- Build the ONE consolidated balanced journal -----------------------
    const lines: JournalLineInput[] = [
      // Return side
      { key: 'SALES_RETURNS', debit: returnedNet, description: inv.invoiceNo },
      { key: 'VAT_PAYABLE', debit: returnedTax, description: inv.invoiceNo },
      ...(sellableCost.greaterThan(0) ? [{ key: 'INVENTORY' as const, debit: sellableCost, description: returnNo }] : []),
      ...(damagedCost.greaterThan(0) ? [{ key: 'INVENTORY_LOSS' as const, debit: damagedCost, description: `${returnNo} (damaged)` }] : []),
      { key: 'COGS', credit: returnedCost, description: returnNo },
      // Replacement side
      { key: 'COGS', debit: replCogs, description: replacementInvoiceNo },
      { key: 'INVENTORY', credit: replCogs, description: replacementInvoiceNo },
      { key: 'SALES_REVENUE', credit: replNet, description: replacementInvoiceNo },
      { key: 'VAT_PAYABLE', credit: replTax, description: replacementInvoiceNo },
    ];
    // Due reversal on original invoice.
    if (dueReversal.greaterThan(0)) {
      await this.credit.apply(m, {
        employeeId: inv.employeeId, branchId: branch.id, amount: dueReversal.negated(), type: 'SALE_RETURN', ...returnRef,
        remarks: dto.reason, invoiceId: inv.id,
      });
      lines.push({ key: 'EMPLOYEE_RECEIVABLE', credit: dueReversal, description: inv.invoiceNo });
    }
    // Settlement side.
    const paymentRows: Partial<SalesPayment>[] = [];
    let cashSessionId: string | null = null;
    for (const t of tenderList) {
      lines.push({ accountId: settlementAccount(t.method), debit: t.amount, description: `Exchange tender ${t.method.name}` });
      paymentRows.push({
        invoiceId: replacementInvoiceId, paymentMethodId: t.method.id, amount: money(t.amount),
        tendered: t.method.type === 'CASH' ? money(t.amount) : null, reference: t.reference ?? null,
      });
      if (t.method.type === 'CASH') {
        cashSessionId = await this.cash.record(m, user, {
          branchId: branch.id, businessDate: day.businessDate, direction: 'IN', amount: t.amount,
          sourceType: 'SALE_EXCHANGE', sourceId: replacementInvoiceId, referenceNo: replacementInvoiceNo,
          description: `Exchange tender for ${inv.invoiceNo}`,
        });
      }
    }
    if (newReplacementDue.greaterThan(0)) {
      await this.credit.apply(m, {
        employeeId: inv.employeeId, branchId: branch.id, amount: newReplacementDue, type: 'DUE_SALE',
        ...replRef, enforceLimit: true,
      });
      lines.push({ key: 'EMPLOYEE_RECEIVABLE', debit: newReplacementDue, description: `${employee.employeeCode} ${employee.name}` });
      paymentRows.push({
        invoiceId: replacementInvoiceId, paymentMethodId: activeDueMethod!.id, amount: money(newReplacementDue), tendered: null, reference: null,
      });
    }
    const refundRows: Partial<SalesReturnRefund>[] = [];
    if (dueReversal.greaterThan(0)) {
      refundRows.push({ returnId, paymentMethodId: dueMethod.id, amount: money(dueReversal) });
    }
    let refundViaDueAdjustment = false;
    if (refundAmount.greaterThan(0)) {
      const refundMethod = methods.get(refundCode!)!;
      if (refundMethod.type === 'EMPLOYEE_DUE') {
        // Policy P3: refund by reducing the employee's existing due. Requires employee_due.adjust
        // and sufficient current due (after any dueReversal above already reduced it). Posts a
        // normal credit-adjustment entry — no cash or bank movement. Never applies the same
        // return value twice: the dueReversal already consumed the invoice-tied credit; this
        // reduction is only for the net remainder.
        if (!user.can('employee_due.adjust')) {
          throw forbidden('PERMISSION_DENIED', 'Missing permission: employee_due.adjust');
        }
        // After dueReversal, the employee's current due is lower by dueReversal — check against
        // the remaining amount they still owe. The credit service also protects with DUE_OVERPAYMENT
        // at commit, but we fail early with a clearer code.
        // Only this branch's open invoices can absorb it: the refund never settles another branch's due.
        const dueAfterReversal = Decimal.min(D(account.currentDue).minus(dueReversal), D(await openInvoiceDue(m, inv.employeeId, branch.id)));
        if (dueAfterReversal.lessThan(refundAmount)) {
          throw conflict('INSUFFICIENT_EMPLOYEE_DUE', 'The employee does not have enough outstanding due for a credit-adjustment refund', {
            refundAmount: money(refundAmount), employeeDueAvailable: money(dueAfterReversal),
          });
        }
        await this.credit.apply(m, {
          employeeId: inv.employeeId, branchId: branch.id, amount: refundAmount.negated(), type: 'ADJUSTMENT',
          settleBranchId: branch.id, allowUnlinked: false, ...returnRef, remarks: dto.reason ? `Exchange refund via credit: ${dto.reason}` : `Exchange refund via credit for ${inv.invoiceNo}`,
        });
        lines.push({ key: 'EMPLOYEE_RECEIVABLE', credit: refundAmount, description: `Credit refund ${returnNo}` });
        refundRows.push({ returnId, paymentMethodId: refundMethod.id, amount: money(refundAmount) });
        refundViaDueAdjustment = true;
      } else {
        lines.push({ accountId: settlementAccount(refundMethod), credit: refundAmount, description: `Refund ${returnNo}` });
        refundRows.push({ returnId, paymentMethodId: refundMethod.id, amount: money(refundAmount) });
        if (refundMethod.type === 'CASH') {
          cashSessionId = await this.cash.record(m, user, {
            branchId: branch.id, businessDate: day.businessDate, direction: 'OUT', amount: refundAmount,
            sourceType: 'SALE_REFUND', sourceId: returnId, referenceNo: returnNo,
            description: `Exchange refund for ${inv.invoiceNo}`, fallbackSessionId: inv.cashSessionId,
          });
        }
      }
    }

    await this.journal.post(m, {
      branch, ...returnRef, createdBy: user.id,
      description: `Sales exchange ${returnNo} — ${inv.invoiceNo} ⇆ ${replacementInvoiceNo}`,
      lines,
    });

    // --- Persist records ---------------------------------------------------
    const fullyReturned = invItems.every((i) => D(i.returnedQuantity).equals(D(i.quantity)));
    const status = fullyReturned ? 'RETURNED' : 'PARTIALLY_RETURNED';
    await m.update(SalesInvoice, inv.id, {
      status,
      returnedTotal: money(D(inv.returnedTotal).plus(returnedTotal)),
      dueReversed: money(D(inv.dueReversed).plus(dueReversal)),
    });

    await m.insert(SalesInvoice, {
      id: replacementInvoiceId, invoiceNo: replacementInvoiceNo, branchId: branch.id, employeeId: inv.employeeId,
      salesmanId: user.id, cashSessionId, status: 'COMPLETED',
      subtotal: money(replSubtotal), discountTotal: money(replDiscountTotal), taxTotal: money(replTax), total: money(replTotal),
      paidAmount: money(replPaid), dueAmount: money(newReplacementDue), changeAmount: '0', savingsTotal: money(replSavings),
      cogsTotal: money(replCogs), returnedTotal: '0', dueReversed: '0', dueSettled: '0',
      businessDate: day.businessDate, idempotencyKey: dto.idempotencyKey ?? null,
      remarks: dto.reason ? `Exchange for ${inv.invoiceNo}: ${dto.reason}` : `Exchange for ${inv.invoiceNo}`,
      exchangedFromReturnId: returnId,
    });
    await m.insert(SalesInvoiceItem, replItemRows);
    // The returned-value credit is persisted as a payment on the replacement invoice via a
    // virtual EXCHANGE_CREDIT line only if the shop configured such a method; without it,
    // the paid portion is simply what the invoice totals indicate against total − new due.
    // Here we record only the tenders and the new employee due; the balance is covered
    // in-kind by the return side, which the ledger already proves (debits = credits).
    if (paymentRows.length) await m.insert(SalesPayment, paymentRows);

    await m.insert(SalesReturn, {
      id: returnId, returnNo, invoiceId: inv.id, branchId: branch.id, employeeId: inv.employeeId, kind: 'EXCHANGE',
      reason: dto.reason ?? null,
      netTotal: money(returnedNet), taxTotal: money(returnedTax), total: money(returnedTotal), costTotal: money(returnedCost),
      exchangeTotal: money(replTotal), differenceAmount: money(exchangeDelta), replacementInvoiceId,
      businessDate: day.businessDate, cashSessionId, createdBy: user.id,
    });
    await m.insert(SalesReturnItem, returnedRows);
    if (refundRows.length) await m.insert(SalesReturnRefund, refundRows);

    await this.audit.log(m, user, {
      action: 'SALE_EXCHANGED', module: 'sales', branchId: branch.id,
      entityType: 'sales_return', entityId: returnId, reference: returnNo,
      before: { invoiceNo: inv.invoiceNo, status: inv.status },
      after: {
        status, returnedTotal: money(returnedTotal), replacementTotal: money(replTotal), difference: money(exchangeDelta),
        dueReversed: money(dueReversal), newReplacementDue: money(newReplacementDue), refund: money(refundAmount),
        refundMethod: refundAmount.greaterThan(0) ? (refundViaDueAdjustment ? 'EMPLOYEE_DUE_ADJUSTMENT' : (refundCode ?? null)) : null,
        replacementInvoiceNo,
      },
      remarks: dto.reason ?? null,
    });
    return this.findReturn(user, returnId, m);
  }

  /** Live credit position shown at the POS while building a sale. */
  async creditCheck(employeeId: string) {
    const acc = await this.dataSource.getRepository(EmployeeCreditAccount).findOne({ where: { employeeId } });
    if (!acc) throw notFound('Employee');
    return { creditLimit: money(acc.creditLimit), currentDue: money(acc.currentDue) };
  }
}
