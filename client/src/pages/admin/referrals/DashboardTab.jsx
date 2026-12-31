// admin-ui-standard: v1
import { CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import ChartsTab from "../../../components/dashboard/ChartsTab";
import { CardBody } from "../../../components/ui";
import { ErrorRow, Section, fc, fd } from "./parts";
import { referralSlides } from "./referral-slides";

// The totals keep their places while they are read.
export function DashboardTab({ stats: read, errors, onRetry }) {
  const stats = read || {};
  const figure = (value) => (read ? value : "—");
  return <div className="space-y-4">
    <ChartsTab path="/admin/referrals/charts" usual="6m" slides={referralSlides} />
    {errors.stats ? <ErrorRow what="referral stats" onRetry={onRetry} /> : <Section title="All time"><CardBody><CompactStatSummary columns={3} ariaLabel="Referral totals" items={[
      { label: "Active promoters", value: figure(stats.activePromoters) },
      { label: "Referrals", value: figure(stats.totalReferrals), sub: stats.convertedReferrals > 0 && `${stats.convertedReferrals} converted` },
      { label: "Pending", value: figure(stats.pendingReferrals) },
      { label: "Total rewards", value: figure(fd(stats.totalRewardsDollars)), sub: stats.totalRewardsDollars > 0 && "earned or paid" },
      { label: "Paid out", value: figure(fc(stats.totalPaidOutCents)), sub: stats.pendingPayouts > 0 ? `${stats.pendingPayouts} pending` : undefined },
      { label: "Program ROI", value: stats.programROI == null ? "—" : `${stats.programROI}%` },
    ]} /></CardBody></Section>}
  </div>;
}
