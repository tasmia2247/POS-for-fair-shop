import { Body, Controller, Get, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { AnyPermission, assertPermission, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { changedFields } from '../common/crud.js';
import { D, money } from '../common/decimal.js';
import { conflict, notFound } from '../common/errors.js';
import { likeTerm, PageQueryDto, toPage } from '../common/pagination.js';
import { emptyToNull, IsMoney, IsRate, trim } from '../common/validators.js';
import { AuditService, SettingsService } from '../core/core.services.js';
import { availableCredit, computeCreditLimit, EmployeeCreditService } from '../employee-credit/credit.service.js';
import { computeAllowance } from '../employee-credit/salary-credit.service.js';
import { Branch } from '../organizations/entities.js';
import { Employee, EmployeeCreditAccount } from './entities.js';

const EMPLOYMENT = ['ACTIVE', 'ON_LEAVE', 'RESIGNED', 'TERMINATED'];

class CreateEmployeeDto {
  @Matches(/^[A-Za-z0-9._/-]{1,40}$/, { message: 'employeeCode may contain letters, digits and . _ / - (max 40)' }) employeeCode: string;
  @IsString() @MinLength(2) @MaxLength(150) @trim() name: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(150) company?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) department?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) designation?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsUUID() branchId: string;
  @IsMoney() salaryAmount: string;
  /** Defaults to the configured credit.default_percentage. */
  @IsRate({ optional: true }) creditPercentage?: string;
  /** Salary Credit percentage (0 to disable). Needs employees.salary_credit_edit. */
  @IsRate({ optional: true }) salaryCreditPercentage?: string;
  /** Enable Salary Credit at the POS for this employee. Needs employees.salary_credit_edit. */
  @IsOptional() @IsBoolean() salaryCreditEnabled?: boolean;
  @IsOptional() @IsIn(EMPLOYMENT) employmentStatus?: string;
}
class UpdateEmployeeDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(150) company?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) department?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) designation?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @IsUUID() branchId?: string;
  @IsMoney({ optional: true }) salaryAmount?: string;
  @IsRate({ optional: true }) creditPercentage?: string;
  @IsRate({ optional: true }) salaryCreditPercentage?: string;
  @IsOptional() @IsBoolean() salaryCreditEnabled?: boolean;
  @IsOptional() @IsIn(EMPLOYMENT) employmentStatus?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class EmployeeQueryDto extends PageQueryDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsOptional() @IsIn(['true', 'false']) withDue?: string;
}

@Injectable()
export class EmployeesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly credit: EmployeeCreditService,
  ) {}

  private view(e: Employee) {
    const acc = e.creditAccount;
    return {
      id: e.id, employeeCode: e.employeeCode, name: e.name, company: e.company, department: e.department,
      designation: e.designation, phone: e.phone, branchId: e.branchId, branchName: e.branch?.name,
      salaryAmount: e.salaryAmount, creditPercentage: e.creditPercentage,
      salaryCreditEnabled: e.salaryCreditEnabled, salaryCreditPercentage: e.salaryCreditPercentage,
      salaryCreditMonthlyAllowance: computeAllowance(e.salaryAmount, e.salaryCreditPercentage),
      employmentStatus: e.employmentStatus, status: e.status,
      creditLimit: money(acc?.creditLimit), currentDue: money(acc?.currentDue),
      availableCredit: availableCredit(acc?.creditLimit, acc?.currentDue),
    };
  }

  async list(q: EmployeeQueryDto) {
    const qb = this.dataSource.getRepository(Employee).createQueryBuilder('e')
      .leftJoinAndSelect('e.creditAccount', 'ca')
      .leftJoinAndSelect('e.branch', 'b');
    if (q.search) qb.andWhere('(e.employee_code ILIKE :t OR e.name ILIKE :t OR e.phone ILIKE :t)', { t: likeTerm(q.search) });
    if (q.status) qb.andWhere('e.status = :s', { s: q.status });
    if (q.branchId) qb.andWhere('e.branch_id = :b', { b: q.branchId });
    if (q.withDue === 'true') qb.andWhere('ca.current_due > 0');
    const [rows, total] = await qb.orderBy('e.employeeCode').skip((q.page - 1) * q.pageSize).take(q.pageSize).getManyAndCount();
    return toPage(rows.map((e) => this.view(e)), total, q);
  }

  async get(id: string) {
    const e = await this.dataSource.getRepository(Employee).findOne({ where: { id }, relations: { creditAccount: true, branch: true } });
    if (!e) throw notFound('Employee');
    return this.view(e);
  }

  async create(user: AuthUser, dto: CreateEmployeeDto) {
    const pct = dto.creditPercentage ?? String(await this.settings.get('credit.default_percentage'));
    if (D(pct).greaterThan(100)) throw conflict('INVALID_PERCENTAGE', 'Credit percentage cannot exceed 100');
    const scPct = dto.salaryCreditPercentage ?? '0';
    if (D(scPct).greaterThan(100)) throw conflict('INVALID_PERCENTAGE', 'Salary Credit percentage cannot exceed 100');
    const scEnabled = dto.salaryCreditEnabled ?? false;
    if ((scEnabled || !D(scPct).isZero()) && !user.can('employees.salary_credit_edit')) {
      assertPermission(user, 'employees.salary_credit_edit');
    }
    return this.dataSource.transaction(async (m) => {
      if (!(await m.findOne(Branch, { where: { id: dto.branchId, status: 'ACTIVE' } }))) throw notFound('Branch');
      if (await m.findOne(Employee, { where: { employeeCode: dto.employeeCode } })) {
        throw conflict('DUPLICATE', `Employee ID ${dto.employeeCode} already exists`);
      }
      const emp = await m.save(
        m.create(Employee, {
          ...dto, creditPercentage: pct, salaryCreditPercentage: scPct, salaryCreditEnabled: scEnabled,
          employmentStatus: dto.employmentStatus ?? 'ACTIVE', status: 'ACTIVE', createdBy: user.id,
        }),
      );
      const creditLimit = computeCreditLimit(dto.salaryAmount, pct);
      await m.insert(EmployeeCreditAccount, { employeeId: emp.id, creditLimit, currentDue: '0' });
      await this.audit.log(m, user, {
        action: 'EMPLOYEE_CREATED', module: 'employees', branchId: emp.branchId, entityType: 'employee', entityId: emp.id,
        reference: emp.employeeCode, after: { ...dto, creditPercentage: pct, creditLimit, salaryCreditPercentage: scPct, salaryCreditEnabled: scEnabled },
      });
      return { id: emp.id };
    });
  }

  async update(user: AuthUser, id: string, dto: UpdateEmployeeDto) {
    if (dto.creditPercentage && D(dto.creditPercentage).greaterThan(100)) {
      throw conflict('INVALID_PERCENTAGE', 'Credit percentage cannot exceed 100');
    }
    if (dto.salaryCreditPercentage && D(dto.salaryCreditPercentage).greaterThan(100)) {
      throw conflict('INVALID_PERCENTAGE', 'Salary Credit percentage cannot exceed 100');
    }
    return this.dataSource.transaction(async (m) => {
      const emp = await m.findOne(Employee, { where: { id } });
      if (!emp) throw notFound('Employee');
      // Re-submitting unchanged credit figures (a normal edit form) is not a credit change.
      const creditChange =
        (dto.salaryAmount !== undefined && !D(dto.salaryAmount).equals(D(emp.salaryAmount))) ||
        (dto.creditPercentage !== undefined && !D(dto.creditPercentage).equals(D(emp.creditPercentage)));
      if (creditChange) assertPermission(user, 'employees.credit_edit');
      const salaryCreditChange =
        (dto.salaryCreditPercentage !== undefined && !D(dto.salaryCreditPercentage).equals(D(emp.salaryCreditPercentage))) ||
        (dto.salaryCreditEnabled !== undefined && dto.salaryCreditEnabled !== emp.salaryCreditEnabled);
      if (salaryCreditChange) assertPermission(user, 'employees.salary_credit_edit');
      if (dto.status === 'INACTIVE' && emp.status !== 'INACTIVE') assertPermission(user, 'employees.delete');
      if (dto.branchId && !(await m.findOne(Branch, { where: { id: dto.branchId, status: 'ACTIVE' } }))) throw notFound('Branch');
      const diff = changedFields(emp, dto);
      if (!diff) return { id };
      await m.update(Employee, id, { ...dto, updatedBy: user.id });
      if (creditChange) {
        const acc = await this.credit.lockAccount(m, id);
        const creditLimit = computeCreditLimit(dto.salaryAmount ?? emp.salaryAmount, dto.creditPercentage ?? emp.creditPercentage);
        if (!D(creditLimit).equals(D(acc.creditLimit))) {
          await m.update(EmployeeCreditAccount, acc.id, { creditLimit });
          await this.audit.log(m, user, {
            action: 'CREDIT_LIMIT_CHANGED', module: 'employees', branchId: emp.branchId, entityType: 'employee', entityId: id,
            reference: emp.employeeCode,
            before: { salaryAmount: emp.salaryAmount, creditPercentage: emp.creditPercentage, creditLimit: money(acc.creditLimit) },
            after: { salaryAmount: dto.salaryAmount ?? emp.salaryAmount, creditPercentage: dto.creditPercentage ?? emp.creditPercentage, creditLimit },
          });
        }
      }
      await this.audit.log(m, user, {
        action: 'EMPLOYEE_UPDATED', module: 'employees', branchId: emp.branchId, entityType: 'employee', entityId: id,
        reference: emp.employeeCode, ...diff,
      });
      return { id };
    });
  }
}

@Controller('employees')
export class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  // Employees are visible to anyone who can sell or collect due: a salesman must be able to
  // find any employee, regardless of the employee's home branch.
  @Get() @AnyPermission('employees.view', 'sales.create', 'employee_due.view')
  list(@Query() q: EmployeeQueryDto) {
    return this.employees.list(q);
  }

  @Get(':id') @AnyPermission('employees.view', 'sales.create', 'employee_due.view')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.employees.get(id);
  }

  @Post() @Permissions('employees.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateEmployeeDto) {
    return this.employees.create(user, dto);
  }

  @Patch(':id') @Permissions('employees.edit')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateEmployeeDto) {
    return this.employees.update(user, id, dto);
  }
}
