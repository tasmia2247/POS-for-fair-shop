import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import type { Response } from 'express';
import { AnyPermission, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { BranchPageQueryDto, PageQueryDto } from '../common/pagination.js';
import { emptyToNull, IsDateOnly, IsMoney } from '../common/validators.js';
import { renderTable, sendFile } from '../exports/export.util.js';
import { DueService } from './due.service.js';

class InvoiceAllocationDto {
  @IsUUID() invoiceId: string;
  @IsMoney() amount: string;
}
class DuePaymentDto {
  /** The collecting branch: only its own invoices can be settled by this payment. */
  @IsUUID() branchId: string;
  @IsMoney() amount: string;
  @Matches(/^[A-Z0-9_]{2,30}$/) paymentMethodCode: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(80) idempotencyKey?: string;
  /** Optional: the branch invoices to settle and how much of each (must add up to the amount). */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => InvoiceAllocationDto) allocations?: InvoiceAllocationDto[];
}
class DueAdjustmentDto {
  @IsUUID() branchId: string;
  /** Signed amount: positive increases due, negative reduces it. */
  @Matches(/^-?\d{1,12}(\.\d{1,2})?$/, { message: 'amount must be a signed amount with up to 2 decimals' }) amount: string;
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsOptional() @IsUUID() contraAccountId?: string;
}
class HrExportDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsDateOnly() periodStart: string;
  @IsDateOnly() periodEnd: string;
  @IsOptional() @IsIn(['csv', 'xlsx']) format?: string;
  @IsOptional() @IsString() @MaxLength(500) remarks?: string;
}
class ConfirmItemDto {
  @IsUUID() employeeId: string;
  @IsMoney() confirmedAmount: string;
  /** Optional invoice-level allocation; otherwise oldest open invoice first. */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => InvoiceAllocationDto) allocations?: InvoiceAllocationDto[];
}
class ConfirmBatchDto {
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ConfirmItemDto) items?: ConfirmItemDto[];
  /** Payroll run / reference the deduction was made under; can be used by one batch only. */
  @IsOptional() @emptyToNull() @IsString() @MinLength(2) @MaxLength(60) payrollReference?: string | null;
}
class LedgerQueryDto extends PageQueryDto {
  @IsOptional() @IsUUID() branchId?: string;
}
class BreakdownQueryDto {
  /** The branch collecting: adds its eligible invoices. */
  @IsOptional() @IsUUID() branchId?: string;
}
class CollectionsQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() employeeId?: string;
}
class OutstandingQueryDto extends PageQueryDto {
  /** Limits the list and totals to employees whose home branch this is. */
  @IsOptional() @IsUUID() branchId?: string;
  @IsOptional() @IsIn(['true', 'false']) withDue?: string;
}

@Controller()
export class DueController {
  constructor(private readonly due: DueService) {}

  /** Employee-wise outstanding due with totals — the Due Collection screen. */
  @Get('employee-due') @AnyPermission('employee_due.view', 'employee_due.collect')
  outstanding(@CurrentUser() user: AuthUser, @Query() q: OutstandingQueryDto) {
    return this.due.outstanding(user, q);
  }

  @Get('employees/:id/credit') @AnyPermission('employee_due.view', 'employee_due.collect', 'sales.create')
  credit(@Param('id', ParseUUIDPipe) id: string) {
    return this.due.creditSummary(id);
  }

  @Get('employees/:id/due-ledger') @Permissions('employee_due.view')
  ledger(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: LedgerQueryDto) {
    return this.due.ledger(user, id, q);
  }

  /** Company-wide due with its branch-wise and invoice-level breakdown (and, with branchId, what that branch may collect). */
  @Get('employees/:id/due-breakdown') @AnyPermission('employee_due.view', 'employee_due.collect')
  breakdown(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: BreakdownQueryDto) {
    return this.due.breakdown(user, id, q.branchId);
  }

  @Post('employees/:id/due-payments') @Permissions('employee_due.collect')
  collect(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DuePaymentDto) {
    return this.due.collect(user, id, dto);
  }

  @Post('employees/:id/due-adjustments') @Permissions('employee_due.adjust')
  adjust(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DueAdjustmentDto) {
    return this.due.adjust(user, id, dto);
  }

  @Get('due-collections') @Permissions('employee_due.view')
  collections(@CurrentUser() user: AuthUser, @Query() q: CollectionsQueryDto) {
    return this.due.collections(user, q);
  }

  @Get('due-collections/:id') @Permissions('employee_due.view')
  collection(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.due.collection(user, id);
  }

  /** Generates the HR file and records the batch. Balances are not changed by exporting. */
  @Post('exports/hr-due') @HttpCode(200) @Permissions('employee_due.export')
  async exportHrDue(@CurrentUser() user: AuthUser, @Body() dto: HrExportDto, @Res() res: Response) {
    const batchId = await this.due.exportHrDue(user, dto);
    const table = await this.due.batchTable(user, batchId);
    res.setHeader('X-Batch-Id', batchId);
    sendFile(res, await renderTable(table, dto.format ?? 'xlsx'), `hr-salary-deduction-${dto.periodStart}_${dto.periodEnd}`);
  }

  @Get('salary-deductions') @AnyPermission('employee_due.export', 'employee_due.settle')
  batches(@CurrentUser() user: AuthUser, @Query() q: PageQueryDto) {
    return this.due.batches(user, q);
  }

  @Get('salary-deductions/:id') @AnyPermission('employee_due.export', 'employee_due.settle')
  batch(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.due.batch(user, id);
  }

  @Get('salary-deductions/:id/export') @Permissions('employee_due.export')
  async download(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('format') format: string, @Res() res: Response) {
    const table = await this.due.batchTable(user, id);
    sendFile(res, await renderTable(table, format === 'csv' ? 'csv' : 'xlsx'), `hr-salary-deduction-${id.slice(0, 8)}`);
  }

  @Post('salary-deductions/:id/confirm') @HttpCode(200) @Permissions('employee_due.settle')
  confirm(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmBatchDto) {
    return this.due.confirmBatch(user, id, dto.items ?? [], dto.payrollReference);
  }

  @Post('salary-deductions/:id/cancel') @HttpCode(200) @Permissions('employee_due.export')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.due.cancelBatch(user, id);
  }
}
