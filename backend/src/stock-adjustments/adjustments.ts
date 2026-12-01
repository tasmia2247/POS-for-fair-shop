import { Body, Controller, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { DataSource, EntityManager, In } from 'typeorm';
import { JournalLineInput, JournalService } from '../accounting/journal.service.js';
import { assertBranch, AuthUser, branchScope, CurrentUser, Permissions } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { cost, D, money, qty, sum } from '../common/decimal.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate } from '../common/pagination.js';
import { emptyToNull, IsDateOnly, IsQuantity, IsRate } from '../common/validators.js';
import { AuditService, DOC, SequenceService, SettingsService } from '../core/core.services.js';
import { DayService } from '../day-close/day.service.js';
import {
  ADJUSTMENT_REASONS, BranchStock, ProductLot, StockAdjustment, StockAdjustmentItem, StockCount, StockCountItem,
} from '../inventory/entities.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { Product } from '../products/entities.js';

const UUID_NONE = '00000000-0000-0000-0000-000000000000';

class AdjustmentItemDto {
  @IsUUID() productId: string;
  /** Signed: positive adds stock, negative removes stock. */
  @IsQuantity({ signed: true }) quantityDelta: string;
  /** Unit cost for increases; defaults to the branch average cost, then the product purchase cost. */
  @IsRate({ optional: true }) unitCost?: string;
  /** Existing lot to adjust. Without it a decrease takes the oldest stock first and an increase goes to the default lot. */
  @IsOptional() @IsUUID() lotId?: string;
  /** For an increase into a new lot of a lot-tracked product. */
  @IsOptional() @emptyToNull() @IsString() @MaxLength(60) lotNo?: string | null;
  @IsOptional() @emptyToNull() @IsDateOnly() expiryDate?: string | null;
}
class CreateAdjustmentDto {
  @IsUUID() branchId: string;
  @IsIn(ADJUSTMENT_REASONS) reason: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => AdjustmentItemDto) items: AdjustmentItemDto[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
}
class DecisionDto {
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) note?: string | null;
}
class CreateCountDto {
  @IsUUID() branchId: string;
  /** Limit the sheet to these products; default is every active product. */
  @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true }) productIds?: string[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
}
class CountItemDto {
  @IsUUID() productId: string;
  @IsQuantity() countedQuantity: string;
}
class UpdateCountDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => CountItemDto) items: CountItemDto[];
}

@Injectable()
export class AdjustmentsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly inventory: InventoryService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  // ---- Stock adjustments (SRS §20) -------------------------------------------

  async create(user: AuthUser, dto: CreateAdjustmentDto) {
    assertBranch(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const adj = await this.createPending(m, user, dto, null);
      // Posts straight away when approval is not required, or the creator is an approver.
      if (!(await this.settings.get('adjustments.require_approval')) || user.can('stock_adjustments.approve')) {
        await this.approveInTransaction(m, user, adj.id, 'Auto-approved on creation');
      }
      return this.findOne(user, adj.id, m);
    });
  }

  private async createPending(m: EntityManager, user: AuthUser, dto: CreateAdjustmentDto, stockCountId: string | null) {
    const productIds = dto.items.map((i) => i.productId);
    if (new Set(productIds).size !== productIds.length) throw badRequest('DUPLICATE_LINES', 'A product may appear only once per adjustment');
    if (dto.items.some((i) => D(i.quantityDelta).isZero())) throw badRequest('INVALID_QUANTITY', 'Adjustment quantity cannot be zero');
    const branch = await this.day.loadBranch(m, dto.branchId);
    const products = await m.find(Product, { where: { id: In(productIds) } });
    if (products.length !== productIds.length) throw notFound('Product');
    for (const i of dto.items) {
      const product = products.find((p) => p.id === i.productId)!;
      if (i.lotId && !(await m.findOne(ProductLot, { where: { id: i.lotId, productId: i.productId } }))) {
        throw badRequest('INVALID_LOT', `The selected lot does not belong to ${product.name}`);
      }
      if ((i.lotNo || i.expiryDate) && (D(i.quantityDelta).lessThan(0) || i.lotId)) {
        throw badRequest('INVALID_LOT', 'A new lot number or expiry can only be given when adding stock without selecting an existing lot');
      }
      if ((i.lotNo || i.expiryDate) && !product.trackLots) throw badRequest('LOT_NOT_TRACKED', `${product.name} is not lot-tracked`);
      if (i.expiryDate && !i.lotNo) throw badRequest('INVALID_LOT', 'Enter the lot number the expiry date belongs to');
    }
    const adjustmentNo = await this.sequences.documentNo(m, DOC.ADJUSTMENT, branch.code, businessDateIn(branch.timezone));
    const adj = await m.save(m.create(StockAdjustment, {
      adjustmentNo, branchId: branch.id, reason: dto.reason, status: 'PENDING', remarks: dto.remarks ?? null,
      stockCountId, createdBy: user.id,
    }));
    await m.insert(StockAdjustmentItem, dto.items.map((i) => ({
      adjustmentId: adj.id, productId: i.productId, quantityDelta: qty(i.quantityDelta), unitCost: i.unitCost ? cost(i.unitCost) : '0',
      lotId: i.lotId ?? null, lotNo: i.lotNo ?? null, expiryDate: i.expiryDate ?? null,
    })));
    await this.audit.log(m, user, {
      action: 'STOCK_ADJUSTMENT_CREATED', module: 'stock_adjustments', branchId: branch.id, entityType: 'stock_adjustment',
      entityId: adj.id, reference: adjustmentNo, after: { reason: dto.reason, lines: dto.items.length },
    });
    return adj;
  }

  async approve(user: AuthUser, id: string, note?: string | null) {
    return this.dataSource.transaction(async (m) => {
      await this.approveInTransaction(m, user, id, note);
      return this.findOne(user, id, m);
    });
  }

  /** Applies the adjustment to stock and posts the write-off / gain journal. */
  private async approveInTransaction(m: EntityManager, user: AuthUser, id: string, note?: string | null) {
    const adj = await m.createQueryBuilder(StockAdjustment, 'a').setLock('pessimistic_write').where('a.id = :id', { id }).getOne();
    if (!adj) throw notFound('Stock adjustment');
    assertBranch(user, adj.branchId);
    if (adj.status !== 'PENDING') throw conflict('INVALID_STATUS', `Adjustment is already ${adj.status.toLowerCase()}`);
    const branch = await this.day.loadBranch(m, adj.branchId);
    const day = await this.day.requireOpenDay(m, branch.id);
    const items = await m.find(StockAdjustmentItem, { where: { adjustmentId: id }, relations: { product: true } });
    const stocks = await this.inventory.lockStocks(m, branch.id, items.map((i) => i.productId));
    const ref = { referenceType: 'ADJUSTMENT', referenceId: id, referenceNo: adj.adjustmentNo, businessDate: day.businessDate, userId: user.id };
    let gains = D(0);
    let losses = D(0);
    for (const item of items) {
      const stock = stocks.get(item.productId)!;
      const delta = D(item.quantityDelta);
      if (delta.lessThan(0)) {
        const out = await this.inventory.stockOut(
          m, stock, { branchId: branch.id, productId: item.productId, type: 'ADJUSTMENT_OUT', ...ref }, delta.abs(), item.product!.name,
          item.lotId ? { lotId: item.lotId } : {},
        );
        losses = losses.plus(D(out.totalCost));
        await m.update(StockAdjustmentItem, item.id, { unitCost: out.unitCost, totalCost: money(D(out.totalCost).negated()) });
      } else {
        const unit = !D(item.unitCost).isZero() ? D(item.unitCost)
          : !D(stock.averageCost).isZero() ? D(stock.averageCost) : D(item.product!.purchaseCost);
        const value = delta.times(unit).toDecimalPlaces(2);
        // Into the chosen lot, a newly named lot, or — when nothing is known about the lot — the default lot.
        const lotId = item.lotId
          ?? (item.lotNo
            ? (await this.inventory.namedLot(m, item.product!, { lotNo: item.lotNo, expiryDate: item.expiryDate, unitCost: unit, source: 'ADJUSTMENT', userId: user.id, businessDate: day.businessDate })).id
            : (await this.inventory.defaultLot(m, item.productId)).id);
        await this.inventory.stockIn(m, stock, { branchId: branch.id, productId: item.productId, type: 'ADJUSTMENT_IN', ...ref }, delta, value, lotId);
        if (!item.lotId) await m.update(StockAdjustmentItem, item.id, { lotId });
        gains = gains.plus(value);
        await m.update(StockAdjustmentItem, item.id, { unitCost: cost(unit), totalCost: money(value) });
      }
    }
    const lines: JournalLineInput[] = [];
    if (losses.greaterThan(0)) {
      lines.push({ key: 'INVENTORY_LOSS', debit: losses, description: adj.reason }, { key: 'INVENTORY', credit: losses });
    }
    if (gains.greaterThan(0)) {
      lines.push(
        { key: 'INVENTORY', debit: gains },
        { key: adj.reason === 'OPENING_STOCK' ? 'OPENING_BALANCE_EQUITY' : 'INVENTORY_GAIN', credit: gains, description: adj.reason },
      );
    }
    await this.journal.post(m, { branch, ...ref, createdBy: user.id, description: `Stock adjustment ${adj.adjustmentNo} (${adj.reason})`, lines });
    await m.update(StockAdjustment, id, {
      status: 'APPROVED', approvedBy: user.id, approvedAt: new Date(), decisionNote: note ?? null,
      businessDate: day.businessDate, totalCost: money(gains.minus(losses)),
    });
    await this.audit.log(m, user, {
      action: 'STOCK_ADJUSTED', module: 'stock_adjustments', branchId: branch.id, entityType: 'stock_adjustment', entityId: id,
      reference: adj.adjustmentNo, after: { reason: adj.reason, gains: money(gains), losses: money(losses) }, remarks: note ?? null,
    });
  }

  async reject(user: AuthUser, id: string, note?: string | null) {
    return this.dataSource.transaction(async (m) => {
      const adj = await m.createQueryBuilder(StockAdjustment, 'a').setLock('pessimistic_write').where('a.id = :id', { id }).getOne();
      if (!adj) throw notFound('Stock adjustment');
      assertBranch(user, adj.branchId);
      if (adj.status !== 'PENDING') throw conflict('INVALID_STATUS', `Adjustment is already ${adj.status.toLowerCase()}`);
      await m.update(StockAdjustment, id, { status: 'REJECTED', approvedBy: user.id, approvedAt: new Date(), decisionNote: note ?? null });
      await this.audit.log(m, user, {
        action: 'STOCK_ADJUSTMENT_REJECTED', module: 'stock_adjustments', branchId: adj.branchId, entityType: 'stock_adjustment',
        entityId: id, reference: adj.adjustmentNo, remarks: note ?? null,
      });
      return this.findOne(user, id, m);
    });
  }

  async list(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(StockAdjustment).createQueryBuilder('a').leftJoinAndSelect('a.branch', 'b');
    if (scope) qb.andWhere('a.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.status) qb.andWhere('a.status = :s', { s: q.status });
    if (q.search) qb.andWhere('a.adjustment_no ILIKE :t', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('a.createdAt', 'DESC'), q);
  }

  async findOne(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const adj = await m.findOne(StockAdjustment, { where: { id }, relations: { branch: true, items: { product: { unit: true } } } });
    if (!adj) throw notFound('Stock adjustment');
    assertBranch(user, adj.branchId);
    return adj;
  }

  // ---- Stock count (SRS §19) -------------------------------------------------

  async createCount(user: AuthUser, dto: CreateCountDto) {
    assertBranch(user, dto.branchId);
    return this.dataSource.transaction(async (m) => {
      const branch = await this.day.loadBranch(m, dto.branchId);
      const products = await m.find(Product, {
        where: dto.productIds?.length ? { id: In(dto.productIds), status: 'ACTIVE' } : { status: 'ACTIVE' },
        order: { name: 'ASC' },
      });
      if (products.length === 0) throw badRequest('NO_PRODUCTS', 'No active products to count');
      const stocks = await m.find(BranchStock, { where: { branchId: branch.id } });
      const onHand = new Map(stocks.map((s) => [s.productId, s.quantity]));
      const countNo = await this.sequences.documentNo(m, DOC.STOCK_COUNT, branch.code, businessDateIn(branch.timezone));
      const count = await m.save(m.create(StockCount, { countNo, branchId: branch.id, status: 'DRAFT', remarks: dto.remarks ?? null, createdBy: user.id }));
      await m.insert(StockCountItem, products.map((p) => ({ countId: count.id, productId: p.id, systemQuantity: qty(onHand.get(p.id)) })));
      return this.findCount(user, count.id, m);
    });
  }

  async updateCount(user: AuthUser, id: string, dto: UpdateCountDto) {
    return this.dataSource.transaction(async (m) => {
      const count = await m.createQueryBuilder(StockCount, 'c').setLock('pessimistic_write').where('c.id = :id', { id }).getOne();
      if (!count) throw notFound('Stock count');
      assertBranch(user, count.branchId);
      if (count.status !== 'DRAFT') throw conflict('INVALID_STATUS', 'Only a draft count can be edited');
      const items = await m.find(StockCountItem, { where: { countId: id } });
      for (const entry of dto.items) {
        const item = items.find((i) => i.productId === entry.productId);
        if (!item) throw badRequest('INVALID_ITEM', 'Product is not part of this count sheet');
        await m.update(StockCountItem, item.id, {
          countedQuantity: qty(entry.countedQuantity), difference: qty(D(entry.countedQuantity).minus(D(item.systemQuantity))),
        });
      }
      return this.findCount(user, id, m);
    });
  }

  /**
   * Posts the count: differences are computed against the LIVE system quantity (under
   * row locks) and become a COUNT_DIFFERENCE stock adjustment through the normal
   * approval rule, so count corrections are audited exactly like any other adjustment.
   */
  async postCount(user: AuthUser, id: string) {
    return this.dataSource.transaction(async (m) => {
      const count = await m.createQueryBuilder(StockCount, 'c').setLock('pessimistic_write').where('c.id = :id', { id }).getOne();
      if (!count) throw notFound('Stock count');
      assertBranch(user, count.branchId);
      if (count.status !== 'DRAFT') throw conflict('INVALID_STATUS', `Count is already ${count.status.toLowerCase()}`);
      const counted = (await m.find(StockCountItem, { where: { countId: id } })).filter((i) => i.countedQuantity !== null);
      if (counted.length === 0) throw conflict('NOTHING_COUNTED', 'Enter at least one counted quantity before posting');
      const stocks = await this.inventory.lockStocks(m, count.branchId, counted.map((i) => i.productId));
      const diffs: AdjustmentItemDto[] = [];
      for (const item of counted) {
        const live = D(stocks.get(item.productId)!.quantity);
        const difference = D(item.countedQuantity).minus(live);
        await m.update(StockCountItem, item.id, { systemQuantity: qty(live), difference: qty(difference) });
        if (!difference.isZero()) diffs.push({ productId: item.productId, quantityDelta: qty(difference) });
      }
      let adjustmentId: string | null = null;
      if (diffs.length) {
        const adj = await this.createPending(
          m, user, { branchId: count.branchId, reason: 'COUNT_DIFFERENCE', items: diffs, remarks: `Stock count ${count.countNo}` }, id,
        );
        adjustmentId = adj.id;
        if (!(await this.settings.get('adjustments.require_approval')) || user.can('stock_adjustments.approve')) {
          await this.approveInTransaction(m, user, adj.id, `Posted from stock count ${count.countNo}`);
        }
      }
      await m.update(StockCount, id, { status: 'POSTED', postedBy: user.id, postedAt: new Date(), adjustmentId });
      await this.audit.log(m, user, {
        action: 'STOCK_COUNT_POSTED', module: 'stock_counts', branchId: count.branchId, entityType: 'stock_count', entityId: id,
        reference: count.countNo, after: { counted: counted.length, differences: diffs.length, adjustmentId },
      });
      return this.findCount(user, id, m);
    });
  }

  async cancelCount(user: AuthUser, id: string) {
    const count = await this.dataSource.getRepository(StockCount).findOne({ where: { id } });
    if (!count) throw notFound('Stock count');
    assertBranch(user, count.branchId);
    if (count.status !== 'DRAFT') throw conflict('INVALID_STATUS', 'Only a draft count can be cancelled');
    await this.dataSource.getRepository(StockCount).update(id, { status: 'CANCELLED' });
    return this.findCount(user, id);
  }

  async counts(user: AuthUser, q: BranchPageQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(StockCount).createQueryBuilder('c').leftJoinAndSelect('c.branch', 'b');
    if (scope) qb.andWhere('c.branch_id IN (:...scope)', { scope: scope.length ? scope : [UUID_NONE] });
    if (q.status) qb.andWhere('c.status = :s', { s: q.status });
    return paginate(qb.orderBy('c.createdAt', 'DESC'), q);
  }

  async findCount(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const count = await m.findOne(StockCount, { where: { id }, relations: { branch: true, items: { product: { unit: true } } } });
    if (!count) throw notFound('Stock count');
    assertBranch(user, count.branchId);
    count.items!.sort((a, b) => a.product!.name.localeCompare(b.product!.name));
    return { ...count, totals: { items: count.items!.length, counted: count.items!.filter((i) => i.countedQuantity !== null).length, differences: sum(count.items!.map((i) => D(i.difference).abs())).toFixed(3) } };
  }
}

@Controller()
export class AdjustmentsController {
  constructor(private readonly service: AdjustmentsService) {}

  @Get('stock-adjustments') @Permissions('stock_adjustments.view')
  list(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.list(user, q);
  }
  @Get('stock-adjustments/:id') @Permissions('stock_adjustments.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(user, id);
  }
  @Post('stock-adjustments') @Permissions('stock_adjustments.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateAdjustmentDto) {
    return this.service.create(user, dto);
  }
  @Post('stock-adjustments/:id/approve') @HttpCode(200) @Permissions('stock_adjustments.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.service.approve(user, id, dto.note);
  }
  @Post('stock-adjustments/:id/reject') @HttpCode(200) @Permissions('stock_adjustments.approve')
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.service.reject(user, id, dto.note);
  }

  @Get('stock-counts') @Permissions('stock_counts.view')
  counts(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.service.counts(user, q);
  }
  @Get('stock-counts/:id') @Permissions('stock_counts.view')
  count(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findCount(user, id);
  }
  @Post('stock-counts') @Permissions('stock_counts.create')
  createCount(@CurrentUser() user: AuthUser, @Body() dto: CreateCountDto) {
    return this.service.createCount(user, dto);
  }
  @Patch('stock-counts/:id/items') @Permissions('stock_counts.create')
  updateCount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCountDto) {
    return this.service.updateCount(user, id, dto);
  }
  @Post('stock-counts/:id/post') @HttpCode(200) @Permissions('stock_counts.approve')
  postCount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.postCount(user, id);
  }
  @Post('stock-counts/:id/cancel') @HttpCode(200) @Permissions('stock_counts.create')
  cancelCount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancelCount(user, id);
  }
}
