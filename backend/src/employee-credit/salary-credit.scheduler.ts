import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { businessDateIn } from '../common/business-date.js';
import { env } from '../config/env.js';
import { SalaryCreditService } from './salary-credit.service.js';

/**
 * Server-side scheduler that opens the current Salary Credit cycle for every eligible
 * employee without anyone having to visit a page. Compatible with the existing
 * architecture — no new dependencies.
 *
 * Strategy:
 *  - On application boot, run one sweep immediately so a server restart on or past the
 *    5th catches up any missed cycles.
 *  - Afterwards, re-check once an hour: if the business date (Asia/Dhaka) just rolled
 *    into a new day whose day-of-month is 5, run a sweep. Hourly polling is cheap and
 *    survives clock skew, DST, and short outages far more robustly than a one-shot
 *    daily timer.
 *
 * All work is idempotent — `ensureCurrentCycle` holds a row lock and a unique partial
 * index enforces "one OPEN cycle per employee" at the database layer, so repeated runs
 * never create duplicate allowances or deduct anything twice.
 *
 * The scheduler is disabled during automated tests so the per-test clock stays in
 * control (tests invoke `openCurrentCycleForAll` directly when they need it).
 */
@Injectable()
export class SalaryCreditScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SalaryCreditScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private lastHandledDate: string | null = null;

  constructor(private readonly salaryCredit: SalaryCreditService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    const today = businessDateIn(env().defaultTimezone);
    try {
      const result = await this.salaryCredit.openCurrentCycleForAll(today);
      this.logger.log(
        `Boot sweep for ${today}: ${result.opened} new cycle(s), ${result.alreadyOpen} already open, ${result.errors} error(s) across ${result.eligible} eligible employees`,
      );
    } catch (err) {
      this.logger.error(`Boot sweep failed: ${(err as Error).message}`);
    }
    this.lastHandledDate = today;
    // Hourly tick — small, cheap, survives DST and short clock jumps.
    this.timer = setInterval(() => void this.tick(), 60 * 60 * 1000);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const today = businessDateIn(env().defaultTimezone);
    if (today === this.lastHandledDate) return;
    this.lastHandledDate = today;
    // Day-of-month 5 is the first day of a new Salary Credit cycle. We also sweep after
    // boot (above) and on every POS sale (lazy ensure) — this is the belt-and-braces path.
    const day = Number(today.slice(-2));
    if (day !== 5) return;
    try {
      const result = await this.salaryCredit.openCurrentCycleForAll(today);
      this.logger.log(
        `Monthly 5th sweep for ${today}: ${result.opened} new cycle(s), ${result.alreadyOpen} already open, ${result.errors} error(s) across ${result.eligible} eligible employees`,
      );
    } catch (err) {
      this.logger.error(`Monthly 5th sweep failed: ${(err as Error).message}`);
    }
  }
}
