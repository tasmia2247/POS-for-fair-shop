export interface NavItem {
  href: string;
  label: string;
  /** Shown when the user holds any of these permissions (the API enforces them regardless). */
  permissions: string[];
}
export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  {
    label: "Sales",
    items: [
      { href: "/", label: "Dashboard", permissions: ["dashboard.view", "sales.create", "sales.view"] },
      { href: "/pos", label: "Invoice", permissions: ["sales.create"] },
      { href: "/sales", label: "Sales History", permissions: ["sales.view"] },
      { href: "/sales-returns", label: "Sales Returns", permissions: ["sales_returns.view"] },
    ],
  },
  {
    label: "Employees & Credit",
    items: [
      { href: "/employees", label: "Employees", permissions: ["employees.view"] },
      { href: "/due-collection", label: "Due Collection", permissions: ["employee_due.collect", "employee_due.view"] },
      { href: "/salary-deductions", label: "Salary Deduction (HR)", permissions: ["employee_due.export", "employee_due.settle"] },
      { href: "/hr/salary-credit", label: "Salary Credit Report", permissions: ["salary_credit.view"] },
    ],
  },
  {
    label: "Inventory",
    items: [
      { href: "/products", label: "Products", permissions: ["products.view"] },
      { href: "/catalog", label: "Categories & Units", permissions: ["catalog.view"] },
      { href: "/inventory", label: "Stock", permissions: ["inventory.view"] },
      { href: "/stock-transfers", label: "Stock Transfers", permissions: ["stock_transfers.view"] },
      { href: "/stock-adjustments", label: "Stock Adjustments", permissions: ["stock_adjustments.view"] },
      { href: "/stock-counts", label: "Stock Count", permissions: ["stock_counts.view"] },
    ],
  },
  {
    label: "Purchasing",
    items: [
      { href: "/purchases", label: "Purchases", permissions: ["purchases.view"] },
      { href: "/vendors", label: "Vendors", permissions: ["vendors.view"] },
      { href: "/vendor-payments", label: "Vendor Payments", permissions: ["vendor_payments.view"] },
      { href: "/purchase-returns", label: "Purchase Returns", permissions: ["purchase_returns.view"] },
    ],
  },
  {
    label: "Cashbook & Closing",
    items: [
      { href: "/expenses", label: "Expenses", permissions: ["expenses.view"] },
      // Cash positions live only here; these permissions are never available to Salesmen.
      { href: "/cash", label: "Cashbook", permissions: ["cash.view"] },
      { href: "/day-close", label: "Daily Closing", permissions: ["day_close.view"] },
    ],
  },
  {
    label: "Finance",
    items: [
      { href: "/accounting", label: "Accounting", permissions: ["accounting.view"] },
      {
        href: "/reports", label: "Reports",
        permissions: ["reports.sales", "reports.employee", "reports.inventory", "reports.purchasing", "reports.financial", "reports.management"],
      },
    ],
  },
  {
    label: "Administration",
    items: [
      { href: "/admin/users", label: "Users", permissions: ["users.view"] },
      { href: "/admin/roles", label: "Roles & Permissions", permissions: ["roles.view"] },
      { href: "/admin/branches", label: "Branches", permissions: ["branches.manage"] },
      { href: "/admin/settings", label: "System Configuration", permissions: ["settings.view"] },
      { href: "/admin/audit-logs", label: "Audit Logs", permissions: ["audit_logs.view"] },
    ],
  },
];
