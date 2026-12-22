// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  RetentionCohortGrid,
  ReviewTrendChart,
  fmtInt,
  fmtMoney,
  fmtMoneyCompact,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import { KpiStrip, KpiTile, signed } from "../KpiTile";
import RecurringPlansToggleCard from "../RecurringPlansToggleCard";
import ChurnParetoCard from "../ChurnParetoCard";

// New minus lost. `change` is missing when the read failed. Keeps its sign-based red; there is no default target.
function NetTile({ change, lost, fmt, fmtSub = fmt, ...tile }) {
  return (
    <KpiTile
      {...tile}
      metricValue={change?.net}
      value={signed(change?.net, fmt)}
      sub={change ? `+${fmtSub(change.new)} new · ${fmtSub(lost)} lost` : "unavailable"}
      alert={change?.net < 0}
      chart={change && { kind: "diverging", positive: change.new, negative: lost }}
    />
  );
}

function ReportQualityTile({ reportEngagement }) {
  const rs = reportEngagement?.reserviceWithin14Days;
  const pest = rs?.pest || {};
  const lawn = rs?.lawn || {};
  const visits = (Number(pest.visits) || 0) + (Number(lawn.visits) || 0);
  const reserviced = (Number(pest.reserviced) || 0) + (Number(lawn.reserviced) || 0);
  const rate = visits > 0 ? Math.round((reserviced / visits) * 1000) / 10 : null;
  const openRate = reportEngagement?.total?.open_rate_pct;
  const openNote = openRate != null ? `${openRate}% reports opened` : "report opens unavailable";
  return (
    <KpiTile
      label="14d Re-Service (30d)"
      n={visits || null}
      value={rate != null ? `${rate}%` : "—"}
      sub={visits > 0 ? `${reserviced}/${visits} visits (last 30d) · ${openNote}` : `${openNote} · last 30d`}
      alert={rate != null && visits >= 5 && rate >= 5}
      chart={{ kind: "gauge", value: rate, max: 15 }}
    />
  );
}

function RetentionKpiTiles({ kpis, kpiTargets, kpiHistory, reportEngagement }) {
  const { momentum, retention } = kpis;
  const tile = { targets: kpiTargets, history: kpiHistory };
  return (
    <>
      <NetTile
        {...tile}
        label="Net Plan Revenue"
        metricKey="net_mrr"
        historyKey="net_plan_revenue"
        change={momentum?.mrr}
        lost={momentum?.mrr.churned}
        fmt={fmtMoney}
        fmtSub={fmtMoneyCompact}
      />
      <NetTile
        {...tile}
        label="Net Customers"
        metricKey="net_customers"
        change={momentum?.customers}
        lost={momentum?.customers.lost}
        fmt={fmtInt}
      />
      <KpiTile
        {...tile}
        label="Retention"
        metricKey="retention_pct"
        value={retention.pct != null ? `${retention.pct}%` : "—"}
        sub={retention.lost == null ? "unavailable" : `${retention.lost} lost`}
        chart={{ kind: "gauge", value: retention.pct, max: 100 }}
      />
      <ReportQualityTile reportEngagement={reportEngagement} />
    </>
  );
}

// RETENTION: are customers staying? Net movement first, then why it moved, who stays by signup month, why they leave,
// and what they say about us.
export default function RetentionSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  mrrTrend,
  mrrBridge,
  recurringPlansBridge,
  churnReasons,
  cohort,
  reviewTrend,
  reportEngagement,
  pending = {},
  onRetry,
}) {
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  // From the 1-10 ratings customers give after a visit, not from Google.
  const { ratedHighPct, csatResponses } = kpis?.quality || {};
  const rated = ratedHighPct != null && (
    <span className="text-14 text-ink-secondary">Rated 8 to 10: {ratedHighPct}% of {fmtInt(csatResponses)}</span>
  );
  return (
    <DashboardSection id="retention" title="Retention">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <RetentionKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} reportEngagement={reportEngagement} />
          )}
        </KpiStrip>
      </div>

      <RecurringPlansToggleCard
        recurringPlansBridge={recurringPlansBridge}
        mrrTrend={mrrTrend}
        mrrBridge={mrrBridge}
        pending={pending}
        onRetry={onRetry}
      />

      <FoldCard title="Retention by cohort" sub="% of each signup month still active · last 12 months">
        <DashboardFeed {...feed("cohort", cohort, "retention cohorts")}>
          <RetentionCohortGrid cohorts={cohort?.cohorts} maxOffset={cohort?.maxOffset} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="Why customers leave" sub="by lost plan revenue · last 12 months">
        <DashboardFeed {...feed("churnReasons", churnReasons, "churn reasons")}>
          <ChurnParetoCard data={churnReasons} />
        </DashboardFeed>
      </FoldCard>

      <ChartCard title="Reviews" sub={reviewTrend && `${reviewTrend.total ?? 0} reviews · ${reviewTrend.avgRating ?? "—"}★ avg`} action={rated}>
        <DashboardFeed {...feed("reviewTrend", reviewTrend, "reviews")}>
          <ReviewTrendChart trend={reviewTrend?.trend} />
        </DashboardFeed>
      </ChartCard>
    </DashboardSection>
  );
}
