import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsEmail, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { AnyPermission, assertPermission, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { changedFields, listMaster } from '../common/crud.js';
import { conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, PageQueryDto } from '../common/pagination.js';
import { emptyToNull, IsMoney, IsQuantity, trim, IsDateOnly } from '../common/validators.js';
import { AuditService, SequenceService } from '../core/core.services.js';
import { Vendor } from './entities.js';
import { PurchasesService } from './purchases.service.js';

const METHOD = /^[A-Z0-9_]{2,30}$/;

class CreateVendorDto {
  @IsOptional() @Matches(/^[A-Za-z0-9-]{1,30}$/) vendorCode?: string;
  @IsString() @MinLength(2) @MaxLength(150) @trim() name: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) contactPerson?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @emptyToNull() @IsEmail() @MaxLength(150) email?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) paymentTerms?: string | null;
}
class UpdateVendorDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) contactPerson?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(40) phone?: string | null;
  @IsOptional() @emptyToNull() @IsEmail() @MaxLength(150) email?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) paymentTerms?: string | null;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class PurchaseItemDto {
  @IsUUID() productId: string;
  @IsQuantity() quantity: string;
  @IsMoney() unitCost: string;
  /** Lot/batch number for a lot-tracked product; generated from the purchase number when left empty. */
  @IsOptional() @emptyToNull() @IsString() @MaxLength(60) lotNo?: string | null;
  /** Expiry date of the lot; required when the product tracks expiry. */
  @IsOptional() @emptyToNull() @IsDateOnly() expiryDate?: string | null;
}
class PaymentDto {
  @Matches(METHOD) paymentMethodCode: string;
  @IsMoney() amount: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
}
class CreatePurchaseDto {
  @IsUUID() branchId: string;
  @IsUUID() vendorId: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(60) vendorInvoiceNo?: string | null;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => PurchaseItemDto) items: PurchaseItemDto[];
  @IsMoney({ optional: true }) additionalCost?: string;
  @IsOptional() @Matches(METHOD) additionalCostPaymentMethodCode?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => PaymentDto) payments?: PaymentDto[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
  /** Client-generated key; a retried request with the same key is answered with the first result. */
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{8,80}$/) idempotencyKey?: string;
}
class VendorPaymentDto {
  @IsUUID() branchId: string;
  @IsMoney() amount: string;
  @Matches(METHOD) paymentMethodCode: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) reference?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
  /** The purchase whose remaining due is being paid. Without it the vendor's open purchases are settled in order. */
  @IsOptional() @IsUUID() purchaseInvoiceId?: string;
  /** Client-generated key; a retried request with the same key is answered with the first result. */
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{8,80}$/) idempotencyKey?: string;
}
class ReturnItemDto {
  @IsUUID() purchaseItemId: string;
  @IsQuantity() quantity: string;
}
class CreatePurchaseReturnDto {
  @IsUUID() purchaseInvoiceId: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReturnItemDto) items: ReturnItemDto[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) reason?: string | null;
  @IsOptional() @Matches(METHOD) refundPaymentMethodCode?: string;
}
class CancelPurchaseDto {
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsOptional() @Matches(METHOD) refundPaymentMethodCode?: string;
}
class PurchaseQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() vendorId?: string;
  /** Purchases: DUE = something still owed, PAID = fully settled. */
  @IsOptional() @IsIn(['DUE', 'PAID']) payment?: string;
  /** Vendor payments: only this payment method. */
  @IsOptional() @Matches(METHOD) paymentMethodCode?: string;
}

@Controller()
export class PurchasesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly purchases: PurchasesService,
    private readonly audit: AuditService,
    private readonly sequences: SequenceService,
  ) {}

  // ---- Vendors (SRS §23) -----------------------------------------------------
  @Get('vendors') @AnyPermission('vendors.view', 'purchases.view', 'purchases.create', 'purchases.create_central')
  vendors(@Query() q: PageQueryDto) {
    return listMaster(this.dataSource.getRepository(Vendor), q, { searchColumns: ['name', 'vendorCode', 'phone'], orderBy: 'name' });
  }

  @Get('vendors/:id') @AnyPermission('vendors.view', 'purchases.view')
  async vendor(@Param('id', ParseUUIDPipe) id: string) {
    const v = await this.dataSource.getRepository(Vendor).findOne({ where: { id } });
    if (!v) throw notFound('Vendor');
    return v;
  }

  @Post('vendors') @Permissions('vendors.create')
  createVendor(@CurrentUser() user: AuthUser, @Body() dto: CreateVendorDto) {
    return this.dataSource.transaction(async (m) => {
      const vendorCode = dto.vendorCode ?? `V${String(await this.sequences.next(m, 'GLOBAL', 'VENDOR', 'ALL')).padStart(4, '0')}`;
      if (await m.findOne(Vendor, { where: { vendorCode } })) throw conflict('DUPLICATE', `Vendor ID ${vendorCode} already exists`);
      const vendor = await m.save(m.create(Vendor, { ...dto, vendorCode, status: 'ACTIVE', payableBalance: '0', createdBy: user.id }));
      await this.audit.log(m, user, {
        action: 'VENDOR_CREATED', module: 'vendors', entityType: 'vendor', entityId: vendor.id, reference: vendorCode, after: dto,
      });
      return vendor;
    });
  }

  @Patch('vendors/:id') @Permissions('vendors.edit')
  async updateVendor(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVendorDto) {
    if (dto.status === 'INACTIVE') assertPermission(user, 'vendors.delete');
    const vendor = await this.dataSource.getRepository(Vendor).findOne({ where: { id } });
    if (!vendor) throw notFound('Vendor');
    const diff = changedFields(vendor, dto);
    if (diff) {
      await this.dataSource.transaction(async (m) => {
        await m.update(Vendor, id, { ...dto, updatedBy: user.id });
        await this.audit.log(m, user, {
          action: 'VENDOR_UPDATED', module: 'vendors', entityType: 'vendor', entityId: id, reference: vendor.vendorCode, ...diff,
        });
      });
    }
    return this.dataSource.getRepository(Vendor).findOneOrFail({ where: { id } });
  }

  @Get('vendors/:id/ledger') @AnyPermission('vendors.view', 'vendor_payments.view')
  vendorLedger(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: BranchPageQueryDto) {
    return this.purchases.vendorLedger(user, id, q);
  }

  /** Purchases of the vendor with something still due — what a payment can be made against. */
  @Get('vendors/:id/open-purchases') @AnyPermission('vendor_payments.view', 'vendor_payments.create', 'purchases.view')
  vendorOpenPurchases(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.vendorOpenPurchases(user, id);
  }

  @Post('vendors/:id/payments') @Permissions('vendor_payments.create')
  payVendor(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VendorPaymentDto) {
    return this.purchases.payVendor(user, id, dto);
  }

  @Get('vendor-payments') @Permissions('vendor_payments.view')
  vendorPayments(@CurrentUser() user: AuthUser, @Query() q: PurchaseQueryDto) {
    return this.purchases.vendorPayments(user, q);
  }

  @Get('vendor-payments/:id') @Permissions('vendor_payments.view')
  vendorPayment(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.findPayment(user, id);
  }

  /** Vendor balances vs vendor ledger vs Accounts Payable vs what is still due on purchases. */
  @Get('vendor-payable/reconciliation') @AnyPermission('vendor_payments.view', 'accounting.view')
  payableReconciliation() {
    return this.purchases.payableReconciliation();
  }

  // ---- Purchases (SRS §22, §24) -----------------------------------------------
  @Get('purchases') @Permissions('purchases.view')
  list(@CurrentUser() user: AuthUser, @Query() q: PurchaseQueryDto) {
    return this.purchases.list(user, q);
  }

  @Get('purchases/:id') @Permissions('purchases.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.findOne(user, id);
  }

  // The service checks the specific permission for the receiving location (branch vs central).
  @Post('purchases') @AnyPermission('purchases.create', 'purchases.create_central')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePurchaseDto) {
    return this.purchases.create(user, dto);
  }

  @Post('purchases/:id/cancel') @HttpCode(200) @Permissions('purchases.cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelPurchaseDto) {
    return this.purchases.createReturn(
      user, { purchaseInvoiceId: id, reason: dto.reason, refundPaymentMethodCode: dto.refundPaymentMethodCode }, 'CANCELLATION',
    );
  }

  // ---- Purchase returns (SRS §30) ---------------------------------------------
  @Get('purchase-returns') @Permissions('purchase_returns.view')
  returns(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.purchases.returns(user, q);
  }

  @Get('purchase-returns/:id') @Permissions('purchase_returns.view')
  getReturn(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.findReturn(user, id);
  }

  @Post('purchase-returns') @Permissions('purchase_returns.create')
  createReturn(@CurrentUser() user: AuthUser, @Body() dto: CreatePurchaseReturnDto) {
    return this.purchases.createReturn(user, dto);
  }
}
