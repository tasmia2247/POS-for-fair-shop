import { Controller, Get, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AccountingController } from './accounting/accounting.controller.js';
import { AuthModule } from './auth/auth.module.js';
import { Public } from './auth/auth-user.js';
import { BranchesController } from './branches/branches.controller.js';
import { CoreModule } from './core/core.module.js';
import { dataSourceOptions } from './database/data-source.js';
import { MIGRATIONS } from './database/migrations/index.js';
import { DayCloseController } from './day-close/day-close.controller.js';
import { DayCloseService } from './day-close/day-close.service.js';
import { DueController } from './employee-credit/due.controller.js';
import { DueService } from './employee-credit/due.service.js';
import { SalaryCreditController } from './employee-credit/salary-credit.controller.js';
import { SalaryCreditScheduler } from './employee-credit/salary-credit.scheduler.js';
import { EmployeesController, EmployeesService } from './employees/employees.controller.js';
import { ExpensesController, ExpensesService } from './expenses/expenses.js';
import { InventoryController } from './inventory/inventory.controller.js';
import { ProductsController } from './products/products.controller.js';
import { PurchasesController } from './purchases/purchases.controller.js';
import { PurchasesService } from './purchases/purchases.service.js';
import { AccountingReportsController, ReportsController, ReportsService } from './reports/reports.controller.js';
import { RolesController } from './roles-permissions/roles.controller.js';
import { SalesController } from './sales/sales.controller.js';
import { SalesService } from './sales/sales.service.js';
import { SettingsController } from './settings/settings.controller.js';
import { AdjustmentsController, AdjustmentsService } from './stock-adjustments/adjustments.js';
import { TransfersController, TransfersService } from './stock-transfers/transfers.js';
import { UsersController, UsersService } from './users/users.controller.js';

/** Compares the migrations this build knows with the ones the database has applied. Pure function. */
export function schemaState(known: string[], applied: string[]): 'IN_STEP' | 'DATABASE_AHEAD' | 'BUILD_AHEAD' {
  if (applied.some((name) => !known.includes(name))) return 'DATABASE_AHEAD';
  if (known.some((name) => !applied.includes(name))) return 'BUILD_AHEAD';
  return 'IN_STEP';
}

@Controller('health')
class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Liveness plus one consistency fact: whether this running process and the database are on
   * the same schema version.
   *  IN_STEP        — as it should be
   *  DATABASE_AHEAD — the database has a migration this process does not know: the API was
   *                   not restarted after an update, so newer fields are missing from its answers
   *  BUILD_AHEAD    — this build has migrations that were not applied yet (run db:migrate)
   */
  @Public()
  @Get()
  async health() {
    const applied: { name: string }[] = await this.dataSource.query('SELECT name FROM schema_migrations ORDER BY id');
    return { status: 'ok', time: new Date().toISOString(), schema: schemaState(MIGRATIONS.map((m) => m.name), applied.map((r) => r.name)) };
  }
}

@Module({
  controllers: [UsersController, RolesController, BranchesController, SettingsController],
  providers: [UsersService],
})
class AdministrationModule {}

@Module({
  controllers: [EmployeesController, DueController, SalaryCreditController],
  providers: [EmployeesService, DueService, SalaryCreditScheduler],
})
class EmployeesModule {}

@Module({
  controllers: [ProductsController, InventoryController, TransfersController, AdjustmentsController],
  providers: [TransfersService, AdjustmentsService],
})
class InventoryModule {}

@Module({ controllers: [SalesController], providers: [SalesService] })
class SalesModule {}

@Module({ controllers: [PurchasesController], providers: [PurchasesService] })
class PurchasingModule {}

@Module({
  controllers: [ExpensesController, DayCloseController],
  providers: [ExpensesService, DayCloseService],
  exports: [DayCloseService],
})
class OperationsModule {}

// AccountingReportsController is registered first so /accounting/ledger etc. are not
// captured by parameterised accounting routes.
@Module({
  imports: [OperationsModule],
  controllers: [AccountingReportsController, AccountingController, ReportsController],
  providers: [ReportsService],
})
class AccountingModule {}

@Module({
  imports: [
    TypeOrmModule.forRootAsync({ useFactory: () => dataSourceOptions() }),
    CoreModule,
    AuthModule,
    AdministrationModule,
    EmployeesModule,
    InventoryModule,
    SalesModule,
    PurchasingModule,
    OperationsModule,
    AccountingModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
