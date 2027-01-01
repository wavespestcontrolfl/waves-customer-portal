// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  TechLeaderboardBars,
  fmtMoney,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import RouteCalculators from "../RouteCalculators";
import { KpiStrip, TileCharts } from "../KpiTile";
import { profitCharts } from "../tile-charts";
import { resolveTargetDef } from "../kpi-targets";
import { kpiTargetTone } from "@kpi-targets";
import BookEbitda, { hasBooks } from "../BookEbitda";
import { ebitdaHead, techHead } from "../section-headlines";

const HOURS_FROM = { time_clock: "from the time clock", stops_standard: "estimated from stops" };

// Job margin first: it can turn red. The other two are left out until there is a number.
function profitFigures(kpis, targets, ops) {
  const margin = kpis.financial.grossMarginWeighted;
  const goal = resolveTargetDef("gross_margin", targets);
  const paid = ops?.profitPerPaidHour;
  const field = ops?.ownerReliance?.ownerFieldHoursPerWeek;
  return [
    margin != null && { label: "Job margin", value: `${Math.round(margin)}%`, sub: `${kpis.financial.jobsDone} completed`, alert: kpiTargetTone(margin, goal) === "bad" },
    paid?.value != null && { label: "Job profit per paid hour", value: fmtMoney(paid.value), sub: `${paid.paidHours}h paid · last 12 months` },
    field?.last4Weeks != null && { label: "Your field hours", value: `${field.last4Weeks.toFixed(1)}h`, sub: ["a week, last 4 weeks", HOURS_FROM[field.sources?.last4Weeks]].filter(Boolean).join(" · ") },
  ].filter(Boolean);
}

// financial.activeTechs counts active staff who can be sent on visits.
const LEADERBOARD_MIN_TECHS = 3;

// PROFIT: are the jobs profitable (job margin, productivity), and is the company profitable after every
// booked cost (EBITDA)? The two stand side by side and never mix.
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
        <KpiStrip gridClassName="charts" section="profit" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && <TileCharts id="profit" slides={profitCharts(kpis, { targets: kpiTargets, history: kpiHistory })} figures={profitFigures(kpis, kpiTargets, opsMetrics)} />}
        </KpiStrip>
      </div>

      {(!ebitda || hasBooks(ebitda)) && (
        <ChartCard {...ebitdaHead(ebitda)} className="mb-4 md:mb-5">
          <DashboardFeed {...feed("ebitda", ebitda, "profitability")}>
            <BookEbitda books={ebitda} />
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
