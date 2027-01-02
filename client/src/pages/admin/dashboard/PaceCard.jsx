// admin-ui-standard: v1
import { CHART_BAR, CHART_BAR_SOFT, fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";
import { row } from "../../../components/dashboard/slide-parts";
import { ReportCard } from "./BusinessChart";
import DashboardFeed from "./DashboardFeed";
import { paceHead, unevenDays } from "./section-headlines";

const ROWS = [["revenue", "Revenue", fmtMoney], ["servicesCompleted", "Visits done", fmtInt], ["newCustomers", "New customers", fmtInt]];

function change(delta) {
  if (delta == null) return "";
  return delta === 0 ? ", level" : `, ${delta > 0 ? "up" : "down"} ${Math.abs(delta)}%`;
}

// This month so far against the same days last month (/admin/dashboard/compare, the Growth revenue card's feed). Dollars,
// visits and customers each have a scale of their own.
export default function PaceCard({ data, pending, onRetry }) {
  const { period, against } = data || {};
  const ready = period?.totals && against?.totals;
  const deltas = (ready && !unevenDays(data) && data.deltas) || {};
  return (
    <ReportCard {...paceHead(ready ? data : undefined)}>
      <DashboardFeed value={ready ? data : null} pending={pending} label="this month's pace" onRetry={onRetry}>
        <div role="group" aria-label="This month's pace" className="grid gap-4 md:grid-cols-3">
          {ready && ROWS.map(([key, label, format]) => (
            <BarRows key={key} rows={[
              row("now", label, period.totals[key], CHART_BAR, `${format(period.totals[key])}${change(deltas[key])}`),
              row("before", "Last month", against.totals[key], CHART_BAR_SOFT, format(against.totals[key])),
            ]} />
          ))}
        </div>
      </DashboardFeed>
    </ReportCard>
  );
}
