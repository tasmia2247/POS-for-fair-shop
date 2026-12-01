import type { ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import { likeTerm, Page, PageQueryDto, paginate } from './pagination.js';

/** Shared list behaviour for master data: search across columns, status filter, pagination. */
export function listMaster<T extends ObjectLiteral>(
  repo: Repository<T>,
  q: PageQueryDto,
  opts: { searchColumns: string[]; orderBy: string; customise?: (qb: SelectQueryBuilder<T>) => void },
): Promise<Page<T>> {
  const qb = repo.createQueryBuilder('t');
  if (q.search) {
    qb.andWhere(`(${opts.searchColumns.map((c) => `t.${c} ILIKE :term`).join(' OR ')})`, { term: likeTerm(q.search) });
  }
  if (q.status) qb.andWhere('t.status = :status', { status: q.status });
  opts.customise?.(qb);
  qb.orderBy(`t.${opts.orderBy}`, 'ASC');
  return paginate(qb, q);
}

/** Returns only the fields that actually changed, for before/after audit rows. */
export function changedFields<T extends object>(before: T, patch: Partial<T>): { before: Partial<T>; after: Partial<T> } | null {
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  for (const key of Object.keys(patch) as (keyof T)[]) {
    const next = patch[key];
    if (next === undefined) continue;
    if (String(before[key] ?? '') !== String(next ?? '')) {
      b[key] = before[key];
      a[key] = next;
    }
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}
