// Response shapes of the API used across pages (money and quantities are decimal strings).

export interface Employee {
  id: string; employeeCode: string; name: string; company: string | null; department: string | null; designation: string | null;
  phone: string | null; branchId: string; branchName?: string; salaryAmount: string; creditPercentage: string;
  employmentStatus: string; status: string; creditLimit: string; currentDue: string; availableCredit: string;
  salaryCreditEnabled?: boolean; salaryCreditPercentage?: string; salaryCreditMonthlyAllowance?: string;
}

/** Salary Credit (monthly 5th→4th cycle) — distinct from Ordinary Due; never summed with it. */
export interface SalaryCreditSummary {
  employeeId: string; employeeCode: string; name: string;
  salaryAmount: string; salaryCreditEnabled: boolean; salaryCreditPercentage: string;
  currentCycle: {
    id: string; cycleStart: string; cycleEnd: string;
    allowance: string; used: string; available: string; status: "OPEN" | "CLOSED";
  } | null;
  pendingDeduction: string;
  history: {
    id: string; cycleStart: string; cycleEnd: string;
    allowance: string; used: string; pendingDeduction: string;
    status: "OPEN" | "CLOSED"; closedAt: string | null;
  }[];
}

export interface SalaryCreditUsageRow {
  id: string; cycleId: string; cycleStart: string;
  branchId: string; branchCode: string; branchName: string;
  invoiceId: string; invoiceNo: string;
  returnId: string | null; returnNo: string | null;
  type: "PURCHASE" | "RETURN_REVERSAL";
  amount: string; balanceAfter: string; businessDate: string; createdAt: string;
}

/** One row of the employee-wise outstanding summary (GET /employee-due). */
export interface EmployeeDueRow {
  id: string; employeeCode: string; name: string; department: string | null; designation: string | null; branchId: string;
  branchName: string | null; status: string; creditLimit: string; currentDue: string; availableCredit: string; lastActivity: string | null;
  /** Due open on invoices of the selected branch scope (the part collectable there). */
  branchDue: string;
}
export interface EmployeeDueOverview {
  data: EmployeeDueRow[]; page: number; pageSize: number; total: number; totalPages: number;
  summary: {
    totalOutstanding: string; employeesWithDue: number; employees: number;
    /** COMPANY: sum of employee balances. BRANCH: due open on the scope's invoices. */
    scope: "COMPANY" | "BRANCH"; linkedToInvoices: string; notLinkedToInvoice: string;
  };
  reconciliation: { employeeBalances: string; dueLedger: string; generalLedger: string; reconciled: boolean };
}

/** Figures of one branch (or the company) in an employee's due breakdown. */
export interface DueBucket {
  originalDue: string; cashCollected: string; bankCollected: string; otherCollected: string; collected: string; salaryDeducted: string;
  returnAdjustment: string; otherAdjustment: string; remainingDue: string; invoices: number; openInvoices: number;
}
export interface DueInvoiceRow extends Omit<DueBucket, "invoices" | "openInvoices"> {
  invoiceId: string; invoiceNo: string; invoiceDate: string; status: string; branchId: string; branchCode: string; branchName: string; invoiceTotal: string;
}
export interface EmployeeDueBreakdown {
  employeeId: string; employeeCode: string; name: string; homeBranchId: string; homeBranchName: string | null;
  creditLimit: string; currentDue: string; availableCredit: string;
  /** branchId null = "Other branches" (branches the viewer is not granted, amounts only). */
  branches: (DueBucket & { branchId: string | null; branchCode: string; branchName: string })[];
  notLinkedToInvoice: string;
  companyTotal: DueBucket & { totalDue: string };
  invoices: DueInvoiceRow[];
  selectedBranch: { branchId: string; eligibleDue: string; eligibleInvoices: DueInvoiceRow[] } | null;
  reconciled: boolean;
}

export interface ProductBarcode { id: string; barcode: string; kind: "MANUFACTURER" | "ADDITIONAL" | "INTERNAL"; label: string | null; isPrimary: boolean }

/** A lot/batch with stock at a branch (the default lot has isDefault and no real lot number). */
export interface LotOption {
  lotId: string; lotNo: string; expiryDate: string | null; isDefault: boolean; quantity: string; expired: boolean;
  /** Only for users allowed to see cost. */
  unitCost?: string;
}

export interface Product {
  id: string; productCode: string; sku: string; barcode: string | null; name: string; status: string; categoryId: string; categoryName?: string;
  brandId: string | null; brandName: string | null; unitId: string; unitName?: string; unitCode?: string; allowDecimal: boolean;
  /** MRP, Sale Price and (only for users allowed to see it) Cost Price are independent values. */
  mrp: string; sellingPrice: string; purchaseCost?: string;
  /** Tax is optional: taxType is null and vatRate 0 when none is configured. Tax is added on top of the price. */
  taxType: "VAT" | "SD" | "OTHER" | null; vatRate: string;
  reorderLevel: string; trackLots: boolean; trackExpiry: boolean; barcodes: ProductBarcode[]; stockQuantity?: string;
}

/** What a scan (barcode, SKU or Product ID) resolved to, with stock and sellable lots at the branch. */
export interface ProductLookup {
  product: Product; matchedBy: "BARCODE" | "SKU" | "PRODUCT_ID"; matchedBarcode: { barcode: string; kind: string; label: string | null } | null;
  stockQuantity: string; sellableQuantity: string; blockExpired: boolean; lots: LotOption[];
}

export interface PaymentMethod {
  id: string; code: string; name: string;
  type: "CASH" | "BANK" | "EMPLOYEE_DUE" | "SALARY_CREDIT" | "OTHER"; status: string;
  accountId: string | null; account?: { code: string; name: string } | null;
}

export interface InvoiceItem {
  id: string; lineNo: number; productId: string; sku: string; productName: string; unitCode: string; quantity: string;
  /** Lot, MRP and tax exactly as they were when the invoice was issued (null on older invoices). */
  lotId: string | null; lotNo: string | null; lotExpiry: string | null; mrp: string | null; mrpSavings: string; taxType: string | null;
  unitPrice: string; discount: string; netAmount: string; taxRate: string; taxAmount: string; lineTotal: string; returnedQuantity: string;
}
export interface Invoice {
  id: string; invoiceNo: string; status: string; businessDate: string; createdAt: string;
  branch: { id: string; code: string; name: string; address: string | null; phone: string | null };
  employee: { id: string; employeeCode: string; name: string; department: string | null };
  salesman: { id: string; name: string };
  /** total = payable amount; paidAmount + dueAmount = total. Change is cash handed back and is not a payment. */
  subtotal: string; discountTotal: string; taxTotal: string; total: string; paidAmount: string; dueAmount: string;
  /** Σ (MRP − actual selling price) × quantity; a price below MRP and a discount are each counted once. */
  savingsTotal: string;
  cashReceived: string; changeAmount: string;
  /** Remaining invoice due = dueAmount − dueReversed (returns) − dueSettled (collections after checkout). */
  returnedTotal: string; dueReversed: string; dueSettled: string; dueOutstanding: string; remarks: string | null;
  /** Collections, salary deductions and return credits applied to this invoice after checkout. */
  settlements: { id: string; type: string; referenceNo: string | null; amount: string; businessDate: string; createdAt: string }[];
  items: InvoiceItem[];
  payments: {
    id: string; paymentMethodCode: string; paymentMethodName: string; type: string; amount: string; tendered: string | null; reference: string | null;
  }[];
  returns: {
    id: string; returnNo: string; kind: string; total: string; businessDate: string; reason: string | null; dueReversed: string; refunded: string;
    exchangeTotal: string; differenceAmount: string; replacementInvoiceId: string | null;
  }[];
  /** On a replacement invoice: the sales_returns row that created it. */
  exchangedFromReturnId?: string | null;
}

/**
 * Where a branch stands against the calendar. Carries no cash figures.
 *  OPEN — a day is open (today's, or a backdated one); WILL_OPEN — today opens with the first transaction;
 *  ROLLOVER — yesterday is still open and will be ended by the first transaction of today;
 *  PREVIOUS_DAY_OPEN — yesterday must be closed by hand first; CLOSED — today has already been closed.
 */
export interface BusinessDayStatus {
  branchId: string; today: string; state: "OPEN" | "WILL_OPEN" | "ROLLOVER" | "PREVIOUS_DAY_OPEN" | "CLOSED";
  /** Whether a transaction can be posted right now, and the business date it would carry. */
  open: boolean; businessDate: string | null;
  backdated: boolean; pendingDate: string | null; message: string | null;
}

export interface CashbookEntry {
  id: string; createdAt: string; direction: "IN" | "OUT"; sourceType: string; label: string; referenceNo: string | null;
  description: string | null; userName: string | null; receipt: string | null; payment: string | null; balance: string;
}
export interface Cashbook {
  branch: { id: string; code: string; name: string }; today: string; status: BusinessDayStatus;
  day: {
    id: string; businessDate: string; status: "OPEN" | "CLOSED"; openedAt: string; closedAt: string | null;
    openingBalance: string; openingSource: "CARRIED_FORWARD" | "INITIAL_BALANCE" | "NONE"; carriedFrom: string | null;
    receipts: string; payments: string; closingBalance: string; countedCash: string | null; difference: string | null;
    differenceNote: string | null; previousDate: string | null; nextDate: string | null;
    /** False when the previous day rolled over without a cash count: the opening balance is its book balance. */
    openingVerified: boolean; autoOpened: boolean; autoClosed: boolean; backdated: boolean;
  } | null;
  entries: CashbookEntry[];
  bySource: { sourceType: string; label: string; direction: "IN" | "OUT"; count: number; amount: string }[];
  reconciliation: { cashbookBalance: string; generalLedger: string; reconciled: boolean } | null;
}

export interface Organization {
  id: string; name: string; address: string | null; phone: string | null; email: string | null; invoiceFooter: string;
}

export interface DaySummary {
  businessDate: string;
  sales: {
    invoices: number; totalSales: string; returns: string; returnCount: number; netSales: string; collected: string; employeeDue: string;
    byPaymentMethod: { code: string; name: string; type: string; amount: string }[]; cogs: string;
  };
  employeeDue: { openingDue: string; newDue: string; dueCollection: string; salarySettlement: string; returnsAndAdjustments: string; closingDue: string };
  purchasing: { purchases: number; purchaseAmount: string; purchasePayment: string; purchaseReturns: string; vendorDue: string };
  expenses: { total: string; byCategory: { category: string; amount: string }[] };
  inventory: {
    openingStock: string; stockReceived: string; transferIn: string; transferOut: string; stockSold: string; saleReturns: string;
    purchaseReturns: string; adjustments: string; closingStock: string;
  };
  cash: {
    openingCash: string; cashInflow: string; cashOutflow: string; expectedClosingCash: string; actualClosingCash: string | null;
    difference: string | null; breakdown: { source: string; direction: string; amount: string }[];
  };
  pending: { expenses: number; adjustments: number; transfersToReceive: number; transfersToDispatch: number };
}

export interface BusinessDay {
  id: string; branchId: string; businessDate: string; status: "OPEN" | "CLOSED"; openingCash: string; cashIn: string; cashOut: string;
  expectedCash: string; actualCash: string | null; difference: string | null; differenceNote: string | null; summary: DaySummary | null;
  openedAt: string; closedAt: string | null; reopenCount: number; reopenReason?: string | null; branch?: { id: string; code: string; name: string };
  autoOpened: boolean; autoClosed: boolean; backdated: boolean;
}

export interface CurrentDay {
  branch: { id: string; code: string; name: string };
  today: string;
  status: BusinessDayStatus;
  openDay: (BusinessDay & { summary: DaySummary }) | null;
  openSessions: { id: string; userId: string; openingCash: string; cashIn: string; cashOut: string; expectedCash: string; openedAt: string; user: { id: string; name: string } }[];
  lastClosed: { id: string; businessDate: string; actualCash: string | null; expectedCash: string; autoClosed: boolean; closedAt: string } | null;
  suggestedOpeningCash: string | null;
}

export interface CashSession {
  id: string; branchId: string; userId: string; businessDate: string; status: "OPEN" | "CLOSED"; openingCash: string; cashIn: string;
  cashOut: string; expectedCash: string; actualCash: string | null; difference: string | null; remarks: string | null;
  openedAt: string; closedAt: string | null; user?: { id: string; name: string; username: string }; branch?: { code: string; name: string };
}

export interface Account {
  id: string; code: string; name: string; accountType: string; parentId: string | null; isGroup: boolean; isCashEquivalent: boolean;
  isSystem: boolean; status: string;
}

export interface Vendor {
  id: string; vendorCode: string; name: string; contactPerson: string | null; phone: string | null; email: string | null;
  address: string | null; paymentTerms: string | null; payableBalance: string; status: string;
}

export interface Named { id: string; name: string; status: string }
export interface BranchRow extends Named { code: string; address: string | null; phone: string | null; shopType: string; branchType: string; timezone: string }
