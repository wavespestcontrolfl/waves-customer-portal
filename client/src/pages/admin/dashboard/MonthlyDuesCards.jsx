// admin-ui-standard: v1
import { useState } from "react";
import { EmptyState, fmtMoney, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { TrendLine } from "../../../components/dashboard/charts";
import DashboardFeed from "./DashboardFeed";
import FoldCard from "./FoldCard";
import MrrBridgeCard from "./MrrBridgeCard";
import { duesHead, duesMovementHead } from "./section-headlines";

function DuesTrend({ rows }) {
  if (!rows.length) return <EmptyState>No recurring-plan history yet</EmptyState>;
  return <TrendLine data={rows} dataKey="mrr" label="Monthly dues" format={fmtMoney} tickFormat={fmtMoneyCompact} height={220} />;
}

// The monthly-dues lane alone, from its stored snapshots. Every plan on any billing type is in Customers, Dashboard.
export default function MonthlyDuesCards({ mrrTrend: trend, mrrBridge: bridge, pending = {}, onRetry }) {
  const rows = (trend?.trend || []).map((month) => ({ ...month, label: month.month }));
  const [picked, setPicked] = useState(null);
  const month = bridge?.months?.find((m) => m.month === picked) || bridge?.months?.at(-1);
  return (
    <div className="md:grid md:grid-cols-2 md:gap-3">
      <FoldCard {...duesHead(trend)}>
        <DashboardFeed value={trend} pending={pending.mrrTrend} label="monthly dues trend" onRetry={onRetry}>
          <DuesTrend rows={rows} />
        </DashboardFeed>
      </FoldCard>
      <FoldCard {...duesMovementHead(month)}>
        <DashboardFeed value={bridge} pending={pending.mrrBridge} label="monthly dues movement" onRetry={onRetry}>
          <MrrBridgeCard bridge={bridge} month={month} onMonth={setPicked} />
        </DashboardFeed>
      </FoldCard>
    </div>
  );
}
