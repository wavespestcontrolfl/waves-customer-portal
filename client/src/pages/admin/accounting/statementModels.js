// Turns each report response into the one shape StatementView draws:
// { headline, amount, dates, status, alerts, revenue, blocks }
// A block is a group (rows that open under a total), a sum (highlighted) or a line.
import { formatETDateOnly } from "../../../lib/timezone";
import { formatCents } from "./api";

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
  return {
    headline: "Net income",
    amount: totals.net_income_cents,
    dates: `${fromTo(data)}, ${data.basis === "cash" ? "cash" : "accrual"} basis`,
    revenue: totals.revenue_cents,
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

function closePacket(data) {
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
  "cash-flow": cashFlow,
  "sales-tax": salesTax,
  "monthly-packet": closePacket,
};
