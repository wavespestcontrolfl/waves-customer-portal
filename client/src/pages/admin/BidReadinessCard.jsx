import { Link } from "react-router-dom";
import { Badge } from "../../components/ui";

const STATUS_BADGE = {
  ready: { tone: "strong", label: "Ready to submit" },
  action_needed: { tone: "warn", label: "Action needed" },
  blocked: { tone: "alert", label: "Blocked" },
};

const THIN_MARGIN_PCT = 35;

function formatCurrency(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
}

function KitCoverageRow({ coverage }) {
  if (!coverage) return null;
  if (coverage.unavailable) {
    return (
      <div className="text-ui-body text-warn-fg">
        Bid kit could not be read right now.{" "}
        <Link className="underline" to="/admin/bids?tab=kit">Open Bid kit</Link>
      </div>
    );
  }
  const pct = typeof coverage.percent === "number" ? ` (${coverage.percent}%)` : "";
  return (
    <div className="flex flex-wrap items-center gap-2 text-ui-body">
      <span className="text-ink-secondary">Bid kit:</span>
      <span>{coverage.ready} of {coverage.total} required papers ready{pct}</span>
      <Link className="underline" to="/admin/bids?tab=kit">Open Bid kit</Link>
    </div>
  );
}

function PricingSummaryRow({ pricing }) {
  if (!pricing?.linked) return null;
  const rev = formatCurrency(pricing.revenue_total);
  const cost = pricing.costing_complete ? formatCurrency(pricing.cost_total) : null;
  const margin = typeof pricing.gross_margin_pct === "number" && Number.isFinite(pricing.gross_margin_pct)
    ? pricing.gross_margin_pct
    : null;
  const thin = margin !== null && margin < THIN_MARGIN_PCT;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-body">
      <span className="text-ink-secondary">Linked proposal:</span>
      {rev && <span>Revenue {rev}</span>}
      {cost ? <span>Cost {cost}</span> : <span className="text-ink-secondary">Costing incomplete</span>}
      {margin !== null && (
        <Badge tone={thin ? "warn" : "strong"}>
          {margin}% gross margin{thin ? " (thin)" : ""}
        </Badge>
      )}
      {pricing.valid_through && <span className="text-ink-secondary">Valid through {pricing.valid_through}</span>}
    </div>
  );
}

function FindingList({ heading, items, toneClass }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div className="mt-2">
      <div className={`text-ui-caption font-medium ${toneClass}`}>{heading}</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ui-body">
        {items.map((item, idx) => (
          <li key={`${item.code || item.key || "item"}-${idx}`} className={toneClass}>
            {item.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function BidReadinessCard({ readiness }) {
  if (!readiness || typeof readiness !== "object") return null;
  if (readiness.unavailable) {
    return (
      <section
        aria-label="Packet readiness"
        data-bid-readiness
        className="mb-4 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5"
      >
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <h3 className="text-ui-body font-medium text-zinc-900">Packet readiness</h3>
          <Badge tone="warn">Unavailable</Badge>
        </div>
        <div className="text-ui-body text-warn-fg">
          Packet readiness could not be refreshed after your last save. Reload this bid to check current blockers.
        </div>
      </section>
    );
  }
  const badge = STATUS_BADGE[readiness.status] || { tone: "neutral", label: String(readiness.status || "Unknown") };
  return (
    <section
      aria-label="Packet readiness"
      data-bid-readiness
      className="mb-4 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <h3 className="text-ui-body font-medium text-zinc-900">Packet readiness</h3>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      <div className="grid gap-1">
        <KitCoverageRow coverage={readiness.kit_coverage} />
        <PricingSummaryRow pricing={readiness.pricing} />
      </div>
      <FindingList heading="Blockers" items={readiness.blockers} toneClass="text-red-700" />
      <FindingList heading="Warnings" items={readiness.warnings} toneClass="text-warn-fg" />
      <FindingList heading="Fresh copies for this bid" items={readiness.per_bid_actions} toneClass="text-ink-secondary" />
    </section>
  );
}
