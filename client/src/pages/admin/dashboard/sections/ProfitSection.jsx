// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  TechLeaderboardBars,
  fmtMoney,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import RouteCalculators from "../RouteCalculators";
import { KnownTile, KpiStrip, KpiTile } from "../KpiTile";
import EbitdaBridgeCard, { hasBridge } from "../EbitdaBridgeCard";
import { ebitdaHead, techHead } from "../section-headlines";

// Hidden until the time clock has shifts.
function PaidHourTile({ data }) {
  const paid = data?.profitPerPaidHour;
  if (paid?.value == null) return null;
  return <KpiTile label="Job Profit / Paid Hour" value={fmtMoney(paid.value)} sub={`${paid.paidHours}h paid · last 12 months`} />;
}

const HOURS_FROM = { time_clock: "from the time clock", stops_standard: "estimated from stops" };

// Hidden when the owner cannot be told apart from the other technicians.
function OwnerHoursTile({ data }) {
  const field = data?.ownerReliance?.ownerFieldHoursPerWeek;
  if (field?.last4Weeks == null) return null;
  const from = HOURS_FROM[field.sources?.last4Weeks];
  return <KpiTile label="Your Field Hours" value={`${field.last4Weeks.toFixed(1)}h`} sub={`a week, last 4 weeks${from ? ` · ${from}` : ""}`} />;
}

function ProfitKpiTiles({ kpis, kpiTargets, kpiHistory, opsMetrics }) {
  const f = kpis.financial || {};
  return (
    <>
      <KnownTile
        known={f.grossMarginWeighted}
        label="Job Margin"
        metricKey="gross_margin"
        targets={kpiTargets}
        history={kpiHistory}
        value={`${Math.round(f.grossMarginWeighted)}%`}
        sub={`${f.jobsDone} completed`}
        chart={{ kind: "gauge", value: f.grossMarginWeighted, max: 100 }}
      />
      <KnownTile
        known={f.rpmh}
        label="Revenue / Man-Hour"
        metricKey="revenue_per_man_hour"
        historyKey="revenue_per_labor_hour"
        targets={kpiTargets}
        history={kpiHistory}
        value={fmtMoney(f.rpmh)}
        sub={`target $${kpiTargets?.revenue_per_man_hour?.target ?? 120}`}
        chart={{ kind: "bullet", value: f.rpmh }}
      />
      <KnownTile
        known={f.revPerJob}
        label="Revenue / Job"
        metricKey="revenue_per_job"
        metricValue={f.revPerJob}
        targets={kpiTargets}
        history={kpiHistory}
        value={fmtMoney(f.revPerJob)}
        sub={`${f.jobsDone} completed`}
      />
      {/* With hours logged and no share, the technicians could not be counted: a dash. */}
      <KnownTile
        known={f.laborHours || null}
        label="Tech Utilization"
        metricKey="tech_utilization"
        historyKey="field_utilization"
        targets={kpiTargets}
        history={kpiHistory}
        value={f.utilization != null ? `${f.utilization}%` : "—"}
        sub={f.laborHours != null ? `${f.laborHours}h logged${f.activeTechs ? ` · ${f.activeTechs} tech${f.activeTechs === 1 ? "" : "s"}` : ""}` : "field hours vs capacity"}
        chart={{ kind: "gauge", value: f.utilization, max: 100 }}
      />
      <KnownTile
        known={f.stopsPerHour}
        label="Stops / Hour"
        metricKey="stops_per_hour"
        metricValue={f.stopsPerHour}
        targets={kpiTargets}
        history={kpiHistory}
        value={String(f.stopsPerHour)}
        sub={f.laborHours != null ? `${f.jobsDone} stops · ${f.laborHours}h` : "completed stops per hour"}
      />
      <PaidHourTile data={opsMetrics} />
      <OwnerHoursTile data={opsMetrics} />
    </>
  );
}

// financial.activeTechs counts active staff who can be sent on visits.
const LEADERBOARD_MIN_TECHS = 3;

// PROFIT: are the jobs profitable (job margin, productivity), and is the company profitable after marketing and
// overhead (the bridge)? The two stand side by side and never mix.
export default function ProfitSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets, kpiHistory,
  ebitda,
  opsMetrics,
  pending = {},
  onRetry,
}) {
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  return (
    <DashboardSection id="profit" title="Profit">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          <ProfitKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} opsMetrics={opsMetrics} />
        </KpiStrip>
      </div>

      {(!ebitda || hasBridge(ebitda)) && (
        <ChartCard {...ebitdaHead(ebitda)} className="mb-4 md:mb-5">
          <DashboardFeed {...feed("ebitda", ebitda, "profitability")}>
            <EbitdaBridgeCard bridge={ebitda} />
          </DashboardFeed>
        </ChartCard>
      )}

      <ChartCard title="Route and hire calculators" className="mb-4 md:mb-5">
        <DashboardFeed {...feed("opsMetrics", opsMetrics, "calculator numbers")}>
          <RouteCalculators data={opsMetrics} />
        </DashboardFeed>
      </ChartCard>

      {/* Hidden until the 3rd technician is hired (owner 2026-12-21; the owner is tech 1). An empty list = no
          completed visits yet, so no card. A missing or null list = the read failed, and the card says so. */}
      {kpis?.financial?.activeTechs >= LEADERBOARD_MIN_TECHS && kpis.leaderboard?.length !== 0 && (
        <ChartCard {...techHead(kpis.leaderboard, kpis.periodLabel)} className="mb-4 md:mb-5">
          <DashboardFeed value={kpis.leaderboard} label="tech leaderboard" onRetry={onRetry}>
            <TechLeaderboardBars leaderboard={kpis.leaderboard} />
          </DashboardFeed>
        </ChartCard>
      )}
    </DashboardSection>
  );
}
