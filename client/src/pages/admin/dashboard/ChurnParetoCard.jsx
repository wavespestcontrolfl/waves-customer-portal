// admin-ui-standard: v1
import { Badge, UiSurface } from "../../../components/ui";
import {
  BarRow, CHART_ALERT, CHART_BAR_SOFT, EmptyState, fmtInt, fmtMoney,
} from "../../../components/dashboard/chartPrimitives";
import { churnParetoVerdict } from "./scorecard-metrics";
import Verdict from "./Verdict";

// Why recurring customers leave (/admin/dashboard/churn-reasons, services/churn-pareto.js): lost recurring revenue
// per reason, each account at its rate when it left, largest first with the running total of the loss (the Pareto
// read: which reasons make up most of it). Reasons are recorded since July 2026, so the share without a reason is
// always in view.
const customersText = (n) => `${fmtInt(n)} customer${n === 1 ? "" : "s"}`;

export default function ChurnParetoCard({ data }) {
  const total = data?.totals;
  if (!total?.customers) return <EmptyState>No churned customers in this window</EmptyState>;
  const reasons = data.reasons.filter((r) => r.customers > 0 || r.code === "unclassified");
  const largest = Math.max(...reasons.map((r) => r.mrr), 1);
  return (
    <UiSurface>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="text-14 text-ink-secondary">
          <span className="mr-2 text-22 font-medium u-nums text-zinc-900">{fmtMoney(total.mrr)}</span>
          recurring lost · {customersText(total.customers)}
        </div>
        {data.unclassifiedShare > 0 && <Badge tone="neutral">{data.unclassifiedShare}% unclassified</Badge>}
      </div>
      <ul className="m-0 list-none space-y-3 p-0">
        {reasons.map((r) => (
          <BarRow
            as="li"
            key={r.code}
            label={r.label}
            value={<span className="font-medium text-zinc-900">{fmtMoney(r.mrr)}</span>}
            share={(r.mrr / largest) * 100}
            color={r.code === "unclassified" ? CHART_BAR_SOFT : CHART_ALERT}
          >
            <div className="mt-1 flex flex-wrap justify-between gap-x-3 text-14 text-ink-secondary u-nums">
              <span>{customersText(r.customers)}</span>
              <span>{r.cumulativePct}% running total</span>
            </div>
          </BarRow>
        ))}
      </ul>
      <Verdict verdict={churnParetoVerdict(data)} />
    </UiSurface>
  );
}
