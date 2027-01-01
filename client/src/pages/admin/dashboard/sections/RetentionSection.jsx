// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  RetentionCohortGrid,
  fmtInt,
  fmtMoney,
  fmtMoneyCompact,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import { KnownTile, KpiStrip, KpiTile, NumbersFailed, signed } from "../KpiTile";
import MonthlyDuesCards from "../MonthlyDuesCards";
import { cohortHead } from "../section-headlines";

// New minus lost. `change` is missing when the read failed. Keeps its sign-based red; there is no default target.
function NetTile({ change, lost, fmt, fmtSub = fmt, ...tile }) {
  return (
    <KpiTile
      {...tile}
      metricValue={change?.net}
      value={signed(change?.net, fmt)}
      sub={change ? `+${fmtSub(change.new)} new · ${fmtSub(lost)} lost` : null}
      alert={change?.net < 0}
      chart={change && { kind: "diverging", positive: change.new, negative: lost }}
    />
  );
}

function ReportQualityTile({ reportEngagement }) {
  const rs = reportEngagement?.reserviceWithin14Days;
  const both = (key) => (Number(rs?.pest?.[key]) || 0) + (Number(rs?.lawn?.[key]) || 0);
  const visits = both("visits");
  const reserviced = both("reserviced");
  const rate = visits > 0 ? Math.round((reserviced / visits) * 1000) / 10 : null;
  const openRate = reportEngagement?.total?.open_rate_pct;
  // No visit is 14 days old yet: the opens stand alone.
  if (rs && rate == null) return <KnownTile known={openRate} label="Reports opened" value={`${openRate}%`} sub="last 30 days" />;
  const facts = [visits > 0 && `${reserviced}/${visits} visits, last 30 days`, openRate != null && `${openRate}% of reports opened`];
  return (
    <KpiTile
      label="Re-services within 14 days"
      n={visits || null}
      value={rate != null ? `${rate}%` : "—"}
      sub={facts.filter(Boolean).join(" · ")}
      alert={rate != null && visits >= 5 && rate >= 5}
      chart={{ kind: "gauge", value: rate, max: 15 }}
    />
  );
}

// From the 1-10 ratings customers give after a visit, not from Google. Hidden without a rating.
function RatingTile({ quality }) {
  if (quality?.ratedHighPct == null) return null;
  return <KpiTile label="Rated 8 to 10" value={`${quality.ratedHighPct}%`} sub={`of ${fmtInt(quality.csatResponses)} ratings after a visit`} />;
}

function RetentionKpiTiles({ kpis, kpiTargets, kpiHistory, reportEngagement }) {
  const { momentum, retention } = kpis;
  const tile = { targets: kpiTargets, history: kpiHistory };
  return (
    <>
      <NetTile
        {...tile}
        label="Net plan revenue"
        metricKey="net_mrr"
        historyKey="net_plan_revenue"
        change={momentum?.mrr}
        lost={momentum?.mrr.churned}
        fmt={fmtMoney}
        fmtSub={fmtMoneyCompact}
      />
      <NetTile
        {...tile}
        label="Net customers"
        metricKey="net_customers"
        change={momentum?.customers}
        lost={momentum?.customers.lost}
        fmt={fmtInt}
      />
      <KpiTile
        {...tile}
        label="Plan customers kept"
        metricKey="retention_pct"
        historyKey="plan_customers_kept_pct"
        value={retention.pct != null ? `${retention.pct}%` : "—"}
        sub={retention.of == null ? null : `${retention.lost} of ${retention.of} left${kpis.period === "mtd" ? " this month" : ""}`}
        chart={{ kind: "gauge", value: retention.pct, max: 100 }}
      />
      <ReportQualityTile reportEngagement={reportEngagement} />
      <RatingTile quality={kpis.quality} />
    </>
  );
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
      <div className="mb-4 md:mb-5">
        <KpiStrip section="retention" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <RetentionKpiTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} reportEngagement={reportEngagement} />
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
        <ChartCard {...cohortHead(cohort)} className="mb-4 md:mb-5">
          <DashboardFeed {...feed("cohort", cohort, "retention cohorts")}>
            <RetentionCohortGrid cohorts={joined} maxOffset={cohort?.maxOffset} />
          </DashboardFeed>
        </ChartCard>
      )}
    </DashboardSection>
  );
}
