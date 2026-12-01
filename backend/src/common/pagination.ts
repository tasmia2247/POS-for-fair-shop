import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { IsDateOnly, trim } from './validators.js';

export class PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page: number = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) pageSize: number = 25;
  @IsOptional() @IsString() @MaxLength(100) @trim() search?: string;
  @IsOptional() @IsString() @MaxLength(30) status?: string;
}

export class BranchPageQueryDto extends PageQueryDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsOptional() @IsDateOnly() from?: string;
  @IsOptional() @IsDateOnly() to?: string;
}

export interface Page<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export function toPage<T>(data: T[], total: number, q: { page: number; pageSize: number }): Page<T> {
  return { data, page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) };
}

export async function paginate<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  q: { page: number; pageSize: number },
): Promise<Page<T>> {
  const [data, total] = await qb
    .skip((q.page - 1) * q.pageSize)
    .take(q.pageSize)
    .getManyAndCount();
  return toPage(data, total, q);
}

/** Escapes LIKE wildcards in user supplied search text. */
export const likeTerm = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
