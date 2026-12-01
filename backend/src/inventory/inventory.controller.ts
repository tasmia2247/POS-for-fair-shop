import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { assertBranch, assertPermission, AuthUser, branchScope, CurrentUser, Permissions } from '../auth/auth-user.js';
import { businessDateIn } from '../common/business-date.js';
import { env } from '../config/env.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { BranchPageQueryDto, likeTerm, paginate, toPage } from '../common/pagination.js';
import { emptyToNull, IsDateOnly } from '../common/validators.js';
import { AuditService } from '../core/core.services.js';
import { MOVEMENT_TYPES, ProductLot, StockMovement } from './entities.js';

class StockQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsIn(['true', 'false']) lowStock?: string;
  /** true = one row per product summed over branches, with a per-branch breakdown (BR-008). */
  @IsOptional() @IsIn(['true', 'false']) consolidated?: string;
}
class LotQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() productId?: string;
  /** EXPIRED, EXPIRING (within 30 days) or OK. */
  @IsOptional() @IsIn(['EXPIRED', 'EXPIRING', 'OK']) expiry?: string;
  @IsOptional() @IsIn(['true', 'false']) includeEmpty?: string;
}
class UpdateLotDto {
  /** Correct or record the expiry date; null clears a wrongly entered one. */
  @IsOptional() @emptyToNull() @IsDateOnly() expiryDate?: string | null;
  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) note?: string | null;
}
class MovementQueryDto extends BranchPageQueryDto {
  @IsOptional() @IsUUID() productId?: string;
  @IsOptional() @IsIn(MOVEMENT_TYPES) type?: string;
}

@Controller('inventory')
export class InventoryController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  /**
   * Branch stock (independent per branch, BR-007) or consolidated stock. Consolidation
   * only sums the separate branch balances for viewing — it never pools the stock.
   */
  @Get('stock') @Permissions('inventory.view')
  async stock(@CurrentUser() user: AuthUser, @Query() q: StockQueryDto) {
    const consolidated = q.consolidated === 'true';
    if (consolidated) assertPermission(user, 'inventory.view_consolidated');
    else if (!q.branchId) throw badRequest('VALIDATION_ERROR', 'branchId is required unless consolidated=true');
    else assertBranch(user, q.branchId);
    const scope = branchScope(user, q.branchId);
    const params: unknown[] = [];
    const where: string[] = [`p.status = 'ACTIVE'`];
    const add = (v: unknown) => `$${params.push(v)}`;
    const scopeSql = scope ? `AND bs.branch_id = ANY(${add(scope.length ? scope : [randomUUID()])}::uuid[])` : '';
    if (q.search) where.push(`(p.name ILIKE ${add(likeTerm(q.search))} OR p.sku ILIKE $${params.length} OR p.barcode ILIKE $${params.length})`);
    if (q.categoryId) where.push(`p.category_id = ${add(q.categoryId)}`);
    const having = q.lowStock === 'true' ? 'HAVING COALESCE(SUM(bs.quantity), 0) <= p.reorder_level' : '';
    const base = `
      FROM products p
      JOIN categories c ON c.id = p.category_id
      JOIN units u ON u.id = p.unit_id
      LEFT JOIN branch_stocks bs ON bs.product_id = p.id ${scopeSql}
      LEFT JOIN branches b ON b.id = bs.branch_id
      WHERE ${where.join(' AND ')}
      GROUP BY p.id, c.name, u.short_code ${having}`;
    const total: { count: string }[] = await this.dataSource.query(`SELECT COUNT(*) AS count FROM (SELECT p.id ${base}) x`, params);
    const rows = await this.dataSource.query(
      `SELECT p.id AS "productId", p.sku, p.barcode, p.name, c.name AS "categoryName", u.short_code AS "unitCode",
              p.reorder_level AS "reorderLevel", p.selling_price AS "sellingPrice",
              COALESCE(SUM(bs.quantity), 0)::numeric(14,3) AS quantity,
              COALESCE(SUM(bs.total_cost), 0)::numeric(14,2) AS "totalCost",
              CASE WHEN COALESCE(SUM(bs.quantity), 0) > 0
                   THEN (SUM(bs.total_cost) / SUM(bs.quantity))::numeric(18,6) ELSE 0 END AS "averageCost",
              (COALESCE(SUM(bs.quantity), 0) <= p.reorder_level) AS "lowStock",
              COALESCE(json_agg(json_build_object('branchId', b.id, 'branchCode', b.code, 'branchName', b.name,
                         'quantity', bs.quantity, 'averageCost', bs.average_cost, 'totalCost', bs.total_cost)
                       ORDER BY b.code) FILTER (WHERE bs.id IS NOT NULL), '[]') AS branches
       ${base}
       ORDER BY p.name
       LIMIT ${add(q.pageSize)} OFFSET ${add((q.page - 1) * q.pageSize)}`,
      params,
    );
    // Cost and stock value are shown only to users allowed to see Cost Price.
    const visible = user.can('products.cost_view') ? rows : (rows as Record<string, unknown>[]).map(({ totalCost: _t, averageCost: _a, branches, ...r }) => ({
      ...r, branches: (branches as Record<string, unknown>[]).map(({ averageCost: _x, totalCost: _y, ...b }) => b),
    }));
    return toPage(visible, Number(total[0].count), q);
  }

  /**
   * Lot stock at a branch: every lot/batch with its quantity and expiry, first-expiry-first.
   * Stock that existed before lot tracking, and stock of products that are not lot-tracked,
   * sits in each product's default lot (no lot number, no expiry recorded).
   */
  @Get('lots') @Permissions('inventory.view')
  async lots(@CurrentUser() user: AuthUser, @Query() q: LotQueryDto) {
    if (!q.branchId) throw badRequest('VALIDATION_ERROR', 'branchId is required');
    assertBranch(user, q.branchId);
    const [branch]: { timezone: string }[] = await this.dataSource.query('SELECT timezone FROM branches WHERE id = $1', [q.branchId]);
    const today = businessDateIn(branch?.timezone ?? env().defaultTimezone);
    // Expiry is judged against the date a sale posted now would carry: the calendar date, unless a backdated day is open.
    const [open]: { business_date: string }[] = await this.dataSource.query(
      `SELECT business_date::text FROM daily_closings WHERE branch_id = $1 AND status = 'OPEN' AND (business_date >= $2 OR backdated)`, [q.branchId, today]);
    const asOf = open?.business_date ?? today;
    const params: unknown[] = [q.branchId, asOf];
    const add = (v: unknown) => `$${params.push(v)}`;
    const where = ['ls.branch_id = $1', '$2::date IS NOT NULL'];
    if (q.includeEmpty !== 'true') where.push('ls.quantity > 0');
    if (q.productId) where.push(`ls.product_id = ${add(q.productId)}`);
    if (q.search) where.push(`(p.name ILIKE ${add(likeTerm(q.search))} OR p.sku ILIKE $${params.length} OR l.lot_no ILIKE $${params.length})`);
    const status = `CASE WHEN l.expiry_date IS NULL THEN 'NO_EXPIRY' WHEN l.expiry_date < $2::date THEN 'EXPIRED'
                        WHEN l.expiry_date <= $2::date + 30 THEN 'EXPIRING' ELSE 'OK' END`;
    if (q.expiry) where.push(`${status} = ${add(q.expiry)}`);
    const base = `FROM lot_stocks ls JOIN product_lots l ON l.id = ls.lot_id JOIN products p ON p.id = ls.product_id
                  JOIN units u ON u.id = p.unit_id WHERE ${where.join(' AND ')}`;
    const total: { count: string }[] = await this.dataSource.query(`SELECT COUNT(*) AS count ${base}`, params);
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT l.id AS "lotId", ls.product_id AS "productId", p.product_code AS "productCode", p.sku, p.name, u.short_code AS "unitCode",
              CASE WHEN l.is_default THEN NULL ELSE l.lot_no END AS "lotNo", l.is_default AS "isDefault", l.expiry_date::text AS "expiryDate",
              ${status} AS "expiryStatus", (l.expiry_date - $2::date) AS "daysToExpiry", ls.quantity, l.unit_cost AS "unitCost",
              p.mrp, p.selling_price AS "sellingPrice", l.source, l.note, p.track_lots AS "trackLots", p.track_expiry AS "trackExpiry"
         ${base}
        ORDER BY l.expiry_date NULLS LAST, p.name, l.created_at
        LIMIT ${add(q.pageSize)} OFFSET ${add((q.page - 1) * q.pageSize)}`, params);
    const visible = user.can('products.cost_view') ? rows : rows.map(({ unitCost: _c, ...r }) => r);
    return { ...toPage(visible, Number(total[0].count), q), asOf };
  }

  /**
   * Corrects a lot's expiry date or note. Quantities are never edited here — they change only
   * through purchases, sales, transfers, returns and stock adjustments.
   */
  @Patch('lots/:id') @Permissions('inventory.lot_manage')
  async updateLot(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateLotDto) {
    return this.dataSource.transaction(async (m) => {
      const lot = await m.findOne(ProductLot, { where: { id }, relations: { product: true } });
      if (!lot) throw notFound('Lot');
      if (lot.isDefault && dto.expiryDate) {
        throw conflict('NOT_ALLOWED', 'The default lot holds stock without lot details and cannot be given an expiry date; receive or adjust stock into a named lot instead');
      }
      if (dto.expiryDate === null && lot.product!.trackExpiry && !lot.isDefault) {
        throw conflict('EXPIRY_REQUIRED', `${lot.product!.name} tracks expiry: a lot must keep an expiry date`);
      }
      const values = { ...(dto.expiryDate !== undefined ? { expiryDate: dto.expiryDate } : {}), ...(dto.note !== undefined ? { note: dto.note } : {}) };
      if (Object.keys(values).length === 0) return { id };
      await m.update(ProductLot, id, values);
      await this.audit.log(m, user, {
        action: 'LOT_UPDATED', module: 'inventory', entityType: 'product_lot', entityId: id, reference: `${lot.product!.sku} / ${lot.lotNo}`,
        before: { expiryDate: lot.expiryDate, note: lot.note }, after: values,
      });
      return { id };
    });
  }

  /** Stock ledger: every quantity/value change with its source reference. */
  @Get('movements') @Permissions('inventory.view')
  async movements(@CurrentUser() user: AuthUser, @Query() q: MovementQueryDto) {
    const scope = branchScope(user, q.branchId);
    const qb = this.dataSource.getRepository(StockMovement).createQueryBuilder('sm')
      .leftJoinAndSelect('sm.product', 'p').leftJoinAndSelect('sm.branch', 'b');
    if (scope) qb.andWhere('sm.branch_id IN (:...scope)', { scope: scope.length ? scope : [randomUUID()] });
    if (q.productId) qb.andWhere('sm.product_id = :pid', { pid: q.productId });
    if (q.type) qb.andWhere('sm.type = :type', { type: q.type });
    if (q.from) qb.andWhere('sm.business_date >= :from', { from: q.from });
    if (q.to) qb.andWhere('sm.business_date <= :to', { to: q.to });
    if (q.search) qb.andWhere('(sm.reference_no ILIKE :t OR p.name ILIKE :t OR p.sku ILIKE :t)', { t: likeTerm(q.search) });
    const page = await paginate(qb.orderBy('sm.createdAt', 'DESC'), q);
    const lotIds = [...new Set(page.data.map((r) => r.lotId).filter((x): x is string => !!x))];
    const lots = lotIds.length ? await this.dataSource.getRepository(ProductLot).createQueryBuilder('l').where('l.id IN (:...ids)', { ids: lotIds }).getMany() : [];
    const costs = user.can('products.cost_view');
    return {
      ...page,
      data: page.data.map((r) => {
        const lot = lots.find((l) => l.id === r.lotId);
        const row = { ...r, lotNo: lot && !lot.isDefault ? lot.lotNo : null, lotExpiry: lot?.expiryDate ?? null };
        if (costs) return row;
        const { unitCost: _u, totalCost: _t, balanceValue: _b, ...rest } = row;
        return rest;
      }),
    };
  }
}
