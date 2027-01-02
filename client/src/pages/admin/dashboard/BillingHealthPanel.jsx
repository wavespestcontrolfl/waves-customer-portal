// admin-ui-standard: v1
import { Badge, UiSurface, buttonStyles } from "../../../components/ui";
import { CHART_BAR, CHART_BAR_SOFT, fmtInt } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";
import { row } from "../../../components/dashboard/slide-parts";
import { RowLink } from "./RowLink";

// What will not bill by itself, and how much of the monthly dues is on autopay (/admin/billing-health). The share of
// every recurring plan is the card's headline and its first bar.
const ATTENTION = [
  ["no_payment_method", "No card"],
  ["autopay_unchargeable", "Can't charge"],
  ["autopay_paused", "Paused"],
  ["failed_last_30_days", "Failed"],
  ["in_retry_queue", "In retry"],
  ["escalated_last_30_days", "Escalated"],
  ["expiring_cards_60_days", "Cards expiring (60d)"],
];

const covered = (key, label, chargeable, total, color) => {
  const pct = Math.round((chargeable / total) * 100);
  return row(key, label, pct, color, `${fmtInt(chargeable)} of ${fmtInt(total)} · ${pct}%`);
};

export default function BillingHealthPanel({ summary }) {
  const attention = ATTENTION.filter(([key]) => summary[key] > 0);
  const plans = summary.recurring_plans;
  const coverage = [
    plans?.total > 0 && covered("plans", "Plans on autopay", plans.autopay_chargeable, plans.total, CHART_BAR),
    summary.total_billable > 0 && covered("dues", "Monthly dues on autopay", summary.autopay_chargeable, summary.total_billable, CHART_BAR_SOFT),
  ].filter(Boolean);
  return (
    <UiSurface className="space-y-4">
      {coverage.length > 0 && <BarRows rows={coverage} max={100} />}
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
      <RowLink href="/admin/billing-recovery?tab=at-risk" className={buttonStyles({ density: "comfortable", className: "w-full no-underline md:w-auto" })}>
        Open billing recovery
      </RowLink>
    </UiSurface>
  );
}
