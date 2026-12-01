import type { DataSource } from 'typeorm';
import { D, money } from '../common/decimal.js';
import { col, MAX_ROWS, pct, Q, ReportDef, ReportFilters, Row, table } from './report-kit.js';

const LIMIT = `LIMIT ${MAX_ROWS + 1}`;

interface AccountBalance {
  id: string;
  code: string;
  name: string;
  account_type: string;
  parent_code: string | null;
  debit: string;
  credit: string;
}

/** Account debit/credit totals from posted journals within an optional date window. */
async function accountBalances(ds: DataSource, f: ReportFilters, window: 'period' | 'upTo'): Promise<AccountBalance[]> {
  const q = new Q();
  const dateCond = window === 'period' ? q.dates('j.business_date', f) : q.upTo('j.business_date', f);
  return ds.query(
    `SELECT a.id, a.code, a.name, a.account_type, pa.code AS parent_code,
            COALESCE(SUM(l.debit), 0) AS debit, COALESCE(SUM(l.credit), 0) AS credit
       FROM chart_of_accounts a
       LEFT JOIN chart_of_accounts pa ON pa.id = a.parent_id
       LEFT JOIN (journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id ${dateCond} ${q.branches('j.branch_id', f)})
              ON l.account_id = a.id
      WHERE a.is_group = false
      GROUP BY a.id, pa.code ORDER BY a.code`,
    q.params,
  );
}

const debitBalance = (a: AccountBalance) => D(a.debit).minus(D(a.credit));
const creditBalance = (a: AccountBalance) => D(a.credit).minus(D(a.debit));
/** Accounts under the seeded "Cost of Sales" group (5000) form the COGS section. */
const isCostOfSales = (a: AccountBalance) => a.account_type === 'EXPENSE' && a.parent_code === '5000';

/** Profit & Loss figures (SRS §38) shared by the P&L, balance sheet and dashboard. */
export async function profitAndLoss(ds: DataSource, f: ReportFilters) {
  const balances = await accountBalances(ds, f, 'period');
  const income = balances.filter((a) => a.account_type === 'INCOME');
  const costOfSales = balances.filter(isCostOfSales);
  const operating = balances.filter((a) => a.account_type === 'EXPENSE' && !isCostOfSales(a));
  const revenue = income.reduce((s, a) => s.plus(creditBalance(a)), D(0));
  const cogs = costOfSales.reduce((s, a) => s.plus(debitBalance(a)), D(0));
  const expenses = operating.reduce((s, a) => s.plus(debitBalance(a)), D(0));
  return {
    income, costOfSales, operating,
    revenue, cogs, grossProfit: revenue.minus(cogs), expenses, netProfit: revenue.minus(cogs).minus(expenses),
  };
}

const CASH_FLOW_LABELS: Record<string, [activity: string, label: string]> = {
  SALE: ['Operating', 'Receipts from sales'],
  DUE_COLLECTION: ['Operating', 'Employee due collections'],
  SALE_RETURN: ['Operating', 'Refunds to customers'],
  PURCHASE: ['Operating', 'Payments for purchases'],
  VENDOR_PAYMENT: ['Operating', 'Payments to vendors'],
  PURCHASE_RETURN: ['Operating', 'Refunds from vendors'],
  EXPENSE: ['Operating', 'Operating expenses paid'],
  EXPENSE_REVERSAL: ['Operating', 'Expense reversals'],
  DAY_CLOSE_VARIANCE: ['Operating', 'Cash over / short'],
  DAY_REOPEN: ['Operating', 'Cash over / short'],
  OPENING_CASH: ['Financing', 'Opening cash balances'],
  MANUAL: ['Other', 'Manual journals'],
  MANUAL_REVERSAL: ['Other', 'Manual journals'],
};

export const FINANCIAL_REPORTS: ReportDef[] = [
  {
    key: 'general-ledger', title: 'General Ledger', group: 'financial', filters: ['branch', 'dateRange', 'account'],
    description: 'Journal lines per account with opening and running balance',
    async run(ds, f) {
      const q = new Q();
      const opening: { account_id: string; balance: string }[] = await ds.query(
        `SELECT l.account_id, SUM(l.debit - l.credit) AS balance
           FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
          WHERE j.business_date < ${q.p(f.from)} ${q.branches('j.branch_id', f)} ${q.eq('l.account_id', f.accountId)}
          GROUP BY l.account_id`, q.params);
      const q2 = new Q();
      const lines: Row[] = await ds.query(
        `SELECT a.id AS account_id, a.code, a.name AS account, j.business_date, j.entry_no, b.code AS branch, j.reference_type,
                j.reference_no, COALESCE(l.description, j.description) AS description, l.debit, l.credit
           FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
           JOIN chart_of_accounts a ON a.id = l.account_id JOIN branches b ON b.id = j.branch_id
          WHERE TRUE ${q2.branches('j.branch_id', f)} ${q2.dates('j.business_date', f)} ${q2.eq('l.account_id', f.accountId)}
          ORDER BY a.code, j.business_date, j.created_at, l.line_no ${LIMIT}`, q2.params);
      const openingBy = new Map(opening.map((o) => [o.account_id, D(o.balance)]));
      const rows: Row[] = [];
      let current = '';
      let running = D(0);
      for (const l of lines) {
        if (l.account_id !== current) {
          current = l.account_id as string;
          running = openingBy.get(current) ?? D(0);
          rows.push({ account: `${l.code} ${l.account}`, description: 'Opening balance', balance: money(running) });
        }
        running = running.plus(D(l.debit as string)).minus(D(l.credit as string));
        rows.push({ ...l, account: `${l.code} ${l.account}`, balance: money(running) });
      }
      return table('General Ledger', f, [
        col('account', 'Account'), col('business_date', 'Date', 'date'), col('entry_no', 'Journal No'), col('branch', 'Branch'),
        col('reference_type', 'Source'), col('reference_no', 'Reference'), col('description', 'Description'),
        col('debit', 'Debit', 'money'), col('credit', 'Credit', 'money'), col('balance', 'Balance (Dr +)', 'money'),
      ], rows, { totals: true, skipTotals: ['balance'] });
    },
  },
  {
    key: 'trial-balance', title: 'Trial Balance', group: 'financial', filters: ['branch', 'asOf'],
    description: 'Closing debit and credit balance of every account — the two columns must agree',
    async run(ds, f) {
      const rows: Row[] = (await accountBalances(ds, f, 'upTo'))
        .map((a) => {
          const net = debitBalance(a);
          return { code: a.code, name: a.name, account_type: a.account_type, debit: money(net.greaterThan(0) ? net : 0), credit: money(net.lessThan(0) ? net.abs() : 0) };
        })
        .filter((r) => !D(r.debit).isZero() || !D(r.credit).isZero());
      const data = table('Trial Balance', f, [
        col('code', 'Code'), col('name', 'Account'), col('account_type', 'Type'), col('debit', 'Debit', 'money'), col('credit', 'Credit', 'money'),
      ], rows, { totals: true, subtitle: `As of ${f.to}` });
      if (data.totals) data.totals.name = D(data.totals.debit as string).equals(D(data.totals.credit as string)) ? 'Balanced' : 'OUT OF BALANCE';
      return data;
    },
  },
  {
    key: 'profit-loss', title: 'Profit & Loss', group: 'financial', filters: ['branch', 'dateRange'],
    description: 'Sales revenue − COGS = gross profit; − operating expenses = net profit',
    async run(ds, f) {
      const pl = await profitAndLoss(ds, f);
      const rows: Row[] = [];
      const line = (section: string, item: string, amount: unknown, bold = false) => rows.push({ section, item: bold ? item.toUpperCase() : item, amount: money(amount as string) });
      for (const a of pl.income) if (!creditBalance(a).isZero()) line('Revenue', `${a.code} ${a.name}`, creditBalance(a));
      line('Revenue', 'Net sales revenue', pl.revenue, true);
      for (const a of pl.costOfSales) if (!debitBalance(a).isZero()) line('Cost of sales', `${a.code} ${a.name}`, debitBalance(a));
      line('Cost of sales', 'Total cost of goods sold', pl.cogs, true);
      line('Gross profit', 'Gross profit', pl.grossProfit, true);
      for (const a of pl.operating) if (!debitBalance(a).isZero()) line('Operating expenses', `${a.code} ${a.name}`, debitBalance(a));
      line('Operating expenses', 'Total operating expenses', pl.expenses, true);
      line('Net result', pl.netProfit.lessThan(0) ? 'Net loss' : 'Net profit', pl.netProfit, true);
      rows.push({ section: 'Ratios', item: 'Gross margin %', amount: pct(pl.grossProfit, pl.revenue) });
      return table('Profit & Loss', f, [col('section', 'Section'), col('item', 'Item'), col('amount', 'Amount', 'money')], rows);
    },
  },
  {
    key: 'balance-sheet', title: 'Balance Sheet', group: 'financial', filters: ['branch', 'asOf'],
    description: 'Assets, liabilities and equity as of a date (requires opening balances to be posted)',
    async run(ds, f) {
      const balances = await accountBalances(ds, f, 'upTo');
      const rows: Row[] = [];
      const section = (label: string, type: string, sign: (a: AccountBalance) => ReturnType<typeof D>) => {
        let total = D(0);
        for (const a of balances.filter((x) => x.account_type === type)) {
          const v = sign(a);
          if (v.isZero()) continue;
          rows.push({ section: label, item: `${a.code} ${a.name}`, amount: money(v) });
          total = total.plus(v);
        }
        return total;
      };
      const assets = section('Assets', 'ASSET', debitBalance);
      rows.push({ section: 'Assets', item: 'TOTAL ASSETS', amount: money(assets) });
      const liabilities = section('Liabilities', 'LIABILITY', creditBalance);
      rows.push({ section: 'Liabilities', item: 'TOTAL LIABILITIES', amount: money(liabilities) });
      let equity = section('Equity', 'EQUITY', creditBalance);
      // Income and expense accounts are not closed to retained earnings yet: show their net as earnings.
      const earnings = balances.filter((a) => a.account_type === 'INCOME').reduce((s, a) => s.plus(creditBalance(a)), D(0))
        .minus(balances.filter((a) => a.account_type === 'EXPENSE').reduce((s, a) => s.plus(debitBalance(a)), D(0)));
      rows.push({ section: 'Equity', item: 'Accumulated profit / (loss) to date', amount: money(earnings) });
      equity = equity.plus(earnings);
      rows.push({ section: 'Equity', item: 'TOTAL EQUITY', amount: money(equity) });
      rows.push({ section: 'Check', item: 'TOTAL LIABILITIES + EQUITY', amount: money(liabilities.plus(equity)) });
      rows.push({ section: 'Check', item: assets.equals(liabilities.plus(equity)) ? 'Balanced' : 'OUT OF BALANCE', amount: money(assets.minus(liabilities).minus(equity)) });
      return table('Balance Sheet', f, [col('section', 'Section'), col('item', 'Item'), col('amount', 'Amount', 'money')], rows, { subtitle: `As of ${f.to}` });
    },
  },
  {
    key: 'cash-flow', title: 'Cash Flow', group: 'financial', filters: ['branch', 'dateRange'], requires: 'cash.view',
    description: 'Movements of cash and bank balances classified by source transaction (direct method)',
    async run(ds, f) {
      const q = new Q();
      const [open]: { balance: string }[] = await ds.query(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS balance
           FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE a.is_cash_equivalent AND j.business_date < ${q.p(f.from)} ${q.branches('j.branch_id', f)}`, q.params);
      const q2 = new Q();
      // Net cash effect per journal entry; transfers between cash accounts net to zero and drop out.
      const flows: { reference_type: string; financing: boolean; inflow: string; outflow: string }[] = await ds.query(
        `WITH e AS (
           SELECT j.id, j.reference_type, SUM(l.debit - l.credit) FILTER (WHERE a.is_cash_equivalent) AS net,
                  BOOL_OR(a.account_type IN ('EQUITY','LIABILITY') AND NOT a.is_cash_equivalent) AS financing
             FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id = j.id JOIN chart_of_accounts a ON a.id = l.account_id
            WHERE TRUE ${q2.branches('j.branch_id', f)} ${q2.dates('j.business_date', f)}
            GROUP BY j.id)
         SELECT reference_type, (reference_type = 'CASH_MOVEMENT' AND financing) AS financing,
                COALESCE(SUM(net) FILTER (WHERE net > 0), 0) AS inflow, COALESCE(-SUM(net) FILTER (WHERE net < 0), 0) AS outflow
           FROM e WHERE net IS NOT NULL AND net <> 0 GROUP BY 1, 2`, q2.params);
      const grouped = new Map<string, { activity: string; label: string; inflow: ReturnType<typeof D>; outflow: ReturnType<typeof D> }>();
      for (const fl of flows) {
        const [activity, label] = fl.reference_type === 'CASH_MOVEMENT'
          ? (fl.financing ? ['Financing', 'Owner / liability funding'] : ['Operating', 'Other cash receipts and payments'])
          : CASH_FLOW_LABELS[fl.reference_type] ?? ['Other', fl.reference_type];
        const key = `${activity}|${label}`;
        const g = grouped.get(key) ?? { activity, label, inflow: D(0), outflow: D(0) };
        g.inflow = g.inflow.plus(D(fl.inflow));
        g.outflow = g.outflow.plus(D(fl.outflow));
        grouped.set(key, g);
      }
      const order = ['Operating', 'Financing', 'Other'];
      const rows: Row[] = [...grouped.values()]
        .sort((a, b) => order.indexOf(a.activity) - order.indexOf(b.activity) || a.label.localeCompare(b.label))
        .map((g) => ({ activity: g.activity, item: g.label, inflow: money(g.inflow), outflow: money(g.outflow), net: money(g.inflow.minus(g.outflow)) }));
      const net = rows.reduce((s, r) => s.plus(D(r.net as string)), D(0));
      const totals: Row = {
        activity: 'NET CHANGE', inflow: money(rows.reduce((s, r) => s.plus(D(r.inflow as string)), D(0))),
        outflow: money(rows.reduce((s, r) => s.plus(D(r.outflow as string)), D(0))), net: money(net),
      };
      rows.unshift({ activity: 'Opening', item: 'Cash and bank at start of period', net: money(open.balance) });
      rows.push({ activity: 'Closing', item: 'Cash and bank at end of period', net: money(D(open.balance).plus(net)) });
      return table('Cash Flow', f, [
        col('activity', 'Activity'), col('item', 'Item'), col('inflow', 'Inflow', 'money'), col('outflow', 'Outflow', 'money'), col('net', 'Net', 'money'),
      ], rows, { totals });
    },
  },
  {
    key: 'accounts-receivable', title: 'Accounts Receivable', group: 'financial', filters: ['branch', 'asOf'],
    description: 'Employee receivable subledger reconciled to the GL control account',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT e.employee_code, e.name, b.name AS branch, SUM(t.amount) AS outstanding
           FROM employee_due_transactions t JOIN employees e ON e.id = t.employee_id JOIN branches b ON b.id = t.branch_id
          WHERE TRUE ${q.branches('t.branch_id', f)} ${q.upTo('t.business_date', f)}
          GROUP BY e.id, b.name, b.code HAVING SUM(t.amount) <> 0 ORDER BY e.employee_code, b.code ${LIMIT}`, q.params);
      const q2 = new Q();
      const [gl]: { balance: string }[] = await ds.query(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS balance
           FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
           JOIN account_mappings am ON am.account_id = l.account_id AND am.key = 'EMPLOYEE_RECEIVABLE'
          WHERE TRUE ${q2.branches('j.branch_id', f)} ${q2.upTo('j.business_date', f)}`, q2.params);
      const sub = rows.reduce((s, r) => s.plus(D(r.outstanding as string)), D(0));
      const data = table('Accounts Receivable', f, [
        col('employee_code', 'Employee ID'), col('name', 'Employee'), col('branch', 'Branch of Due'), col('outstanding', 'Outstanding', 'money'),
      ], rows, { totals: true, subtitle: `As of ${f.to} — GL control ${money(gl.balance)} | subledger ${money(sub)} | ${sub.equals(D(gl.balance)) ? 'reconciled' : 'DIFFERENCE ' + money(sub.minus(D(gl.balance)))}` });
      return data;
    },
  },
  {
    key: 'accounts-payable', title: 'Accounts Payable', group: 'financial', filters: ['branch', 'asOf'],
    description: 'Vendor payable subledger reconciled to the GL control account',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT v.vendor_code, v.name, b.name AS branch, SUM(t.amount) AS outstanding
           FROM vendor_transactions t JOIN vendors v ON v.id = t.vendor_id JOIN branches b ON b.id = t.branch_id
          WHERE TRUE ${q.branches('t.branch_id', f)} ${q.upTo('t.business_date', f)}
          GROUP BY v.id, b.name, b.code HAVING SUM(t.amount) <> 0 ORDER BY v.name, b.code ${LIMIT}`, q.params);
      const q2 = new Q();
      const [gl]: { balance: string }[] = await ds.query(
        `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS balance
           FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
           JOIN account_mappings am ON am.account_id = l.account_id AND am.key = 'VENDOR_PAYABLE'
          WHERE TRUE ${q2.branches('j.branch_id', f)} ${q2.upTo('j.business_date', f)}`, q2.params);
      const sub = rows.reduce((s, r) => s.plus(D(r.outstanding as string)), D(0));
      return table('Accounts Payable', f, [
        col('vendor_code', 'Vendor ID'), col('name', 'Vendor'), col('branch', 'Branch'), col('outstanding', 'Outstanding', 'money'),
      ], rows, { totals: true, subtitle: `As of ${f.to} — GL control ${money(gl.balance)} | subledger ${money(sub)} | ${sub.equals(D(gl.balance)) ? 'reconciled' : 'DIFFERENCE ' + money(sub.minus(D(gl.balance)))}` });
    },
  },
  {
    key: 'cash-summary', title: 'Cashbook — Daily Balances', group: 'financial', filters: ['branch', 'dateRange'], requires: 'cash.view',
    description: 'Opening balance, cash receipts, cash payments, closing balance, counted cash and variance per business day',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT d.business_date, b.name AS branch, CASE WHEN d.auto_closed THEN 'CLOSED - NOT COUNTED' ELSE d.status END AS status, d.opening_cash,
                COALESCE((SELECT SUM(amount) FROM cash_transactions c WHERE c.branch_id = d.branch_id AND c.business_date = d.business_date AND c.direction = 'IN'), 0) AS cash_in,
                COALESCE((SELECT SUM(amount) FROM cash_transactions c WHERE c.branch_id = d.branch_id AND c.business_date = d.business_date AND c.direction = 'OUT'), 0) AS cash_out,
                d.actual_cash, d.difference, d.difference_note
           FROM daily_closings d JOIN branches b ON b.id = d.branch_id
          WHERE TRUE ${q.branches('d.branch_id', f)} ${q.dates('d.business_date', f)}
          ORDER BY d.business_date DESC, b.code ${LIMIT}`, q.params);
      for (const r of rows) r.expected_cash = money(D(r.opening_cash as string).plus(D(r.cash_in as string)).minus(D(r.cash_out as string)));
      return table('Cashbook — Daily Balances', f, [
        col('business_date', 'Date', 'date'), col('branch', 'Branch'), col('status', 'Day Status'), col('opening_cash', 'Opening Balance', 'money'),
        col('cash_in', 'Receipts', 'money'), col('cash_out', 'Payments', 'money'), col('expected_cash', 'Closing Balance', 'money'),
        col('actual_cash', 'Counted', 'money'), col('difference', 'Difference', 'money'), col('difference_note', 'Note'),
      ], rows, { totals: true, skipTotals: ['opening_cash', 'expected_cash', 'actual_cash'] });
    },
  },
  {
    key: 'expenses', title: 'Expense Report', group: 'financial', filters: ['branch', 'dateRange'],
    description: 'Posted expenses by date, branch, category and payment method',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT e.expense_date, e.expense_no, b.name AS branch, c.name AS category, pm.name AS method, e.amount, e.description,
                e.status, cu.name AS created_by, au.name AS approved_by
           FROM expenses e JOIN expense_categories c ON c.id = e.category_id JOIN branches b ON b.id = e.branch_id
           JOIN payment_methods pm ON pm.id = e.payment_method_id LEFT JOIN users cu ON cu.id = e.created_by LEFT JOIN users au ON au.id = e.approved_by
          WHERE e.status = 'APPROVED' ${q.branches('e.branch_id', f)} ${q.dates('e.expense_date', f)}
          ORDER BY e.expense_date DESC, e.created_at DESC ${LIMIT}`, q.params);
      return table('Expense Report', f, [
        col('expense_date', 'Date', 'date'), col('expense_no', 'Expense No'), col('branch', 'Branch'), col('category', 'Category'),
        col('method', 'Method'), col('amount', 'Amount', 'money'), col('description', 'Description'), col('status', 'Status'),
        col('created_by', 'Created By'), col('approved_by', 'Approved By'),
      ], rows, { totals: true });
    },
  },

  // ---------------------------------------------------------------- Management
  {
    key: 'branch-comparison', title: 'Branch Comparison', group: 'management', filters: ['branch', 'dateRange'],
    description: 'Sales, profit, expenses, stock value, employee due and vendor payable side by side',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT b.name AS branch, b.branch_type,
           (SELECT COUNT(*) FROM sales_invoices s WHERE s.branch_id = b.id AND s.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)})::int AS invoices,
           (SELECT COALESCE(SUM(total),0) FROM sales_invoices s WHERE s.branch_id = b.id AND s.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)})
             - (SELECT COALESCE(SUM(total),0) FROM sales_returns r WHERE r.branch_id = b.id AND r.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)}) AS net_sales,
           (SELECT COALESCE(SUM(cogs_total),0) FROM sales_invoices s WHERE s.branch_id = b.id AND s.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)})
             - (SELECT COALESCE(SUM(cost_total),0) FROM sales_returns r WHERE r.branch_id = b.id AND r.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)}) AS cogs,
           (SELECT COALESCE(SUM(amount),0) FROM expenses e WHERE e.branch_id = b.id AND e.status = 'APPROVED' AND e.expense_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)}) AS expenses,
           (SELECT COALESCE(SUM(total),0) FROM purchase_invoices p WHERE p.branch_id = b.id AND p.business_date BETWEEN ${q.p(f.from)} AND ${q.p(f.to)}) AS purchases,
           (SELECT COALESCE(SUM(total_cost),0) FROM branch_stocks bs WHERE bs.branch_id = b.id) AS stock_value,
           (SELECT COALESCE(SUM(amount),0) FROM employee_due_transactions t WHERE t.branch_id = b.id AND t.business_date <= ${q.p(f.to)}) AS employee_due,
           (SELECT COALESCE(SUM(amount),0) FROM vendor_transactions t WHERE t.branch_id = b.id AND t.business_date <= ${q.p(f.to)}) AS vendor_payable
           FROM branches b WHERE b.status = 'ACTIVE' ${q.branches('b.id', f)} ORDER BY b.code`, q.params);
      for (const r of rows) {
        r.gross_profit = money(D(r.net_sales as string).minus(D(r.cogs as string)));
        r.net_profit = money(D(r.gross_profit as string).minus(D(r.expenses as string)));
        r.margin = pct(r.gross_profit, r.net_sales);
      }
      return table('Branch Comparison', f, [
        col('branch', 'Branch'), col('branch_type', 'Type'), col('invoices', 'Invoices', 'number'), col('net_sales', 'Net Sales', 'money'),
        col('cogs', 'COGS', 'money'), col('gross_profit', 'Gross Profit', 'money'), col('margin', 'Margin %', 'percent'),
        col('expenses', 'Expenses', 'money'), col('net_profit', 'Net Profit', 'money'), col('purchases', 'Purchases', 'money'),
        col('stock_value', 'Stock Value', 'money'), col('employee_due', 'Employee Due Posted Here', 'money'), col('vendor_payable', 'Vendor Payable', 'money'),
      ], rows, { totals: true });
    },
  },
  {
    key: 'employee-consumption', title: 'Employee Consumption', group: 'management', filters: ['branch', 'dateRange', 'employee', 'category'],
    description: 'What employees buy: net value per employee and product category',
    async run(ds, f) {
      const q = new Q();
      const rows: Row[] = await ds.query(
        `SELECT e.employee_code, e.name, e.department, c.name AS category, SUM(i.quantity - i.returned_quantity) AS quantity,
                SUM(i.line_total) AS value, COUNT(DISTINCT s.id)::int AS invoices
           FROM sales_invoice_items i JOIN sales_invoices s ON s.id = i.invoice_id JOIN employees e ON e.id = s.employee_id
           JOIN products p ON p.id = i.product_id JOIN categories c ON c.id = p.category_id
          WHERE s.status <> 'CANCELLED' ${q.branches('s.branch_id', f)} ${q.dates('s.business_date', f)}
                ${q.eq('s.employee_id', f.employeeId)} ${q.eq('p.category_id', f.categoryId)}
          GROUP BY e.id, c.name ORDER BY e.employee_code, value DESC ${LIMIT}`, q.params);
      return table('Employee Consumption', f, [
        col('employee_code', 'Employee ID'), col('name', 'Name'), col('department', 'Department'), col('category', 'Category'),
        col('invoices', 'Invoices', 'number'), col('quantity', 'Net Qty', 'qty'), col('value', 'Purchase Value', 'money'),
      ], rows, { totals: true, skipTotals: ['invoices', 'quantity'] });
    },
  },
];
