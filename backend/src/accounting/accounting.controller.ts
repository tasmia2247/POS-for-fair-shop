import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { assertBranch, AuthUser, branchScope, CurrentUser, Permissions } from '../auth/auth-user.js';
import { changedFields } from '../common/crud.js';
import { D } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate } from '../common/pagination.js';
import { emptyToNull, IsMoney, trim } from '../common/validators.js';
import { AuditService } from '../core/core.services.js';
import { DayService } from '../day-close/day.service.js';
import { Account, ACCOUNT_TYPES, AccountMapping, JournalEntry, JournalEntryLine } from './entities.js';
import { JournalService } from './journal.service.js';

const UUID_NONE = '00000000-0000-0000-0000-000000000000';

class CreateAccountDto {
  @Matches(/^[A-Za-z0-9.-]{2,20}$/) code: string;
  @IsString() @MinLength(2) @MaxLength(150) @trim() name: string;
  @IsIn(ACCOUNT_TYPES) accountType: string;
  @IsOptional() @emptyToNull() @IsUUID() parentId?: string | null;
  @IsOptional() @IsBoolean() isGroup?: boolean;
  @IsOptional() @IsBoolean() isCashEquivalent?: boolean;
}
class UpdateAccountDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsUUID() parentId?: string | null;
  @IsOptional() @IsBoolean() isCashEquivalent?: boolean;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class SetMappingDto {
  @IsUUID() accountId: string;
}
class ManualLineDto {
  @IsUUID() accountId: string;
  @IsMoney({ optional: true }) debit?: string;
  @IsMoney({ optional: true }) credit?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(300) description?: string | null;
}
class ManualJournalDto {
  @IsUUID() branchId: string;
  @IsString() @MinLength(3) @MaxLength(500) description: string;
  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ManualLineDto) lines: ManualLineDto[];
}
class ReverseDto {
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}
class JournalQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsString() @MaxLength(40) referenceType?: string;
  @IsOptional() @IsUUID() accountId?: string;
}

@Controller('accounting')
export class AccountingController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly journal: JournalService,
    private readonly day: DayService,
    private readonly audit: AuditService,
  ) {}

  // ---- Chart of accounts -----------------------------------------------------
  /** Readable by any signed-in user: account pickers are needed outside the accounting module. */
  @Get('accounts')
  accounts(@Query('status') status?: string) {
    return this.dataSource.getRepository(Account).find({ where: status ? { status } : {}, order: { code: 'ASC' } });
  }

  @Post('accounts') @Permissions('accounting.setup')
  async createAccount(@CurrentUser() user: AuthUser, @Body() dto: CreateAccountDto) {
    if (dto.parentId) {
      const parent = await this.dataSource.getRepository(Account).findOne({ where: { id: dto.parentId } });
      if (!parent) throw notFound('Parent account');
      if (parent.accountType !== dto.accountType) throw badRequest('INVALID_PARENT', 'Parent account must be of the same type');
    }
    return this.dataSource.transaction(async (m) => {
      if (await m.findOne(Account, { where: { code: dto.code } })) throw conflict('DUPLICATE', `Account code ${dto.code} already exists`);
      const acc = await m.save(m.create(Account, { ...dto, isSystem: false, status: 'ACTIVE' }));
      await this.audit.log(m, user, {
        action: 'ACCOUNT_CREATED', module: 'accounting', entityType: 'account', entityId: acc.id, reference: acc.code, after: dto,
      });
      return acc;
    });
  }

  @Patch('accounts/:id') @Permissions('accounting.setup')
  async updateAccount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateAccountDto) {
    const acc = await this.dataSource.getRepository(Account).findOne({ where: { id } });
    if (!acc) throw notFound('Account');
    if (dto.status === 'INACTIVE') {
      const mapped = await this.dataSource.getRepository(AccountMapping).count({ where: { accountId: id } });
      const used: { n: string }[] = await this.dataSource.query(
        `SELECT (SELECT COUNT(*) FROM payment_methods WHERE account_id = $1 AND status = 'ACTIVE')
              + (SELECT COUNT(*) FROM expense_categories WHERE account_id = $1 AND status = 'ACTIVE') AS n`, [id]);
      if (mapped > 0 || Number(used[0].n) > 0) {
        throw conflict('ACCOUNT_IN_USE', 'This account is used by an event mapping, payment method or expense category');
      }
    }
    if (dto.parentId === id) throw badRequest('INVALID_PARENT', 'An account cannot be its own parent');
    const diff = changedFields(acc, dto);
    if (diff) {
      await this.dataSource.transaction(async (m) => {
        await m.update(Account, id, dto);
        await this.audit.log(m, user, {
          action: 'ACCOUNT_UPDATED', module: 'accounting', entityType: 'account', entityId: id, reference: acc.code, ...diff,
        });
      });
    }
    return this.dataSource.getRepository(Account).findOneOrFail({ where: { id } });
  }

  // ---- Event → account mappings (TDS §8) -------------------------------------
  @Get('mappings') @Permissions('accounting.view')
  mappings() {
    return this.dataSource.getRepository(AccountMapping).find({ relations: { account: true }, order: { key: 'ASC' } });
  }

  @Put('mappings/:key') @Permissions('accounting.setup')
  async setMapping(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() dto: SetMappingDto) {
    const mapping = await this.dataSource.getRepository(AccountMapping).findOne({ where: { key }, relations: { account: true } });
    if (!mapping) throw notFound('Account mapping');
    const acc = await this.dataSource.getRepository(Account).findOne({ where: { id: dto.accountId } });
    if (!acc || acc.isGroup || acc.status !== 'ACTIVE') throw badRequest('INVALID_ACCOUNT', 'Select an active, postable account');
    await this.dataSource.transaction(async (m) => {
      await m.update(AccountMapping, key, { accountId: acc.id });
      await this.audit.log(m, user, {
        action: 'ACCOUNT_MAPPING_CHANGED', module: 'accounting', entityType: 'account_mapping', reference: key,
        before: { account: mapping.account?.code }, after: { account: acc.code },
      });
    });
    this.journal.invalidateMappings();
    return { key, accountId: acc.id };
  }

  // ---- Journals ----------------------------------------------------------------
  @Get('journals') @Permissions('accounting.view')
  journals(@CurrentUser() user: AuthUser, @Query() q: JournalQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(JournalEntry).createQueryBuilder('j').leftJoinAndSelect('j.branch', 'b');
    if (scope) qb.andWhere('j.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.referenceType) qb.andWhere('j.reference_type = :rt', { rt: q.referenceType });
    if (q.accountId) qb.andWhere('EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.journal_entry_id = j.id AND l.account_id = :aid)', { aid: q.accountId });
    if (q.from) qb.andWhere('j.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('j.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(j.entry_no ILIKE :t OR j.reference_no ILIKE :t OR j.description ILIKE :t)', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('j.createdAt', 'DESC'), q);
  }

  @Get('journals/:id') @Permissions('accounting.view')
  async journalEntry(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const entry = await this.dataSource.getRepository(JournalEntry).findOne({ where: { id }, relations: { branch: true, lines: { account: true } } });
    if (!entry) throw notFound('Journal entry');
    assertBranch(user, entry.branchId);
    entry.lines!.sort((a, b) => a.lineNo - b.lineNo);
    const reversedBy = await this.dataSource.getRepository(JournalEntry).findOne({ where: { reversesEntryId: id } });
    return { ...entry, reversedBy: reversedBy ? { id: reversedBy.id, entryNo: reversedBy.entryNo } : null };
  }

  /** Manual journal (opening balances, accruals, corrections). Balanced-entry rule enforced. */
  @Post('journals') @Permissions('accounting.journal_create')
  async createJournal(@CurrentUser() user: AuthUser, @Body() dto: ManualJournalDto) {
    assertBranch(user, dto.branchId);
    for (const l of dto.lines) {
      const debit = D(l.debit);
      const credit = D(l.credit);
      if (debit.isZero() === credit.isZero()) throw badRequest('INVALID_LINE', 'Each line needs either a debit or a credit amount');
    }
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const businessDate = await this.day.postingDate(m, branch);
      const entry = await this.journal.post(m, {
        branch, businessDate, referenceType: 'MANUAL', description: dto.description, source: 'MANUAL', createdBy: user.id,
        lines: dto.lines.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, description: l.description ?? undefined })),
      });
      if (!entry) throw badRequest('INVALID_LINE', 'Journal has no amounts');
      await this.audit.log(m, user, {
        action: 'JOURNAL_POSTED', module: 'accounting', branchId: branch.id, entityType: 'journal_entry', entityId: entry.id,
        reference: entry.entryNo, after: { amount: entry.totalAmount, lines: dto.lines.length }, remarks: dto.description,
      });
      return entry;
    });
  }

  /**
   * Posted journals are immutable; a manual entry is corrected by posting its mirror image.
   * System journals are reversed through their source document (return, cancellation…).
   */
  @Post('journals/:id/reverse') @HttpCode(200) @Permissions('accounting.journal_reverse')
  async reverseJournal(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReverseDto) {
    return this.dataSource.transaction(async (m) => {
      const entry = await m.findOne(JournalEntry, { where: { id } });
      if (!entry) throw notFound('Journal entry');
      assertBranch(user, entry.branchId);
      if (entry.source !== 'MANUAL') throw conflict('NOT_REVERSIBLE', 'System journals are reversed through their source transaction');
      if (entry.reversesEntryId) throw conflict('NOT_REVERSIBLE', 'A reversing entry cannot itself be reversed');
      if (await m.findOne(JournalEntry, { where: { reversesEntryId: id } })) throw conflict('ALREADY_REVERSED', 'This journal entry has already been reversed');
      const branch = await this.day.loadBranch(m, entry.branchId);
      const businessDate = await this.day.postingDate(m, branch);
      const lines = await m.find(JournalEntryLine, { where: { journalEntryId: id }, order: { lineNo: 'ASC' } });
      const reversal = await this.journal.post(m, {
        branch, businessDate, referenceType: 'MANUAL_REVERSAL', referenceId: entry.id, referenceNo: entry.entryNo,
        description: `Reversal of ${entry.entryNo}: ${dto.reason}`, source: 'MANUAL', reversesEntryId: entry.id, createdBy: user.id,
        lines: lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit, description: l.description ?? undefined })),
      });
      await this.audit.log(m, user, {
        action: 'JOURNAL_REVERSED', module: 'accounting', branchId: branch.id, entityType: 'journal_entry', entityId: id,
        reference: entry.entryNo, after: { reversalEntryNo: reversal!.entryNo }, remarks: dto.reason,
      });
      return reversal;
    });
  }
}
