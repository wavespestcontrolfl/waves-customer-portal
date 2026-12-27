// admin-ui-standard: v1
import { fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import DashboardFeed from "./DashboardFeed";
import { KpiGrid, KpiTile } from "./KpiTile";
import { isBuyerViewPayload } from "./buyer-view-shape";
import { formatETDateOnly } from "../../../lib/timezone";

// Buyer view (/admin/dashboard/buyer-view): what a buyer of the business asks about that the scorecard above does
// not already show, over the newest 12 stored months. A figure the server has no months for is left out,
// never a zero; the sub line says how many months stand behind a partial figure.
const signedPct = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)}%`;
const partial = (counted, wanted = 12) => (counted < wanted ? ` · ${counted} of ${wanted} months` : "");

const GROWTH_UNAVAILABLE_COPY = {
  prior_incomplete: "prior 12 months incomplete",
  needs_24_months: "growth needs 24 stored months",
};

function revenueGrowthText(revenue) {
  if (revenue.growthPct != null) return `${signedPct(revenue.growthPct)} vs the 12 months before`;
  return GROWTH_UNAVAILABLE_COPY[revenue.growthUnavailableReason] || GROWTH_UNAVAILABLE_COPY.needs_24_months;
}

// Work done for the same plans a year apart. The scorecard's "Plan revenue kept" counts a plan as whole while the customer stays.
function planWorkTile(kept) {
  if (kept?.error) return { label: "Plan work kept, 12 months", value: "—", sub: "unavailable" };
  return kept?.pct != null && {
    label: "Plan work kept, 12 months",
    value: `${kept.pct}%`,
    sub: `${kept.customers} plans from 12 months ago, price rises not counted`,
  };
}

function tiles({ revenue, planRevenueKept, ownerProfit }) {
  return [
    revenue.monthsCounted > 0 && {
      label: "Revenue, 12 months",
      value: fmtMoneyCompact(revenue.value),
      sub: `${revenueGrowthText(revenue)}${partial(revenue.monthsCounted)}`,
    },
    planWorkTile(planRevenueKept),
    ownerProfit.sdeMonthsCounted > 0 && {
      label: "SDE, 12 months",
      value: fmtMoneyCompact(ownerProfit.sde),
      sub: `profit before owner pay${partial(ownerProfit.sdeMonthsCounted)}`,
    },
  ].filter(Boolean);
}

export default function BuyerViewRow({ data, pending, onRetry }) {
  const ready = isBuyerViewPayload(data);
  const shown = ready ? tiles(data) : [];
  if (ready && !shown.length && !data.pnlIncompleteMonths?.length) return null;
  return (
    <section aria-label="Buyer view" className="mb-6">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-18 font-medium leading-[1.35] text-[var(--waves-navy)]">Buyer view</h3>
        {ready && data.months.count > 0 && (
          <span className="text-14 text-ink-secondary">
            {data.months.count} months to {formatETDateOnly(data.months.to, { month: "short", year: "numeric" })}
          </span>
        )}
      </div>
      <DashboardFeed value={ready ? data : null} pending={pending} label="buyer view" onRetry={onRetry}>
        {ready && (
          <>
            <KpiGrid className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-flow-col md:auto-cols-fr md:grid-cols-none [&>:last-child:nth-child(odd)]:col-span-2 md:[&>:last-child:nth-child(odd)]:col-span-1">
              {shown.map((tile) => <KpiTile key={tile.label} {...tile} />)}
            </KpiGrid>
            {data.pnlIncompleteMonths?.length > 0 && (
              <div className="mt-2 text-ui-caption text-ink-secondary">
                {data.pnlIncompleteMonths.length} stored month(s) were written before the Stripe ledger finished syncing, so their cash figures can still change.
              </div>
            )}
          </>
        )}
      </DashboardFeed>
    </section>
  );
}
