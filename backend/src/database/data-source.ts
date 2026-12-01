import pg from 'pg';
import { DataSource, DataSourceOptions } from 'typeorm';
import { env } from '../config/env.js';
import { Account, AccountMapping, JournalEntry, JournalEntryLine } from '../accounting/entities.js';
import { AuditLog, DocumentSequence, SystemSetting } from '../core/entities.js';
import { CashMovement, CashSession, CashTransaction, DailyClosing } from '../day-close/entities.js';
import {
  DueCollection,
  Employee,
  EmployeeCreditAccount,
  EmployeeDueTransaction,
  SalaryCreditCycle,
  SalaryCreditUsage,
  SalaryDeductionBatch,
  SalaryDeductionItem,
} from '../employees/entities.js';
import { Expense, ExpenseCategory } from '../expenses/entities.js';
import {
  BranchStock,
  StockAdjustment,
  StockAdjustmentItem,
  StockCount,
  StockCountItem,
  StockMovement,
  StockTransfer,
  StockTransferItem,
} from '../inventory/entities.js';
import { Branch, Organization } from '../organizations/entities.js';
import { Brand, Category, Product, Unit } from '../products/entities.js';
import {
  PurchaseInvoice,
  PurchaseInvoiceItem,
  PurchaseReturn,
  PurchaseReturnItem,
  PurchaseSettlement,
  Vendor,
  VendorPayment,
  VendorTransaction,
} from '../purchases/entities.js';
import {
  PaymentMethod,
  SalesInvoice,
  SalesInvoiceItem,
  SalesPayment,
  SalesReturn,
  SalesReturnItem,
  SalesReturnRefund,
  InvoiceDueSettlement,
} from '../sales/entities.js';
import { ProductBarcode } from '../products/entities.js';
import { LotStock, ProductLot } from '../inventory/entities.js';
import { Permission, Role, RolePermission, User, UserBranch, UserSession } from '../users/entities.js';
import { SnakeNamingStrategy } from './columns.js';
import { MIGRATIONS } from './migrations/index.js';

// A DATE is a calendar day, not an instant: hand it over as 'YYYY-MM-DD' exactly as stored.
// (The driver's default turns it into a JS Date at local midnight, which slips to the
// previous day as soon as it is printed in UTC.)
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

export const ENTITIES = [
  ProductBarcode, ProductLot, LotStock,
  Organization, Branch,
  Role, Permission, RolePermission, User, UserBranch, UserSession,
  SystemSetting, DocumentSequence, AuditLog,
  Account, AccountMapping, JournalEntry, JournalEntryLine,
  Employee, EmployeeCreditAccount, EmployeeDueTransaction, DueCollection, SalaryDeductionBatch, SalaryDeductionItem,
  SalaryCreditCycle, SalaryCreditUsage,
  Category, Brand, Unit, Product,
  BranchStock, StockMovement, StockTransfer, StockTransferItem, StockAdjustment, StockAdjustmentItem, StockCount, StockCountItem,
  PaymentMethod, SalesInvoice, SalesInvoiceItem, SalesPayment, SalesReturn, SalesReturnItem, SalesReturnRefund, InvoiceDueSettlement,
  Vendor, VendorTransaction, PurchaseInvoice, PurchaseInvoiceItem, VendorPayment, PurchaseReturn, PurchaseReturnItem, PurchaseSettlement,
  ExpenseCategory, Expense,
  DailyClosing, CashSession, CashTransaction, CashMovement,
];

export interface DataSourceOverrides {
  database?: string;
  /** Connect as the owner role (schema changes). The running API never sets this. */
  asOwner?: boolean;
}

export function dataSourceOptions(overrides: DataSourceOverrides = {}): DataSourceOptions {
  const { db, defaultTimezone: timezone } = env();
  if (!/^[A-Za-z0-9_+-/]+$/.test(timezone)) throw new Error('DEFAULT_TIMEZONE must be an IANA timezone name');
  return {
    type: 'postgres',
    host: db.host,
    port: db.port,
    username: overrides.asOwner ? db.ownerUsername : db.username,
    password: overrides.asOwner ? db.ownerPassword : db.password,
    database: overrides.database ?? db.database,
    ssl: db.ssl ? { rejectUnauthorized: true } : false,
    entities: ENTITIES,
    migrations: MIGRATIONS,
    migrationsTableName: 'schema_migrations',
    namingStrategy: new SnakeNamingStrategy(),
    // gen_random_uuid() is built into PostgreSQL 13+, so no extension has to be installed.
    uuidExtension: 'pgcrypto',
    installExtensions: false,
    // Schema changes only ever happen through versioned migrations (TDS §4).
    synchronize: false,
    migrationsRun: false,
    logging: ['error'],
    // Every session runs in the business timezone, so now()::date and timestamptz → date
    // casts mean the business calendar day whatever the database server's own setting is.
    extra: { max: db.poolMax, options: `-c TimeZone=${timezone}` },
  };
}

export const createDataSource = (overrides: DataSourceOverrides = {}) => new DataSource(dataSourceOptions(overrides));

/**
 * When a separate owner role runs the migrations, the runtime role must be given row
 * access to the tables — and only that. Called after every migration run; a no-op when
 * the API and the migrations share one role.
 */
export async function grantRuntimeAccess(ds: DataSource): Promise<string | null> {
  const { db } = env();
  if (db.ownerUsername === db.username) return null;
  if (!/^[a-z_][a-z0-9_]*$/.test(db.username)) throw new Error('DB_USERNAME must be a simple lower-case role name');
  const role = `"${db.username}"`;
  await ds.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await ds.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  // The migration history is the owner's record; the API may read it but not alter it.
  await ds.query(`REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${role}`);
  return db.username;
}
