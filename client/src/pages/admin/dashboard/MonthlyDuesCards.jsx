// admin-ui-standard: v1
import { useState } from "react";
import { ChartCard, fmtMoney, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { TrendLine } from "../../../components/dashboard/charts";
import DashboardFeed from "./DashboardFeed";
import MrrBridgeCard from "./MrrBridgeCard";
import { duesHead, duesMovementHead } from "./section-headlines";

// The monthly-dues lane alone, from its stored snapshots. A card with no months to show is left out. Every plan on any billing type is in Customers, Dashboard.
export default function MonthlyDuesCards({ mrrTrend: trend, mrrBridge: bridge, pending = {}, onRetry }) {
  const rows = (trend?.trend || []).map((month) => ({ ...month, label: month.month }));
  const [picked, setPicked] = useState(null);
  const month = bridge?.months?.find((m) => m.month === picked) || bridge?.months?.at(-1);
  return (
    <div className="mb-4 grid gap-3 empty:hidden md:mb-5 md:grid-cols-2 md:[&>:only-child]:col-span-2">
      {(!trend || rows.length > 0) && (
        <ChartCard {...duesHead(trend)}>
          <DashboardFeed value={trend} pending={pending.mrrTrend} label="monthly dues trend" onRetry={onRetry}>
            <TrendLine data={rows} dataKey="mrr" label="Monthly dues" format={fmtMoney} tickFormat={fmtMoneyCompact} height={220} />
          </DashboardFeed>
        </ChartCard>
      )}
      {(!bridge || month) && (
        <ChartCard {...duesMovementHead(month)}>
          <DashboardFeed value={bridge} pending={pending.mrrBridge} label="monthly dues movement" onRetry={onRetry}>
            <MrrBridgeCard bridge={bridge} month={month} onMonth={setPicked} />
          </DashboardFeed>
        </ChartCard>
      )}
    </div>
  );
}
