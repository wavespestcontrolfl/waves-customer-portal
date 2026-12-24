// admin-ui-standard: v1
import { BarRow, CHART_ALERT, CHART_PRIMARY, CHART_SUCCESS, CHART_WARN } from "../../../components/dashboard/chartPrimitives";

// Each step runs from one running total to the next, so a cost starts where the money left ends.
function profitSteps(pnl) {
  const amount = (value) => Number(value) || 0;
  const revenue = amount(pnl.revenue?.total);
  const gross = amount(pnl.grossProfit);
  const operating = gross - amount(pnl.operatingExpenses?.total);
  const net = amount(pnl.netIncome);
  const deductions = amount(pnl.deductions?.total);
  return [
    { label: "Revenue", value: pnl.revenue?.total, from: 0, to: revenue },
    { label: "Cost of goods sold", value: pnl.cogs?.total, from: gross, to: revenue, cost: true },
    { label: "Gross profit", value: pnl.grossProfit, from: 0, to: gross },
    { label: "Operating expenses", value: pnl.operatingExpenses?.total, from: operating, to: gross, cost: true },
    // Net income is after depreciation, so the steps only add up with it shown.
    ...(deductions ? [{ label: "Depreciation", value: deductions, from: net, to: operating, cost: true }] : []),
    { label: "Net income", value: pnl.netIncome, from: 0, to: net, total: true },
  ];
}

function stepColor({ cost, total, to }) {
  if (cost) return CHART_WARN;
  if (to < 0) return CHART_ALERT;
  return total ? CHART_SUCCESS : CHART_PRIMARY;
}

function stepText({ cost, value }, formatMoney) {
  return `${cost && Number(value) > 0 ? "−" : ""}${formatMoney(value)}`;
}

export default function ProfitSteps({ pnl, formatMoney }) {
  const steps = profitSteps(pnl);
  const ends = steps.flatMap(({ from, to }) => [from, to]);
  const low = Math.min(0, ...ends);
  const span = Math.max(0, ...ends) - low || 1;
  const at = (value) => ((value - low) / span) * 100;
  return (
    <ul className="m-0 list-none space-y-3 p-0" aria-label="Revenue down to net income">
      {steps.map((step) => (
        <BarRow
          as="li"
          key={step.label}
          label={step.total ? <strong className="font-semibold">{step.label}</strong> : step.label}
          value={<strong className={step.to < 0 && !step.cost ? "font-medium text-alert-fg" : "font-medium text-zinc-900"}>{stepText(step, formatMoney)}</strong>}
          start={at(Math.min(step.from, step.to))}
          share={(Math.abs(step.to - step.from) / span) * 100}
          color={stepColor(step)}
          tick={low < 0 ? at(0) : null}
        />
      ))}
    </ul>
  );
}
