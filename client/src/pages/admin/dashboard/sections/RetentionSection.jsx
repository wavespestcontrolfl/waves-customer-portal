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
import MobileFold from "../MobileFold";
import { KpiStrip, KpiTile, signed } from "../KpiTile";
import RecurringPlansToggleCard from "../RecurringPlansToggleCard";
import ChurnParetoCard from "../ChurnParetoCard";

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

// RETENTION — are customers staying? Net recurring-revenue momentum, the MRR
// trend + the bridge decomposing WHY it moved, signup-cohort retention, and
// the customer-quality signals behind it.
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
  isMobile,
  pending = {},
  onRetry,
}) {
  return (
    <DashboardSection
      id="retention"
      title="Retention"
      caption="Are customers staying?"
      about="Recurring revenue is the business — this tab watches whether it compounds or leaks. Net MRR pits new recurring sales against churn, the trend shows 12 months of momentum, the cohort grid shows what % of each signup month is still active, and reviews/CSAT are the early-warning signals that predict the next churn wave."
    >
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              {kpis.momentum && (
                <>
                  {/* Net tiles keep their sign-based red; metricKey adds the
                      sparkline (no default target for momentum metrics). */}
                  <KpiTile
                    label="Net Plan Revenue"
                    metricKey="net_mrr" historyKey="net_plan_revenue"
                    metricValue={kpis.momentum.mrr?.net}
                    targets={kpiTargets}
                    history={kpiHistory}
                    value={signed(kpis.momentum.mrr?.net, fmtMoney)}
                    sub={`+${fmtMoneyCompact(kpis.momentum.mrr?.new ?? 0)} new · ${fmtMoneyCompact(kpis.momentum.mrr?.churned ?? 0)} lost`}
                    alert={kpis.momentum.mrr?.net < 0}
                    chart={{
                      kind: "diverging",
                      positive: kpis.momentum.mrr?.new ?? 0,
                      negative: kpis.momentum.mrr?.churned ?? 0,
                    }}
                  />
                  <KpiTile
                    label="Net Customers"
                    metricKey="net_customers"
                    metricValue={kpis.momentum.customers?.net}
                    targets={kpiTargets}
                    history={kpiHistory}
                    value={signed(kpis.momentum.customers?.net, fmtInt)}
                    sub={`+${fmtInt(kpis.momentum.customers?.new ?? 0)} new · ${fmtInt(kpis.momentum.customers?.lost ?? 0)} lost`}
                    alert={kpis.momentum.customers?.net < 0}
                    chart={{
                      kind: "diverging",
                      positive: kpis.momentum.customers?.new ?? 0,
                      negative: kpis.momentum.customers?.lost ?? 0,
                    }}
                  />
                </>
              )}
              <KpiTile
                label="Retention"
                metricKey="retention_pct"
                targets={kpiTargets}
                history={kpiHistory}
                value={
                  kpis.retention.pct != null ? `${kpis.retention.pct}%` : "—"
                }
                sub={`${kpis.retention.lost} lost`}
                chart={{ kind: "gauge", value: kpis.retention.pct, max: 100 }}
              />
              <ReportQualityTile reportEngagement={reportEngagement} />
            </>
          )}
        </KpiStrip>
      </div>

      {/* Recurring plans (all billing lanes) & monthly-dues MRR toggle */}
      <RecurringPlansToggleCard
        recurringPlansBridge={recurringPlansBridge}
        mrrTrend={mrrTrend}
        mrrBridge={mrrBridge}
        kpis={kpis}
        pending={pending}
        onRetry={onRetry}
        isMobile={isMobile}
      />

      {/* Retention by signup cohort — % of each month's new customers still
          active over the months since they joined. */}
      {isMobile ? (
        <MobileFold
          title="Retention by Cohort"
          sub="% still active by signup month"
        >
          <div className="px-1 pt-1">
            <DashboardFeed value={cohort} pending={pending.cohort} label="retention cohorts" onRetry={onRetry}>
              <RetentionCohortGrid
                cohorts={cohort?.cohorts || []}
                maxOffset={cohort?.maxOffset || 0}
              />
            </DashboardFeed>
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard
            title="Retention by cohort"
            sub="% of each signup month still active"
          >
            <DashboardFeed value={cohort} pending={pending.cohort} label="retention cohorts" onRetry={onRetry}>
              <RetentionCohortGrid
                cohorts={cohort?.cohorts || []}
                maxOffset={cohort?.maxOffset || 0}
              />
            </DashboardFeed>
          </ChartCard>
        </div>
      )}

      {/* Churn Pareto — WHY customers leave, by lost MRR (codes live from
          Jul 2026; earlier rows unclassified until the backfill runs). */}
      {isMobile ? (
        <MobileFold title="Why Customers Leave" sub="churn reasons · last 12 months">
          <div className="px-1 pt-1">
            <DashboardFeed value={churnReasons} pending={pending.churnReasons} label="churn reasons" onRetry={onRetry}>
              <ChurnParetoCard data={churnReasons} />
            </DashboardFeed>
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard title="Why customers leave" sub="churn reasons by lost MRR · last 12 months">
            <DashboardFeed value={churnReasons} pending={pending.churnReasons} label="churn reasons" onRetry={onRetry}>
              <ChurnParetoCard data={churnReasons} />
            </DashboardFeed>
          </ChartCard>
        </div>
      )}

      {/* Reviews trend — reputation compounds retention and referrals */}
      <ChartCard
        title="Reviews"
        sub={reviewTrend ? `${reviewTrend.total ?? 0} reviews · ${reviewTrend.avgRating ?? "—"}★ avg` : undefined}
        action={
          kpis?.quality?.nps != null ? (
            <span className="text-ui-caption text-ink-secondary">
              Index{" "}
              <span className="u-nums font-medium text-zinc-900 ml-1">
                {kpis.quality.nps}
              </span>
            </span>
          ) : null
        }
      >
        <DashboardFeed value={reviewTrend} pending={pending.reviewTrend} label="reviews" onRetry={onRetry}>
          <ReviewTrendChart trend={reviewTrend?.trend || []} />
        </DashboardFeed>
      </ChartCard>
    </DashboardSection>
  );
}
