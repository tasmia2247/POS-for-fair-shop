/**
 * Permission catalog (SRS §7, TDS §12). Codes are `module.action`. Roles are only a
 * container: what a Manager or Salesman may do is whatever Super Admin assigns in the UI.
 * The defaults below are merely the initial assignment applied by the seed.
 */
type Def = [action: string, description: string];
const catalog: Record<string, { label: string; actions: Def[] }> = {
  dashboard: {
    label: 'Dashboard',
    actions: [
      ['view', 'View dashboard KPIs'],
      ['history', 'Dashboard for other dates: daily, monthly and yearly summaries'],
    ],
  },
  sales: {
    label: 'POS / Sales',
    actions: [
      ['view', 'View sales invoices'],
      ['create', 'Create sales at the POS'],
      ['due', 'Create credit sales that leave an unpaid balance as ordinary employee due'],
      ['discount', 'Give line discounts'],
      ['cancel', 'Cancel a sales invoice'],
      ['print', 'Print / reprint invoices'],
      ['export', 'Export sales data'],
    ],
  },
  sales_returns: {
    label: 'Sales Returns',
    actions: [
      ['view', 'View sales returns'],
      ['create', 'Create sales returns'],
      ['exchange', 'Exchange returned items for replacement products'],
    ],
  },
  employees: {
    label: 'Employees',
    actions: [
      ['view', 'View employees'],
      ['create', 'Create employees'],
      ['edit', 'Edit employees'],
      ['delete', 'Deactivate employees'],
      ['credit_edit', 'Change salary basis / credit percentage'],
      ['salary_credit_edit', 'Change Salary Credit eligibility and percentage'],
    ],
  },
  employee_due: {
    label: 'Employee Credit & Due',
    actions: [
      ['view', 'View employee due and ledgers'],
      ['collect', 'Collect due payments'],
      ['adjust', 'Post due adjustments / opening balances'],
      ['export', 'Generate HR salary-deduction export'],
      ['settle', 'Confirm HR salary deductions'],
    ],
  },
  salary_credit: {
    label: 'Salary Credit',
    actions: [
      ['view', 'View Salary Credit cycles, allowances, usage and monthly report'],
      ['manage_cycles', 'Open or close Salary Credit cycles manually'],
    ],
  },
  products: {
    label: 'Products',
    actions: [
      ['view', 'View products'],
      ['create', 'Create products'],
      ['edit', 'Edit products'],
      ['delete', 'Deactivate products'],
      ['price_edit', 'Change MRP, Sale Price and Cost Price'],
      ['cost_view', 'See Cost Price, average cost and stock value'],
      ['tax_edit', 'Configure product tax / VAT'],
      ['barcode_manage', 'Add, generate, edit and remove product barcodes'],
    ],
  },
  catalog: {
    label: 'Categories, Brands & Units',
    actions: [['view', 'View categories, brands and units'], ['manage', 'Manage categories, brands and units']],
  },
  inventory: {
    label: 'Inventory',
    actions: [
      ['view', 'View branch stock, lots and movements'],
      ['view_consolidated', 'View consolidated stock across branches'],
      ['lot_manage', 'Correct lot details (expiry date, notes)'],
    ],
  },
  stock_counts: {
    label: 'Stock Count',
    actions: [['view', 'View stock counts'], ['create', 'Create and enter stock counts'], ['approve', 'Post stock counts']],
  },
  stock_adjustments: {
    label: 'Stock Adjustment',
    actions: [['view', 'View stock adjustments'], ['create', 'Create stock adjustments'], ['approve', 'Approve / reject stock adjustments']],
  },
  stock_transfers: {
    label: 'Stock Transfer',
    actions: [
      ['view', 'View stock transfers'],
      ['create', 'Request stock transfers'],
      ['approve', 'Approve / reject transfers'],
      ['dispatch', 'Dispatch transfers from the source branch'],
      ['receive', 'Receive transfers at the destination branch'],
      ['cancel', 'Cancel transfers before dispatch'],
    ],
  },
  vendors: {
    label: 'Vendors',
    actions: [['view', 'View vendors'], ['create', 'Create vendors'], ['edit', 'Edit vendors'], ['delete', 'Deactivate vendors']],
  },
  purchases: {
    label: 'Purchasing',
    actions: [
      ['view', 'View purchases'],
      ['create', 'Create branch purchases'],
      ['create_central', 'Create central purchases'],
      ['cancel', 'Cancel purchases'],
      ['export', 'Export purchase data'],
    ],
  },
  purchase_returns: { label: 'Purchase Returns', actions: [['view', 'View purchase returns'], ['create', 'Create purchase returns']] },
  vendor_payments: { label: 'Vendor Payments', actions: [['view', 'View vendor payments'], ['create', 'Record vendor payments']] },
  expenses: {
    label: 'Expenses',
    actions: [
      ['view', 'View expenses'],
      ['create', 'Create expenses'],
      ['edit', 'Edit pending expenses'],
      ['approve', 'Approve / reject expenses'],
      ['cancel', 'Cancel posted expenses'],
    ],
  },
  cash: {
    label: 'Cashbook',
    actions: [
      ['view', 'View the cashbook: opening and closing balances, cash entries and cash reports'],
      ['session', 'Operate an optional cashier till session'],
      ['movement', 'Record manual cash receipts / payments and a branch\'s initial opening balance'],
    ],
  },
  day_close: {
    label: 'Daily Closing (cash reconciliation)',
    actions: [
      ['view', 'View business days and their cash reconciliation'],
      ['open', 'Open a business day'],
      ['close', 'Count cash and close a business day'],
      ['reopen', 'Reopen a closed business day'],
    ],
  },
  accounting: {
    label: 'Accounting',
    actions: [
      ['view', 'View chart of accounts and journals'],
      ['journal_create', 'Post manual journal entries'],
      ['journal_reverse', 'Reverse manual journal entries'],
      ['setup', 'Manage chart of accounts and account mappings'],
    ],
  },
  reports: {
    label: 'Reports',
    actions: [
      ['sales', 'View sales reports'],
      ['employee', 'View employee reports'],
      ['inventory', 'View inventory reports'],
      ['purchasing', 'View purchasing reports'],
      ['financial', 'View financial reports'],
      ['management', 'View management reports'],
      ['export', 'Export reports'],
    ],
  },
  users: {
    label: 'User Management',
    actions: [['view', 'View users'], ['create', 'Create users'], ['edit', 'Edit users / reset passwords'], ['delete', 'Deactivate users']],
  },
  roles: { label: 'Roles & Permissions', actions: [['view', 'View roles and permissions'], ['manage', 'Assign permissions to roles']] },
  branches: { label: 'Branch Management', actions: [['view', 'View branches'], ['manage', 'Manage branches']] },
  settings: {
    label: 'System Configuration',
    actions: [['view', 'View settings, payment methods, expense categories'], ['manage', 'Manage system configuration']],
  },
  audit_logs: { label: 'Audit Logs', actions: [['view', 'View audit logs']] },
};

export interface PermissionDef {
  code: string;
  module: string;
  moduleLabel: string;
  action: string;
  description: string;
}

export const PERMISSIONS: PermissionDef[] = Object.entries(catalog).flatMap(([module, m]) =>
  m.actions.map(([action, description]) => ({ code: `${module}.${action}`, module, moduleLabel: m.label, action, description })),
);
export const PERMISSION_CODES = new Set(PERMISSIONS.map((p) => p.code));

const all = (module: string) => PERMISSIONS.filter((p) => p.module === module).map((p) => p.code);

/** Initial grants only — editable afterwards by Super Admin. */
export const DEFAULT_ROLE_PERMISSIONS: Record<'MANAGER' | 'SALESMAN', string[]> = {
  MANAGER: [
    'dashboard.view',
    'dashboard.history',
    ...all('sales'),
    ...all('sales_returns'),
    'employees.view',
    'employee_due.view',
    'employee_due.collect',
    'salary_credit.view',
    'products.view',
    'products.cost_view',
    'catalog.view',
    'inventory.view',
    'inventory.lot_manage',
    ...all('stock_counts'),
    ...all('stock_adjustments'),
    ...all('stock_transfers'),
    'vendors.view',
    'vendors.create',
    'vendors.edit',
    'purchases.view',
    'purchases.create',
    'purchases.export',
    ...all('purchase_returns'),
    ...all('vendor_payments'),
    ...all('expenses'),
    ...all('cash'),
    'day_close.view',
    'day_close.open',
    'day_close.close',
    'reports.sales',
    'reports.employee',
    'reports.inventory',
    'reports.purchasing',
    'reports.management',
    'reports.export',
    'branches.view',
    'settings.view',
  ],
  SALESMAN: [
    'sales.view',
    'sales.create',
    // sales.due is granted by default to preserve existing behaviour on upgrades;
    // admins who want cash-only Salesmen can untick it in Roles & Permissions and
    // the backend will refuse any sale that would leave an unpaid balance. Salary
    // Credit tenders stay usable either way — their eligibility is per-employee.
    'sales.due',
    'sales.print',
    'employees.view',
    'employee_due.view',
    'employee_due.collect',
    'salary_credit.view',
    'products.view',
    'catalog.view',
    'inventory.view',
    'reports.sales',
    'branches.view',
  ],
};

/**
 * Permissions a role can never hold, whatever is ticked in the matrix. The cashbook —
 * opening and closing balances, cash entries, cash reports and reconciliation — is closed
 * to Salesmen: they sell and collect, but do not see or control the branch's cash position.
 * Nor do they get dashboard history: a Salesman sees today's summary of their own branch,
 * never the figures of other dates, months or years.
 * Manager access stays fully configurable; Super Admin always has everything.
 */
export const ROLE_DENIED_PERMISSIONS: Record<string, string[]> = {
  SALESMAN: [...all('cash'), ...all('day_close'), 'dashboard.history'],
};
export const deniedFor = (roleCode: string): Set<string> => new Set(ROLE_DENIED_PERMISSIONS[roleCode] ?? []);
