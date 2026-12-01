import { D, money } from '../common/decimal.js';
import { col, MAX_ROWS, pct, Q, ReportDef, Row, table } from './report-kit.js';

const LIMIT = `LIMIT ${MAX_ROWS + 1}`;

/** Sales / return aggregation shared by the day, month and branch sales reports. */
function salesSummary(period: 'day' | 'month' | 'branch'): ReportDef['run'] {
  return async (ds, f) => {
    const q = new Q();
    const bucket = period === 'day' ? `x.business_date::text` : period === 'month' ? `to_char(x.business_date, 'YYYY-MM')` : `''`;
    const rows: Row[] = await ds.query(
      `WITH s AS (
         SELECT s.branch_id, s.business_date, COUNT(*) AS invoices, SUM(s.total) AS sales, SUM(s.paid_amount) AS collected,
                SUM(s.due_amount) AS due, SUM(s.cogs_total) AS cogs,
                SUM((SELECT COALESCE(SUM(sp.amount),0) FROM sales_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
                      WHERE sp.invoice_id = s.id AND pm.type = 'CASH')) AS cash,
                0::numeric AS returns, 0::numeric AS return_cost
           FROM sales_invoices s WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)}
          GROUP BY s.branch_id, s.business_date
         UNION ALL
         SELECT r.branch_id, r.business_date, 0, 0, 0, 0, 0, 0, SUM(r.total), SUM(r.cost_total)
           FROM sales_returns r WHERE TRUE ${q.branches('r.branch_id', f)} ${q.dates('r.business_date', f)}
          GROUP BY r.branch_id, r.business_date)
       SELECT ${bucket} AS period, b.name AS branch, SUM(x.invoices)::int AS invoices, SUM(x.sales) AS sales, SUM(x.returns) AS returns,
              SUM(x.sales) - SUM(x.returns) AS net_sales, SUM(x.cash) AS cash, SUM(x.collected) - SUM(x.cash) AS bank_other,
              SUM(x.due) AS due, SUM(x.cogs) - SUM(x.return_cost) AS cogs,
              SUM(x.sales) - SUM(x.returns) - (SUM(x.cogs) - SUM(x.return_cost)) AS gross_profit
         FROM s x JOIN branches b ON b.id = x.branch_id
        GROUP BY 1, b.name, b.code ORDER BY 1 DESC, b.code ${LIMIT}`,
      q.params,
    );
    const columns = [
      ...(period === 'branch' ? [] : [col('period', period === 'day' ? 'Date' : 'Month')]),
      col('branch', 'Branch'), col('invoices', 'Invoices', 'number'), col('sales', 'Sales', 'money'), col('returns', 'Returns', 'money'),
      col('net_sales', 'Net Sales', 'money'), col('cash', 'Cash', 'money'), col('bank_other', 'Bank / Other', 'money'),
      col('due', 'Employee Due', 'money'), col('cogs', 'COGS', 'money'), col('gross_profit', 'Gross Profit', 'money'),
    ];
    const title = period === 'day' ? 'Daily Sales' : period === 'month' ? 'Monthly Sales' : 'Sales by Branch';
    return table(title, f, columns, rows, { totals: true });
  };
}

/** Revenue, COGS and margin grouped by a chosen dimension (SRS §44). */
function profitability(title: string, fixedGroup?: string): ReportDef['run'] {
  return async (ds, f) => {
    const groupBy = fixedGroup ?? f.groupBy ?? 'product';
    const dims: Record<string, { select: string; label: string; group: string; order: string }> = {
      day: { select: `x.business_date::text`, label: 'Date', group: 'x.business_date', order: '1 DESC' },
      month: { select: `to_char(x.business_date, 'YYYY-MM')`, label: 'Month', group: `to_char(x.business_date, 'YYYY-MM')`, order: '1 DESC' },
      branch: { select: `b.name`, label: 'Branch', group: 'b.name', order: '1' },
      product: { select: `p.sku || ' — ' || p.name`, label: 'Product', group: 'p.sku, p.name', order: 'revenue DESC' },
      category: { select: `c.name`, label: 'Category', group: 'c.name', order: 'revenue DESC' },
      consolidated: { select: `'All branches'::text`, label: 'Scope', group: '1', order: '1' },
    };
    const dim = dims[groupBy] ?? dims.product;
    const q = new Q();
    const rows: Row[] = await ds.query(
      `WITH x AS (
         SELECT s.branch_id, s.business_date, i.product_id, i.quantity AS qty, i.net_amount AS revenue, i.cogs_amount AS cogs
           FROM sales_invoice_items i JOIN sales_invoices s ON s.id = i.invoice_id
          WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)} ${q.eq('i.product_id', f.productId)}
         UNION ALL
         SELECT r.branch_id, r.business_date, ri.product_id, -ri.quantity, -ri.net_amount, -ri.cost_total
           FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.return_id
          WHERE TRUE ${q.branches('r.branch_id', f)} ${q.dates('r.business_date', f)} ${q.eq('ri.product_id', f.productId)})
       SELECT ${dim.select} AS dimension, SUM(x.qty) AS quantity, SUM(x.revenue) AS revenue, SUM(x.cogs) AS cogs,
              SUM(x.revenue) - SUM(x.cogs) AS gross_profit
         FROM x JOIN products p ON p.id = x.product_id JOIN categories c ON c.id = p.category_id JOIN branches b ON b.id = x.branch_id
        WHERE TRUE ${q.eq('p.category_id', f.categoryId)}
        GROUP BY ${dim.group} ORDER BY ${dim.order} ${LIMIT}`,
      q.params,
    );
    for (const r of rows) r.margin = pct(r.gross_profit, r.revenue);
    const columns = [
      col('dimension', dim.label), col('quantity', 'Net Qty', 'qty'), col('revenue', 'Net Revenue', 'money'),
      col('cogs', 'COGS', 'money'), col('gross_profit', 'Gross Profit', 'money'), col('margin', 'Margin %', 'percent'),
    ];
    const data = table(title, f, columns, rows, { totals: true, skipTotals: ['quantity'] });
    if (data.totals) data.totals.margin = pct(data.totals.gross_profit, data.totals.revenue);
    return data;
  };
}

export const OPERATIONAL_REPORTS: ReportDef[] = [
  // ---------------------------------------------------------------- Sales
  { key: 'daily-sales', title: 'Daily Sales', group: 'sales', filters: ['branch', 'dateRange'],
    description: 'Invoices, sales, returns and tender split per day and branch', run: salesSummary('day') },
  { key: 'monthly-sales', title: 'Monthly Sales', group: 'sales', filters: ['branch', 'dateRange'],
    description: 'Sales totals per month and branch', run: salesSummary('month') },
  { key: 'sales-by-branch', title: 'Sales by Branch', group: 'sales', filters: ['branch', 'dateRange'],
    description: 'Sales, returns and gross profit per branch', run: salesSummary('branch') },
  { key: 'sales-by-product', title: 'Sales by Product', group: 'sales', filters: ['branch', 'dateRange', 'product', 'category'],
    description: 'Quantity, revenue, COGS and margin per product', run: profitability('Sales by Product', 'product') },
  { key: 'sales-by-category', title: 'Sales by Category', group: 'sales', filters: ['branch', 'dateRange', 'category'],
    description: 'Revenue and margin per product category', run: profitability('Sales by Category', 'category') },
  {
    key: 'employee-sales', title: 'Employee-wise Sales', group: 'sales', filters: ['branch', 'dateRange', 'employee'],
    description: 'Purchases per employee with paid and due split',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT e.employee_code, e.name, e.department, COUNT(*)::int AS invoices, SUM(s.total) AS total, SUM(s.paid_amount) AS paid,
                SUM(s.due_amount) AS due, SUM(s.returned_total) AS returned, SUM(s.due_amount - s.due_reversed - s.due_settled) AS outstanding
           FROM sales_invoices s JOIN employees e ON e.id = s.employee_id
          WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)} ${q.eq('s.employee_id', f.employeeId)}
          GROUP BY e.id ORDER BY total DESC ${LIMIT}`, q.params);
      return table('Employee-wise Sales', f, [
        col('employee_code', 'Employee ID'), col('name', 'Name'), col('department', 'Department'), col('invoices', 'Invoices', 'number'),
        col('total', 'Sales', 'money'), col('paid', 'Paid at Checkout', 'money'), col('due', 'On Due', 'money'), col('returned', 'Returned', 'money'),
        col('outstanding', 'Due Outstanding', 'money'),
      ], rows, { totals: true });
    },
  },
  {
    key: 'payment-method-summary', title: 'Payment Method Summary', group: 'sales', filters: ['branch', 'dateRange'],
    description: 'Sales tender totals per payment method and branch',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, pm.name AS method, pm.type, COUNT(DISTINCT s.id)::int AS invoices, SUM(sp.amount) AS amount
           FROM sales_payments sp JOIN sales_invoices s ON s.id = sp.invoice_id
           JOIN payment_methods pm ON pm.id = sp.payment_method_id JOIN branches b ON b.id = s.branch_id
          WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)}
          GROUP BY b.name, b.code, pm.name, pm.type ORDER BY b.code, pm.name`, q.params);
      return table('Payment Method Summary', f, [
        col('branch', 'Branch'), col('method', 'Payment Method'), col('type', 'Type'), col('invoices', 'Invoices', 'number'), col('amount', 'Amount', 'money'),
      ], rows, { totals: true, skipTotals: ['invoices'] });
    },
  },
  {
    key: 'sales-returns', title: 'Sales Return Register', group: 'sales', filters: ['branch', 'dateRange', 'employee'],
    description: 'Returns and cancellations with their original invoice',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT r.business_date, r.created_at AS posted_at, r.return_no, s.invoice_no, b.name AS branch, r.kind, e.employee_code, e.name AS employee,
                r.total, r.cost_total, r.reason, u.name AS created_by
           FROM sales_returns r JOIN sales_invoices s ON s.id = r.invoice_id JOIN branches b ON b.id = r.branch_id
           JOIN employees e ON e.id = r.employee_id LEFT JOIN users u ON u.id = r.created_by
          WHERE TRUE ${q.branches('r.branch_id', f)} ${q.dates('r.business_date', f)} ${q.eq('r.employee_id', f.employeeId)}
          ORDER BY r.created_at DESC ${LIMIT}`, q.params);
      return table('Sales Return Register', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('return_no', 'Return No'), col('invoice_no', 'Invoice No'), col('branch', 'Branch'),
        col('kind', 'Type'), col('employee_code', 'Employee ID'), col('employee', 'Employee'), col('total', 'Return Value', 'money'),
        col('cost_total', 'Stock Value', 'money'), col('reason', 'Reason'), col('created_by', 'By'),
      ], rows, { totals: true });
    },
  },
  {
    key: 'invoice-register', title: 'Invoice Register', group: 'sales', filters: ['branch', 'dateRange', 'employee'],
    description: 'Every sales invoice with totals and status',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT s.business_date, s.created_at AS posted_at, s.invoice_no, b.name AS branch, e.employee_code, e.name AS employee, u.name AS salesman,
                s.subtotal, s.discount_total, s.tax_total, s.total, s.paid_amount, s.due_amount, s.due_reversed, s.due_settled,
                (s.due_amount - s.due_reversed - s.due_settled) AS due_outstanding, s.returned_total, s.savings_total, s.status, s.remarks
           FROM sales_invoices s JOIN branches b ON b.id = s.branch_id JOIN employees e ON e.id = s.employee_id
           JOIN users u ON u.id = s.salesman_id
          WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)} ${q.eq('s.employee_id', f.employeeId)}
          ORDER BY s.created_at DESC ${LIMIT}`, q.params);
      return table('Invoice Register', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('invoice_no', 'Invoice No'), col('branch', 'Branch'), col('employee_code', 'Employee ID'),
        col('employee', 'Employee'), col('salesman', 'Salesman'), col('subtotal', 'Subtotal', 'money'), col('discount_total', 'Discount', 'money'),
        col('tax_total', 'VAT', 'money'), col('total', 'Total', 'money'), col('paid_amount', 'Paid at Checkout', 'money'), col('due_amount', 'Due at Checkout', 'money'),
        col('due_reversed', 'Due Reversed (Returns)', 'money'), col('due_settled', 'Due Collected', 'money'),
        col('due_outstanding', 'Due Outstanding', 'money'), col('returned_total', 'Returned', 'money'),
        col('savings_total', 'MRP Savings', 'money'), col('status', 'Status'), col('remarks', 'Comments'),
      ], rows, { totals: true });
    },
  },

  // ---------------------------------------------------------------- Employee
  {
    key: 'employee-purchase-history', title: 'Employee Purchase History', group: 'employee', filters: ['branch', 'dateRange', 'employee'],
    description: 'Line-level purchase history per employee',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT s.business_date, s.invoice_no, b.name AS branch, e.employee_code, e.name AS employee, i.sku, i.product_name,
                NULLIF(i.lot_no, 'DEFAULT') AS lot_no, i.quantity, i.mrp, i.unit_price, i.discount, i.tax_amount, i.line_total, i.returned_quantity
           FROM sales_invoice_items i JOIN sales_invoices s ON s.id = i.invoice_id
           JOIN employees e ON e.id = s.employee_id JOIN branches b ON b.id = s.branch_id
          WHERE TRUE ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)} ${q.eq('s.employee_id', f.employeeId)}
          ORDER BY s.created_at DESC, i.line_no ${LIMIT}`, q.params);
      return table('Employee Purchase History', f, [
        col('business_date', 'Date', 'date'), col('invoice_no', 'Invoice No'), col('branch', 'Branch'), col('employee_code', 'Employee ID'),
        col('employee', 'Employee'), col('sku', 'SKU'), col('product_name', 'Product'), col('lot_no', 'Lot'), col('quantity', 'Qty', 'qty'),
        col('mrp', 'MRP', 'money'), col('unit_price', 'Sale Price', 'money'), col('discount', 'Discount', 'money'), col('tax_amount', 'Tax', 'money'),
        col('line_total', 'Line Total', 'money'), col('returned_quantity', 'Returned Qty', 'qty'),
      ], rows, { totals: true, skipTotals: ['quantity', 'mrp', 'unit_price', 'returned_quantity'] });
    },
  },
  {
    key: 'employee-due', title: 'Employee Outstanding Due', group: 'employee', filters: ['branch', 'dateRange', 'employee'],
    description: 'Opening due, new due, collections, salary settlement and closing due per employee',
    async run(ds, f) {
      const q = new Q();
      // Branch filter applies to the employee's home branch; the due itself is employee-wide.
      const rows: Row[] = await ds.query(
        `SELECT e.employee_code, e.name, e.department, b.name AS branch, ca.credit_limit,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date < ${q.p(f.from)}), 0) AS opening_due,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type = 'DUE_SALE'), 0) AS new_due,
                COALESCE(-SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type = 'COLLECTION'), 0) AS collections,
                COALESCE(-SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type = 'SALARY_SETTLEMENT'), 0) AS salary_settlement,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type IN ('SALE_RETURN','ADJUSTMENT')), 0) AS other,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date <= ${q.p(f.to)}), 0) AS closing_due
           FROM employees e JOIN employee_credit_accounts ca ON ca.employee_id = e.id JOIN branches b ON b.id = e.branch_id
           LEFT JOIN employee_due_transactions t ON t.employee_id = e.id
          WHERE TRUE ${q.branches('e.branch_id', f)} ${q.eq('e.id', f.employeeId)}
          GROUP BY e.id, b.name, ca.credit_limit
         HAVING COALESCE(SUM(t.amount) FILTER (WHERE t.business_date <= ${q.p(f.to)}), 0) <> 0
             OR COUNT(t.id) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)}) > 0
          ORDER BY e.employee_code ${LIMIT}`, q.params);
      return table('Employee Outstanding Due', f, [
        col('employee_code', 'Employee ID'), col('name', 'Name'), col('department', 'Department'), col('branch', 'Home Branch'),
        col('credit_limit', 'Credit Limit', 'money'), col('opening_due', 'Opening Due', 'money'), col('new_due', 'New Due', 'money'),
        col('collections', 'Collections', 'money'), col('salary_settlement', 'Salary Settlement', 'money'),
        col('other', 'Returns / Adj.', 'money'), col('closing_due', 'Closing Due', 'money'),
      ], rows, { totals: true, skipTotals: ['credit_limit'] });
    },
  },
  {
    key: 'due-collections', title: 'Employee Due Collection', group: 'employee', filters: ['branch', 'dateRange', 'employee'],
    description: 'Due payments received at the shops',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT c.business_date, c.created_at AS posted_at, c.receipt_no, b.name AS branch, e.employee_code, e.name AS employee, pm.name AS method,
                c.amount, c.due_before, c.due_after, c.reference, u.name AS received_by
           FROM due_collections c JOIN employees e ON e.id = c.employee_id JOIN branches b ON b.id = c.branch_id
           JOIN payment_methods pm ON pm.id = c.payment_method_id LEFT JOIN users u ON u.id = c.created_by
          WHERE TRUE ${q.branches('c.branch_id', f)} ${q.dates('c.business_date', f)} ${q.eq('c.employee_id', f.employeeId)}
          ORDER BY c.created_at DESC ${LIMIT}`, q.params);
      return table('Employee Due Collection', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('receipt_no', 'Receipt No'), col('branch', 'Branch'), col('employee_code', 'Employee ID'),
        col('employee', 'Employee'), col('method', 'Method'), col('amount', 'Amount', 'money'), col('due_before', 'Due Before', 'money'),
        col('due_after', 'Due After', 'money'), col('reference', 'Reference'), col('received_by', 'Received By'),
      ], rows, { totals: true, skipTotals: ['due_before', 'due_after'] });
    },
  },
  {
    key: 'credit-limits', title: 'Credit Limit & Available Credit', group: 'employee', filters: ['branch', 'employee'],
    description: 'Salary basis, credit %, limit, current due and available credit per employee',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT e.employee_code, e.name, e.department, e.designation, b.name AS branch, e.salary_amount, e.credit_percentage,
                ca.credit_limit, ca.current_due, GREATEST(ca.credit_limit - ca.current_due, 0) AS available_credit, e.status
           FROM employees e JOIN employee_credit_accounts ca ON ca.employee_id = e.id JOIN branches b ON b.id = e.branch_id
          WHERE TRUE ${q.branches('e.branch_id', f)} ${q.eq('e.id', f.employeeId)}
          ORDER BY e.employee_code ${LIMIT}`, q.params);
      return table('Credit Limit & Available Credit', f, [
        col('employee_code', 'Employee ID'), col('name', 'Name'), col('department', 'Department'), col('designation', 'Designation'),
        col('branch', 'Home Branch'), col('salary_amount', 'Salary Basis', 'money'), col('credit_percentage', 'Credit %', 'percent'),
        col('credit_limit', 'Credit Limit', 'money'), col('current_due', 'Current Due', 'money'),
        col('available_credit', 'Available Credit', 'money'), col('status', 'Status'),
      ], rows, { totals: true, skipTotals: ['salary_amount'], subtitle: `As of now` });
    },
  },
  {
    key: 'branch-employee-due', title: 'Branch-wise Employee Due', group: 'employee', filters: ['branch', 'asOf'],
    description: 'Employee receivable by the branch where the due arose',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, COUNT(DISTINCT t.employee_id)::int AS employees,
                COALESCE(SUM(t.amount) FILTER (WHERE t.amount > 0), 0) AS due_raised,
                COALESCE(-SUM(t.amount) FILTER (WHERE t.amount < 0), 0) AS due_settled, COALESCE(SUM(t.amount), 0) AS outstanding
           FROM employee_due_transactions t JOIN branches b ON b.id = t.branch_id
          WHERE TRUE ${q.branches('t.branch_id', f)} ${q.upTo('t.business_date', f)}
          GROUP BY b.name, b.code ORDER BY b.code`, q.params);
      return table('Branch-wise Employee Due', f, [
        col('branch', 'Branch'), col('employees', 'Employees', 'number'), col('due_raised', 'Due Raised', 'money'),
        col('due_settled', 'Settled', 'money'), col('outstanding', 'Outstanding', 'money'),
      ], rows, { totals: true, skipTotals: ['employees'], subtitle: `As of ${f.to}` });
    },
  },
  {
    key: 'receivable-aging', title: 'Employee Receivable Aging', group: 'employee', filters: ['branch', 'asOf', 'employee'],
    description: 'Outstanding due aged oldest-first (payments settle the oldest due first)',
    async run(ds, f) {
      const q = new Q();
      const txns: { employee_id: string; amount: string; business_date: string }[] = await ds.query(
        `SELECT t.employee_id, t.amount, t.business_date::text FROM employee_due_transactions t JOIN employees e ON e.id = t.employee_id
          WHERE TRUE ${q.branches('e.branch_id', f)} ${q.upTo('t.business_date', f)} ${q.eq('t.employee_id', f.employeeId)}
          ORDER BY t.employee_id, t.created_at`, q.params);
      const asOf = new Date(`${f.to}T00:00:00Z`).getTime();
      const byEmployee = new Map<string, { debits: { date: string; left: ReturnType<typeof D> }[] }>();
      for (const t of txns) {
        const entry = byEmployee.get(t.employee_id) ?? { debits: [] };
        byEmployee.set(t.employee_id, entry);
        let amount = D(t.amount);
        if (amount.greaterThan(0)) {
          entry.debits.push({ date: t.business_date, left: amount });
        } else {
          amount = amount.abs();
          for (const d of entry.debits) {
            if (amount.isZero()) break;
            const used = d.left.lessThan(amount) ? d.left : amount;
            d.left = d.left.minus(used);
            amount = amount.minus(used);
          }
        }
      }
      const ids = [...byEmployee.keys()];
      const employees: { id: string; employee_code: string; name: string; branch: string }[] = ids.length
        ? await ds.query(`SELECT e.id, e.employee_code, e.name, b.name AS branch FROM employees e JOIN branches b ON b.id = e.branch_id WHERE e.id = ANY($1::uuid[])`, [ids])
        : [];
      const rows: Row[] = [];
      for (const e of employees) {
        const buckets = [D(0), D(0), D(0), D(0)];
        for (const d of byEmployee.get(e.id)!.debits) {
          if (d.left.isZero()) continue;
          const age = Math.floor((asOf - new Date(`${d.date}T00:00:00Z`).getTime()) / 86_400_000);
          const i = age <= 30 ? 0 : age <= 60 ? 1 : age <= 90 ? 2 : 3;
          buckets[i] = buckets[i].plus(d.left);
        }
        const total = buckets.reduce((s, b) => s.plus(b), D(0));
        if (total.isZero()) continue;
        rows.push({ employee_code: e.employee_code, name: e.name, branch: e.branch, d0_30: money(buckets[0]), d31_60: money(buckets[1]), d61_90: money(buckets[2]), d90: money(buckets[3]), total: money(total) });
      }
      rows.sort((a, b) => String(a.employee_code).localeCompare(String(b.employee_code)));
      return table('Employee Receivable Aging', f, [
        col('employee_code', 'Employee ID'), col('name', 'Name'), col('branch', 'Home Branch'), col('d0_30', '0-30 days', 'money'),
        col('d31_60', '31-60 days', 'money'), col('d61_90', '61-90 days', 'money'), col('d90', 'Over 90 days', 'money'), col('total', 'Total Due', 'money'),
      ], rows, { totals: true, subtitle: `As of ${f.to}` });
    },
  },

  // ---------------------------------------------------------------- Inventory
  {
    key: 'lot-stock', title: 'Lot Stock & Expiry', group: 'inventory', filters: ['branch', 'asOf', 'product', 'category'],
    description: 'Stock on hand per lot/batch with expiry date and days to expiry, earliest expiry first',
    async run(ds, f) {
      const q = new Q();
      const asOf = q.p(f.to);
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, p.product_code, p.sku, p.name AS product, CASE WHEN l.is_default THEN '(no lot recorded)' ELSE l.lot_no END AS lot_no,
                l.expiry_date, (l.expiry_date - ${asOf}::date) AS days_to_expiry,
                CASE WHEN l.expiry_date IS NULL THEN 'NO EXPIRY' WHEN l.expiry_date < ${asOf}::date THEN 'EXPIRED'
                     WHEN l.expiry_date <= ${asOf}::date + 30 THEN 'EXPIRING' ELSE 'OK' END AS status,
                ls.quantity, u.short_code AS unit, p.mrp, p.selling_price
           FROM lot_stocks ls JOIN product_lots l ON l.id = ls.lot_id JOIN products p ON p.id = ls.product_id
           JOIN units u ON u.id = p.unit_id JOIN branches b ON b.id = ls.branch_id
          WHERE ls.quantity > 0 ${q.branches('ls.branch_id', f)} ${q.eq('ls.product_id', f.productId)} ${q.eq('p.category_id', f.categoryId)}
          ORDER BY l.expiry_date NULLS LAST, p.name, b.code ${LIMIT}`, q.params);
      return table('Lot Stock & Expiry', f, [
        col('branch', 'Branch'), col('product_code', 'Product ID'), col('sku', 'SKU'), col('product', 'Product'), col('lot_no', 'Lot'),
        col('expiry_date', 'Expiry', 'date'), col('days_to_expiry', 'Days to Expiry', 'number'), col('status', 'Status'),
        col('quantity', 'Quantity', 'qty'), col('unit', 'Unit'), col('mrp', 'MRP', 'money'), col('selling_price', 'Sale Price', 'money'),
      ], rows, { subtitle: `As of ${f.to}` });
    },
  },
  {
    key: 'current-stock', title: 'Current Stock by Branch', group: 'inventory', filters: ['branch', 'product', 'category'],
    description: 'Quantity, weighted-average cost and value per branch and product',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, p.sku, p.name AS product, c.name AS category, u.short_code AS unit, bs.quantity, bs.average_cost,
                bs.total_cost, p.selling_price, p.reorder_level, CASE WHEN bs.quantity <= p.reorder_level THEN 'LOW' ELSE '' END AS alert
           FROM branch_stocks bs JOIN products p ON p.id = bs.product_id JOIN categories c ON c.id = p.category_id
           JOIN units u ON u.id = p.unit_id JOIN branches b ON b.id = bs.branch_id
          WHERE TRUE ${q.branches('bs.branch_id', f)} ${q.eq('bs.product_id', f.productId)} ${q.eq('p.category_id', f.categoryId)}
          ORDER BY b.code, p.name ${LIMIT}`, q.params);
      return table('Current Stock by Branch', f, [
        col('branch', 'Branch'), col('sku', 'SKU'), col('product', 'Product'), col('category', 'Category'), col('unit', 'Unit'),
        col('quantity', 'Quantity', 'qty'), col('average_cost', 'Avg Cost', 'money'), col('total_cost', 'Stock Value', 'money'),
        col('selling_price', 'Selling Price', 'money'), col('reorder_level', 'Reorder Level', 'qty'), col('alert', 'Alert'),
      ], rows, { totals: true, skipTotals: ['quantity', 'average_cost', 'selling_price', 'reorder_level'], subtitle: 'As of now' });
    },
  },
  {
    key: 'consolidated-stock', title: 'Consolidated Stock', group: 'inventory', filters: ['branch', 'product', 'category'],
    description: 'Total stock per product summed over the separate branch balances',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT p.sku, p.name AS product, c.name AS category, u.short_code AS unit, COUNT(*) FILTER (WHERE bs.quantity > 0)::int AS branches,
                SUM(bs.quantity) AS quantity, SUM(bs.total_cost) AS total_cost,
                CASE WHEN SUM(bs.quantity) > 0 THEN SUM(bs.total_cost) / SUM(bs.quantity) ELSE 0 END AS average_cost,
                string_agg(b.code || ': ' || trim(to_char(bs.quantity, 'FM999999990.###')), ', ' ORDER BY b.code) AS breakdown
           FROM branch_stocks bs JOIN products p ON p.id = bs.product_id JOIN categories c ON c.id = p.category_id
           JOIN units u ON u.id = p.unit_id JOIN branches b ON b.id = bs.branch_id
          WHERE TRUE ${q.branches('bs.branch_id', f)} ${q.eq('bs.product_id', f.productId)} ${q.eq('p.category_id', f.categoryId)}
          GROUP BY p.id, c.name, u.short_code ORDER BY p.name ${LIMIT}`, q.params);
      return table('Consolidated Stock', f, [
        col('sku', 'SKU'), col('product', 'Product'), col('category', 'Category'), col('unit', 'Unit'), col('branches', 'Branches', 'number'),
        col('quantity', 'Total Qty', 'qty'), col('average_cost', 'Avg Cost', 'money'), col('total_cost', 'Stock Value', 'money'),
        col('breakdown', 'Branch Breakdown'),
      ], rows, { totals: true, skipTotals: ['branches', 'quantity', 'average_cost'], subtitle: 'As of now' });
    },
  },
  {
    key: 'stock-movement', title: 'Stock Movement', group: 'inventory', filters: ['branch', 'dateRange', 'product'],
    description: 'Stock ledger: every receipt and issue with cost and running balance',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT sm.business_date, sm.created_at AS posted_at, b.name AS branch, p.sku, p.name AS product, sm.type, sm.reference_no, sm.quantity, sm.unit_cost,
                sm.total_cost, sm.balance_quantity, sm.balance_value
           FROM stock_movements sm JOIN products p ON p.id = sm.product_id JOIN branches b ON b.id = sm.branch_id
          WHERE TRUE ${q.branches('sm.branch_id', f)} ${q.dates('sm.business_date', f)} ${q.eq('sm.product_id', f.productId)}
          ORDER BY sm.created_at DESC ${LIMIT}`, q.params);
      return table('Stock Movement', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('branch', 'Branch'), col('sku', 'SKU'), col('product', 'Product'), col('type', 'Type'),
        col('reference_no', 'Reference'), col('quantity', 'Qty (+/-)', 'qty'), col('unit_cost', 'Unit Cost', 'money'),
        col('total_cost', 'Value (+/-)', 'money'), col('balance_quantity', 'Balance Qty', 'qty'), col('balance_value', 'Balance Value', 'money'),
      ], rows);
    },
  },
  {
    key: 'stock-counts', title: 'Stock Count', group: 'inventory', filters: ['branch', 'dateRange'],
    description: 'Physical count results with system quantity and difference',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT c.created_at::date AS count_date, c.count_no, b.name AS branch, c.status, p.sku, p.name AS product,
                i.system_quantity, i.counted_quantity, i.difference
           FROM stock_count_items i JOIN stock_counts c ON c.id = i.count_id JOIN products p ON p.id = i.product_id
           JOIN branches b ON b.id = c.branch_id
          WHERE i.counted_quantity IS NOT NULL ${q.branches('c.branch_id', f)} ${q.dates('c.created_at::date', f)}
          ORDER BY c.created_at DESC, p.name ${LIMIT}`, q.params);
      return table('Stock Count', f, [
        col('count_date', 'Date', 'date'), col('count_no', 'Count No'), col('branch', 'Branch'), col('status', 'Status'), col('sku', 'SKU'),
        col('product', 'Product'), col('system_quantity', 'System Qty', 'qty'), col('counted_quantity', 'Counted Qty', 'qty'),
        col('difference', 'Difference', 'qty'),
      ], rows);
    },
  },
  {
    key: 'stock-adjustments', title: 'Stock Adjustment', group: 'inventory', filters: ['branch', 'dateRange', 'product'],
    description: 'Damage, expiry, loss and count adjustments with value',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT COALESCE(a.business_date, a.created_at::date) AS adj_date, a.adjustment_no, b.name AS branch, a.reason, a.status,
                p.sku, p.name AS product, i.quantity_delta, i.unit_cost, i.total_cost, cu.name AS created_by, au.name AS approved_by
           FROM stock_adjustment_items i JOIN stock_adjustments a ON a.id = i.adjustment_id JOIN products p ON p.id = i.product_id
           JOIN branches b ON b.id = a.branch_id LEFT JOIN users cu ON cu.id = a.created_by LEFT JOIN users au ON au.id = a.approved_by
          WHERE TRUE ${q.branches('a.branch_id', f)} ${q.dates('COALESCE(a.business_date, a.created_at::date)', f)} ${q.eq('i.product_id', f.productId)}
          ORDER BY a.created_at DESC ${LIMIT}`, q.params);
      return table('Stock Adjustment', f, [
        col('adj_date', 'Date', 'date'), col('adjustment_no', 'Adjustment No'), col('branch', 'Branch'), col('reason', 'Reason'),
        col('status', 'Status'), col('sku', 'SKU'), col('product', 'Product'), col('quantity_delta', 'Qty (+/-)', 'qty'),
        col('unit_cost', 'Unit Cost', 'money'), col('total_cost', 'Value (+/-)', 'money'), col('created_by', 'Created By'), col('approved_by', 'Approved By'),
      ], rows, { totals: true, skipTotals: ['quantity_delta', 'unit_cost'] });
    },
  },
  {
    key: 'stock-transfers', title: 'Stock Transfer', group: 'inventory', filters: ['branch', 'dateRange', 'product'],
    description: 'Inter-branch transfer history by line',
    async run(ds, f) {
      const q = new Q();
      const branchCond = f.branchIds ? ` AND (t.from_branch_id = ANY(${q.p(f.branchIds)}::uuid[]) OR t.to_branch_id = ANY(${q.p(f.branchIds)}::uuid[]))` : '';
      const rows: Row[] = await ds.query(
        `SELECT t.requested_at::date AS requested, t.transfer_no, fb.name AS from_branch, tb.name AS to_branch, t.status,
                t.dispatch_date, t.receive_date, p.sku, p.name AS product, i.quantity, i.unit_cost, i.total_cost
           FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i.transfer_id JOIN products p ON p.id = i.product_id
           JOIN branches fb ON fb.id = t.from_branch_id JOIN branches tb ON tb.id = t.to_branch_id
          WHERE TRUE ${branchCond} ${q.dates('t.requested_at::date', f)} ${q.eq('i.product_id', f.productId)}
          ORDER BY t.requested_at DESC ${LIMIT}`, q.params);
      return table('Stock Transfer', f, [
        col('requested', 'Requested', 'date'), col('transfer_no', 'Transfer No'), col('from_branch', 'From'), col('to_branch', 'To'),
        col('status', 'Status'), col('dispatch_date', 'Dispatched', 'date'), col('receive_date', 'Received', 'date'), col('sku', 'SKU'),
        col('product', 'Product'), col('quantity', 'Qty', 'qty'), col('unit_cost', 'Unit Cost', 'money'), col('total_cost', 'Value', 'money'),
      ], rows, { totals: true, skipTotals: ['quantity', 'unit_cost'] });
    },
  },
  {
    key: 'low-stock', title: 'Low Stock', group: 'inventory', filters: ['branch', 'category'],
    description: 'Products at or below their reorder level per branch',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, p.sku, p.name AS product, c.name AS category, u.short_code AS unit,
                COALESCE(bs.quantity, 0) AS quantity, p.reorder_level, p.reorder_level - COALESCE(bs.quantity, 0) AS shortfall
           FROM products p CROSS JOIN branches b
           JOIN categories c ON c.id = p.category_id JOIN units u ON u.id = p.unit_id
           LEFT JOIN branch_stocks bs ON bs.product_id = p.id AND bs.branch_id = b.id
          WHERE p.status = 'ACTIVE' AND b.status = 'ACTIVE' AND p.reorder_level > 0 AND COALESCE(bs.quantity, 0) <= p.reorder_level
                ${q.branches('b.id', f)} ${q.eq('p.category_id', f.categoryId)}
          ORDER BY b.code, shortfall DESC ${LIMIT}`, q.params);
      return table('Low Stock', f, [
        col('branch', 'Branch'), col('sku', 'SKU'), col('product', 'Product'), col('category', 'Category'), col('unit', 'Unit'),
        col('quantity', 'On Hand', 'qty'), col('reorder_level', 'Reorder Level', 'qty'), col('shortfall', 'Shortfall', 'qty'),
      ], rows, { subtitle: 'As of now' });
    },
  },
  {
    key: 'inventory-valuation', title: 'Inventory Valuation', group: 'inventory', filters: ['branch', 'category'],
    description: 'Stock value at weighted-average cost per branch and category',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, c.name AS category, COUNT(*) FILTER (WHERE bs.quantity > 0)::int AS products,
                SUM(bs.total_cost) AS stock_value, SUM(bs.quantity * p.selling_price) AS retail_value
           FROM branch_stocks bs JOIN products p ON p.id = bs.product_id JOIN categories c ON c.id = p.category_id
           JOIN branches b ON b.id = bs.branch_id
          WHERE TRUE ${q.branches('bs.branch_id', f)} ${q.eq('p.category_id', f.categoryId)}
          GROUP BY b.name, b.code, c.name ORDER BY b.code, c.name`, q.params);
      for (const r of rows) r.potential_margin = money(D(r.retail_value as string).minus(D(r.stock_value as string)));
      return table('Inventory Valuation', f, [
        col('branch', 'Branch'), col('category', 'Category'), col('products', 'Products in Stock', 'number'),
        col('stock_value', 'Value at Avg Cost', 'money'), col('retail_value', 'Value at Selling Price', 'money'),
        col('potential_margin', 'Potential Margin', 'money'),
      ], rows, { totals: true, skipTotals: ['products'], subtitle: 'As of now — weighted-average cost' });
    },
  },
  {
    key: 'cogs', title: 'COGS & Profitability', group: 'inventory', filters: ['branch', 'dateRange', 'product', 'category', 'groupBy'],
    description: 'Cost of goods sold from sale-time cost snapshots — daily, monthly, branch, product, category or consolidated',
    groupByOptions: [
      { value: 'day', label: 'Daily' }, { value: 'month', label: 'Monthly' }, { value: 'branch', label: 'Branch-wise' },
      { value: 'product', label: 'Product-wise' }, { value: 'category', label: 'Category-wise' }, { value: 'consolidated', label: 'Consolidated' },
    ],
    run: profitability('COGS & Profitability'),
  },

  // ---------------------------------------------------------------- Purchasing
  {
    key: 'purchase-register', title: 'Purchase Register', group: 'purchasing', filters: ['branch', 'dateRange', 'vendor'],
    description: 'Every purchase with its total, initial payment, later payments, return credits and remaining vendor due',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT p.business_date, p.created_at AS posted_at, p.purchase_no, p.vendor_invoice_no, b.name AS branch, p.purchase_type, v.name AS vendor,
                p.subtotal, p.additional_cost, p.total, p.vendor_amount, p.paid_amount, (p.vendor_amount - p.paid_amount) AS initial_due,
                COALESCE((SELECT SUM(x.amount) FROM purchase_settlements x WHERE x.purchase_invoice_id = p.id AND x.type = 'PAYMENT'), 0) AS later_payments,
                COALESCE((SELECT SUM(x.amount) FROM purchase_settlements x WHERE x.purchase_invoice_id = p.id AND x.type <> 'PAYMENT'), 0) AS credits,
                (p.vendor_amount - p.paid_amount - p.due_settled) AS remaining_due,
                CASE WHEN p.vendor_amount - p.paid_amount - p.due_settled <= 0 THEN 'PAID'
                     WHEN p.paid_amount + p.due_settled > 0 THEN 'PARTLY PAID' ELSE 'UNPAID' END AS payment_status,
                p.returned_total, p.status
           FROM purchase_invoices p JOIN vendors v ON v.id = p.vendor_id JOIN branches b ON b.id = p.branch_id
          WHERE TRUE ${q.branches('p.branch_id', f)} ${q.dates('p.business_date', f)} ${q.eq('p.vendor_id', f.vendorId)}
          ORDER BY p.created_at DESC ${LIMIT}`, q.params);
      return table('Purchase Register', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('purchase_no', 'Purchase No'), col('vendor_invoice_no', 'Vendor Invoice'), col('branch', 'Branch'),
        col('purchase_type', 'Type'), col('vendor', 'Vendor'), col('subtotal', 'Goods Value', 'money'), col('additional_cost', 'Landed Cost', 'money'),
        col('total', 'Total', 'money'), col('vendor_amount', 'Owed to Vendor', 'money'), col('paid_amount', 'Paid at Purchase', 'money'),
        col('initial_due', 'Initial Due', 'money'), col('later_payments', 'Paid Later', 'money'), col('credits', 'Return Credits', 'money'),
        col('remaining_due', 'Remaining Due', 'money'), col('payment_status', 'Payment'), col('returned_total', 'Returned', 'money'), col('status', 'Status'),
      ], rows, { totals: true });
    },
  },
  ...(['vendor', 'product', 'branch'] as const).map((dim): ReportDef => ({
    key: `${dim}-purchases`, title: `${dim[0].toUpperCase()}${dim.slice(1)}-wise Purchase`, group: 'purchasing',
    filters: ['branch', 'dateRange', 'vendor', 'product'], description: `Purchase quantity and value per ${dim}`,
    async run(ds, f) {
      const q = new Q();
      const select = dim === 'vendor' ? `v.vendor_code || ' — ' || v.name` : dim === 'product' ? `p.sku || ' — ' || p.name` : 'b.name';
      const rows: Row[] = await ds.query(
        `SELECT ${select} AS dimension, COUNT(DISTINCT pi.id)::int AS purchases, SUM(i.quantity) AS quantity,
                SUM(i.line_total) AS goods_value, SUM(i.allocated_landed_cost) AS landed_cost, SUM(i.total_cost) AS total_cost,
                SUM(i.returned_quantity) AS returned_qty
           FROM purchase_invoice_items i JOIN purchase_invoices pi ON pi.id = i.invoice_id JOIN products p ON p.id = i.product_id
           JOIN vendors v ON v.id = pi.vendor_id JOIN branches b ON b.id = pi.branch_id
          WHERE TRUE ${q.branches('pi.branch_id', f)} ${q.dates('pi.business_date', f)} ${q.eq('pi.vendor_id', f.vendorId)} ${q.eq('i.product_id', f.productId)}
          GROUP BY 1 ORDER BY total_cost DESC ${LIMIT}`, q.params);
      const title = `${dim[0].toUpperCase()}${dim.slice(1)}-wise Purchase`;
      return table(title, f, [
        col('dimension', dim[0].toUpperCase() + dim.slice(1)), col('purchases', 'Purchases', 'number'), col('quantity', 'Quantity', 'qty'),
        col('goods_value', 'Goods Value', 'money'), col('landed_cost', 'Landed Cost', 'money'), col('total_cost', 'Total Cost', 'money'),
        col('returned_qty', 'Returned Qty', 'qty'),
      ], rows, { totals: true, skipTotals: ['purchases', 'quantity', 'returned_qty'] });
    },
  })),
  {
    key: 'vendor-payable', title: 'Vendor Payable', group: 'purchasing', filters: ['branch', 'dateRange', 'vendor'],
    description: 'Opening payable, purchases, payments, returns and outstanding per vendor',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT v.vendor_code, v.name, v.payment_terms,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date < ${q.p(f.from)}), 0) AS opening,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type = 'PURCHASE'), 0) AS purchases,
                COALESCE(-SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type = 'PAYMENT'), 0) AS paid,
                COALESCE(-SUM(t.amount) FILTER (WHERE t.business_date >= ${q.p(f.from)} AND t.business_date <= ${q.p(f.to)} AND t.type IN ('PURCHASE_RETURN','REFUND','ADJUSTMENT')), 0) AS returns,
                COALESCE(SUM(t.amount) FILTER (WHERE t.business_date <= ${q.p(f.to)}), 0) AS outstanding
           FROM vendors v JOIN vendor_transactions t ON t.vendor_id = v.id
          WHERE TRUE ${q.branches('t.branch_id', f)} ${q.eq('v.id', f.vendorId)}
          GROUP BY v.id ORDER BY v.name ${LIMIT}`, q.params);
      return table('Vendor Payable', f, [
        col('vendor_code', 'Vendor ID'), col('name', 'Vendor'), col('payment_terms', 'Terms'), col('opening', 'Opening Payable', 'money'),
        col('purchases', 'Purchases', 'money'), col('paid', 'Paid', 'money'), col('returns', 'Returns / Credits', 'money'),
        col('outstanding', 'Outstanding', 'money'),
      ], rows, { totals: true });
    },
  },
  {
    key: 'vendor-payments', title: 'Vendor Payment', group: 'purchasing', filters: ['branch', 'dateRange', 'vendor'],
    description: 'Payments made to vendors — with the purchases each payment settled',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT vp.business_date, vp.created_at AS posted_at, vp.payment_no, b.name AS branch, v.name AS vendor, pm.name AS method, vp.amount, vp.reference,
                CASE WHEN vp.purchase_invoice_id IS NOT NULL THEN 'With purchase' ELSE 'Later payment' END AS kind,
                CASE WHEN vp.purchase_invoice_id IS NOT NULL THEN pi.purchase_no
                     ELSE (SELECT string_agg(x.purchase_no || ' ' || x.amount::text, ', ' ORDER BY x.purchase_no)
                             FROM (SELECT p2.purchase_no, SUM(ps.amount) AS amount FROM purchase_settlements ps JOIN purchase_invoices p2 ON p2.id = ps.purchase_invoice_id
                                    WHERE ps.vendor_payment_id = vp.id GROUP BY p2.purchase_no) x) END AS purchase_no,
                u.name AS paid_by
           FROM vendor_payments vp JOIN vendors v ON v.id = vp.vendor_id JOIN branches b ON b.id = vp.branch_id
           JOIN payment_methods pm ON pm.id = vp.payment_method_id LEFT JOIN purchase_invoices pi ON pi.id = vp.purchase_invoice_id
           LEFT JOIN users u ON u.id = vp.created_by
          WHERE TRUE ${q.branches('vp.branch_id', f)} ${q.dates('vp.business_date', f)} ${q.eq('vp.vendor_id', f.vendorId)}
          ORDER BY vp.created_at DESC ${LIMIT}`, q.params);
      return table('Vendor Payment', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('payment_no', 'Payment No'), col('branch', 'Branch'), col('vendor', 'Vendor'),
        col('method', 'Method'), col('amount', 'Amount', 'money'), col('reference', 'Reference'), col('kind', 'Kind'), col('purchase_no', 'Applied To'), col('paid_by', 'Paid By'),
      ], rows, { totals: true });
    },
  },
  {
    key: 'purchase-returns', title: 'Purchase Return', group: 'purchasing', filters: ['branch', 'dateRange', 'vendor'],
    description: 'Returns to vendors with credit and stock value',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT r.business_date, r.created_at AS posted_at, r.return_no, pi.purchase_no, b.name AS branch, v.name AS vendor, r.kind, r.total, r.cost_total,
                CASE WHEN r.refund_method_id IS NULL THEN 'Payable reduced' ELSE 'Refund received' END AS settlement, r.reason
           FROM purchase_returns r JOIN purchase_invoices pi ON pi.id = r.purchase_invoice_id JOIN vendors v ON v.id = r.vendor_id
           JOIN branches b ON b.id = r.branch_id
          WHERE TRUE ${q.branches('r.branch_id', f)} ${q.dates('r.business_date', f)} ${q.eq('r.vendor_id', f.vendorId)}
          ORDER BY r.created_at DESC ${LIMIT}`, q.params);
      return table('Purchase Return', f, [
        col('business_date', 'Date', 'date'), col('posted_at', 'Posted At', 'datetime'), col('return_no', 'Return No'), col('purchase_no', 'Purchase No'), col('branch', 'Branch'),
        col('vendor', 'Vendor'), col('kind', 'Type'), col('total', 'Vendor Credit', 'money'), col('cost_total', 'Stock Value', 'money'),
        col('settlement', 'Settlement'), col('reason', 'Reason'),
      ], rows, { totals: true });
    },
  },
];
