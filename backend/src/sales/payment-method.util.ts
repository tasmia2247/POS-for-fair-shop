import { EntityManager, In } from 'typeorm';
import { badRequest } from '../common/errors.js';
import { PaymentMethod } from './entities.js';

/** Loads active payment methods by code; rejects unknown or inactive codes. */
export async function loadPaymentMethods(m: EntityManager, codes: string[]): Promise<Map<string, PaymentMethod>> {
  const unique = [...new Set(codes)];
  if (unique.length === 0) return new Map();
  const rows = await m.find(PaymentMethod, { where: { code: In(unique), status: 'ACTIVE' } });
  const map = new Map(rows.map((r) => [r.code, r]));
  const missing = unique.filter((c) => !map.has(c));
  if (missing.length) throw badRequest('UNKNOWN_PAYMENT_METHOD', `Unknown or inactive payment method: ${missing.join(', ')}`);
  return map;
}

/** A tender that moves money (anything except employee due) must have a settlement account. */
export function settlementAccount(pm: PaymentMethod): string {
  if (!pm.accountId) throw badRequest('PAYMENT_METHOD_UNMAPPED', `Payment method ${pm.code} has no settlement account`);
  return pm.accountId;
}
