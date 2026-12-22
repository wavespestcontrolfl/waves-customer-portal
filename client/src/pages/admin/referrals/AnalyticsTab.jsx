// admin-ui-standard: v1
import { CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import { CardBody } from "../../../components/ui";
import { Empty, ErrorRow, MilestoneTag, ROW, Section, fc, fd } from "./parts";

export function AnalyticsTab({ analytics, failed, onRetry }) {
  if (!analytics) return failed ? <ErrorRow what="analytics" onRetry={onRetry} /> : <Empty>Loading analytics...</Empty>;
  const { funnel, financial, topPromoters } = analytics;
  const most = topPromoters[0]?.conversions || 1;
  return <div className="space-y-4">
    <Section title="Conversion funnel"><CardBody><CompactStatSummary items={[
      { label: "Clicks", value: funnel.clicks, sub: `${funnel.uniqueClicks} unique` },
      { label: "Referrals", value: funnel.referrals, sub: `${funnel.clickToReferralRate}% click-to-ref` },
      { label: "Converted", value: funnel.converted, sub: `${funnel.conversionRate}% rate` },
      { label: "Lost", value: funnel.lost },
      { label: "Pending", value: funnel.pending },
    ]} /></CardBody></Section>
    <Section title="Financial / ROI"><CardBody><CompactStatSummary items={[
      { label: "Rewards issued", value: fd(financial.totalRewardsDollars) },
      { label: "Paid out", value: fc(financial.totalPaidOutCents) },
      { label: "Monthly value", value: fd(financial.totalMonthlyValue), sub: "from converted refs" },
      { label: "Est. annual revenue", value: fd(financial.estimatedAnnualRevenue) },
      { label: "ROI", value: `${financial.roi}%` },
    ]} /></CardBody></Section>
    <Section title="Top promoters">
      {!topPromoters.length && <Empty>No conversions yet</Empty>}
      {topPromoters.map((p, i) => (
        <div key={p.id} className={ROW}>
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <span className="flex flex-wrap items-center gap-x-3 text-zinc-900">{i + 1}. {p.name} <MilestoneTag level={p.milestone} /></span>
            <span className="u-nums">{p.conversions} converted · {fc(p.earned)}</span>
          </div>
          <div aria-hidden="true" className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-hover">
            <div className="h-full rounded-full bg-[var(--waves-ocean)]" style={{ width: `${Math.round((p.conversions / most) * 100)}%` }} />
          </div>
        </div>
      ))}
    </Section>
  </div>;
}
