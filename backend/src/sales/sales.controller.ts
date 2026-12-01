import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { BranchPageQueryDto } from '../common/pagination.js';
import { emptyToNull, IsMoney, IsQuantity } from '../common/validators.js';
import { SalesService } from './sales.service.js';

const METHOD = /^[A-Z0-9_]{2,30}$/;

class SaleItemDto {
  @IsUUID() productId: string;
  @IsQuantity() quantity: string;
  /** Optional price the cashier saw; rejected with PRICE_CHANGED if it is stale. */
  @IsMoney({ optional: true }) unitPrice?: string;
  @IsMoney({ optional: true }) discount?: string;
  /** The lot being sold; required when a lot-tracked product has more than one lot in stock. */
  @IsOptional() @IsUUID() lotId?: string;
}
class SalePaymentDto {
  @Matches(METHOD) paymentMethodCode: string;
  /** Amount the customer paid by this method. Cash may exceed what is owed; the server works out the change. */
  @IsMoney() amount: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
}
class CreateSaleDto {
  @IsUUID() branchId: string;
  @IsUUID() employeeId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => SaleItemDto) items: SaleItemDto[];
  /** May be empty: whatever is not paid becomes employee due, subject to the credit limit. */
  @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => SalePaymentDto) payments: SalePaymentDto[];
  /** Payable amount shown to the cashier; the sale is refused (TOTAL_CHANGED) if the server's differs. */
  @IsMoney({ optional: true }) expectedTotal?: string;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(80) idempotencyKey?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
}
class ReturnItemDto {
  @IsUUID() invoiceItemId: string;
  @IsQuantity() quantity: string;
  @IsOptional() @IsIn(['SELLABLE', 'DAMAGED']) condition?: 'SELLABLE' | 'DAMAGED';
}
class CreateSalesReturnDto {
  @IsUUID() invoiceId: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReturnItemDto) items: ReturnItemDto[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) reason?: string | null;
  @IsOptional() @Matches(METHOD) refundPaymentMethodCode?: string;
}
class ReplacementItemDto {
  @IsUUID() productId: string;
  @IsQuantity() quantity: string;
  @IsMoney({ optional: true }) unitPrice?: string;
  @IsMoney({ optional: true }) discount?: string;
  @IsOptional() @IsUUID() lotId?: string;
}
class ExchangePaymentDto {
  @Matches(METHOD) paymentMethodCode: string;
  @IsMoney() amount: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
}
class CreateSalesExchangeDto {
  @IsUUID() invoiceId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ReturnItemDto) returnedItems: ReturnItemDto[];
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ReplacementItemDto) replacementItems: ReplacementItemDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => ExchangePaymentDto) additionalPayments?: ExchangePaymentDto[];
  @IsOptional() @IsIn(['true', 'false', true, false] as unknown[]) useEmployeeCreditForDelta?: boolean | string;
  @IsOptional() @Matches(METHOD) refundPaymentMethodCode?: string;
  @IsOptional() @IsMoney({ optional: true }) expectedReturnedTotal?: string;
  @IsOptional() @IsMoney({ optional: true }) expectedReplacementTotal?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) reason?: string | null;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(80) idempotencyKey?: string;
}
class CancelSaleDto {
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsOptional() @Matches(METHOD) refundPaymentMethodCode?: string;
}
class SalesQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() employeeId?: string;
  /** "true" lists only invoices that still have due outstanding. */
  @IsOptional() @IsIn(['true', 'false']) outstanding?: string;
}

@Controller()
export class SalesController {
  constructor(private readonly sales: SalesService) {}

  @Post('sales') @Permissions('sales.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateSaleDto) {
    return this.sales.create(user, dto);
  }

  @Get('sales') @Permissions('sales.view')
  list(@CurrentUser() user: AuthUser, @Query() q: SalesQueryDto) {
    return this.sales.list(user, q);
  }

  @Get('sales/:id') @Permissions('sales.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.findOne(user, id);
  }

  @Post('sales/:id/cancel') @HttpCode(200) @Permissions('sales.cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelSaleDto) {
    return this.sales.createReturn(user, { invoiceId: id, reason: dto.reason, refundPaymentMethodCode: dto.refundPaymentMethodCode }, 'CANCELLATION');
  }

  @Get('sales-returns') @Permissions('sales_returns.view')
  returns(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.sales.returns(user, q);
  }

  @Get('sales-returns/:id') @Permissions('sales_returns.view')
  getReturn(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.findReturn(user, id);
  }

  @Post('sales-returns') @Permissions('sales_returns.create')
  createReturn(@CurrentUser() user: AuthUser, @Body() dto: CreateSalesReturnDto) {
    return this.sales.createReturn(user, dto);
  }

  @Post('sales-returns/exchange') @Permissions('sales_returns.exchange')
  createExchange(@CurrentUser() user: AuthUser, @Body() dto: CreateSalesExchangeDto) {
    return this.sales.createExchange(user, {
      invoiceId: dto.invoiceId,
      returnedItems: dto.returnedItems,
      replacementItems: dto.replacementItems,
      additionalPayments: dto.additionalPayments,
      useEmployeeCreditForDelta: dto.useEmployeeCreditForDelta === true || dto.useEmployeeCreditForDelta === 'true',
      refundPaymentMethodCode: dto.refundPaymentMethodCode,
      expectedReturnedTotal: dto.expectedReturnedTotal,
      expectedReplacementTotal: dto.expectedReplacementTotal,
      reason: dto.reason,
      idempotencyKey: dto.idempotencyKey,
    });
  }
}
