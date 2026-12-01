import { Transform } from 'class-transformer';
import { IsOptional, Matches, registerDecorator, ValidationOptions } from 'class-validator';
import { applyDecorators } from '@nestjs/common';

const toDecimalString = () =>
  Transform(({ value }) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : value));

/** Non-negative decimal with at most 2 decimal places (money). Accepts strings or numbers. */
export const IsMoney = (opts: { optional?: boolean } = {}) =>
  applyDecorators(
    ...(opts.optional ? [IsOptional()] : []),
    toDecimalString(),
    Matches(/^\d{1,12}(\.\d{1,2})?$/, { message: '$property must be a non-negative amount with up to 2 decimals' }),
  );

/** Non-negative decimal with at most 3 decimal places (quantity). */
export const IsQuantity = (opts: { optional?: boolean; signed?: boolean } = {}) =>
  applyDecorators(
    ...(opts.optional ? [IsOptional()] : []),
    toDecimalString(),
    Matches(opts.signed ? /^-?\d{1,11}(\.\d{1,3})?$/ : /^\d{1,11}(\.\d{1,3})?$/, {
      message: '$property must be a quantity with up to 3 decimals',
    }),
  );

/** Non-negative decimal with at most 6 decimal places (unit cost / rates). */
export const IsRate = (opts: { optional?: boolean } = {}) =>
  applyDecorators(
    ...(opts.optional ? [IsOptional()] : []),
    toDecimalString(),
    Matches(/^\d{1,12}(\.\d{1,6})?$/, { message: '$property must be a non-negative number with up to 6 decimals' }),
  );

/** Calendar date in YYYY-MM-DD form. */
export function IsDateOnly(options?: ValidationOptions) {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name: 'isDateOnly',
      target: object.constructor,
      propertyName,
      options: { message: `${propertyName} must be a date in YYYY-MM-DD format`, ...options },
      validator: {
        validate(value: unknown) {
          if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const d = new Date(`${value}T00:00:00Z`);
          return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
        },
      },
    });
}

export const trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
export const emptyToNull = () =>
  Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? null : value));
