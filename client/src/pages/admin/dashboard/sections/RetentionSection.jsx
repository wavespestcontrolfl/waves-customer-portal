// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  RetentionCohortGrid,
  fmtInt,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import { KpiStrip, NumbersFailed, TileCharts } from "../KpiTile";
import { retentionCharts } from "../tile-charts";
import { ReportCard } from "../BusinessChart";
import MonthlyDuesCards from "../MonthlyDuesCards";
import { cohortHead } from "../section-headlines";

// From the 1-10 ratings customers give after a visit, not from Google. Hidden without a rating.
const ratingFigure = (q) => (q?.ratedHighPct == null ? [] : [{ label: "Rated 8 to 10", value: `${q.ratedHighPct}%`, sub: `of ${fmtInt(q.csatResponses)} ratings after a visit` }]);

// In the re-service card's gray line once there are visits to judge, or they could not be read; a box of its own until then.
function openedFigure(reports) {
  const both = reports?.reserviceWithin14Days;
  const opened = reports?.total?.open_rate_pct;
  return opened == null || !both || both.pest?.visits > 0 || both.lawn?.visits > 0 ? [] : [{ label: "Reports opened", value: `${opened}%`, sub: "last 30 days" }];
}

// RETENTION: are customers staying? Net movement first, then monthly dues and who stays by signup month. Joined and left,
// and why people leave, are in Customers; reviews are in Reviews.
export default function RetentionSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  mrrTrend,
  mrrBridge,
  cohort,
  reportEngagement,
  pending = {},
  onRetry,
}) {
  const joined = cohort?.cohorts?.filter((c) => c.size > 0);
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  const failed = kpis && (!kpis.momentum || kpis.retention.of == null || (!reportEngagement && !pending.reportEngagement));
  return (
    <DashboardSection id="retention" title="Retention">
      <NumbersFailed failed={failed} what="retention" onRetry={onRetry} />
      <div>
        <KpiStrip gridClassName="charts" section="retention" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <TileCharts groups={retentionCharts(kpis, reportEngagement, { targets: kpiTargets, history: kpiHistory })} figures={[...openedFigure(reportEngagement), ...ratingFigure(kpis.quality)]} />
          )}
        </KpiStrip>
      </div>

      <MonthlyDuesCards
        mrrTrend={mrrTrend}
        mrrBridge={mrrBridge}
        pending={pending}
        onRetry={onRetry}
      />

      {(!cohort || joined?.length > 0) && (
        <ReportCard {...cohortHead(cohort)}>
          <DashboardFeed {...feed("cohort", cohort, "retention cohorts")}>
            <RetentionCohortGrid cohorts={joined} maxOffset={cohort?.maxOffset} />
          </DashboardFeed>
        </ReportCard>
      )}
    </DashboardSection>
  );
}
