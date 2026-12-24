// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  fmtMoney,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import RouteCalculators from "../RouteCalculators";
import { KpiStrip, KpiTile } from "../KpiTile";
import CrossSellCard from "../CrossSellCard";
import MarginByLineBars from "../MarginByLineBars";

// Hidden until the time clock has shifts.
function PaidHourTile({ data }) {
  const paid = data?.profitPerPaidHour;
  if (paid?.value == null) return null;
  return <KpiTile label="Job Profit / Paid Hour" value={fmtMoney(paid.value)} sub={`${paid.paidHours}h paid · last 12 months`} />;
}

// The last 12 months. It moves to Staff when Staff has its charts.
function RouteDayTile({ data }) {
  const day = data?.revenuePerRouteDay?.last12Months?.revenuePerRouteDay;
  return <KpiTile label="Revenue / Route Day" value={day == null ? "—" : fmtMoney(day)} sub={day == null ? "unavailable" : "last 12 months"} />;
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
      <RouteDayTile data={opsMetrics} />
      <PaidHourTile data={opsMetrics} />
    </>
  );
}

// PROFIT: are the jobs profitable (job margin, productivity)? Company profit is on the Overview.
export default function ProfitSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets, kpiHistory,
  crossSell,
  opsMetrics, revenueOverview,
  pending = {},
  onRetry,
}) {
  // The owner's saved target, or the seeded 55% default.
  const targetPct = Number(kpiTargets?.gross_margin?.target ?? 55);
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  return (
    <DashboardSection id="profit" title="Profit">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          <ProfitKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} opsMetrics={opsMetrics} />
        </KpiStrip>
      </div>

      <ChartCard title="Customers with 2+ services" className="mb-4 md:mb-5">
        <DashboardFeed {...feed("crossSell", crossSell, "customers with 2+ services")}>
          <CrossSellCard data={crossSell} />
        </DashboardFeed>
      </ChartCard>

      <FoldCard title="Job margin by service line" sub={`${revenueOverview?.period?.label || "this month"} · target ${targetPct}%`}>
        <DashboardFeed {...feed("revenueOverview", revenueOverview, "job margin by service line")}>
          <MarginByLineBars byServiceLine={revenueOverview?.byServiceLine} targetPct={targetPct} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="Route and hire calculators">
        <DashboardFeed {...feed("opsMetrics", opsMetrics, "calculator numbers")}>
          <RouteCalculators data={opsMetrics} />
        </DashboardFeed>
      </FoldCard>
    </DashboardSection>
  );
}
