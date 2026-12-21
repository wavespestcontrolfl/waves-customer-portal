// admin-ui-standard: v1
import { Badge, UiSurface, buttonStyles } from "../../../components/ui";
import { BarRow, CHART_SUCCESS, fmtInt } from "../../../components/dashboard/chartPrimitives";
import { RowLink } from "./RowLink";

// What will not bill by itself, and how much of the book is on autopay (/admin/billing-health). Every recurring plan
// and the monthly-dues lane are two separate counts.
const ATTENTION = [
  ["no_payment_method", "No card"],
  ["autopay_unchargeable", "Can't charge"],
  ["autopay_paused", "Paused"],
  ["failed_last_30_days", "Failed"],
  ["in_retry_queue", "In retry"],
  ["escalated_last_30_days", "Escalated"],
  ["expiring_cards_60_days", "Cards expiring (60d)"],
];

function Coverage({ label, chargeable, total }) {
  const pct = total > 0 ? Math.round((chargeable / total) * 100) : 0;
  return <BarRow label={label} value={`${fmtInt(chargeable)} of ${fmtInt(total)} · ${pct}%`} share={pct} color={CHART_SUCCESS} />;
}

export default function BillingHealthPanel({ summary }) {
  const plans = summary.recurring_plans;
  const attention = ATTENTION.filter(([key]) => summary[key] > 0);
  return (
    <UiSurface className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-14">
        {attention.length > 0 && <span className="font-medium text-ink-secondary">Won&rsquo;t bill / needs attention</span>}
        {attention.map(([key, label]) => (
          <Badge key={key} tone="alert">
            <span>{label}</span>
            <span className="u-nums font-medium">{fmtInt(summary[key])}</span>
          </Badge>
        ))}
        {attention.length === 0 && <Badge tone="neutral">Healthy</Badge>}
      </div>
      <div className="space-y-3">
        {plans && <Coverage label="All recurring plans autopay" chargeable={plans.autopay_chargeable} total={plans.total} />}
        <Coverage label="Monthly dues autopay (MRR lane)" chargeable={summary.autopay_chargeable} total={summary.total_billable} />
      </div>
      <RowLink href="/admin/billing-recovery?tab=at-risk" className={buttonStyles({ density: "comfortable", className: "w-full no-underline md:w-auto" })}>
        Open billing recovery
      </RowLink>
    </UiSurface>
  );
}
