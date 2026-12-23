// Turns each report response into the one shape StatementView draws:
// { headline, amount, dates, status, alerts, revenue, split, blocks }
// A block is a group (rows that open under a total), a sum (highlighted) or a line.
import { formatETDateOnly } from "../../../lib/timezone";
import { ACCOUNT_TYPE_LABELS, formatCents } from "./api";

const group = (name, rows, amount) => ({ kind: "group", name, rows, amount });
const sum = (name, amount) => ({ kind: "sum", name, amount });
const line = (name, amount) => ({ kind: "line", name, amount });
const count = (name, text) => ({ kind: "line", name, text: String(text) });
const fromTo = ({ from, to }) => `${formatETDateOnly(from)} to ${formatETDateOnly(to)}`;
const asOf = (data) => `As of ${formatETDateOnly(data.as_of)}`;
const total = (rows) => rows.reduce((cents, row) => cents + row.amount_cents, 0);

function taxNote(row) {
  return [
    row.schedule_c_line && `Schedule C line ${row.schedule_c_line}`,
    row.deductible_pct < 100 && `${row.deductible_pct}% deductible`,
  ].filter(Boolean).join(", ");
}

function profitAndLoss(data) {
  const { sections, totals } = data;
  const parts = [
    { name: "Cost of goods", cents: totals.cogs_cents, tone: "bg-[var(--waves-navy)]" },
    { name: "Operating", cents: totals.operating_expenses_cents, tone: "bg-[var(--waves-ocean)] opacity-60" },
    { name: "Net income", cents: totals.net_income_cents, tone: "bg-[var(--waves-ocean)]" },
  ];
  // The bar only makes sense when the parts add up to revenue without a loss.
  const divisible = totals.revenue_cents > 0 && parts.every((part) => part.cents >= 0);
  return {
    headline: "Net income",
    amount: totals.net_income_cents,
    dates: `${fromTo(data)}, ${data.basis === "cash" ? "cash" : "accrual"} basis`,
    revenue: totals.revenue_cents,
    split: divisible ? parts : null,
    blocks: [
      group("Revenue", sections.revenue, totals.revenue_cents),
      group("Cost of goods sold", sections.cogs, totals.cogs_cents),
      sum("Gross profit", totals.gross_profit_cents),
      group("Operating expenses", sections.expenses.map((row) => ({ ...row, note: taxNote(row) })), totals.operating_expenses_cents),
      line("EBITDA, before interest and depreciation", totals.ebitda_cents),
      sum("Net income", totals.net_income_cents),
    ],
  };
}

const dollars = (value) => Math.round(Number(value || 0) * 100);
const percent = (share) => `${(Number(share || 0) * 100).toFixed(1)}%`;
const dollarRow = (name, value, note) => ({ name, amount_cents: dollars(value), note });

// The tax figures (GET /admin/tax/pnl) come in dollars, with their own deductions section.
export function taxIncome(pnl) {
  const { revenue, cogs, operatingExpenses, deductions, payroll } = pnl;
  const wages = payroll && `From ${payroll.checks} pay ${payroll.checks === 1 ? "check" : "checks"}: wages ${formatCents(dollars(payroll.wages))}, employer taxes ${formatCents(dollars(payroll.employerTaxes))}`;
  const depreciation = deductions.depreciationComplete === false ? "Depreciation (incomplete)" : "Depreciation";
  return {
    headline: "Net income",
    amount: dollars(pnl.netIncome),
    dates: fromTo({ from: pnl.startDate, to: pnl.endDate }),
    revenue: dollars(revenue.total),
    blocks: [
      group("Revenue", [dollarRow("Service revenue", revenue.serviceRevenue), dollarRow("Other revenue", revenue.otherRevenue)], dollars(revenue.total)),
      line("Sales tax collected (liability, not income)", dollars(revenue.salesTaxCollected)),
      group("Cost of goods sold", [dollarRow("Labor", cogs.labor, wages), dollarRow("Materials & supplies", cogs.materials)], dollars(cogs.total)),
      sum("Gross profit", dollars(pnl.grossProfit)),
      count("Gross margin", percent(pnl.grossMargin)),
      group("Operating expenses", operatingExpenses.categories.map((row) => dollarRow(row.name, row.amount)), dollars(operatingExpenses.total)),
      group("Deductions", [dollarRow("Mileage deduction", deductions.mileage), dollarRow(depreciation, deductions.depreciation)], dollars(deductions.total)),
      sum("Net income", dollars(pnl.netIncome)),
      count("Net margin", percent(pnl.netMargin)),
    ],
  };
}

function balanceSheet(data) {
  const { sections, totals } = data;
  const otherAssets = sections.other_assets || [];
  const equity = [...sections.equity, { code: "", name: "Net income to date", amount_cents: totals.net_income_cents }];
  return {
    headline: "Total assets",
    amount: totals.total_assets_cents,
    dates: asOf(data),
    status: totals.balanced ? "Assets equal liabilities plus equity" : null,
    alerts: totals.balanced ? [] : [`Out of balance by ${formatCents(totals.discrepancy_cents)}`],
    blocks: [
      group("Current assets", sections.current_assets, totals.current_assets_cents),
      group("Fixed assets, net of depreciation", sections.fixed_assets, totals.fixed_assets_net_cents),
      otherAssets.length > 0 && group("Other assets", otherAssets, total(otherAssets)),
      sum("Total assets", totals.total_assets_cents),
      group("Current liabilities", sections.current_liabilities, totals.current_liabilities_cents),
      group("Long-term liabilities", sections.long_term_liabilities, total(sections.long_term_liabilities)),
      line("Total liabilities", totals.total_liabilities_cents),
      group("Equity", equity, totals.total_equity_cents),
      sum("Total liabilities and equity", totals.liabilities_and_equity_cents),
    ].filter(Boolean),
  };
}

// An amount with the word debit or credit, as the account register shows it.
function sided(cents) {
  if (!cents) return formatCents(0);
  return `${formatCents(Math.abs(cents))} ${cents > 0 ? "debit" : "credit"}`;
}

function trialBalance(data) {
  const rows = data.rows.map((row) => ({ ...row, amount_cents: row.debit_balance_cents - row.credit_balance_cents }));
  const types = [...new Set(rows.map((row) => row.account_type))].map((type) => {
    const accounts = rows.filter((row) => row.account_type === type);
    return {
      ...group(ACCOUNT_TYPE_LABELS[type] || type, accounts.map((row) => ({ ...row, text: sided(row.amount_cents) }))),
      text: sided(total(accounts)),
    };
  });
  return {
    headline: "Difference",
    amount: data.out_of_balance_cents,
    dates: asOf(data),
    status: data.balanced ? "Debits and credits match" : null,
    alerts: data.balanced ? [] : ["Debits and credits do not match"],
    blocks: [...types, sum("Total debits", data.total_debit_cents), sum("Total credits", data.total_credit_cents)],
  };
}

function cashFlow(data) {
  const { operating, investing, financing, summary } = data;
  const adjustments = [
    ["Loss or gain on fixed asset disposals", operating.disposal_gain_loss_adjustment_cents],
    ["Expenses the owner paid", operating.owner_contributed_expense_adjustment_cents],
  ].filter(([, cents]) => cents);
  const operatingRows = [
    ["Net income", operating.net_income_cents],
    ["Depreciation added back", operating.depreciation_addback_cents],
    ...adjustments,
  ].map(([name, amount_cents]) => ({ name, amount_cents }));
  return {
    headline: "Change in cash",
    amount: summary.net_cash_change_cents,
    dates: fromTo(data),
    status: summary.reconciles_to_cash ? "Matches the cash accounts" : null,
    alerts: summary.reconciles_to_cash ? [] : [`Off from the cash accounts by ${formatCents(summary.discrepancy_cents)}`],
    blocks: [
      group("Operating activities", [...operatingRows, ...operating.working_capital], operating.total_cents),
      group("Investing activities", investing.items, investing.total_cents),
      group("Financing activities", financing.items, financing.total_cents),
      sum("Change in cash", summary.net_cash_change_cents),
      line("Cash at the start", summary.beginning_cash_cents),
      sum("Cash at the end", summary.ending_cash_cents),
    ],
  };
}

function salesTax(data) {
  return {
    headline: "Florida sales tax owed at the end",
    amount: data.ending_payable_cents,
    dates: `${fromTo(data)}, accrual basis`,
    blocks: [
      line("Owed at the start", data.opening_payable_cents),
      line("Tax on taxable invoices", data.tax_accrued_cents),
      line("Tax reversed on refunds", -data.tax_reversed_on_refunds_cents),
      sum("Due for this period (DR-15)", data.net_tax_due_for_period_cents),
      line("Paid to the state", -data.tax_remitted_cents),
      sum("Owed at the end", data.ending_payable_cents),
    ],
  };
}

export function closePacket(data) {
  const exceptions = data.exceptions || [];
  return {
    headline: "Net income",
    amount: data.pnlAccrual?.totals?.net_income_cents,
    dates: `${fromTo(data)}, accrual basis`,
    status: exceptions.length ? null : "Ready to close",
    alerts: exceptions,
    blocks: [
      line("Net income, cash basis", data.pnlCash?.totals?.net_income_cents),
      line("Florida sales tax owed at the end", data.salesTax?.ending_payable_cents),
      line("Stripe clearing balance", data.stripeClearing?.balanceCents),
      count("Bank transactions to review", data.unreviewedBankCount || 0),
    ],
  };
}

export const STATEMENT_MODELS = {
  pnl: profitAndLoss,
  "balance-sheet": balanceSheet,
  "trial-balance": trialBalance,
  "cash-flow": cashFlow,
  "sales-tax": salesTax,
};
