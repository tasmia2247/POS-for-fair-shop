import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { DataSource, EntityManager, EntityTarget, ObjectLiteral } from 'typeorm';
import { AnyPermission, assertBranch, assertPermission, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { env } from '../config/env.js';
import { changedFields, listMaster } from '../common/crud.js';
import { D, money } from '../common/decimal.js';
import { AppException, badRequest, conflict, notFound } from '../common/errors.js';
import { likeTerm, PageQueryDto, toPage } from '../common/pagination.js';
import { emptyToNull, IsMoney, IsQuantity, IsRate, trim } from '../common/validators.js';
import { AuditService, SequenceService, SettingsService } from '../core/core.services.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { Branch } from '../organizations/entities.js';
import { BARCODE_KINDS, Brand, Category, Product, ProductBarcode, TAX_TYPES, Unit } from './entities.js';

const SKU = /^[A-Za-z0-9._/-]{1,60}$/;
const BARCODE = /^[A-Za-z0-9-]{3,60}$/;
const BARCODE_MESSAGE = 'barcode must be 3-60 letters, digits or dashes';

/** Check digit of an EAN-13 number from its first 12 digits. Pure function. */
export function ean13CheckDigit(first12: string): string {
  const sum = [...first12].reduce((s, ch, i) => s + Number(ch) * (i % 2 === 0 ? 1 : 3), 0);
  return String((10 - (sum % 10)) % 10);
}

/**
 * In-house barcode for a product that has none: EAN-13 in the GS1 "restricted circulation"
 * range (prefix 20), so it can never collide with a manufacturer's code and is read by any
 * retail scanner. Pure function.
 */
export function internalBarcode(sequence: number): string {
  const body = `20${String(sequence).padStart(10, '0')}`;
  return body + ean13CheckDigit(body);
}

/** The three product prices are independent, must all be positive, and the sale price may not exceed MRP. Pure function. */
export function validatePrices(p: { mrp: string; sellingPrice: string; purchaseCost: string }): void {
  for (const [field, label] of [['mrp', 'MRP'], ['sellingPrice', 'Sale Price'], ['purchaseCost', 'Cost Price']] as const) {
    if (D(p[field]).lessThanOrEqualTo(0)) throw badRequest('INVALID_PRICE', `${label} must be greater than zero`, { field });
  }
  if (D(p.sellingPrice).greaterThan(D(p.mrp))) {
    throw badRequest('SALE_PRICE_ABOVE_MRP', `Sale Price (${money(p.sellingPrice)}) cannot be higher than MRP (${money(p.mrp)})`, { field: 'sellingPrice' });
  }
}

/** Tax is optional: either no type and no rate, or a type with a rate above 0 and up to 100. Pure function. */
export function normaliseTax(taxType: string | null | undefined, rate: string | undefined): { taxType: string | null; vatRate: string } {
  const r = D(rate);
  if (!taxType) {
    if (r.greaterThan(0)) throw badRequest('TAX_TYPE_REQUIRED', 'Choose the tax type, or leave tax switched off', { field: 'taxType' });
    return { taxType: null, vatRate: '0' };
  }
  if (r.lessThanOrEqualTo(0) || r.greaterThan(100)) throw badRequest('INVALID_TAX_RATE', 'Tax rate must be above 0 and at most 100', { field: 'vatRate' });
  return { taxType, vatRate: r.toFixed(4) };
}

class BarcodeInputDto {
  @Matches(BARCODE, { message: BARCODE_MESSAGE }) @trim() barcode: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) @trim() label?: string | null;
}
class CreateProductDto {
  @Matches(SKU, { message: 'sku may contain letters, digits and . _ / - (max 60)' }) sku: string;
  /** The manufacturer's barcode on the pack, if it has one. */
  @IsOptional() @emptyToNull() @Matches(BARCODE, { message: BARCODE_MESSAGE }) barcode?: string | null;
  /** Assign an in-house barcode when the product has none. */
  @IsOptional() @IsBoolean() generateBarcode?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => BarcodeInputDto) additionalBarcodes?: BarcodeInputDto[];
  @IsString() @MinLength(2) @MaxLength(200) @trim() name: string;
  @IsUUID() categoryId: string;
  @IsOptional() @emptyToNull() @IsUUID() brandId?: string | null;
  @IsUUID() unitId: string;
  @IsMoney() mrp: string;
  @IsMoney() sellingPrice: string;
  @IsMoney() purchaseCost: string;
  @IsOptional() @emptyToNull() @IsIn(TAX_TYPES) taxType?: string | null;
  @IsRate({ optional: true }) vatRate?: string;
  @IsQuantity({ optional: true }) reorderLevel?: string;
  @IsOptional() @IsBoolean() trackLots?: boolean;
  @IsOptional() @IsBoolean() trackExpiry?: boolean;
}
class UpdateProductDto {
  @IsOptional() @Matches(SKU) sku?: string;
  @IsOptional() @emptyToNull() @Matches(BARCODE, { message: BARCODE_MESSAGE }) barcode?: string | null;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) @trim() name?: string;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @emptyToNull() @IsUUID() brandId?: string | null;
  @IsOptional() @IsUUID() unitId?: string;
  @IsMoney({ optional: true }) mrp?: string;
  @IsMoney({ optional: true }) sellingPrice?: string;
  @IsMoney({ optional: true }) purchaseCost?: string;
  @IsOptional() @emptyToNull() @IsIn(TAX_TYPES) taxType?: string | null;
  @IsRate({ optional: true }) vatRate?: string;
  @IsQuantity({ optional: true }) reorderLevel?: string;
  @IsOptional() @IsBoolean() trackLots?: boolean;
  @IsOptional() @IsBoolean() trackExpiry?: boolean;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class ProductQueryDto extends PageQueryDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsUUID() brandId?: string;
  /** When given, each product carries the stock on hand at this branch. */
  @IsOptional() @IsUUID() branchId?: string;
  /** Exact Product ID / SKU / barcode match. */
  @IsOptional() @IsString() @MaxLength(60) code?: string;
  @IsOptional() @IsIn(['true', 'false']) inStock?: string;
}
class LookupQueryDto {
  @IsString() @MinLength(1) @MaxLength(60) @trim() code: string;
  @IsUUID() branchId: string;
}
class AddBarcodeDto extends BarcodeInputDto {
  @IsOptional() @IsIn(BARCODE_KINDS) kind?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}
class GenerateBarcodeDto {
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) @trim() label?: string | null;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}
class UpdateBarcodeDto {
  @IsOptional() @Matches(BARCODE, { message: BARCODE_MESSAGE }) @trim() barcode?: string;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(100) @trim() label?: string | null;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}
class NamedDto {
  @IsString() @MinLength(1) @MaxLength(100) @trim() name: string;
}
class CategoryDto extends NamedDto {
  @IsOptional() @emptyToNull() @IsUUID() parentId?: string | null;
}
class UpdateCategoryDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) @trim() name?: string;
  @IsOptional() @emptyToNull() @IsUUID() parentId?: string | null;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class UpdateBrandDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) @trim() name?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}
class UnitDto {
  @IsString() @MinLength(1) @MaxLength(60) @trim() name: string;
  @Matches(/^[A-Za-z0-9]{1,15}$/) shortCode: string;
  @IsOptional() @emptyToNull() @IsUUID() baseUnitId?: string | null;
  @IsRate({ optional: true }) conversionFactor?: string;
  @IsOptional() @IsBoolean() allowDecimal?: boolean;
}
class UpdateUnitDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) @trim() name?: string;
  @IsOptional() @Matches(/^[A-Za-z0-9]{1,15}$/) shortCode?: string;
  @IsOptional() @emptyToNull() @IsUUID() baseUnitId?: string | null;
  @IsRate({ optional: true }) conversionFactor?: string;
  @IsOptional() @IsBoolean() allowDecimal?: boolean;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
}

@Controller()
export class ProductsController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly sequences: SequenceService,
    private readonly settings: SettingsService,
    private readonly inventory: InventoryService,
  ) {}

  // ---- Products --------------------------------------------------------------

  /** What a caller sees of a product. Cost Price is only included for users allowed to see it. */
  private view(user: AuthUser, p: Product, barcodes: ProductBarcode[] = []) {
    return {
      id: p.id, productCode: p.productCode, sku: p.sku, barcode: p.barcode, name: p.name, status: p.status,
      categoryId: p.categoryId, categoryName: p.category?.name, brandId: p.brandId, brandName: p.brand?.name ?? null,
      unitId: p.unitId, unitName: p.unit?.name, unitCode: p.unit?.shortCode, allowDecimal: p.unit?.allowDecimal ?? true,
      mrp: p.mrp, sellingPrice: p.sellingPrice,
      ...(user.can('products.cost_view') ? { purchaseCost: p.purchaseCost } : {}),
      taxType: p.taxType, vatRate: p.vatRate, reorderLevel: p.reorderLevel, trackLots: p.trackLots, trackExpiry: p.trackExpiry,
      barcodes: barcodes
        .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt.getTime() - b.createdAt.getTime())
        .map((b) => ({ id: b.id, barcode: b.barcode, kind: b.kind, label: b.label, isPrimary: b.isPrimary })),
    };
  }

  private async barcodesOf(m: EntityManager, productIds: string[]) {
    const map = new Map<string, ProductBarcode[]>();
    if (!productIds.length) return map;
    const rows = await m.getRepository(ProductBarcode).createQueryBuilder('b').where('b.product_id IN (:...ids)', { ids: productIds }).getMany();
    for (const r of rows) map.set(r.productId, [...(map.get(r.productId) ?? []), r]);
    return map;
  }

  @Get('products') @AnyPermission('products.view', 'sales.create')
  async products(@CurrentUser() user: AuthUser, @Query() q: ProductQueryDto) {
    if (q.branchId) assertBranch(user, q.branchId);
    const qb = this.dataSource.getRepository(Product).createQueryBuilder('p')
      .leftJoinAndSelect('p.category', 'c')
      .leftJoinAndSelect('p.brand', 'br')
      .leftJoinAndSelect('p.unit', 'u');
    if (q.branchId) {
      qb.leftJoin('branch_stocks', 'bs', 'bs.product_id = p.id AND bs.branch_id = :branchId', { branchId: q.branchId })
        .addSelect('COALESCE(bs.quantity, 0)', 'stock_quantity');
      if (q.inStock === 'true') qb.andWhere('bs.quantity > 0');
    }
    const anyBarcode = (cond: string) => `EXISTS (SELECT 1 FROM product_barcodes pb WHERE pb.product_id = p.id AND ${cond})`;
    if (q.code) qb.andWhere(`(LOWER(p.sku) = LOWER(:code) OR LOWER(p.product_code) = LOWER(:code) OR ${anyBarcode('pb.barcode = :code')})`, { code: q.code });
    if (q.search) qb.andWhere(`(p.name ILIKE :t OR p.sku ILIKE :t OR p.product_code ILIKE :t OR ${anyBarcode('pb.barcode ILIKE :t')})`, { t: likeTerm(q.search) });
    if (q.status) qb.andWhere('p.status = :s', { s: q.status });
    if (q.categoryId) qb.andWhere('p.category_id = :cid', { cid: q.categoryId });
    if (q.brandId) qb.andWhere('p.brand_id = :bid', { bid: q.brandId });
    qb.orderBy('p.name').offset((q.page - 1) * q.pageSize).limit(q.pageSize);
    const [{ entities, raw }, total] = await Promise.all([qb.getRawAndEntities(), qb.getCount()]);
    const stock = new Map<string, string>(raw.map((r: Record<string, string>) => [r.p_id, r.stock_quantity]));
    const barcodes = await this.barcodesOf(this.dataSource.manager, entities.map((p) => p.id));
    return toPage(
      entities.map((p) => ({
        ...this.view(user, p, barcodes.get(p.id)),
        ...(q.branchId ? { stockQuantity: D(stock.get(p.id)).toFixed(3) } : {}),
      })),
      total,
      q,
    );
  }

  /** Business date used for expiry: the date a sale posted now would carry (the calendar date, unless a backdated day is open). */
  private async businessDate(m: EntityManager, branchId: string): Promise<string> {
    const branch = await m.findOne(Branch, { where: { id: branchId } });
    const today = businessDateIn(branch?.timezone ?? env().defaultTimezone);
    const [open]: { business_date: string }[] = await m.query(
      `SELECT business_date::text FROM daily_closings WHERE branch_id = $1 AND status = 'OPEN' AND (business_date >= $2 OR backdated)`, [branchId, today]);
    return open?.business_date ?? today;
  }

  /** Lots of a product with stock at a branch, first-expiry-first-out, as offered for selection. */
  private async lotsAt(user: AuthUser, branchId: string, productId: string) {
    const m = this.dataSource.manager;
    const lots = await this.inventory.lots(m, branchId, productId, await this.businessDate(m, branchId));
    return lots.map(({ unitCost, ...lot }) => ({ ...lot, ...(user.can('products.cost_view') ? { unitCost } : {}) }));
  }

  /**
   * Resolves what a barcode scanner (or a typed code) read: a barcode, a SKU or a Product ID.
   * Says clearly when nothing matches or the product is inactive, and returns the product
   * with its stock and sellable lots at the branch so the Invoice screen can add it or ask
   * for a lot.
   */
  @Get('products/lookup') @AnyPermission('products.view', 'sales.create')
  async lookup(@CurrentUser() user: AuthUser, @Query() q: LookupQueryDto) {
    assertBranch(user, q.branchId);
    const m = this.dataSource.manager;
    const relations = { category: true, brand: true, unit: true } as const;
    const byBarcode = await m.findOne(ProductBarcode, { where: { barcode: q.code } });
    let product = byBarcode ? await m.findOne(Product, { where: { id: byBarcode.productId }, relations }) : null;
    let matchedBy: 'BARCODE' | 'SKU' | 'PRODUCT_ID' = 'BARCODE';
    if (!product) {
      const found = await m.getRepository(Product).createQueryBuilder('p')
        .where('LOWER(p.sku) = LOWER(:code) OR LOWER(p.product_code) = LOWER(:code)', { code: q.code }).getOne();
      if (found) {
        matchedBy = found.sku.toLowerCase() === q.code.toLowerCase() ? 'SKU' : 'PRODUCT_ID';
        product = await m.findOne(Product, { where: { id: found.id }, relations });
      }
    }
    if (!product) {
      throw new AppException(404, 'UNKNOWN_BARCODE', `No product has the barcode, SKU or Product ID "${q.code}"`, { code: q.code });
    }
    if (product.status !== 'ACTIVE') {
      throw conflict('PRODUCT_INACTIVE', `${product.name} is inactive and cannot be sold`, { productId: product.id, code: q.code });
    }
    const lots = await this.lotsAt(user, q.branchId, product.id);
    const blockExpired = !!(await this.settings.get('inventory.block_expired_sales'));
    const total = (list: typeof lots) => list.reduce((s, l) => s.plus(D(l.quantity)), D(0)).toFixed(3);
    const barcodes = await this.barcodesOf(m, [product.id]);
    return {
      product: { ...this.view(user, product, barcodes.get(product.id)), stockQuantity: total(lots) },
      matchedBy,
      matchedBarcode: byBarcode ? { barcode: byBarcode.barcode, kind: byBarcode.kind, label: byBarcode.label } : null,
      stockQuantity: total(lots),
      /** Stock that may actually be sold: expired lots are excluded when expiry control is on. */
      sellableQuantity: total(lots.filter((l) => !(blockExpired && l.expired))),
      blockExpired,
      lots,
    };
  }

  @Get('products/:id') @AnyPermission('products.view', 'sales.create')
  async product(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('branchId') branchId?: string) {
    const m = this.dataSource.manager;
    const p = await m.findOne(Product, { where: { id }, relations: { category: true, brand: true, unit: true } });
    if (!p) throw notFound('Product');
    if (branchId !== undefined && !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'Invalid branchId');
    if (branchId) assertBranch(user, branchId);
    const barcodes = await this.barcodesOf(m, [id]);
    return {
      ...this.view(user, p, barcodes.get(id)),
      createdAt: p.createdAt, updatedAt: p.updatedAt,
      ...(branchId ? { lots: await this.lotsAt(user, branchId, id) } : {}),
    };
  }

  /** Lots of a product with stock at a branch — the choices for an invoice line. */
  @Get('products/:id/lots') @AnyPermission('products.view', 'sales.create', 'inventory.view')
  async productLots(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('branchId') branchId?: string) {
    if (!branchId || !/^[0-9a-f-]{36}$/i.test(branchId)) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    assertBranch(user, branchId);
    return this.lotsAt(user, branchId, id);
  }

  private async assertRefs(dto: { categoryId?: string; brandId?: string | null; unitId?: string }) {
    if (dto.categoryId && !(await this.dataSource.getRepository(Category).findOne({ where: { id: dto.categoryId, status: 'ACTIVE' } }))) {
      throw badRequest('INVALID_CATEGORY', 'Category not found or inactive');
    }
    if (dto.brandId && !(await this.dataSource.getRepository(Brand).findOne({ where: { id: dto.brandId, status: 'ACTIVE' } }))) {
      throw badRequest('INVALID_BRAND', 'Brand not found or inactive');
    }
    if (dto.unitId && !(await this.dataSource.getRepository(Unit).findOne({ where: { id: dto.unitId, status: 'ACTIVE' } }))) {
      throw badRequest('INVALID_UNIT', 'Unit not found or inactive');
    }
  }

  /** A SKU must be unique and must not be another product's barcode. */
  private async assertSkuFree(m: EntityManager, sku: string, exceptId?: string) {
    const dup = await m.getRepository(Product).createQueryBuilder('p').where('LOWER(p.sku) = LOWER(:sku)', { sku }).getOne();
    if (dup && dup.id !== exceptId) throw conflict('DUPLICATE_SKU', `SKU ${sku} is already used by ${dup.name}`, { field: 'sku' });
    const asBarcode = await m.findOne(ProductBarcode, { where: { barcode: sku }, relations: { product: true } });
    if (asBarcode && asBarcode.productId !== exceptId) {
      throw conflict('DUPLICATE_SKU', `${sku} is already the barcode of ${asBarcode.product!.name}`, { field: 'sku' });
    }
  }

  /** A barcode belongs to one product only, and may not be another product's SKU. */
  private async assertBarcodeFree(m: EntityManager, barcode: string, productId?: string, exceptBarcodeId?: string) {
    const dup = await m.findOne(ProductBarcode, { where: { barcode }, relations: { product: true } });
    if (dup && dup.id !== exceptBarcodeId) {
      throw conflict('DUPLICATE_BARCODE', dup.productId === productId
        ? `Barcode ${barcode} is already recorded for this product`
        : `Barcode ${barcode} is already used by ${dup.product!.name}`, { field: 'barcode', barcode, productId: dup.productId });
    }
    const asSku = await m.getRepository(Product).createQueryBuilder('p').where('LOWER(p.sku) = LOWER(:b)', { b: barcode }).getOne();
    if (asSku && asSku.id !== productId) {
      throw conflict('DUPLICATE_BARCODE', `Barcode ${barcode} is already the SKU of ${asSku.name}`, { field: 'barcode', barcode, productId: asSku.id });
    }
  }

  private async nextInternalBarcode(m: EntityManager): Promise<string> {
    for (;;) {
      const code = internalBarcode(await this.sequences.next(m, 'GLOBAL', 'BARCODE', 'ALL'));
      if (!(await m.findOne(ProductBarcode, { where: { barcode: code } }))) return code;
    }
  }

  /** Makes one barcode the product's primary one and mirrors it on the product row. */
  private async setPrimary(m: EntityManager, productId: string, barcodeId: string | null) {
    await m.update(ProductBarcode, { productId, isPrimary: true }, { isPrimary: false });
    let barcode: string | null = null;
    if (barcodeId) {
      await m.update(ProductBarcode, barcodeId, { isPrimary: true });
      barcode = (await m.findOneOrFail(ProductBarcode, { where: { id: barcodeId } })).barcode;
    }
    await m.update(Product, productId, { barcode });
  }

  @Post('products') @Permissions('products.create')
  async createProduct(@CurrentUser() user: AuthUser, @Body() dto: CreateProductDto) {
    validatePrices(dto);
    const tax = normaliseTax(dto.taxType, dto.vatRate);
    if (tax.taxType) assertPermission(user, 'products.tax_edit');
    const trackLots = !!dto.trackLots || !!dto.trackExpiry;
    await this.assertRefs(dto);
    const extra = dto.additionalBarcodes ?? [];
    const codes = [...(dto.barcode ? [dto.barcode] : []), ...extra.map((b) => b.barcode)];
    if (new Set(codes).size !== codes.length) throw badRequest('DUPLICATE_BARCODE', 'The same barcode is entered more than once', { field: 'barcode' });
    if (dto.barcode && dto.generateBarcode) throw badRequest('VALIDATION_ERROR', 'Enter the existing barcode or generate one, not both');
    return this.dataSource.transaction(async (m) => {
      await this.assertSkuFree(m, dto.sku);
      for (const code of codes) await this.assertBarcodeFree(m, code);
      const productCode = `P${String(await this.sequences.next(m, 'GLOBAL', 'PRODUCT', 'ALL')).padStart(6, '0')}`;
      const primary = dto.barcode ?? (dto.generateBarcode ? await this.nextInternalBarcode(m) : null);
      const product = await m.save(m.create(Product, {
        productCode, sku: dto.sku, barcode: primary, name: dto.name, categoryId: dto.categoryId, brandId: dto.brandId ?? null, unitId: dto.unitId,
        mrp: money(dto.mrp), sellingPrice: money(dto.sellingPrice), purchaseCost: money(dto.purchaseCost), ...tax,
        reorderLevel: dto.reorderLevel ?? '0', trackLots, trackExpiry: !!dto.trackExpiry, status: 'ACTIVE', createdBy: user.id,
      }));
      const rows = [
        ...(primary ? [{ barcode: primary, kind: dto.generateBarcode ? 'INTERNAL' : 'MANUFACTURER', label: null, isPrimary: true }] : []),
        ...extra.map((b) => ({ barcode: b.barcode, kind: 'ADDITIONAL', label: b.label ?? null, isPrimary: false })),
      ];
      if (rows.length) await m.insert(ProductBarcode, rows.map((r) => ({ ...r, productId: product.id, createdBy: user.id })));
      await this.audit.log(m, user, {
        action: 'PRODUCT_CREATED', module: 'products', entityType: 'product', entityId: product.id, reference: product.sku,
        after: { productCode, sku: dto.sku, name: dto.name, mrp: product.mrp, sellingPrice: product.sellingPrice, purchaseCost: product.purchaseCost, ...tax, trackLots, trackExpiry: !!dto.trackExpiry, barcodes: rows.map((r) => r.barcode) },
      });
      return { id: product.id, productCode, barcode: primary };
    });
  }

  @Patch('products/:id') @Permissions('products.edit')
  async updateProduct(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProductDto) {
    const product = await this.dataSource.getRepository(Product).findOne({ where: { id } });
    if (!product) throw notFound('Product');
    const differs = (field: 'mrp' | 'sellingPrice' | 'purchaseCost') => dto[field] !== undefined && !D(dto[field]).equals(D(product[field]));
    const priceFields = (['mrp', 'sellingPrice', 'purchaseCost'] as const).filter(differs);
    // MRP, Sale Price and Cost Price are restricted: changing any of them needs its own permission.
    if (priceFields.length) assertPermission(user, 'products.price_edit');
    // A user who cannot see the Cost Price cannot set it either.
    if (differs('purchaseCost')) assertPermission(user, 'products.cost_view');
    const prices = {
      mrp: dto.mrp ?? product.mrp, sellingPrice: dto.sellingPrice ?? product.sellingPrice, purchaseCost: dto.purchaseCost ?? product.purchaseCost,
    };
    if (priceFields.length) validatePrices(prices);

    const taxGiven = dto.taxType !== undefined || dto.vatRate !== undefined;
    const tax = taxGiven
      ? normaliseTax(dto.taxType === undefined ? product.taxType : dto.taxType, dto.vatRate ?? (dto.taxType === null ? '0' : product.vatRate))
      : { taxType: product.taxType, vatRate: product.vatRate };
    const taxChanged = tax.taxType !== product.taxType || !D(tax.vatRate).equals(D(product.vatRate));
    if (taxChanged) assertPermission(user, 'products.tax_edit');

    const barcodeChanged = dto.barcode !== undefined && (dto.barcode ?? null) !== product.barcode;
    if (barcodeChanged) assertPermission(user, 'products.barcode_manage');
    if (dto.status === 'INACTIVE' && product.status !== 'INACTIVE') assertPermission(user, 'products.delete');
    const trackExpiry = dto.trackExpiry ?? product.trackExpiry;
    const trackLots = (dto.trackLots ?? product.trackLots) || (dto.trackExpiry === true);
    if (trackExpiry && !trackLots) throw badRequest('VALIDATION_ERROR', 'Expiry tracking needs lot tracking to be on');
    await this.assertRefs(dto);

    const { barcode: _barcode, ...rest } = dto;
    void _barcode;
    const values = { ...rest, ...(priceFields.length ? { mrp: money(prices.mrp), sellingPrice: money(prices.sellingPrice), purchaseCost: money(prices.purchaseCost) } : {}), ...tax, trackLots, trackExpiry };
    const diff = changedFields(product, values);
    if (!diff && !barcodeChanged) return { id };
    await this.dataSource.transaction(async (m) => {
      if (dto.sku && dto.sku.toLowerCase() !== product.sku.toLowerCase()) await this.assertSkuFree(m, dto.sku, id);
      if (diff) await m.update(Product, id, { ...values, updatedBy: user.id });
      if (barcodeChanged) {
        if (dto.barcode) {
          const existing = await m.findOne(ProductBarcode, { where: { barcode: dto.barcode, productId: id } });
          if (!existing) await this.assertBarcodeFree(m, dto.barcode, id);
          const row = existing ?? await m.save(m.create(ProductBarcode, { productId: id, barcode: dto.barcode, kind: 'MANUFACTURER', isPrimary: false, createdBy: user.id }));
          await this.setPrimary(m, id, row.id);
        } else {
          // Clearing the primary barcode removes that code from the product.
          await m.delete(ProductBarcode, { productId: id, isPrimary: true });
          await this.setPrimary(m, id, null);
        }
        await this.audit.log(m, user, {
          action: 'BARCODE_CHANGED', module: 'products', entityType: 'product', entityId: id, reference: product.sku,
          before: { barcode: product.barcode }, after: { barcode: dto.barcode ?? null },
        });
      }
      if (priceFields.length) {
        // Master prices only: invoices already issued keep the prices and MRP they were sold at.
        await this.audit.log(m, user, {
          action: 'PRICE_CHANGED', module: 'products', entityType: 'product', entityId: id, reference: product.sku,
          before: Object.fromEntries(priceFields.map((f) => [f, product[f]])), after: Object.fromEntries(priceFields.map((f) => [f, money(prices[f])])),
        });
      }
      if (taxChanged) {
        await this.audit.log(m, user, {
          action: 'TAX_CHANGED', module: 'products', entityType: 'product', entityId: id, reference: product.sku,
          before: { taxType: product.taxType, vatRate: product.vatRate }, after: tax,
        });
      }
      if (diff) {
        await this.audit.log(m, user, {
          action: 'PRODUCT_UPDATED', module: 'products', entityType: 'product', entityId: id, reference: product.sku, ...diff,
        });
      }
    });
    return { id };
  }

  // ---- Barcodes --------------------------------------------------------------

  @Get('products/:id/barcodes') @AnyPermission('products.view', 'sales.create')
  async barcodes(@Param('id', ParseUUIDPipe) id: string) {
    const rows = (await this.barcodesOf(this.dataSource.manager, [id])).get(id) ?? [];
    return rows.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt.getTime() - b.createdAt.getTime())
      .map((b) => ({ id: b.id, barcode: b.barcode, kind: b.kind, label: b.label, isPrimary: b.isPrimary, createdAt: b.createdAt }));
  }

  private async addBarcodeRow(m: EntityManager, user: AuthUser, product: Product, row: { barcode: string; kind: string; label: string | null; isPrimary: boolean }) {
    const first = (await m.count(ProductBarcode, { where: { productId: product.id } })) === 0;
    const saved = await m.save(m.create(ProductBarcode, { productId: product.id, barcode: row.barcode, kind: row.kind, label: row.label, isPrimary: false, createdBy: user.id }));
    // The first barcode of a product becomes its primary one.
    if (row.isPrimary || first) await this.setPrimary(m, product.id, saved.id);
    await this.audit.log(m, user, {
      action: 'BARCODE_ADDED', module: 'products', entityType: 'product', entityId: product.id, reference: product.sku,
      after: { barcode: row.barcode, kind: row.kind, label: row.label, isPrimary: row.isPrimary || first },
    });
    return { id: saved.id, barcode: saved.barcode, kind: saved.kind, label: saved.label, isPrimary: row.isPrimary || first };
  }

  /** Records an existing barcode (manufacturer's, or an additional one for the same product, flavour or variant). */
  @Post('products/:id/barcodes') @Permissions('products.barcode_manage')
  async addBarcode(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AddBarcodeDto) {
    return this.dataSource.transaction(async (m) => {
      const product = await m.findOne(Product, { where: { id } });
      if (!product) throw notFound('Product');
      await this.assertBarcodeFree(m, dto.barcode, id);
      return this.addBarcodeRow(m, user, product, { barcode: dto.barcode, kind: dto.kind === 'MANUFACTURER' ? 'MANUFACTURER' : 'ADDITIONAL', label: dto.label ?? null, isPrimary: !!dto.isPrimary });
    });
  }

  /** Generates a unique in-house barcode for a product that has none (or needs another). */
  @Post('products/:id/barcodes/generate') @Permissions('products.barcode_manage')
  async generateBarcode(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: GenerateBarcodeDto) {
    return this.dataSource.transaction(async (m) => {
      const product = await m.findOne(Product, { where: { id } });
      if (!product) throw notFound('Product');
      return this.addBarcodeRow(m, user, product, { barcode: await this.nextInternalBarcode(m), kind: 'INTERNAL', label: dto.label ?? null, isPrimary: !!dto.isPrimary });
    });
  }

  @Patch('product-barcodes/:barcodeId') @Permissions('products.barcode_manage')
  async updateBarcode(@CurrentUser() user: AuthUser, @Param('barcodeId', ParseUUIDPipe) barcodeId: string, @Body() dto: UpdateBarcodeDto) {
    return this.dataSource.transaction(async (m) => {
      const row = await m.findOne(ProductBarcode, { where: { id: barcodeId }, relations: { product: true } });
      if (!row) throw notFound('Barcode');
      if (dto.barcode && dto.barcode !== row.barcode) {
        if (row.kind === 'INTERNAL') throw conflict('NOT_ALLOWED', 'A generated barcode cannot be retyped; remove it and add the correct one');
        await this.assertBarcodeFree(m, dto.barcode, row.productId, row.id);
      }
      await m.update(ProductBarcode, row.id, {
        ...(dto.barcode ? { barcode: dto.barcode } : {}), ...(dto.label !== undefined ? { label: dto.label } : {}),
      });
      if (dto.isPrimary === true || (row.isPrimary && dto.barcode)) await this.setPrimary(m, row.productId, row.id);
      if (dto.isPrimary === false && row.isPrimary) throw badRequest('VALIDATION_ERROR', 'Choose another barcode as primary instead');
      await this.audit.log(m, user, {
        action: 'BARCODE_UPDATED', module: 'products', entityType: 'product', entityId: row.productId, reference: row.product!.sku,
        before: { barcode: row.barcode, label: row.label, isPrimary: row.isPrimary }, after: { barcode: dto.barcode ?? row.barcode, label: dto.label === undefined ? row.label : dto.label, isPrimary: dto.isPrimary ?? row.isPrimary },
      });
      return { id: row.id };
    });
  }

  @Delete('product-barcodes/:barcodeId') @HttpCode(200) @Permissions('products.barcode_manage')
  async removeBarcode(@CurrentUser() user: AuthUser, @Param('barcodeId', ParseUUIDPipe) barcodeId: string) {
    return this.dataSource.transaction(async (m) => {
      const row = await m.findOne(ProductBarcode, { where: { id: barcodeId }, relations: { product: true } });
      if (!row) throw notFound('Barcode');
      await m.delete(ProductBarcode, row.id);
      if (row.isPrimary) {
        // The oldest remaining barcode takes over as primary.
        const next = await m.findOne(ProductBarcode, { where: { productId: row.productId }, order: { createdAt: 'ASC', kind: 'DESC', barcode: 'ASC' } });
        await this.setPrimary(m, row.productId, next?.id ?? null);
      }
      await this.audit.log(m, user, {
        action: 'BARCODE_REMOVED', module: 'products', entityType: 'product', entityId: row.productId, reference: row.product!.sku,
        before: { barcode: row.barcode, kind: row.kind, label: row.label, isPrimary: row.isPrimary },
      });
      return { id: row.id };
    });
  }

  // ---- Categories / brands / units ------------------------------------------
  private async saveMaster<T extends ObjectLiteral>(
    user: AuthUser, entity: EntityTarget<T>, label: string, id: string | null, values: Record<string, unknown>,
  ) {
    const repo = this.dataSource.getRepository(entity);
    return this.dataSource.transaction(async (m) => {
      if (id) {
        const row = await repo.findOne({ where: { id } as never });
        if (!row) throw notFound(label);
        const diff = changedFields(row as Record<string, unknown>, values);
        if (diff) {
          await m.update(entity, id, { ...values, updatedBy: user.id } as never);
          await this.audit.log(m, user, {
            action: `${label.toUpperCase()}_UPDATED`, module: 'catalog', entityType: label.toLowerCase(), entityId: id,
            reference: String((row as Record<string, unknown>).name), ...diff,
          });
        }
        return { id };
      }
      const created = await m.save(m.create(entity, { ...values, status: 'ACTIVE', createdBy: user.id } as never));
      await this.audit.log(m, user, {
        action: `${label.toUpperCase()}_CREATED`, module: 'catalog', entityType: label.toLowerCase(),
        entityId: (created as unknown as { id: string }).id, reference: String(values.name), after: values,
      });
      return { id: (created as unknown as { id: string }).id };
    });
  }

  @Get('categories') @AnyPermission('catalog.view', 'products.view', 'sales.create')
  categories(@Query() q: PageQueryDto) {
    return listMaster(this.dataSource.getRepository(Category), q, { searchColumns: ['name'], orderBy: 'name' });
  }
  @Post('categories') @Permissions('catalog.manage')
  createCategory(@CurrentUser() user: AuthUser, @Body() dto: CategoryDto) {
    return this.saveMaster(user, Category, 'Category', null, { ...dto });
  }
  @Patch('categories/:id') @Permissions('catalog.manage')
  updateCategory(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCategoryDto) {
    if (dto.parentId === id) throw badRequest('INVALID_PARENT', 'A category cannot be its own parent');
    return this.saveMaster(user, Category, 'Category', id, { ...dto });
  }

  @Get('brands') @AnyPermission('catalog.view', 'products.view')
  brands(@Query() q: PageQueryDto) {
    return listMaster(this.dataSource.getRepository(Brand), q, { searchColumns: ['name'], orderBy: 'name' });
  }
  @Post('brands') @Permissions('catalog.manage')
  createBrand(@CurrentUser() user: AuthUser, @Body() dto: NamedDto) {
    return this.saveMaster(user, Brand, 'Brand', null, { ...dto });
  }
  @Patch('brands/:id') @Permissions('catalog.manage')
  updateBrand(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateBrandDto) {
    return this.saveMaster(user, Brand, 'Brand', id, { ...dto });
  }

  @Get('units') @AnyPermission('catalog.view', 'products.view')
  units(@Query() q: PageQueryDto) {
    return listMaster(this.dataSource.getRepository(Unit), q, { searchColumns: ['name', 'shortCode'], orderBy: 'name' });
  }
  @Post('units') @Permissions('catalog.manage')
  createUnit(@CurrentUser() user: AuthUser, @Body() dto: UnitDto) {
    return this.saveMaster(user, Unit, 'Unit', null, { ...dto });
  }
  @Patch('units/:id') @Permissions('catalog.manage')
  updateUnit(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUnitDto) {
    if (dto.baseUnitId === id) throw badRequest('INVALID_BASE_UNIT', 'A unit cannot be its own base unit');
    return this.saveMaster(user, Unit, 'Unit', id, { ...dto });
  }
}
