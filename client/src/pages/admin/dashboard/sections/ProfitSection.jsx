import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  ServiceMixDonut,
  TechLeaderboardBars,
  fmtMoney,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import MobileFold from "../MobileFold";
import { KpiStrip, KpiTile } from "../KpiTile";
import EbitdaBridgeCard from "../EbitdaBridgeCard";
import OfficeCostPerStopCard from "../OfficeCostPerStopCard";
import CrossSellCard from "../CrossSellCard";
import WorkAndRoutesCard from "../WorkAndRoutesCard";
import MarginByLineBars from "../MarginByLineBars";

function ProfitKpiTiles({ kpis, kpiTargets, kpiHistory }) {
  const f = kpis.financial || {};
  return (
    <>
      <KpiTile
        label="Gross Margin"
        metricKey="gross_margin"
        targets={kpiTargets}
        history={kpiHistory}
        value={f.grossMarginWeighted != null ? `${Math.round(f.grossMarginWeighted)}%` : "—"}
        sub={f.grossMarginAvg != null ? `per-job avg ${Math.round(f.grossMarginAvg)}%` : "revenue-weighted"}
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
    </>
  );
}

// null = the read failed and the card says so; an empty list = no completed visits yet, so no card.
function TechLeaderboard({ leaderboard, periodLabel, isMobile, onRetry }) {
  if (leaderboard === undefined || leaderboard?.length === 0) return null;
  const bars = (
    <DashboardFeed value={leaderboard} label="tech leaderboard" onRetry={onRetry}>
      <TechLeaderboardBars leaderboard={leaderboard} />
    </DashboardFeed>
  );
  return isMobile ? (
    <MobileFold title="Tech Leaderboard" sub={periodLabel}>
      <div className="px-1 pt-1">{bars}</div>
    </MobileFold>
  ) : (
    <ChartCard title="Tech leaderboard" sub={periodLabel}>{bars}</ChartCard>
  );
}

function serviceMixSub(mix) {
  if (!mix) return undefined;
  const suffix = mix.period?.label ? ` · ${mix.period.label}` : " this month";
  return `${mix.total_services || 0} completed services${suffix}`;
}

// PROFIT — what's helping or hurting margin: fully-burdened gross margin,
// labor productivity, the adjusted-EBITDA bridge (company-level, kept in its
// own card NEXT TO but never mixed with the job-level gross margin), the
// completed-service mix, and per-tech economics.
export default function ProfitSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  mix,
  ebitda,
  officeCost,
  crossSell,
  opsMetrics,
  revenueOverview,
  isMobile,
  pending = {},
  onRetry,
}) {
  // Company target margin drives the tick on the by-line bars — the owner's
  // kpi_targets store first, the seeded 55% default otherwise.
  const targetMarginPct = Number(kpiTargets?.gross_margin?.target) || 55;
  return (
    <DashboardSection
      id="profit"
      title="Profit"
      caption="What's helping or hurting margin?"
      about="Two different questions, two cards: gross margin asks whether JOBS are profitable after labor, materials, and drive time; the adjusted-EBITDA bridge asks whether the COMPANY is profitable after marketing and operating overhead. They sit side by side but never mix — a healthy gross margin with a thin EBITDA means overhead or marketing is eating the job profit."
    >
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && <ProfitKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />}
        </KpiStrip>
      </div>

      {/* Adjusted-EBITDA bridge + service mix. The bridge is company-level
          profitability (after marketing + overhead) and deliberately its own
          card — gross margin above answers "are jobs profitable after COGS?",
          this answers "is the company profitable after operating expenses?" */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4 md:mb-5">
        <ChartCard
          title="Adjusted EBITDA bridge"
          sub={
            ebitda?.period
              ? `month to date · ${ebitda.period.elapsedDays} of ${ebitda.period.daysInMonth} days`
              : "month to date"
          }
        >
          <DashboardFeed value={ebitda} pending={pending.ebitda} label="profitability" onRetry={onRetry}>
            <EbitdaBridgeCard bridge={ebitda} />
          </DashboardFeed>
        </ChartCard>
        <ChartCard
          title="Service mix"
          sub={serviceMixSub(mix)}
        >
          <DashboardFeed value={mix} pending={pending.mix} label="service mix" onRetry={onRetry}>
            <ServiceMixDonut mix={mix?.mix || []} />
          </DashboardFeed>
        </ChartCard>
      </div>

      {/* Office cost per stop — the stored monthly snapshots (written on the 2nd of each month). */}
      <div className="mb-4 md:mb-5">
        <ChartCard title="Office cost per stop" sub="office costs ÷ paid stops · stored monthly">
          <DashboardFeed value={officeCost} pending={pending.officeCost} label="office cost per stop" onRetry={onRetry}>
            <OfficeCostPerStopCard data={officeCost} />
          </DashboardFeed>
        </ChartCard>
      </div>

      {/* Customers with 2+ services: today's live value plus the stored monthly trend (read-only, sends nothing). */}
      <div className="mb-4 md:mb-5">
        <ChartCard title="Customers with 2+ services" sub="recurring customers with two or more kinds of service · stored monthly">
          <DashboardFeed value={crossSell} pending={pending.crossSell} label="customers with 2+ services" onRetry={onRetry}>
            <CrossSellCard data={crossSell} />
          </DashboardFeed>
        </ChartCard>
      </div>

      {/* Work and routes — owner reliance, revenue per route day, route fill, return visits (read live). */}
      <div className="mb-4 md:mb-5">
        <ChartCard title="Work and routes" sub="owner hours · revenue per route day · route fill · return visits">
          <DashboardFeed value={opsMetrics} pending={pending.opsMetrics} label="work and routes" onRetry={onRetry}>
            <WorkAndRoutesCard data={opsMetrics} />
          </DashboardFeed>
        </ChartCard>
      </div>

      {/* Margin by service line — which LINES carry or drag the blended
          gross margin (job-costed, from the revenue page's byServiceLine). */}
      {isMobile ? (
        <MobileFold title="Margin by Service Line" sub="job-costed · this month">
          <div className="px-1 pt-1">
            <DashboardFeed value={revenueOverview} pending={pending.revenueOverview} label="margin by service line" onRetry={onRetry}>
              <MarginByLineBars
                byServiceLine={revenueOverview?.byServiceLine}
                targetPct={targetMarginPct}
              />
            </DashboardFeed>
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard
            title="Margin by service line"
            sub={revenueOverview?.period?.label ? `job-costed · ${revenueOverview.period.label}` : "job-costed · this month"}
          >
            <DashboardFeed value={revenueOverview} pending={pending.revenueOverview} label="margin by service line" onRetry={onRetry}>
              <MarginByLineBars
                byServiceLine={revenueOverview?.byServiceLine}
                targetPct={targetMarginPct}
              />
            </DashboardFeed>
          </ChartCard>
        </div>
      )}

      {kpis && (
        <TechLeaderboard leaderboard={kpis.leaderboard} periodLabel={kpis.periodLabel} isMobile={isMobile} onRetry={onRetry} />
      )}
    </DashboardSection>
  );
}
