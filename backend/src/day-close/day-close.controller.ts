import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { AnyPermission, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { badRequest } from '../common/errors.js';
import { BranchPageQueryDto } from '../common/pagination.js';
import { emptyToNull, IsDateOnly, IsMoney } from '../common/validators.js';
import { DayCloseService } from './day-close.service.js';

class OpenDayDto {
  @IsUUID() branchId: string;
  @IsOptional() @IsDateOnly() businessDate?: string;
  /** Only for a branch's first business day (needs cash.movement); later days carry the previous close forward. */
  @IsMoney({ optional: true }) openingCash?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) openingNote?: string | null;
}
class CloseDayDto {
  @IsUUID() branchId: string;
  @IsMoney() actualCash: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) differenceNote?: string | null;
}
class ReopenDto {
  @IsString() @MinLength(5) @MaxLength(500) reason: string;
}
class OpenSessionDto {
  @IsUUID() branchId: string;
  @IsMoney({ optional: true }) openingCash?: string;
}
class CloseSessionDto {
  @IsMoney() actualCash: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
}
class CashMovementDto {
  @IsUUID() branchId: string;
  @IsIn(['IN', 'OUT']) direction: 'IN' | 'OUT';
  @IsMoney() amount: string;
  @IsUUID() contraAccountId: string;
  @IsString() @MinLength(3) @MaxLength(500) description: string;
}

@Controller()
export class DayCloseController {
  constructor(private readonly service: DayCloseService) {}

  @Get('day-close') @Permissions('day_close.view')
  list(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.list(user, q);
  }

  /**
   * Whether the branch's business day is open — all the Invoice screen needs. Deliberately
   * free of cash figures, so it is available to every signed-in user of the branch.
   */
  @Get('business-day')
  status(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string) {
    if (!branchId || !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    return this.service.status(user, branchId);
  }

  // ---- Cashbook ----------------------------------------------------------------
  @Get('cashbook') @Permissions('cash.view')
  cashbook(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string, @Query('date') date?: string) {
    if (!branchId || !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest('VALIDATION_ERROR', 'date must be YYYY-MM-DD');
    return this.service.cashbook(user, branchId, date);
  }

  /** Opening and closing balance of every business day. */
  @Get('cashbook/days') @Permissions('cash.view')
  cashbookDays(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.list(user, q);
  }

  /** The open day with its cash summary, for the closing screen. */
  @Get('day-close/current') @Permissions('day_close.view')
  current(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string) {
    if (!branchId || !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    return this.service.current(user, branchId);
  }

  @Get('day-close/:id') @Permissions('day_close.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(user, id);
  }

  @Post('day-close/open') @Permissions('day_close.open')
  open(@CurrentUser() user: AuthUser, @Body() dto: OpenDayDto) {
    return this.service.open(user, dto);
  }

  @Post('day-close/close') @HttpCode(200) @Permissions('day_close.close')
  close(@CurrentUser() user: AuthUser, @Body() dto: CloseDayDto) {
    return this.service.close(user, dto);
  }

  @Post('day-close/:id/reopen') @HttpCode(200) @Permissions('day_close.reopen')
  reopen(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReopenDto) {
    return this.service.reopen(user, id, dto.reason);
  }

  // ---- Cashier sessions ------------------------------------------------------
  @Get('cash-sessions') @Permissions('cash.view')
  sessions(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.sessions(user, q);
  }

  @Get('cash-sessions/current') @AnyPermission('cash.view', 'cash.session')
  mySession(@CurrentUser() user: AuthUser, @Query('branchId') branchId?: string) {
    if (!branchId || !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    return this.service.mySession(user, branchId).then((session) => ({ session }));
  }

  @Post('cash-sessions/open') @Permissions('cash.session')
  openSession(@CurrentUser() user: AuthUser, @Body() dto: OpenSessionDto) {
    return this.service.openSession(user, dto);
  }

  @Post('cash-sessions/:id/close') @HttpCode(200) @Permissions('cash.session')
  closeSession(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseSessionDto) {
    return this.service.closeSession(user, id, dto);
  }

  // ---- Manual cash movements -------------------------------------------------
  @Get('cash-movements') @Permissions('cash.view')
  movements(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.movements(user, q);
  }

  @Post('cash-movements') @Permissions('cash.movement')
  createMovement(@CurrentUser() user: AuthUser, @Body() dto: CashMovementDto) {
    return this.service.createMovement(user, dto);
  }
}
