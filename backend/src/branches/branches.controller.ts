import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsTimeZone, Matches, MaxLength, MinLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { changedFields } from '../common/crud.js';
import { conflict, notFound } from '../common/errors.js';
import { emptyToNull, trim } from '../common/validators.js';
import { env } from '../config/env.js';
import { AuditService, SettingsService } from '../core/core.services.js';
import { DailyClosing } from '../day-close/entities.js';
import { Branch, BRANCH_TYPES, Organization } from '../organizations/entities.js';

class CreateBranchDto {
  @IsString() @MinLength(2) @MaxLength(150) @trim() name: string;
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'code must be 2-10 upper-case letters or digits' }) code: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @IsString() @MaxLength(40) shopType?: string;
  @IsOptional() @IsIn(BRANCH_TYPES) branchType?: string;
  @IsOptional() @IsTimeZone() timezone?: string;
}
class UpdateBranchDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @IsString() @MaxLength(40) shopType?: string;
  @IsOptional() @IsTimeZone() timezone?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class UpdateOrganizationDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(150) email?: string | null;
}

@Controller()
export class BranchesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  /** Branches the caller may operate in; `scope=all` (with branches.view) lists every branch for administration. */
  @Get('branches')
  async list(@CurrentUser() user: AuthUser, @Query('scope') scope?: string) {
    const qb = this.dataSource.getRepository(Branch).createQueryBuilder('b').orderBy('b.code');
    if (scope === 'all' && user.can('branches.view')) {
      // Administrative listing including inactive branches.
    } else {
      qb.where(`b.status = 'ACTIVE'`);
      if (!user.allBranches) {
        if (user.branchIds.length === 0) return [];
        qb.andWhere('b.id IN (:...ids)', { ids: user.branchIds });
      }
    }
    return qb.getMany();
  }

  @Post('branches') @Permissions('branches.manage')
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateBranchDto) {
    return this.dataSource.transaction(async (m) => {
      const org = await m.findOne(Organization, { where: {}, order: { createdAt: 'ASC' } });
      if (!org) throw notFound('Organization');
      const branch = await m.save(
        m.create(Branch, {
          ...dto, organizationId: org.id, timezone: dto.timezone ?? env().defaultTimezone,
          status: 'ACTIVE', createdBy: user.id,
        }),
      );
      await this.audit.log(m, user, {
        action: 'BRANCH_CREATED', module: 'branches', branchId: branch.id, entityType: 'branch', entityId: branch.id,
        reference: branch.code, after: dto,
      });
      return branch;
    });
  }

  @Patch('branches/:id') @Permissions('branches.manage')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateBranchDto) {
    return this.dataSource.transaction(async (m) => {
      const branch = await m.findOne(Branch, { where: { id } });
      if (!branch) throw notFound('Branch');
      if (dto.status === 'INACTIVE' && (await m.count(DailyClosing, { where: { branchId: id, status: 'OPEN' } })) > 0) {
        throw conflict('DAY_OPEN', 'Close the open business day before deactivating the branch');
      }
      const diff = changedFields(branch, dto);
      if (diff) {
        await m.update(Branch, id, { ...dto, updatedBy: user.id });
        await this.audit.log(m, user, {
          action: 'BRANCH_UPDATED', module: 'branches', branchId: id, entityType: 'branch', entityId: id,
          reference: branch.code, ...diff,
        });
      }
      return m.findOneOrFail(Branch, { where: { id } });
    });
  }

  /** Organization profile plus the receipt footer, needed by every POS terminal for printing. */
  @Get('organization')
  async organization() {
    const org = await this.dataSource.getRepository(Organization).findOne({ where: {}, order: { createdAt: 'ASC' } });
    return { ...org, invoiceFooter: await this.settings.get('invoice.footer_note') };
  }

  @Patch('organization') @Permissions('settings.manage')
  async updateOrganization(@CurrentUser() user: AuthUser, @Body() dto: UpdateOrganizationDto) {
    return this.dataSource.transaction(async (m) => {
      const org = await m.findOne(Organization, { where: {}, order: { createdAt: 'ASC' } });
      if (!org) throw notFound('Organization');
      const diff = changedFields(org, dto);
      if (diff) {
        await m.update(Organization, org.id, dto);
        await this.audit.log(m, user, {
          action: 'ORGANIZATION_UPDATED', module: 'settings', entityType: 'organization', entityId: org.id, ...diff,
        });
      }
      return m.findOneOrFail(Organization, { where: { id: org.id } });
    });
  }
}
