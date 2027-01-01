// admin-ui-standard: v1
import { ChartCard, fmtMoney } from "../../../../components/dashboard/chartPrimitives";
import DashboardSection from "../DashboardSection";
import DashboardFeed from "../DashboardFeed";
import WorkdayOverview from "../WorkdayOverview";
import BuyerViewRow from "../BuyerViewRow";
import OpsScoreboardCard, { hasOps } from "../OpsScoreboardCard";
import PaidCallbacksCard from "../PaidCallbacksCard";
import OwnerScorecard from "../OwnerScorecard";
import PaceCard from "../PaceCard";
import { KnownTile, KpiStrip } from "../KpiTile";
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

// The callback tile's lines: the count with what a costed callback costs in labor and products, then the industry's
// (NPMA/PCT 2023, 596 firms). A callback with no cost record is named on its own line. A feed without the cost fields
// keeps the count alone.
function callbackSub({ callbacks, callbackCost, callbacksCosted }) {
  const count = `${callbacks} callback${callbacks === 1 ? "" : "s"}`;
  const known = callbacks > 0 && callbackCost != null;
  const notCosted = known ? callbacks - callbacksCosted : 0;
  const lines = [
    known && callbacksCosted > 0 ? `${count} · ${fmtMoney(callbackCost / callbacksCosted)} each` : count,
    "industry 3% · $57 each",
    notCosted > 0 && (callbacksCosted > 0 ? `${notCosted} not costed` : "cost not recorded"),
  ];
  return lines.filter(Boolean).map((line) => <span key={line} className="block">{line}</span>);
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
        <KpiStrip section="today" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              <KnownTile
                known={kpis.service.completionRate}
                label="Jobs completed"
                metricKey="completion_rate"
                targets={kpiTargets}
                history={kpiHistory}
                value={`${kpis.service.completionRate}%`}
                sub={`${kpis.service.completed}/${kpis.service.scheduled} jobs`}
                chart={{ kind: "gauge", value: kpis.service.completionRate, max: 100 }}
              />
              <KnownTile
                known={kpis.service.callbackRate}
                label="Callback rate"
                metricKey="callback_rate"
                targets={kpiTargets}
                history={kpiHistory}
                value={`${kpis.service.callbackRate}%`}
                sub={callbackSub(kpis.service)}
                chart={{ kind: "gauge", value: kpis.service.callbackRate, max: 12 }}
              />
            </>
          )}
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
