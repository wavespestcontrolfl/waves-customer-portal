// admin-ui-standard: v1
import { CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import { cn } from "../../../components/ui";
import { Empty, ErrorRow, MilestoneTag, ROW, Section, StatusTag, fc, fd, friendName, promoterName } from "./parts";

export function DashboardTab({ stats, queue, promoters, errors, onRetry }) {
  const top = promoters.filter((p) => p.total_referrals_converted > 0).slice(0, 8);
  return <div className="space-y-4">
    {!stats && errors.stats && <ErrorRow what="referral stats" onRetry={onRetry} />}
    {stats && <CompactStatSummary columns={3} ariaLabel="Referral totals" items={[
      { label: "Active promoters", value: stats.activePromoters },
      { label: "Referrals", value: stats.totalReferrals, sub: `${stats.convertedReferrals} converted` },
      { label: "Pending", value: stats.pendingReferrals },
      { label: "Total rewards", value: fd(stats.totalRewardsDollars) },
      { label: "Paid out", value: fc(stats.totalPaidOutCents), sub: `${stats.pendingPayouts} pending` },
      { label: "Program ROI", value: `${stats.programROI}%` },
    ]} />}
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
      {errors.promoters ? <ErrorRow what="top promoters" onRetry={onRetry} /> : (
        <Section title="Top promoters">
          {!top.length && <Empty>No converted referrals yet</Empty>}
          {top.map((p) => (
            <div key={p.id} className={cn(ROW, "flex items-center justify-between gap-3")}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 font-medium text-zinc-900">
                  {p.first_name} {p.last_name} <MilestoneTag level={p.milestone_level} />
                </div>
                <div className="text-ink-secondary u-nums">{p.total_referrals_converted} converted / {p.total_referrals_sent} sent</div>
              </div>
              <span className="font-medium text-zinc-900 u-nums">{fc(p.total_earned_cents)}</span>
            </div>
          ))}
        </Section>
      )}
    </div>
  </div>;
}
