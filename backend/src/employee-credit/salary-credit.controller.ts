import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { EXPORT_FORMATS, renderTable, sendFile } from '../exports/export.util.js';
import { SalaryCreditService } from './salary-credit.service.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class MonthlyReportQueryDto {
  /**
   * The 5th of the cycle to report on (YYYY-MM-05). Any date within a cycle is accepted;
   * the service normalises it to the owning cycle's start date.
   */
  @Matches(DATE) cycleStart: string;
  @IsOptional() @IsUUID() branchId?: string;
  /** Response shape: JSON for the UI, csv/xlsx/pdf for downloads. */
  @IsOptional() @IsIn(['json', ...EXPORT_FORMATS]) format?: 'json' | 'csv' | 'xlsx' | 'pdf';
}

/**
 * API for the Salary Credit module.
 *
 *  - Per-employee current cycle summary and ledger   (salary_credit.view)
 *  - Admin trigger to ensure cycles are current      (salary_credit.manage_cycles)
 *  - Monthly report (xlsx / csv / pdf) listing per-employee usage for a cycle,
 *    produced directly from the usage ledger — generating the report never
 *    changes any balance, posts no journal and creates no "batch" row.
 *
 * Permission `sales.due` is enforced in SalesService on invoice creation (not here);
 * eligibility for Salary Credit is per-employee (`salary_credit_enabled`), not per role.
 */
@Controller()
export class SalaryCreditController {
  constructor(private readonly salaryCredit: SalaryCreditService) {}

  @Get('employees/:id/salary-credit') @Permissions('salary_credit.view')
  summary(@Param('id', ParseUUIDPipe) id: string) {
    return this.salaryCredit.summary(id);
  }

  @Get('employees/:id/salary-credit/usage') @Permissions('salary_credit.view')
  usage(@Param('id', ParseUUIDPipe) id: string) {
    return this.salaryCredit.usageLedger(id);
  }

  /** Idempotent admin endpoint — safe to run from a scheduler. */
  @Post('employees/:id/salary-credit/ensure-cycle') @HttpCode(200) @Permissions('salary_credit.manage_cycles')
  async ensure(@Param('id', ParseUUIDPipe) id: string) {
    return this.salaryCredit.summary(id);
  }

  /**
   * Monthly salary-deduction report (read-only). JSON by default; `format=xlsx|csv|pdf`
   * downloads the same rows as a file. Generating or downloading the report does NOT
   * change any balance, post a journal, or alter historical transactions — it is pure
   * read-only reporting over `salary_credit_cycles` and `salary_credit_usages`.
   */
  @Get('salary-credit/monthly-report') @Permissions('salary_credit.view')
  async monthlyReport(
    @CurrentUser() user: AuthUser,
    @Query() q: MonthlyReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const data = await this.salaryCredit.monthlyReport(user, q.cycleStart, q.branchId);
    if (!q.format || q.format === 'json') return data;
    const file = await renderTable(data.table, q.format);
    sendFile(res, file, `salary-credit-${data.cycleStart}`);
  }
}
