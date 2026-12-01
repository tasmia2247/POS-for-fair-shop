import { Global, Module } from '@nestjs/common';
import { JournalService } from '../accounting/journal.service.js';
import { CashService, DayService } from '../day-close/day.service.js';
import { EmployeeCreditService } from '../employee-credit/credit.service.js';
import { SalaryCreditService } from '../employee-credit/salary-credit.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { AuditService, SequenceService, SettingsService } from './core.services.js';

/**
 * Cross-cutting engines shared by every business module: numbering, audit, settings,
 * the journal poster, the business-day lock, the cash ledger, the stock ledger, the
 * employee credit ledger and the Salary Credit cycle manager. They only ever act inside
 * the caller's transaction.
 */
const SHARED = [
  SequenceService, AuditService, SettingsService, JournalService, DayService, CashService, InventoryService,
  EmployeeCreditService, SalaryCreditService,
];

@Global()
@Module({ providers: SHARED, exports: SHARED })
export class CoreModule {}
