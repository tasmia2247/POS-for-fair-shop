import { Body, Controller, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import { JournalService } from '../accounting/journal.service.js';
import { assertBranch, AuthUser, branchScope, CurrentUser, Permissions } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { changedFields } from '../common/crud.js';
import { D, money } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate } from '../common/pagination.js';
import { emptyToNull, IsMoney } from '../common/validators.js';
import { AuditService, DOC, SequenceService, SettingsService } from '../core/core.services.js';
import { CashService, DayService } from '../day-close/day.service.js';
import { loadPaymentMethods, settlementAccount } from '../sales/payment-method.util.js';
import { PaymentMethod } from '../sales/entities.js';
import { Expense, ExpenseCategory } from './entities.js';

const UUID_NONE = '00000000-0000-0000-0000-000000000000';

class CreateExpenseDto {
  @IsUUID() branchId: string;
  @IsUUID() categoryId: string;
  @IsMoney() amount: string;
  @Matches(/^[A-Z0-9_]{2,30}$/) paymentMethodCode: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) description?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
}
class UpdateExpenseDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsMoney({ optional: true }) amount?: string;
  @IsOptional() @Matches(/^[A-Z0-9_]{2,30}$/) paymentMethodCode?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) description?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
}
class ReasonDto {
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}
class ExpenseQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() categoryId?: string;
}

/**
 * Branch expenses (SRS §31): PENDING → APPROVED (posted) | REJECTED; APPROVED → CANCELLED
 * via a reversing journal. Whether approval is needed is a system setting.
 */
@Injectable()
export class ExpensesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly cash: CashService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  private async method(m: EntityManager, code: string): Promise<PaymentMethod> {
    const pm = (await loadPaymentMethods(m, [code])).get(code)!;
    if (pm.type === 'EMPLOYEE_DUE') throw badRequest('INVALID_PAYMENT_METHOD', 'Employee due cannot be used for expenses');
    return pm;
  }

  async create(user: AuthUser, dto: CreateExpenseDto) {
    assertBranch(user, dto.branchId);
    if (D(dto.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Amount must be greater than zero');
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const category = await m.findOne(ExpenseCategory, { where: { id: dto.categoryId, status: 'ACTIVE' } });
      if (!category) throw badRequest('INVALID_CATEGORY', 'Expense category not found or inactive');
      const pm = await this.method(m, dto.paymentMethodCode);
      const expenseNo = await this.sequences.documentNo(m, DOC.EXPENSE, branch.code, businessDateIn(branch.timezone));
      const expense = await m.save(m.create(Expense, {
        expenseNo, branchId: branch.id, categoryId: category.id, amount: money(dto.amount), paymentMethodId: pm.id,
        description: dto.description ?? null, reference: dto.reference ?? null, status: 'PENDING', createdBy: user.id,
      }));
      await this.audit.log(m, user, {
        action: 'EXPENSE_CREATED', module: 'expenses', branchId: branch.id, entityType: 'expense', entityId: expense.id,
        reference: expenseNo, after: { category: category.name, amount: expense.amount, method: pm.code },
      });
      if (!(await this.settings.get('expenses.require_approval')) || user.can('expenses.approve')) {
        await this.post(m, user, expense.id);
      }
      return this.findOne(user, expense.id, m);
    });
  }

  /** Editing is only possible before posting; a posted expense is corrected by cancelling it. */
  async update(user: AuthUser, id: string, dto: UpdateExpenseDto) {
    return this.dataSource.transaction(async (m) => {
      const expense = await m.createQueryBuilder(Expense, 'e').setLock('pessimistic_write').where('e.id = :id', { id }).getOne();
      if (!expense) throw notFound('Expense');
      assertBranch(user, expense.branchId);
      if (expense.status !== 'PENDING') throw conflict('INVALID_STATUS', 'Only a pending expense can be edited. Cancel the posted expense instead.');
      const patch: Partial<Expense> = {};
      if (dto.categoryId) {
        if (!(await m.findOne(ExpenseCategory, { where: { id: dto.categoryId, status: 'ACTIVE' } }))) throw badRequest('INVALID_CATEGORY', 'Expense category not found or inactive');
        patch.categoryId = dto.categoryId;
      }
      if (dto.amount !== undefined) {
        if (D(dto.amount).lessThanOrEqualTo(0)) throw badRequest('INVALID_AMOUNT', 'Amount must be greater than zero');
        patch.amount = money(dto.amount);
      }
      if (dto.paymentMethodCode) patch.paymentMethodId = (await this.method(m, dto.paymentMethodCode)).id;
      if (dto.description !== undefined) patch.description = dto.description;
      if (dto.reference !== undefined) patch.reference = dto.reference;
      const diff = changedFields(expense, patch);
      if (diff) {
        await m.update(Expense, id, patch);
        await this.audit.log(m, user, {
          action: 'EXPENSE_MODIFIED', module: 'expenses', branchId: expense.branchId, entityType: 'expense', entityId: id,
          reference: expense.expenseNo, ...diff,
        });
      }
      return this.findOne(user, id, m);
    });
  }

  private async post(m: EntityManager, user: AuthUser, id: string) {
    const expense = await m.createQueryBuilder(Expense, 'e').setLock('pessimistic_write').where('e.id = :id', { id }).getOne();
    if (!expense) throw notFound('Expense');
    assertBranch(user, expense.branchId);
    if (expense.status !== 'PENDING') throw conflict('INVALID_STATUS', `Expense is already ${expense.status.toLowerCase()}`);
    const branch = await this.day.loadBranch(m, expense.branchId);
    const day = await this.day.requireOpenDay(m, branch.id);
    const category = await m.findOneOrFail(ExpenseCategory, { where: { id: expense.categoryId } });
    const pm = await m.findOneOrFail(PaymentMethod, { where: { id: expense.paymentMethodId } });
    const ref = { referenceType: 'EXPENSE', referenceId: id, referenceNo: expense.expenseNo, businessDate: day.businessDate };
    const cashSessionId = pm.type === 'CASH'
      ? await this.cash.record(m, user, {
          branchId: branch.id, direction: 'OUT', amount: expense.amount, sourceType: 'EXPENSE', sourceId: id,
          referenceNo: expense.expenseNo, businessDate: day.businessDate, description: `${category.name} expense`,
        })
      : null;
    await this.journal.post(m, {
      branch, ...ref, createdBy: user.id, description: `Expense ${expense.expenseNo} — ${category.name}`,
      lines: [
        { accountId: category.accountId, debit: expense.amount, description: expense.description ?? category.name },
        { accountId: settlementAccount(pm), credit: expense.amount, description: pm.name },
      ],
    });
    await m.update(Expense, id, { status: 'APPROVED', expenseDate: day.businessDate, cashSessionId, approvedBy: user.id, approvedAt: new Date() });
    await this.audit.log(m, user, {
      action: 'EXPENSE_POSTED', module: 'expenses', branchId: branch.id, entityType: 'expense', entityId: id,
      reference: expense.expenseNo, after: { amount: expense.amount, category: category.name, date: day.businessDate },
    });
  }

  async approve(user: AuthUser, id: string) {
    return this.dataSource.transaction(async (m) => {
      await this.post(m, user, id);
      return this.findOne(user, id, m);
    });
  }

  async reject(user: AuthUser, id: string, reason: string) {
    return this.dataSource.transaction(async (m) => {
      const expense = await m.createQueryBuilder(Expense, 'e').setLock('pessimistic_write').where('e.id = :id', { id }).getOne();
      if (!expense) throw notFound('Expense');
      assertBranch(user, expense.branchId);
      if (expense.status !== 'PENDING') throw conflict('INVALID_STATUS', `Expense is already ${expense.status.toLowerCase()}`);
      await m.update(Expense, id, { status: 'REJECTED', closedBy: user.id, closedAt: new Date(), closeReason: reason });
      await this.audit.log(m, user, {
        action: 'EXPENSE_REJECTED', module: 'expenses', branchId: expense.branchId, entityType: 'expense', entityId: id,
        reference: expense.expenseNo, remarks: reason,
      });
      return this.findOne(user, id, m);
    });
  }

  /** Reverses a posted expense in the current open day; the original journal stays untouched. */
  async cancel(user: AuthUser, id: string, reason: string) {
    return this.dataSource.transaction(async (m) => {
      const expense = await m.createQueryBuilder(Expense, 'e').setLock('pessimistic_write').where('e.id = :id', { id }).getOne();
      if (!expense) throw notFound('Expense');
      assertBranch(user, expense.branchId);
      if (expense.status !== 'APPROVED') throw conflict('INVALID_STATUS', 'Only a posted expense can be cancelled');
      const branch = await this.day.loadBranch(m, expense.branchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const category = await m.findOneOrFail(ExpenseCategory, { where: { id: expense.categoryId } });
      const pm = await m.findOneOrFail(PaymentMethod, { where: { id: expense.paymentMethodId } });
      if (pm.type === 'CASH') {
        await this.cash.record(m, user, {
          branchId: branch.id, direction: 'IN', amount: expense.amount, sourceType: 'EXPENSE_REVERSAL', sourceId: id,
          referenceNo: expense.expenseNo, businessDate: day.businessDate, description: `Reversal of ${expense.expenseNo}`,
        });
      }
      await this.journal.post(m, {
        branch, businessDate: day.businessDate, referenceType: 'EXPENSE_REVERSAL', referenceId: id, referenceNo: expense.expenseNo,
        createdBy: user.id, description: `Reversal of expense ${expense.expenseNo}: ${reason}`,
        lines: [
          { accountId: settlementAccount(pm), debit: expense.amount, description: pm.name },
          { accountId: category.accountId, credit: expense.amount, description: category.name },
        ],
      });
      await m.update(Expense, id, { status: 'CANCELLED', closedBy: user.id, closedAt: new Date(), closeReason: reason });
      await this.audit.log(m, user, {
        action: 'EXPENSE_CANCELLED', module: 'expenses', branchId: branch.id, entityType: 'expense', entityId: id,
        reference: expense.expenseNo, before: { status: 'APPROVED', amount: expense.amount }, after: { status: 'CANCELLED' }, remarks: reason,
      });
      return this.findOne(user, id, m);
    });
  }

  async list(user: AuthUser, q: ExpenseQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(Expense).createQueryBuilder('e')
      .leftJoinAndSelect('e.category', 'c').leftJoinAndSelect('e.branch', 'b').leftJoinAndSelect('e.paymentMethod', 'pm');
    if (scope) qb.andWhere('e.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.status) qb.andWhere('e.status = :s', { s: q.status });
    if (q.categoryId) qb.andWhere('e.category_id = :c', { c: q.categoryId });
    if (q.from) qb.andWhere('COALESCE(e.expense_date, e.created_at::date) >= :from', { from: q.from });
    if (q.to) qb.andWhere('COALESCE(e.expense_date, e.created_at::date) <= :to', { to: q.to });
    if (q.search) qb.andWhere('(e.expense_no ILIKE :t OR e.description ILIKE :t OR e.reference ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('e.createdAt', 'DESC'), q);
  }

  async findOne(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const e = await m.findOne(Expense, { where: { id }, relations: { category: true, branch: true, paymentMethod: true } });
    if (!e) throw notFound('Expense');
    assertBranch(user, e.branchId);
    return e;
  }
}

@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Get() @Permissions('expenses.view')
  list(@CurrentUser() user: AuthUser, @Query() q: ExpenseQueryDto) {
    return this.expenses.list(user, q);
  }
  @Get(':id') @Permissions('expenses.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.findOne(user, id);
  }
  @Post() @Permissions('expenses.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateExpenseDto) {
    return this.expenses.create(user, dto);
  }
  @Patch(':id') @Permissions('expenses.edit')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.expenses.update(user, id, dto);
  }
  @Post(':id/approve') @HttpCode(200) @Permissions('expenses.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.approve(user, id);
  }
  @Post(':id/reject') @HttpCode(200) @Permissions('expenses.approve')
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.expenses.reject(user, id, dto.reason);
  }
  @Post(':id/cancel') @HttpCode(200) @Permissions('expenses.cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.expenses.cancel(user, id, dto.reason);
  }
}
