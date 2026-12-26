// admin-ui-standard: v1
import { CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import ChartsTab from "../../../components/dashboard/ChartsTab";
import { CardBody } from "../../../components/ui";
import { ErrorRow, Section, fc, fd } from "./parts";
import { referralSlides } from "./referral-slides";

export function DashboardTab({ stats, errors, onRetry }) {
  return <div className="space-y-4">
    <ChartsTab path="/admin/referrals/charts" usual="6m" slides={referralSlides} />
    {!stats && errors.stats && <ErrorRow what="referral stats" onRetry={onRetry} />}
    {stats && <Section title="All time"><CardBody><CompactStatSummary columns={3} ariaLabel="Referral totals" items={[
      { label: "Active promoters", value: stats.activePromoters },
      { label: "Referrals", value: stats.totalReferrals, sub: stats.convertedReferrals > 0 && `${stats.convertedReferrals} converted` },
      { label: "Pending", value: stats.pendingReferrals },
      { label: "Total rewards", value: fd(stats.totalRewardsDollars), sub: stats.totalRewardsDollars > 0 && "earned or paid" },
      { label: "Paid out", value: fc(stats.totalPaidOutCents), sub: stats.pendingPayouts > 0 ? `${stats.pendingPayouts} pending` : undefined },
      { label: "Program ROI", value: stats.programROI == null ? "—" : `${stats.programROI}%` },
    ]} /></CardBody></Section>}
  </div>;
}
