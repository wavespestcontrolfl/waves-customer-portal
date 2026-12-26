// admin-ui-standard: v1
import { EmptyState, fmtMoney, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { TrendLine } from "../../../components/dashboard/charts";
import DashboardFeed from "./DashboardFeed";
import FoldCard from "./FoldCard";
import MrrBridgeCard from "./MrrBridgeCard";

function DuesTrend({ rows }) {
  if (!rows.length) return <EmptyState>No recurring-plan history yet</EmptyState>;
  return <TrendLine data={rows} dataKey="mrr" label="Monthly dues" format={fmtMoney} tickFormat={fmtMoneyCompact} height={220} />;
}

// The monthly-dues lane alone, from its stored snapshots. Every plan on any billing type is in Customers, Dashboard.
export default function MonthlyDuesCards({ mrrTrend: trend, mrrBridge: bridge, pending = {}, onRetry }) {
  const growth = trend?.avg_growth_pct;
  const rows = (trend?.trend || []).map((month) => ({ ...month, label: month.month }));
  return (
    <div className="md:grid md:grid-cols-2 md:gap-3">
      <FoldCard title="Monthly dues trend" sub={growth != null ? `${growth >= 0 ? "↑" : "↓"} ${Math.abs(growth)}% avg monthly growth · last 12 months` : "last 12 months"}>
        <DashboardFeed value={trend} pending={pending.mrrTrend} label="monthly dues trend" onRetry={onRetry}>
          <DuesTrend rows={rows} />
        </DashboardFeed>
      </FoldCard>
      <FoldCard title="Monthly dues movement" sub="last 6 months">
        <DashboardFeed value={bridge} pending={pending.mrrBridge} label="monthly dues movement" onRetry={onRetry}>
          <MrrBridgeCard bridge={bridge} />
        </DashboardFeed>
      </FoldCard>
    </div>
  );
}
