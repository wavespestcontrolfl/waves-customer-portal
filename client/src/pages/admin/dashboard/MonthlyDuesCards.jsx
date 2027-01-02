// admin-ui-standard: v1
import { useState } from "react";
import { fmtMoney, fmtMoneyCompact, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { formatETDateOnly } from "../../../lib/timezone";
import { ReportCard } from "./BusinessChart";
import DashboardFeed from "./DashboardFeed";
import MrrBridgeCard from "./MrrBridgeCard";
import { duesHead, duesMovementHead } from "./section-headlines";

// The monthly-dues lane alone, from its stored snapshots. A card with no months to show is left out. Every plan on any billing type is in Customers, Dashboard.
export default function MonthlyDuesCards({ mrrTrend: trend, mrrBridge: bridge, pending = {}, onRetry }) {
  const rows = (trend?.trend || []).map(({ month: key, mrr }) => (
    { key, name: fmtMonth(key), label: formatETDateOnly(`${key.slice(0, 7)}-01`, { month: "short" }), value: mrr ?? null, text: mrr == null ? "no figure" : fmtMoneyCompact(mrr), spoken: mrr == null ? "no figure" : fmtMoney(mrr) }
  ));
  const [picked, setPicked] = useState(null);
  const month = bridge?.months?.find((m) => m.month === picked) || bridge?.months?.at(-1);
  return (
    <div className="grid gap-3 empty:hidden">
      {(!trend || rows.length > 0) && (
        <ReportCard {...duesHead(trend)}>
          <DashboardFeed value={trend} pending={pending.mrrTrend} label="monthly dues trend" onRetry={onRetry}>
            <SmoothLine points={rows} label="Monthly dues" />
          </DashboardFeed>
        </ReportCard>
      )}
      {(!bridge || month) && (
        <ReportCard {...duesMovementHead(month)}>
          <DashboardFeed value={bridge} pending={pending.mrrBridge} label="monthly dues movement" onRetry={onRetry}>
            <MrrBridgeCard bridge={bridge} month={month} onMonth={setPicked} />
          </DashboardFeed>
        </ReportCard>
      )}
    </div>
  );
}
