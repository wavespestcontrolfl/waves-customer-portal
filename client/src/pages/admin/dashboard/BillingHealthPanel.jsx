import { Link } from "react-router-dom";
import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  UiSurface,
} from "../../../components/ui";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { CHART_SUCCESS } from "../../../components/dashboard/charts";

function CoverageBar({ title, chargeable, total }) {
  const pct = total > 0 ? Math.round((chargeable / total) * 100) : 0;
  const manual = Math.max(total - chargeable, 0);
  const seg = (n) => (total > 0 ? (n / total) * 100 : 0);
  const items = [
    { label: "Autopay", value: chargeable, color: CHART_SUCCESS, suffix: ` (${pct}%)` },
    { label: "Manual", value: manual, color: "#D4D4D8" },
  ];
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 mb-1.5">
        <span className="ui-label text-ink-secondary">{title}</span>
        <span className="u-nums text-ui-caption text-ink-secondary">{total} accounts</span>
      </div>
      <div className="flex h-2.5 rounded-sm overflow-hidden bg-surface-sunken mb-2">
        {items.map((r) => (
          <div key={r.label} style={{ width: `${seg(r.value)}%`, background: r.color }} title={`${r.label}: ${r.value}`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-ui-caption">
        {items.map((r) => (
          <span key={r.label} className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: r.color }} />
            <span className="text-ink-secondary">{r.label}</span>
            <span className="u-nums font-medium">{r.value}</span>
            {r.suffix && <span className="u-nums text-ink-tertiary">{r.suffix}</span>}
          </span>
        ))}
      </div>
    </div>
  );
}

function AttentionChip({ item }) {
  const bad = item.value > 0;
  return (
    <Link
      to={item.href}
      aria-label={`${item.label}: ${item.value} — open billing recovery`}
      className="inline-flex rounded-sm u-focus-ring hover:opacity-85 transition-opacity"
    >
      <Badge tone={bad ? "alert" : "neutral"}>
        {!bad && <CheckCircle2 size={14} aria-hidden />}
        <span>{item.label}</span>
        <span className="u-nums font-medium">{item.value}</span>
      </Badge>
    </Link>
  );
}

export default function BillingHealthPanel({ summary: h, embedded = false }) {
  const billable = h.total_billable || 0;
  const autopayActive = h.autopay_active || 0;
  const paused = h.autopay_paused || 0;
  const enabled = autopayActive + paused;
  const chargeable = h.autopay_chargeable != null ? h.autopay_chargeable : enabled;
  const rp = h.recurring_plans || null;

  // Every state that means an account WON'T be billed cleanly — clickable deep
  // links straight to Billing Recovery so staff can clear each bucket directly.
  const attention = [
    { label: "No card", value: h.no_payment_method || 0, href: "/admin/billing-recovery?filter=no_card" },
    { label: "Can't charge", value: h.autopay_unchargeable || 0, href: "/admin/billing-recovery?filter=unchargeable" },
    { label: "Paused", value: paused, href: "/admin/billing-recovery?filter=paused" },
    { label: "Failed", value: h.failed_last_30_days || 0, href: "/admin/billing-recovery?filter=failed" },
    { label: "In retry", value: h.in_retry_queue || 0, href: "/admin/billing-recovery?filter=in_retry" },
    { label: "Escalated", value: h.escalated_last_30_days || 0, href: "/admin/billing-recovery?filter=escalated" },
    { label: "Cards expiring (60d)", value: h.expiring_cards_60_days || 0, href: "/admin/billing-recovery?filter=expiring" },
  ];
  const healthy = attention.every((a) => a.value === 0);

  const verdict = (
    <Badge tone={healthy ? "neutral" : "alert"}>
      {healthy ? <CheckCircle2 size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}
      {healthy ? "Healthy" : "Needs attention"}
    </Badge>
  );

  const body = (
    <>
      <div className="space-y-3.5">
        {rp && (
          <CoverageBar
            title="All recurring plans autopay"
            chargeable={rp.autopay_chargeable || 0}
            total={rp.total || 0}
          />
        )}
        <CoverageBar
          title={rp ? "Monthly dues autopay (MRR lane)" : "Autopay coverage"}
          chargeable={chargeable}
          total={billable}
        />
      </div>

      {/* Won't-bill / needs-attention — clickable deep links to Billing Recovery */}
      <div className="mt-4 pt-3 border-t border-hairline border-zinc-100">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="ui-label text-ink-secondary">Won&apos;t bill / needs attention</span>
          <span className="u-nums whitespace-nowrap text-ui-caption text-ink-secondary">
            {h.charged_this_month || 0} charged this month
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {attention.map((a) => <AttentionChip key={a.label} item={a} />)}
        </div>
      </div>
    </>
  );

  if (embedded) {
    return (
      <UiSurface>
        <div className="mb-3">{verdict}</div>
        {body}
      </UiSurface>
    );
  }

  return (
    <UiSurface as={Card} className="mb-5">
      <CardHeader className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <CardTitle>Billing health</CardTitle>
          {verdict}
        </div>
        <div className="flex items-center gap-1.5">
          {rp && <Badge>{rp.total} recurring plans</Badge>}
          <Badge>{billable} billable</Badge>
        </div>
      </CardHeader>
      <CardBody>{body}</CardBody>
    </UiSurface>
  );
}
