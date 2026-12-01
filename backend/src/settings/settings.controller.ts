import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { IsDefined, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { Account } from '../accounting/entities.js';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { changedFields, listMaster } from '../common/crud.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, PageQueryDto, paginate } from '../common/pagination.js';
import { trim } from '../common/validators.js';
import { env } from '../config/env.js';
import { AuditLog } from '../core/entities.js';
import { AuditService, SETTING_DEFAULTS, SettingKey, SettingsService } from '../core/core.services.js';
import { ExpenseCategory } from '../expenses/entities.js';
import { PaymentMethod, PAYMENT_METHOD_TYPES } from '../sales/entities.js';

class SetSettingDto {
  @IsDefined() value: unknown;
}
class CreatePaymentMethodDto {
  @Matches(/^[A-Z0-9_]{2,30}$/, { message: 'code must be 2-30 upper-case letters, digits or underscores' }) code: string;
  @IsString() @MinLength(2) @MaxLength(80) @trim() name: string;
  @IsIn(PAYMENT_METHOD_TYPES) type: string;
  @IsOptional() @IsUUID() accountId?: string;
}
class UpdatePaymentMethodDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) @trim() name?: string;
  @IsOptional() @IsUUID() accountId?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class CreateExpenseCategoryDto {
  @IsString() @MinLength(2) @MaxLength(100) @trim() name: string;
  @IsUUID() accountId: string;
}
class UpdateExpenseCategoryDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(100) @trim() name?: string;
  @IsOptional() @IsUUID() accountId?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class AuditQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsString() @MaxLength(40) module?: string;
  @IsOptional() @IsString() @MaxLength(60) action?: string;
  @IsOptional() @IsUUID() userId?: string;
}

@Controller()
export class SettingsController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  // ---- System settings ------------------------------------------------------
  @Get('settings') @Permissions('settings.view')
  all() {
    return this.settings.all();
  }

  @Put('settings/:key') @Permissions('settings.manage')
  async set(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() dto: SetSettingDto) {
    if (!(key in SETTING_DEFAULTS)) throw notFound('Setting');
    const k = key as SettingKey;
    const def = SETTING_DEFAULTS[k].value;
    let value = dto.value;
    if (typeof def === 'number') {
      value = Number(value);
      if (!Number.isFinite(value as number) || (value as number) < 0) throw badRequest('VALIDATION_ERROR', 'Value must be a non-negative number');
      if (k.endsWith('percent') || k.endsWith('percentage')) {
        if ((value as number) > 100) throw badRequest('VALIDATION_ERROR', 'Percentage cannot exceed 100');
      }
    } else if (typeof def === 'boolean') {
      if (typeof value !== 'boolean') throw badRequest('VALIDATION_ERROR', 'Value must be true or false');
    } else if (typeof value !== 'string' || value.length > 300) {
      throw badRequest('VALIDATION_ERROR', 'Value must be text up to 300 characters');
    }
    const before = await this.settings.get(k);
    await this.dataSource.transaction(async (m) => {
      await this.settings.set(m, k, value, user.id);
      await this.audit.log(m, user, {
        action: 'SETTING_CHANGED', module: 'settings', entityType: 'setting', reference: k,
        before: { value: before }, after: { value },
      });
    });
    this.settings.invalidate();
    return { key: k, value };
  }

  // ---- Payment methods (SRS §27) --------------------------------------------
  @Get('payment-methods')
  paymentMethods(@Query('status') status?: string) {
    return this.dataSource.getRepository(PaymentMethod).find({
      where: status ? { status } : {},
      relations: { account: true },
      order: { createdAt: 'ASC' },
    });
  }

  private async postableAccount(accountId: string) {
    const acc = await this.dataSource.getRepository(Account).findOne({ where: { id: accountId } });
    if (!acc || acc.isGroup || acc.status !== 'ACTIVE') throw badRequest('INVALID_ACCOUNT', 'Select an active, postable account');
    return acc;
  }

  @Post('payment-methods') @Permissions('settings.manage')
  async createPaymentMethod(@CurrentUser() user: AuthUser, @Body() dto: CreatePaymentMethodDto) {
    if (dto.type === 'EMPLOYEE_DUE') throw conflict('NOT_ALLOWED', 'The Employee Due method is built in and cannot be duplicated');
    if (!dto.accountId) throw badRequest('VALIDATION_ERROR', 'accountId is required');
    const acc = await this.postableAccount(dto.accountId);
    if (acc.accountType !== 'ASSET') throw badRequest('INVALID_ACCOUNT', 'A payment method must settle into an asset account');
    return this.dataSource.transaction(async (m) => {
      const pm = await m.save(m.create(PaymentMethod, { ...dto, status: 'ACTIVE', createdBy: user.id }));
      await this.audit.log(m, user, {
        action: 'PAYMENT_METHOD_CREATED', module: 'settings', entityType: 'payment_method', entityId: pm.id, reference: pm.code, after: dto,
      });
      return pm;
    });
  }

  @Patch('payment-methods/:id') @Permissions('settings.manage')
  async updatePaymentMethod(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePaymentMethodDto) {
    const pm = await this.dataSource.getRepository(PaymentMethod).findOne({ where: { id } });
    if (!pm) throw notFound('Payment method');
    if (pm.type === 'EMPLOYEE_DUE' && (dto.accountId || dto.status === 'INACTIVE')) {
      throw conflict('NOT_ALLOWED', 'The Employee Due method cannot be remapped or deactivated');
    }
    if (dto.accountId) await this.postableAccount(dto.accountId);
    const diff = changedFields(pm, dto);
    if (diff) {
      await this.dataSource.transaction(async (m) => {
        await m.update(PaymentMethod, id, { ...dto, updatedBy: user.id });
        await this.audit.log(m, user, {
          action: 'PAYMENT_METHOD_UPDATED', module: 'settings', entityType: 'payment_method', entityId: id, reference: pm.code, ...diff,
        });
      });
    }
    return this.dataSource.getRepository(PaymentMethod).findOneOrFail({ where: { id }, relations: { account: true } });
  }

  // ---- Expense categories (SRS §31) -----------------------------------------
  @Get('expense-categories')
  expenseCategories(@Query() q: PageQueryDto) {
    return listMaster(this.dataSource.getRepository(ExpenseCategory), q, {
      searchColumns: ['name'], orderBy: 'name',
      customise: (qb) => qb.leftJoinAndSelect('t.account', 'a'),
    });
  }

  @Post('expense-categories') @Permissions('settings.manage')
  async createExpenseCategory(@CurrentUser() user: AuthUser, @Body() dto: CreateExpenseCategoryDto) {
    const acc = await this.postableAccount(dto.accountId);
    if (acc.accountType !== 'EXPENSE') throw badRequest('INVALID_ACCOUNT', 'Expense categories must map to an expense account');
    return this.dataSource.transaction(async (m) => {
      const cat = await m.save(m.create(ExpenseCategory, { ...dto, status: 'ACTIVE', createdBy: user.id }));
      await this.audit.log(m, user, {
        action: 'EXPENSE_CATEGORY_CREATED', module: 'settings', entityType: 'expense_category', entityId: cat.id, reference: cat.name, after: dto,
      });
      return cat;
    });
  }

  @Patch('expense-categories/:id') @Permissions('settings.manage')
  async updateExpenseCategory(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseCategoryDto) {
    const cat = await this.dataSource.getRepository(ExpenseCategory).findOne({ where: { id } });
    if (!cat) throw notFound('Expense category');
    if (dto.accountId) {
      const acc = await this.postableAccount(dto.accountId);
      if (acc.accountType !== 'EXPENSE') throw badRequest('INVALID_ACCOUNT', 'Expense categories must map to an expense account');
    }
    const diff = changedFields(cat, dto);
    if (diff) {
      await this.dataSource.transaction(async (m) => {
        await m.update(ExpenseCategory, id, { ...dto, updatedBy: user.id });
        await this.audit.log(m, user, {
          action: 'EXPENSE_CATEGORY_UPDATED', module: 'settings', entityType: 'expense_category', entityId: id, reference: cat.name, ...diff,
        });
      });
    }
    return this.dataSource.getRepository(ExpenseCategory).findOneOrFail({ where: { id }, relations: { account: true } });
  }

  // ---- Audit trail (SRS §47) -------------------------------------------------
  @Get('audit-logs') @Permissions('audit_logs.view')
  auditLogs(@CurrentUser() user: AuthUser, @Query() q: AuditQueryDto) {
    const qb = this.dataSource.getRepository(AuditLog).createQueryBuilder('a');
    if (q.branchId) qb.andWhere('a.branch_id = :b', { b: q.branchId });
    else if (!user.allBranches) qb.andWhere('(a.branch_id IS NULL OR a.branch_id IN (:...ids))', { ids: user.branchIds.length ? user.branchIds : ['00000000-0000-0000-0000-000000000000'] });
    if (q.module) qb.andWhere('a.module = :m', { m: q.module });
    if (q.action) qb.andWhere('a.action = :ac', { ac: q.action });
    if (q.userId) qb.andWhere('a.user_id = :u', { u: q.userId });
    const tz = env().defaultTimezone;
    if (q.from) qb.andWhere('(a.created_at AT TIME ZONE :tz)::date >= :from', { tz, from: q.from });
    if (q.to) qb.andWhere('(a.created_at AT TIME ZONE :tz)::date <= :to', { tz, to: q.to });
    if (q.search) qb.andWhere('(a.reference ILIKE :t OR a.username ILIKE :t OR a.action ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('a.createdAt', 'DESC'), q);
  }
}
