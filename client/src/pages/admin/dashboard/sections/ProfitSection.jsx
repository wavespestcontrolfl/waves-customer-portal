// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  ServiceMixBars,
  TechLeaderboardBars,
  fmtMoney,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import RouteCalculators from "../RouteCalculators";
import ProfitByZipCard from "../ProfitByZipCard";
import { KpiStrip, KpiTile } from "../KpiTile";
import EbitdaBridgeCard from "../EbitdaBridgeCard";
import OfficeCostPerStopCard from "../OfficeCostPerStopCard";
import CrossSellCard from "../CrossSellCard";
import OwnerRelianceCard from "../OwnerRelianceCard";
import MarginByLineBars from "../MarginByLineBars";

// Hidden until the time clock has shifts.
function PaidHourTile({ data }) {
  const paid = data?.profitPerPaidHour;
  if (paid?.value == null) return null;
  return <KpiTile label="Job Profit / Paid Hour" value={fmtMoney(paid.value)} sub={`${paid.paidHours}h paid · last 12 months`} />;
}

function ProfitKpiTiles({ kpis, kpiTargets, kpiHistory, opsMetrics }) {
  const f = kpis.financial || {};
  return (
    <>
      <KpiTile
        label="Job Margin"
        metricKey="gross_margin"
        targets={kpiTargets}
        history={kpiHistory}
        value={f.grossMarginWeighted != null ? `${Math.round(f.grossMarginWeighted)}%` : "—"}
        sub={`${f.jobsDone} completed`}
        chart={{ kind: "gauge", value: f.grossMarginWeighted, max: 100 }}
      />
      <KpiTile
        label="Revenue / Man-Hour"
        metricKey="revenue_per_man_hour"
        targets={kpiTargets}
        history={kpiHistory}
        value={f.rpmh != null ? fmtMoney(f.rpmh) : "—"}
        sub={`target $${kpiTargets?.revenue_per_man_hour?.target ?? 120}`}
        chart={{ kind: "bullet", value: f.rpmh }}
      />
      <KpiTile
        label="Revenue / Job"
        metricKey="revenue_per_job"
        metricValue={f.revPerJob}
        targets={kpiTargets}
        history={kpiHistory}
        value={f.revPerJob != null ? fmtMoney(f.revPerJob) : "—"}
        sub={`${f.jobsDone} completed`}
      />
      <KpiTile
        label="Tech Utilization"
        metricKey="tech_utilization"
        targets={kpiTargets}
        history={kpiHistory}
        value={f.utilization != null ? `${f.utilization}%` : "—"}
        sub={f.laborHours != null ? `${f.laborHours}h logged${f.activeTechs ? ` · ${f.activeTechs} tech${f.activeTechs === 1 ? "" : "s"}` : ""}` : "field hours vs capacity"}
        chart={{ kind: "gauge", value: f.utilization, max: 100 }}
      />
      <KpiTile
        label="Stops / Hour"
        metricKey="stops_per_hour"
        metricValue={f.stopsPerHour}
        targets={kpiTargets}
        history={kpiHistory}
        value={f.stopsPerHour != null ? String(f.stopsPerHour) : "—"}
        sub={f.laborHours != null ? `${f.jobsDone} stops · ${f.laborHours}h` : "completed stops per hour"}
      />
      <PaidHourTile data={opsMetrics} />
    </>
  );
}

// financial.activeTechs counts active staff who can be sent on visits (GATE_SECOND_TECH_LOWS).
const LEADERBOARD_MIN_TECHS = 3;

function serviceMixSub(mix) {
  if (!mix) return undefined;
  const suffix = mix.period?.label ? ` · ${mix.period.label}` : " this month";
  return `${mix.total_services || 0} completed services${suffix}`;
}

// PROFIT: are the jobs profitable (job margin, productivity), and is the company profitable after marketing and
// overhead (the bridge)? The two stand side by side and never mix.
export default function ProfitSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets, kpiHistory,
  mix,
  ebitda,
  officeCost,
  crossSell,
  opsMetrics, profitByZip, revenueOverview,
  pending = {},
  onRetry,
}) {
  // The owner's saved target, or the seeded 55% default.
  const targetPct = Number(kpiTargets?.gross_margin?.target ?? 55);
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  const month = ebitda?.period;
  return (
    <DashboardSection id="profit" title="Profit">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          <ProfitKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} opsMetrics={opsMetrics} />
        </KpiStrip>
      </div>

      <div className="mb-4 grid grid-cols-1 gap-3 md:mb-5 md:grid-cols-2">
        <ChartCard
          title="Adjusted EBITDA bridge"
          sub={month ? `this month · ${month.elapsedDays} of ${month.daysInMonth} days` : "this month"}
        >
          <DashboardFeed {...feed("ebitda", ebitda, "profitability")}>
            <EbitdaBridgeCard bridge={ebitda} />
          </DashboardFeed>
        </ChartCard>
        <ChartCard title="Service mix" sub={serviceMixSub(mix)}>
          <DashboardFeed {...feed("mix", mix, "service mix")}>
            <ServiceMixBars mix={mix?.mix} />
          </DashboardFeed>
        </ChartCard>
      </div>

      <ChartCard title="Office cost per stop" className="mb-4 md:mb-5">
        <DashboardFeed {...feed("officeCost", officeCost, "office cost per stop")}>
          <OfficeCostPerStopCard data={officeCost} />
        </DashboardFeed>
      </ChartCard>

      <ChartCard title="Customers with 2+ services" className="mb-4 md:mb-5">
        <DashboardFeed {...feed("crossSell", crossSell, "customers with 2+ services")}>
          <CrossSellCard data={crossSell} />
        </DashboardFeed>
      </ChartCard>

      <ChartCard title="Owner reliance" className="mb-4 md:mb-5">
        <DashboardFeed {...feed("opsMetrics", opsMetrics, "owner reliance")}>
          <OwnerRelianceCard data={opsMetrics} />
        </DashboardFeed>
      </ChartCard>

      <FoldCard title="Job margin by service line" sub={`${revenueOverview?.period?.label || "this month"} · target ${targetPct}%`}>
        <DashboardFeed {...feed("revenueOverview", revenueOverview, "job margin by service line")}>
          <MarginByLineBars byServiceLine={revenueOverview?.byServiceLine} targetPct={targetPct} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="By ZIP" sub="last 12 months">
        <DashboardFeed {...feed("profitByZip", profitByZip, "numbers by ZIP")}>
          <ProfitByZipCard data={profitByZip} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="Route and hire calculators">
        <DashboardFeed {...feed("opsMetrics", opsMetrics, "calculator numbers")}>
          <RouteCalculators data={opsMetrics} />
        </DashboardFeed>
      </FoldCard>

      {/* Hidden until the 3rd technician is hired (owner 2026-12-21; the owner is tech 1). An empty list = no
          completed visits yet, so no card. A missing or null list = the read failed, and the card says so. */}
      {kpis?.financial?.activeTechs >= LEADERBOARD_MIN_TECHS && kpis.leaderboard?.length !== 0 && (
        <FoldCard title="Tech leaderboard" sub={kpis.periodLabel}>
          <DashboardFeed value={kpis.leaderboard} label="tech leaderboard" onRetry={onRetry}>
            <TechLeaderboardBars leaderboard={kpis.leaderboard} />
          </DashboardFeed>
        </FoldCard>
      )}
    </DashboardSection>
  );
}
