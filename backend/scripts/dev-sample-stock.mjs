// Development only: gives the demo products some opening stock so the Invoice screen has
// something to sell. Run after `npm run db:seed` (with SEED_DEMO_DATA=true), with the API running:
//
//   node backend/scripts/dev-sample-stock.mjs
//
// Stock is posted through the API as an OPENING_STOCK adjustment (Dr Inventory / Cr Opening
// Balance Equity), created (and approved, if still pending) like a user would, so stock, lots, journals and audit
// stay consistent. Safe to re-run: a branch that already has a sample adjustment is skipped.
// Signs in as SEED_ADMIN_USERNAME / SEED_ADMIN_PASSWORD from backend/.env; never prints them.
import { readEnv } from './pg-tools.mjs';

const MARKER = 'DEV SAMPLE OPENING STOCK';
const env = { ...readEnv(), ...process.env };
if ((env.NODE_ENV ?? 'development') === 'production') {
  console.error('Refusing to add sample stock with NODE_ENV=production.');
  process.exit(1);
}
const base = (env.API_URL ?? `http://127.0.0.1:${env.PORT ?? 4000}`).replace(/\/$/, '') + '/api/v1';
// Quantities per demo SKU for each branch; unit cost = the product's cost price.
const PLAN = {
  B01: { 'RICE-MIN-5': 40, 'RICE-NAZ-KG': 200, 'OIL-SOY-1': 60, 'OIL-SOY-5': 20, 'SUG-WHT-KG': 150, 'LEN-MSR-KG': 100, 'LEN-MUG-1': 40, 'HH-DET-1': 30, 'HH-DISH-500': 30, 'PC-SOAP-100': 100, 'PC-TP-150': 40, 'OTH-SALT-1': 60 },
  B02: { 'RICE-MIN-5': 20, 'OIL-SOY-1': 30, 'SUG-WHT-KG': 80, 'LEN-MSR-KG': 50, 'PC-SOAP-100': 50, 'OTH-SALT-1': 30 },
};

let token;
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${json?.code ?? ''} ${json?.message ?? text}`.trim());
  return json;
}
const rows = (r) => (Array.isArray(r) ? r : r?.data ?? r?.items ?? []);

try {
  const login = await api('POST', '/auth/login', { username: env.SEED_ADMIN_USERNAME ?? 'admin', password: env.SEED_ADMIN_PASSWORD });
  token = login.accessToken;
  const branches = rows(await api('GET', '/branches'));
  const products = rows(await api('GET', '/products?page=1&pageSize=100'));
  const bySku = new Map(products.map((p) => [p.sku, p]));

  for (const [code, plan] of Object.entries(PLAN)) {
    const branch = branches.find((b) => b.code === code);
    if (!branch) { console.log(`- ${code}: branch not found, skipped`); continue; }
    const existing = rows(await api('GET', `/stock-adjustments?branchId=${branch.id}&page=1&pageSize=100`));
    if (existing.some((a) => a.reason === 'OPENING_STOCK' && (a.remarks ?? '').startsWith(MARKER) && a.status !== 'REJECTED')) {
      console.log(`- ${code}: sample stock already posted, skipped`);
      continue;
    }
    const items = Object.entries(plan)
      .filter(([sku]) => bySku.has(sku))
      .map(([sku, q]) => ({ productId: bySku.get(sku).id, quantityDelta: String(q), unitCost: String(bySku.get(sku).purchaseCost) }));
    if (!items.length) { console.log(`- ${code}: no demo products found (run db:seed with SEED_DEMO_DATA=true)`); continue; }
    const adj = await api('POST', '/stock-adjustments', { branchId: branch.id, reason: 'OPENING_STOCK', items, remarks: `${MARKER} (development data)` });
    // Users who may approve get their adjustment applied at once; otherwise approve it now.
    if (adj.status === 'PENDING') await api('POST', `/stock-adjustments/${adj.id}/approve`, { note: 'Development sample data' });
    console.log(`+ ${code}: posted ${adj.adjustmentNo} with ${items.length} products`);
  }
  console.log('Sample stock done.');
} catch (err) {
  console.error(`Sample stock failed: ${err.message}`);
  console.error('Is the API running (npm run dev:api) and has db:seed run with SEED_DEMO_DATA=true?');
  process.exit(1);
}
