import { Body, Controller, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsString, IsUUID, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { JournalService } from '../accounting/journal.service.js';
import { assertBranch, AuthUser, CurrentUser, Permissions } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { D, money, qty, sum } from '../common/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate } from '../common/pagination.js';
import { emptyToNull, IsQuantity } from '../common/validators.js';
import { AuditService, DOC, SequenceService, SettingsService } from '../core/core.services.js';
import { DayService } from '../day-close/day.service.js';
import { StockTransfer, StockTransferItem } from '../inventory/entities.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { Product } from '../products/entities.js';

class TransferItemDto {
  @IsUUID() productId: string;
  @IsQuantity() quantity: string;
}
class CreateTransferDto {
  @IsUUID() fromBranchId: string;
  @IsUUID() toBranchId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => TransferItemDto) items: TransferItemDto[];
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) remarks?: string | null;
}
class DecisionDto {
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) reason?: string | null;
}
class RequiredReasonDto {
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}

/**
 * Inter-branch transfer lifecycle (SRS §21, §55.5):
 *   REQUESTED → APPROVED → DISPATCHED → RECEIVED   (REJECTED / CANCELLED before dispatch)
 * Stock leaves the source only at DISPATCH and enters the destination only at RECEIVE.
 * Costing rule: the source branch's weighted-average cost at dispatch is carried
 * unchanged into the destination, where it is averaged with the stock already there.
 */
@Injectable()
export class TransfersService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly day: DayService,
    private readonly inventory: InventoryService,
    private readonly journal: JournalService,
    private readonly sequences: SequenceService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  private canSee(user: AuthUser, t: StockTransfer) {
    return user.hasBranch(t.fromBranchId) || user.hasBranch(t.toBranchId);
  }

  private async locked(m: EntityManager, id: string): Promise<StockTransfer> {
    const t = await m.createQueryBuilder(StockTransfer, 't').setLock('pessimistic_write').where('t.id = :id', { id }).getOne();
    if (!t) throw notFound('Stock transfer');
    return t;
  }

  private expect(t: StockTransfer, ...statuses: string[]) {
    if (!statuses.includes(t.status)) {
      throw conflict('INVALID_STATUS', `Transfer ${t.transferNo} is ${t.status}; expected ${statuses.join(' or ')}`);
    }
  }

  async create(user: AuthUser, dto: CreateTransferDto) {
    if (dto.fromBranchId === dto.toBranchId) throw badRequest('SAME_BRANCH', 'Source and destination must be different branches');
    // Either side may raise the request: the source pushing stock or the destination asking for it.
    if (!user.hasBranch(dto.fromBranchId) && !user.hasBranch(dto.toBranchId)) {
      throw forbidden('BRANCH_ACCESS_DENIED', 'You do not have access to either branch of this transfer');
    }
    const productIds = dto.items.map((i) => i.productId);
    if (new Set(productIds).size !== productIds.length) throw badRequest('DUPLICATE_LINES', 'A product may appear only once per transfer');
    if (dto.items.some((i) => D(i.quantity).lessThanOrEqualTo(0))) throw badRequest('INVALID_QUANTITY', 'Quantities must be greater than zero');
    const requireApproval = await this.settings.get('transfers.require_approval');
    return this.dataSource.transaction(async (m) => {
      const from = await this.day.loadBranch(m, dto.fromBranchId);
      await this.day.loadBranch(m, dto.toBranchId);
      const products = await m.find(Product, { where: { id: In(productIds), status: 'ACTIVE' } });
      if (products.length !== productIds.length) throw notFound('Product');
      const transferNo = await this.sequences.documentNo(m, DOC.TRANSFER, from.code, businessDateIn(from.timezone));
      const transfer = await m.save(m.create(StockTransfer, {
        transferNo, fromBranchId: dto.fromBranchId, toBranchId: dto.toBranchId, remarks: dto.remarks ?? null,
        status: requireApproval ? 'REQUESTED' : 'APPROVED', requestedBy: user.id,
        approvedBy: requireApproval ? null : user.id, approvedAt: requireApproval ? null : new Date(),
      }));
      await m.insert(StockTransferItem, dto.items.map((i) => ({ transferId: transfer.id, productId: i.productId, quantity: qty(i.quantity) })));
      await this.audit.log(m, user, {
        action: 'TRANSFER_REQUESTED', module: 'stock_transfers', branchId: dto.fromBranchId, entityType: 'stock_transfer',
        entityId: transfer.id, reference: transferNo, after: { to: dto.toBranchId, lines: dto.items.length, status: transfer.status },
      });
      return this.findOne(user, transfer.id, m);
    });
  }

  /** Releasing stock is the source branch's decision. */
  async decide(user: AuthUser, id: string, approve: boolean, reason?: string | null) {
    return this.dataSource.transaction(async (m) => {
      const t = await this.locked(m, id);
      assertBranch(user, t.fromBranchId);
      this.expect(t, 'REQUESTED');
      await m.update(StockTransfer, id, approve
        ? { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() }
        : { status: 'REJECTED', closedBy: user.id, closeReason: reason ?? null });
      await this.audit.log(m, user, {
        action: approve ? 'TRANSFER_APPROVED' : 'TRANSFER_REJECTED', module: 'stock_transfers', branchId: t.fromBranchId,
        entityType: 'stock_transfer', entityId: id, reference: t.transferNo, remarks: reason ?? null,
      });
      return this.findOne(user, id, m);
    });
  }

  async cancel(user: AuthUser, id: string, reason: string) {
    return this.dataSource.transaction(async (m) => {
      const t = await this.locked(m, id);
      if (!this.canSee(user, t)) throw forbidden('BRANCH_ACCESS_DENIED', 'You do not have access to this transfer');
      this.expect(t, 'REQUESTED', 'APPROVED');
      await m.update(StockTransfer, id, { status: 'CANCELLED', closedBy: user.id, closeReason: reason });
      await this.audit.log(m, user, {
        action: 'TRANSFER_CANCELLED', module: 'stock_transfers', branchId: t.fromBranchId, entityType: 'stock_transfer',
        entityId: id, reference: t.transferNo, remarks: reason,
      });
      return this.findOne(user, id, m);
    });
  }

  /** DISPATCH: source stock reduced at source average cost; value moves to Inventory in Transit. */
  async dispatch(user: AuthUser, id: string) {
    return this.dataSource.transaction(async (m) => {
      const t = await this.locked(m, id);
      assertBranch(user, t.fromBranchId);
      this.expect(t, 'APPROVED');
      const branch = await this.day.loadBranch(m, t.fromBranchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const items = await m.find(StockTransferItem, { where: { transferId: id }, relations: { product: true } });
      const stocks = await this.inventory.lockStocks(m, branch.id, items.map((i) => i.productId));
      const ref = { referenceType: 'TRANSFER', referenceId: id, referenceNo: t.transferNo, businessDate: day.businessDate, userId: user.id };
      for (const item of items) {
        const out = await this.inventory.stockOut(
          m, stocks.get(item.productId)!, { branchId: branch.id, productId: item.productId, type: 'TRANSFER_OUT', ...ref },
          item.quantity, item.product!.name,
        );
        item.unitCost = out.unitCost;
        item.totalCost = out.totalCost;
        await m.update(StockTransferItem, item.id, { unitCost: out.unitCost, totalCost: out.totalCost });
      }
      const total = sum(items.map((i) => i.totalCost));
      await this.journal.post(m, {
        branch, ...ref, referenceType: 'TRANSFER_DISPATCH', createdBy: user.id, description: `Transfer ${t.transferNo} dispatched`,
        lines: [{ key: 'INVENTORY_IN_TRANSIT', debit: total }, { key: 'INVENTORY', credit: total }],
      });
      await m.update(StockTransfer, id, {
        status: 'DISPATCHED', dispatchedBy: user.id, dispatchedAt: new Date(), dispatchDate: day.businessDate, totalCost: money(total),
      });
      await this.audit.log(m, user, {
        action: 'TRANSFER_DISPATCHED', module: 'stock_transfers', branchId: branch.id, entityType: 'stock_transfer',
        entityId: id, reference: t.transferNo, after: { totalCost: money(total) },
      });
      return this.findOne(user, id, m);
    });
  }

  /** RECEIVE: destination stock increased at the carried cost; in-transit value is cleared. */
  async receive(user: AuthUser, id: string) {
    return this.dataSource.transaction(async (m) => {
      const t = await this.locked(m, id);
      assertBranch(user, t.toBranchId);
      this.expect(t, 'DISPATCHED');
      const branch = await this.day.loadBranch(m, t.toBranchId);
      const day = await this.day.requireOpenDay(m, branch.id);
      const items = await m.find(StockTransferItem, { where: { transferId: id } });
      const stocks = await this.inventory.lockStocks(m, branch.id, items.map((i) => i.productId));
      const ref = { referenceType: 'TRANSFER', referenceId: id, referenceNo: t.transferNo, businessDate: day.businessDate, userId: user.id };
      for (const item of items) {
        // The same lots that left the source branch arrive here, at the cost they carried.
        const sent = await this.inventory.issuedByLot(m, 'TRANSFER', id, 'TRANSFER_OUT', item.productId);
        for (const part of sent) {
          const lotId = part.lotId ?? (await this.inventory.defaultLot(m, item.productId)).id;
          await this.inventory.stockIn(
            m, stocks.get(item.productId)!, { branchId: branch.id, productId: item.productId, type: 'TRANSFER_IN', ...ref },
            part.quantity, part.totalCost, lotId,
          );
        }
      }
      await this.journal.post(m, {
        branch, ...ref, referenceType: 'TRANSFER_RECEIPT', createdBy: user.id, description: `Transfer ${t.transferNo} received`,
        lines: [{ key: 'INVENTORY', debit: t.totalCost }, { key: 'INVENTORY_IN_TRANSIT', credit: t.totalCost }],
      });
      await m.update(StockTransfer, id, { status: 'RECEIVED', receivedBy: user.id, receivedAt: new Date(), receiveDate: day.businessDate });
      await this.audit.log(m, user, {
        action: 'TRANSFER_RECEIVED', module: 'stock_transfers', branchId: branch.id, entityType: 'stock_transfer',
        entityId: id, reference: t.transferNo, after: { totalCost: t.totalCost },
      });
      return this.findOne(user, id, m);
    });
  }

  async list(user: AuthUser, q: BranchPageQueryDto) {
    const qb = this.dataSource.getRepository(StockTransfer).createQueryBuilder('t')
      .leftJoinAndSelect('t.fromBranch', 'fb').leftJoinAndSelect('t.toBranch', 'tb');
    if (q.branchId) {
      assertBranch(user, q.branchId);
      qb.andWhere('(t.from_branch_id = :b OR t.to_branch_id = :b)', { b: q.branchId });
    } else if (!user.allBranches) {
      qb.andWhere('(t.from_branch_id IN (:...ids) OR t.to_branch_id IN (:...ids))', { ids: user.branchIds.length ? user.branchIds : [randomUUID()] });
    }
    if (q.status) qb.andWhere('t.status = :s', { s: q.status });
    if (q.search) qb.andWhere('t.transfer_no ILIKE :t', { t: likeTerm(q.search) });
    return paginate(qb.orderBy('t.requestedAt', 'DESC'), q);
  }

  async findOne(user: AuthUser, id: string, m: EntityManager = this.dataSource.manager) {
    const t = await m.findOne(StockTransfer, {
      where: { id }, relations: { fromBranch: true, toBranch: true, items: { product: { unit: true } } },
    });
    if (!t) throw notFound('Stock transfer');
    if (!this.canSee(user, t)) throw forbidden('BRANCH_ACCESS_DENIED', 'You do not have access to this transfer');
    return t;
  }
}

@Controller('stock-transfers')
export class TransfersController {
  constructor(private readonly transfers: TransfersService) {}

  @Get() @Permissions('stock_transfers.view')
  list(@CurrentUser() user: AuthUser, @Query() q: BranchPageQueryDto) {
    return this.transfers.list(user, q);
  }
  @Get(':id') @Permissions('stock_transfers.view')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.findOne(user, id);
  }
  @Post() @Permissions('stock_transfers.create')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateTransferDto) {
    return this.transfers.create(user, dto);
  }
  @Post(':id/approve') @HttpCode(200) @Permissions('stock_transfers.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.decide(user, id, true);
  }
  @Post(':id/reject') @HttpCode(200) @Permissions('stock_transfers.approve')
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.transfers.decide(user, id, false, dto.reason);
  }
  @Post(':id/cancel') @HttpCode(200) @Permissions('stock_transfers.cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RequiredReasonDto) {
    return this.transfers.cancel(user, id, dto.reason);
  }
  @Post(':id/dispatch') @HttpCode(200) @Permissions('stock_transfers.dispatch')
  dispatch(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.dispatch(user, id);
  }
  @Post(':id/receive') @HttpCode(200) @Permissions('stock_transfers.receive')
  receive(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.receive(user, id);
  }
}
