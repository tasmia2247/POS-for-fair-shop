import bcrypt from 'bcryptjs';
import { DataSource, EntityManager } from 'typeorm';
import { Account, AccountMapping } from '../accounting/entities.js';
import { money } from '../common/decimal.js';
import { env } from '../config/env.js';
import { Employee, EmployeeCreditAccount } from '../employees/entities.js';
import { ExpenseCategory } from '../expenses/entities.js';
import { Branch, Organization } from '../organizations/entities.js';
import { Brand, Category, Product, ProductBarcode, Unit } from '../products/entities.js';
import { Vendor } from '../purchases/entities.js';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS } from '../roles-permissions/permission-catalog.js';
import { PaymentMethod } from '../sales/entities.js';
import { Permission, Role, RolePermission, User, UserBranch } from '../users/entities.js';

/** Baseline chart of accounts (TDS §8) — to be reviewed by Accounts before go-live. */
const ACCOUNTS: [code: string, name: string, type: string, parent: string | null, flags?: { group?: boolean; cash?: boolean }][] = [
  ['1000', 'Assets', 'ASSET', null, { group: true }],
  ['1010', 'Cash in Hand', 'ASSET', '1000', { cash: true }],
  ['1020', 'Bank Account', 'ASSET', '1000', { cash: true }],
  ['1030', 'Card & Mobile Payment Clearing', 'ASSET', '1000', { cash: true }],
  ['1100', 'Employee Receivable', 'ASSET', '1000'],
  ['1105', 'Salary Credit Receivable', 'ASSET', '1000'],
  ['1200', 'Inventory', 'ASSET', '1000'],
  ['1210', 'Inventory in Transit', 'ASSET', '1000'],
  ['1300', 'Salary Deduction Clearing (Payroll)', 'ASSET', '1000'],
  ['2000', 'Liabilities', 'LIABILITY', null, { group: true }],
  ['2010', 'Vendor Payable', 'LIABILITY', '2000'],
  ['2020', 'VAT Payable', 'LIABILITY', '2000'],
  ['3000', 'Equity', 'EQUITY', null, { group: true }],
  ['3010', 'Opening Balance Equity', 'EQUITY', '3000'],
  ['3020', 'Retained Earnings', 'EQUITY', '3000'],
  ['4000', 'Income', 'INCOME', null, { group: true }],
  ['4010', 'Sales Revenue', 'INCOME', '4000'],
  ['4020', 'Sales Returns', 'INCOME', '4000'],
  ['4090', 'Other Income', 'INCOME', '4000'],
  ['5000', 'Cost of Sales', 'EXPENSE', null, { group: true }],
  ['5010', 'Cost of Goods Sold', 'EXPENSE', '5000'],
  ['5020', 'Purchase Price Variance', 'EXPENSE', '5000'],
  ['6000', 'Operating Expenses', 'EXPENSE', null, { group: true }],
  ['6010', 'Transport Expense', 'EXPENSE', '6000'],
  ['6020', 'Packaging Expense', 'EXPENSE', '6000'],
  ['6030', 'Maintenance Expense', 'EXPENSE', '6000'],
  ['6040', 'Electricity Expense', 'EXPENSE', '6000'],
  ['6090', 'Miscellaneous Expense', 'EXPENSE', '6000'],
  ['6095', 'Other Expense', 'EXPENSE', '6000'],
  ['6100', 'Inventory Loss / Write-off', 'EXPENSE', '6000'],
  ['6110', 'Cash Short / Over', 'EXPENSE', '6000'],
];

export const MAPPINGS: [key: string, code: string, description: string][] = [
  ['CASH_IN_HAND', '1010', 'Physical cash (day-close variance, manual cash movements)'],
  ['EMPLOYEE_RECEIVABLE', '1100', 'Employee due control account'],
  ['SALARY_CREDIT_RECEIVABLE', '1105', 'Salary Credit receivable (settled by payroll deduction, not cash)'],
  ['INVENTORY', '1200', 'Inventory control account'],
  ['INVENTORY_IN_TRANSIT', '1210', 'Stock dispatched but not yet received'],
  ['SALARY_DEDUCTION_CLEARING', '1300', 'Receivable from payroll for confirmed salary deductions'],
  ['VENDOR_PAYABLE', '2010', 'Vendor payable control account'],
  ['VAT_PAYABLE', '2020', 'Output VAT collected on sales'],
  ['OPENING_BALANCE_EQUITY', '3010', 'Offset for opening balances'],
  ['SALES_REVENUE', '4010', 'Sales revenue'],
  ['SALES_RETURNS', '4020', 'Sales returns (contra revenue)'],
  ['INVENTORY_GAIN', '4090', 'Stock found / positive adjustments'],
  ['COGS', '5010', 'Cost of goods sold'],
  ['PURCHASE_VARIANCE', '5020', 'Difference between vendor credit and inventory cost on purchase returns'],
  ['INVENTORY_LOSS', '6100', 'Damage, expiry, loss and negative count differences'],
  ['CASH_OVER_SHORT', '6110', 'Cash counted vs expected at day close'],
];

const UNITS: [name: string, code: string, decimal: boolean, base?: string, factor?: string][] = [
  ['Piece', 'PCS', false],
  ['KG', 'KG', true],
  ['Gram', 'GM', true, 'KG', '0.001'],
  ['Liter', 'LTR', true],
  ['Packet', 'PKT', false],
  ['Box', 'BOX', false],
  ['Carton', 'CTN', false],
  ['Dozen', 'DZ', false, 'Piece', '12'],
];
const CATEGORIES = ['Rice', 'Oil', 'Sugar', 'Lentils', 'Household', 'Personal Care', 'Other'];
const EXPENSE_CATEGORIES: [string, string][] = [
  ['Transport', '6010'],
  ['Packaging', '6020'],
  ['Maintenance', '6030'],
  ['Electricity', '6040'],
  ['Miscellaneous', '6090'],
  ['Other', '6095'],
];
const PAYMENT_METHODS: [code: string, name: string, type: string, account: string | null][] = [
  ['CASH', 'Cash', 'CASH', '1010'],
  ['BANK', 'Bank', 'BANK', '1020'],
  ['CARD', 'Credit / Debit Card', 'OTHER', '1030'],
  ['EMPLOYEE_DUE', 'Employee Due', 'EMPLOYEE_DUE', null],
  ['SALARY_CREDIT', 'Salary Credit', 'SALARY_CREDIT', '1105'],
];
const BRANCHES: [code: string, name: string, type: string][] = [
  ['B01', 'Fair Price Shop — Branch 1', 'SHOP'],
  ['B02', 'Fair Price Shop — Branch 2', 'SHOP'],
  ['B03', 'Fair Price Shop — Branch 3', 'SHOP'],
  ['CW', 'Central Store', 'CENTRAL'],
];

async function findOrCreate<T extends { id: string }>(
  m: EntityManager,
  entity: new () => T,
  where: Partial<T>,
  values: Partial<T>,
): Promise<T> {
  const repo = m.getRepository<T>(entity);
  const existing = await repo.findOne({ where: where as never });
  if (existing) return existing;
  const created = repo.create({ ...where, ...values } as unknown as T);
  return repo.save(created);
}

/** Reference data required for the system to operate. Idempotent — safe to re-run. */
export async function seedReferenceData(m: EntityManager) {
  const org = await findOrCreate(m, Organization, { name: 'Ananta Group' }, { status: 'ACTIVE' });
  const tz = env().defaultTimezone;
  for (const [code, name, branchType] of BRANCHES) {
    await findOrCreate(m, Branch, { code }, { name, branchType, organizationId: org.id, timezone: tz, status: 'ACTIVE' });
  }

  const roles: Record<string, Role> = {};
  for (const [code, name, description] of [
    ['SUPER_ADMIN', 'Super Admin', 'System-wide administrator with all permissions and all branches'],
    ['MANAGER', 'Manager', 'Permission-controlled branch management role'],
    ['SALESMAN', 'Salesman', 'Permission-controlled POS role'],
  ]) {
    roles[code] = await findOrCreate(m, Role, { code }, { name, description });
  }

  const permissionIds = new Map<string, string>();
  for (const p of PERMISSIONS) {
    const row = await findOrCreate(m, Permission, { code: p.code }, { module: p.module, action: p.action, description: p.description });
    permissionIds.set(p.code, row.id);
  }
  // Default grants are applied only the first time a role has no permissions at all,
  // so later re-seeding never overrides what Super Admin configured in the UI.
  for (const code of ['MANAGER', 'SALESMAN'] as const) {
    const count = await m.count(RolePermission, { where: { roleId: roles[code].id } });
    if (count === 0) {
      await m.insert(
        RolePermission,
        DEFAULT_ROLE_PERMISSIONS[code].map((c) => ({ roleId: roles[code].id, permissionId: permissionIds.get(c)! })),
      );
    }
  }

  const accounts = new Map<string, Account>();
  for (const [code, name, accountType, parent, flags] of ACCOUNTS) {
    const acc = await findOrCreate(m, Account, { code }, {
      name,
      accountType,
      parentId: parent ? accounts.get(parent)!.id : null,
      isGroup: !!flags?.group,
      isCashEquivalent: !!flags?.cash,
      isSystem: true,
      status: 'ACTIVE',
    });
    accounts.set(code, acc);
  }
  for (const [key, code, description] of MAPPINGS) {
    const exists = await m.findOne(AccountMapping, { where: { key } });
    if (!exists) await m.insert(AccountMapping, { key, accountId: accounts.get(code)!.id, description });
  }
  for (const [code, name, type, account] of PAYMENT_METHODS) {
    await findOrCreate(m, PaymentMethod, { code }, { name, type, accountId: account ? accounts.get(account)!.id : null, status: 'ACTIVE' });
  }
  for (const [name, account] of EXPENSE_CATEGORIES) {
    await findOrCreate(m, ExpenseCategory, { name }, { accountId: accounts.get(account)!.id, status: 'ACTIVE' });
  }

  const units = new Map<string, Unit>();
  for (const [name, shortCode, allowDecimal, base, factor] of UNITS) {
    units.set(
      name,
      await findOrCreate(m, Unit, { name }, {
        shortCode,
        allowDecimal,
        baseUnitId: base ? units.get(base)!.id : null,
        conversionFactor: factor ?? '1',
        status: 'ACTIVE',
      }),
    );
  }
  for (const name of CATEGORIES) await findOrCreate(m, Category, { name }, { status: 'ACTIVE' });
  return { roles };
}

async function ensureUser(
  m: EntityManager,
  input: { username: string; name: string; password: string; roleId: string; allBranches: boolean; branchCodes?: string[] },
) {
  const existing = await m.findOne(User, { where: { username: input.username } });
  if (existing) return { user: existing, created: false };
  const user = await m.save(
    m.create(User, {
      username: input.username,
      name: input.name,
      passwordHash: await bcrypt.hash(input.password, env().bcryptRounds),
      roleId: input.roleId,
      allBranches: input.allBranches,
      status: 'ACTIVE',
      passwordChangedAt: new Date(),
    }),
  );
  for (const code of input.branchCodes ?? []) {
    const branch = await m.findOneOrFail(Branch, { where: { code } });
    await m.insert(UserBranch, { userId: user.id, branchId: branch.id });
  }
  return { user, created: true };
}

/** Optional sample masters for development. Creates no transactions. */
async function seedDemoData(m: EntityManager, roles: Record<string, Role>, password: string) {
  await ensureUser(m, { username: 'manager1', name: 'Branch 1 Manager', password, roleId: roles.MANAGER.id, allBranches: false, branchCodes: ['B01'] });
  await ensureUser(m, { username: 'sales1', name: 'Branch 1 Salesman', password, roleId: roles.SALESMAN.id, allBranches: false, branchCodes: ['B01'] });
  await ensureUser(m, { username: 'sales2', name: 'Branch 2 Salesman', password, roleId: roles.SALESMAN.id, allBranches: false, branchCodes: ['B02'] });

  const cat = async (name: string) => (await m.findOneOrFail(Category, { where: { name } })).id;
  const unit = async (name: string) => (await m.findOneOrFail(Unit, { where: { name } })).id;
  const brand = async (name: string) => (await findOrCreate(m, Brand, { name }, { status: 'ACTIVE' })).id;
  const products: [sku: string, barcode: string, name: string, category: string, unit: string, brand: string, cost: string, price: string, reorder: string][] = [
    ['RICE-MIN-5', '8901000000011', 'Miniket Rice 5 KG', 'Rice', 'Packet', 'Ananta Select', '340', '365', '20'],
    ['RICE-NAZ-KG', '8901000000028', 'Nazirshail Rice (loose)', 'Rice', 'KG', 'Ananta Select', '72', '78', '100'],
    ['OIL-SOY-1', '8901000000035', 'Soybean Oil 1 L', 'Oil', 'Piece', 'Fresh', '165', '175', '30'],
    ['OIL-SOY-5', '8901000000042', 'Soybean Oil 5 L', 'Oil', 'Piece', 'Fresh', '810', '845', '15'],
    ['SUG-WHT-KG', '8901000000059', 'White Sugar (loose)', 'Sugar', 'KG', 'Ananta Select', '128', '135', '80'],
    ['LEN-MSR-KG', '8901000000066', 'Masoor Dal (loose)', 'Lentils', 'KG', 'Ananta Select', '118', '128', '60'],
    ['LEN-MUG-1', '8901000000073', 'Moong Dal 1 KG', 'Lentils', 'Packet', 'Fresh', '150', '162', '25'],
    ['HH-DET-1', '8901000000080', 'Detergent Powder 1 KG', 'Household', 'Packet', 'CleanMax', '135', '150', '20'],
    ['HH-DISH-500', '8901000000097', 'Dishwashing Liquid 500 ml', 'Household', 'Piece', 'CleanMax', '95', '110', '20'],
    ['PC-SOAP-100', '8901000000103', 'Bath Soap 100 g', 'Personal Care', 'Piece', 'CleanMax', '42', '50', '50'],
    ['PC-TP-150', '8901000000110', 'Toothpaste 150 g', 'Personal Care', 'Piece', 'CleanMax', '120', '135', '25'],
    ['OTH-SALT-1', '8901000000127', 'Iodized Salt 1 KG', 'Other', 'Packet', 'Fresh', '36', '42', '40'],
  ];
  for (const [sku, barcode, name, c, u, b, purchaseCost, sellingPrice, reorderLevel] of products) {
    if (await m.findOne(Product, { where: { sku } })) continue;
    const [{ last_number: n }]: { last_number: string }[] = await m.query(
      `INSERT INTO document_sequences (scope, doc_type, period, last_number) VALUES ('GLOBAL', 'PRODUCT', 'ALL', 1)
       ON CONFLICT (scope, doc_type, period) DO UPDATE SET last_number = document_sequences.last_number + 1 RETURNING last_number`);
    const product = await m.save(m.create(Product, {
      productCode: `P${String(n).padStart(6, '0')}`, sku, barcode, name, categoryId: await cat(c), unitId: await unit(u), brandId: await brand(b),
      // Demo data only: MRP is set equal to the sale price, so no saving is implied.
      purchaseCost, sellingPrice, mrp: sellingPrice, reorderLevel, vatRate: '0', status: 'ACTIVE',
    }));
    await m.insert(ProductBarcode, { productId: product.id, barcode, kind: 'MANUFACTURER', isPrimary: true });
  }

  const b1 = await m.findOneOrFail(Branch, { where: { code: 'B01' } });
  const b2 = await m.findOneOrFail(Branch, { where: { code: 'B02' } });
  const b3 = await m.findOneOrFail(Branch, { where: { code: 'B03' } });
  const employees: [code: string, name: string, dept: string, desig: string, salary: string, branch: Branch][] = [
    ['E001', 'Abdul Karim', 'Sewing', 'Operator', '18000', b1],
    ['E002', 'Fatema Begum', 'Finishing', 'Senior Operator', '22000', b1],
    ['E003', 'Rahim Uddin', 'Cutting', 'Supervisor', '30000', b1],
    ['E004', 'Nasrin Akter', 'Quality', 'Inspector', '25000', b2],
    ['E005', 'Jahangir Alam', 'Maintenance', 'Technician', '28000', b2],
    ['E006', 'Shirin Sultana', 'HR & Admin', 'Executive', '35000', b3],
    ['E007', 'Mizanur Rahman', 'Store', 'Store Keeper', '24000', b3],
    ['E008', 'Rokeya Khatun', 'Sewing', 'Operator', '17500', b3],
  ];
  for (const [employeeCode, name, department, designation, salaryAmount, branch] of employees) {
    const existing = await m.findOne(Employee, { where: { employeeCode } });
    if (existing) continue;
    const emp = await m.save(
      m.create(Employee, {
        employeeCode, name, department, designation, company: 'Ananta Group', branchId: branch.id,
        salaryAmount, creditPercentage: '30', employmentStatus: 'ACTIVE', status: 'ACTIVE',
      }),
    );
    await m.insert(EmployeeCreditAccount, {
      employeeId: emp.id,
      creditLimit: money(Number(salaryAmount) * 0.3),
      currentDue: '0',
    });
  }
  for (const [vendorCode, name, contactPerson, phone] of [
    ['V001', 'Meghna Wholesale Traders', 'Mr. Hasan', '01700000001'],
    ['V002', 'City Consumer Distribution', 'Ms. Rupa', '01700000002'],
    ['V003', 'Padma Agro Supplies', 'Mr. Kabir', '01700000003'],
  ]) {
    await findOrCreate(m, Vendor, { vendorCode }, { name, contactPerson, phone, paymentTerms: 'Net 30', status: 'ACTIVE' });
  }
}

export async function runSeed(ds: DataSource) {
  const adminUsername = process.env.SEED_ADMIN_USERNAME ?? 'admin';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  await ds.transaction(async (m) => {
    const { roles } = await seedReferenceData(m);
    if (!adminPassword || adminPassword.startsWith('change-me')) {
      throw new Error('Set SEED_ADMIN_PASSWORD in backend/.env before seeding.');
    }
    const admin = await ensureUser(m, {
      username: adminUsername,
      name: 'System Administrator',
      password: adminPassword,
      roleId: roles.SUPER_ADMIN.id,
      allBranches: true,
    });
    console.log(admin.created ? `Created Super Admin "${adminUsername}".` : `Super Admin "${adminUsername}" already exists.`);
    if ((process.env.SEED_DEMO_DATA ?? 'false').toLowerCase() === 'true') {
      await seedDemoData(m, roles, process.env.SEED_DEMO_USER_PASSWORD ?? adminPassword);
      console.log('Demo masters ensured (users manager1 / sales1 / sales2, products, employees, vendors).');
    }
  });
  console.log('Seed complete.');
}
