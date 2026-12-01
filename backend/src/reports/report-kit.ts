import type { DataSource } from 'typeorm';
import { dateTimeIn } from '../common/business-date.js';
import { D, money } from '../common/decimal.js';
import { env } from '../config/env.js';
import type { ColumnType, TableColumn, TableData } from '../exports/export.util.js';

export type ReportGroup = 'sales' | 'employee' | 'inventory' | 'purchasing' | 'financial' | 'management';
export type FilterName = 'branch' | 'dateRange' | 'asOf' | 'product' | 'category' | 'employee' | 'vendor' | 'account' | 'groupBy';

export interface ReportFilters {
  /** null = every branch (global scope); otherwise the branches the caller may read. */
  branchIds: string[] | null;
  from: string;
  to: string;
  productId?: string;
  categoryId?: string;
  employeeId?: string;
  vendorId?: string;
  accountId?: string;
  groupBy?: string;
}

export interface ReportDef {
  key: string;
  title: string;
  group: ReportGroup;
  description: string;
  filters: FilterName[];
  groupByOptions?: { value: string; label: string }[];
  /** An additional permission needed on top of the report group (e.g. cash reports need cash.view). */
  requires?: string;
  run(ds: DataSource, f: ReportFilters): Promise<TableData>;
}

export const MAX_ROWS = 5000;
export const col = (key: string, label: string, type: ColumnType = 'text'): TableColumn => ({ key, label, type });

/** Small positional-parameter SQL builder: every user value is bound, never interpolated. */
export class Q {
  params: unknown[] = [];
  p(v: unknown): string {
    this.params.push(v);
    return `$${this.params.length}`;
  }
  branches(column: string, f: ReportFilters): string {
    return f.branchIds ? ` AND ${column} = ANY(${this.p(f.branchIds)}::uuid[])` : '';
  }
  dates(column: string, f: ReportFilters): string {
    return ` AND ${column} >= ${this.p(f.from)} AND ${column} <= ${this.p(f.to)}`;
  }
  upTo(column: string, f: ReportFilters): string {
    return ` AND ${column} <= ${this.p(f.to)}`;
  }
  eq(column: string, value: string | undefined): string {
    return value ? ` AND ${column} = ${this.p(value)}` : '';
  }
}

export type Row = Record<string, unknown>;

/** Sums every numeric column into a totals row (percent columns are skipped). */
export function totalsOf(rows: Row[], columns: TableColumn[], label = 'TOTAL', skip: string[] = []): Row {
  const totals: Row = {};
  const first = columns.find((c) => !c.type || c.type === 'text' || c.type === 'date');
  if (first) totals[first.key] = label;
  for (const c of columns) {
    if (skip.includes(c.key)) continue;
    if (c.type === 'money' || c.type === 'qty' || c.type === 'number') {
      const total = rows.reduce((s, r) => s.plus(D(r[c.key] as string)), D(0));
      totals[c.key] = c.type === 'money' ? money(total) : c.type === 'qty' ? total.toFixed(3) : total.toFixed(0);
    }
  }
  return totals;
}

export function table(title: string, f: ReportFilters, columns: TableColumn[], rows: Row[], opts: { totals?: boolean | Row; subtitle?: string; skipTotals?: string[] } = {}): TableData {
  const truncated = rows.length > MAX_ROWS;
  const data = truncated ? rows.slice(0, MAX_ROWS) : rows;
  // One consistent decimal format regardless of how the database returned the number.
  for (const row of data) {
    for (const c of columns) {
      const v = row[c.key];
      if (v === null || v === undefined || v === '') continue;
      if (c.type === 'money') row[c.key] = money(v as string);
      else if (c.type === 'qty') row[c.key] = D(v as string).toFixed(3);
    }
  }
  return {
    title,
    subtitle: (opts.subtitle ?? `${f.from} to ${f.to}`) + (truncated ? ` — first ${MAX_ROWS} rows shown, narrow the filters` : ''),
    columns,
    rows: data,
    totals: opts.totals === true ? totalsOf(data, columns, 'TOTAL', opts.skipTotals) : opts.totals || undefined,
    generatedAt: dateTimeIn(env().defaultTimezone),
  };
}

export const pct = (part: unknown, whole: unknown): string => {
  const w = D(whole as string);
  return w.isZero() ? '0.00' : D(part as string).times(100).dividedBy(w).toFixed(2);
};
