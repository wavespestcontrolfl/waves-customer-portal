// admin-ui-standard: v1
import { CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import {
  BarList, CHART_ALERT, CHART_PRIOR, CHART_SUCCESS, CHART_WARN, ChartFigures, SplitBar,
} from "../../../components/dashboard/chartPrimitives";
import { CardBody, cn } from "../../../components/ui";
import { Empty, ErrorRow, MilestoneTag, ROW, Section, StatusTag, fc, fd, friendName, promoterName } from "./parts";

// This month's clicks and results. The server's own rewards and ROI for the month count every converted referral, not
// the rewards earned or paid, so they are never shown: the totals above hold the one figure for each.
function MonthSection({ month, failed, onRetry }) {
  if (failed) return <ErrorRow what="this month's referrals" onRetry={onRetry} />;
  if (!month) return <Empty>Loading this month...</Empty>;
  const { funnel, financial } = month;
  // A referral the office has contacted, or a replaced one, is none of the three counts.
  const other = Math.max(0, funnel.referrals - funnel.converted - funnel.pending - funnel.lost);
  return <Section title="This month"><CardBody className="space-y-4">
    <BarList label="Referrals this month" rows={[
      { label: "Clicks", amount: funnel.clicks, value: `${funnel.clicks} · ${funnel.uniqueClicks} unique` },
      { label: "Referrals", amount: funnel.referrals, value: `${funnel.referrals} · ${funnel.clickToReferralRate}% of unique clicks` },
      { label: "Converted", amount: funnel.converted, value: `${funnel.converted} · ${funnel.conversionRate}% of referrals`, color: CHART_SUCCESS },
    ]} />
    {funnel.referrals > 0 && <div>
      <h3 className="m-0 mb-2 text-ui-body font-medium text-ink-secondary">Where they stand</h3>
      <SplitBar parts={[
        { label: "Converted", amount: funnel.converted, color: CHART_SUCCESS },
        { label: "Pending", amount: funnel.pending, color: CHART_PRIOR },
        { label: "Lost", amount: funnel.lost, color: CHART_ALERT },
        ...(other > 0 ? [{ label: "Other", amount: other, color: CHART_WARN }] : []),
      ]} />
    </div>}
    <ChartFigures items={[
      ["Monthly value", fd(financial.totalMonthlyValue)],
      ["Est. annual revenue", fd(financial.estimatedAnnualRevenue)],
    ]} />
  </CardBody></Section>;
}

function TopPromoters({ promoters }) {
  // The first page arrives sorted by conversions.
  const top = promoters.filter((p) => p.total_referrals_converted > 0).slice(0, 10);
  const most = top[0]?.total_referrals_converted;
  return <Section title="Top promoters">
    {!top.length && <Empty>No converted referrals yet</Empty>}
    {top.map((p, i) => (
      <div key={p.id} className={ROW}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 font-medium text-zinc-900">
              {i + 1}. {p.first_name} {p.last_name} <MilestoneTag level={p.milestone_level} />
            </div>
            <div className="text-ink-secondary u-nums">{p.total_referrals_converted} converted / {p.total_referrals_sent} sent</div>
          </div>
          <span className="font-medium text-zinc-900 u-nums">{fc(p.total_earned_cents)}</span>
        </div>
        <div aria-hidden="true" className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-hover">
          <div className="h-full rounded-full bg-[var(--waves-ocean)]" style={{ width: `${Math.round((p.total_referrals_converted / most) * 100)}%` }} />
        </div>
      </div>
    ))}
  </Section>;
}

export function DashboardTab({ stats, month, monthFailed, onRetryMonth, queue, promoters, errors, onRetry }) {
  return <div className="space-y-4">
    {!stats && errors.stats && <ErrorRow what="referral stats" onRetry={onRetry} />}
    {stats && <Section title="All time"><CardBody><CompactStatSummary columns={3} ariaLabel="Referral totals" items={[
      { label: "Active promoters", value: stats.activePromoters },
      { label: "Referrals", value: stats.totalReferrals, sub: `${stats.convertedReferrals} converted` },
      { label: "Pending", value: stats.pendingReferrals },
      { label: "Total rewards", value: fd(stats.totalRewardsDollars), sub: "earned or paid" },
      { label: "Paid out", value: fc(stats.totalPaidOutCents), sub: `${stats.pendingPayouts} pending` },
      { label: "Program ROI", value: `${stats.programROI}%` },
    ]} /></CardBody></Section>}
    <MonthSection month={month} failed={monthFailed} onRetry={onRetryMonth} />
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {errors.queue ? <ErrorRow what="recent referrals" onRetry={onRetry} /> : (
        <Section title="Recent activity">
          {!queue.length && <Empty>No referrals yet</Empty>}
          {queue.slice(0, 8).map((r) => (
            <div key={r.id} className={cn(ROW, "flex items-center justify-between gap-3")}>
              <div className="min-w-0">
                <div className="font-medium text-zinc-900">{friendName(r)}</div>
                <div className="text-ink-secondary">From {promoterName(r)} · {r.source || "portal"}</div>
              </div>
              <StatusTag status={r.status} />
            </div>
          ))}
        </Section>
      )}
      {errors.promoters ? <ErrorRow what="top promoters" onRetry={onRetry} /> : <TopPromoters promoters={promoters} />}
    </div>
  </div>;
}
