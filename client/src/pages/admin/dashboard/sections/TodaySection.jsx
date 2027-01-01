// admin-ui-standard: v1
import { ChartCard } from "../../../../components/dashboard/chartPrimitives";
import DashboardSection from "../DashboardSection";
import DashboardFeed from "../DashboardFeed";
import WorkdayOverview from "../WorkdayOverview";
import BuyerViewRow from "../BuyerViewRow";
import OpsScoreboardCard, { hasOps } from "../OpsScoreboardCard";
import PaidCallbacksCard from "../PaidCallbacksCard";
import OwnerScorecard from "../OwnerScorecard";
import PaceCard from "../PaceCard";
import { KpiStrip, TileCharts } from "../KpiTile";
import { todayCharts } from "../tile-charts";
import { opsHead } from "../section-headlines";
import { formatETDateOnly } from "../../../../lib/timezone";

function TodayExtraReports({ buyerView, opsScoreboard, pending, onRetry }) {
  const day = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
  const opsSub = opsScoreboard?.window && `${day(opsScoreboard.window.from)} to ${day(opsScoreboard.window.to)}`;
  return (
    <>
      <BuyerViewRow data={buyerView} pending={pending.buyerView} onRetry={onRetry} />
      {(!opsScoreboard || hasOps(opsScoreboard)) && (
        <ChartCard {...opsHead(opsScoreboard, opsSub)} className="mb-4">
          <DashboardFeed value={opsScoreboard} pending={pending.opsScoreboard} label="weekly ops scoreboard" onRetry={onRetry}>
            <OpsScoreboardCard data={opsScoreboard} onRetry={onRetry} />
          </DashboardFeed>
        </ChartCard>
      )}
    </>
  );
}

export default function TodaySection({
  errors = {},
  pending = {},
  onRetry,
  today,
  buyerView,
  opsScoreboard,
  paidCallbacks,
  recurringPlansBridge, capAlloc, opsMetrics, compare,
  kpis, kpisLoading, kpisError, kpiTargets, kpiHistory,
}) {
  return (
    <DashboardSection id="today" title="Today">
      <PaidCallbacksCard
        items={paidCallbacks?.items}
        error={errors.paidCallbacks}
        pending={pending.paidCallbacks} onRetry={onRetry} />
      <OwnerScorecard feeds={{ recurringPlansBridge, capAlloc, opsMetrics, buyerView, kpis }} errors={errors} pending={pending} onRetry={onRetry} />
      <PaceCard data={compare} pending={pending.compare} onRetry={onRetry} />
      <WorkdayOverview today={today} kpis={kpis} errors={errors} />
      <div className="mb-4">
        <KpiStrip gridClassName="charts" section="today" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && <TileCharts id="today" slides={todayCharts(kpis, { targets: kpiTargets, history: kpiHistory })} figures={[]} />}
        </KpiStrip>
      </div>
      <TodayExtraReports
        buyerView={buyerView}
        opsScoreboard={opsScoreboard}
        pending={pending}
        onRetry={onRetry}
      />
    </DashboardSection>
  );
}
