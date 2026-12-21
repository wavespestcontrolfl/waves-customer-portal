// admin-ui-standard: v1
import { UiSurface } from "../../../components/ui";
import { EmptyState, TrendLine, fmtInt, fmtMonth } from "../../../components/dashboard/charts";
import { formatETDateOnly } from "../../../lib/timezone";
import { RowLink } from "./RowLink";

// Customers with 2+ services (/admin/dashboard/cross-sell, services/cross-sell-rate.js): the share of recurring
// customers with two or more kinds of recurring service. The big number is live; the line is the stored months.
const pct = (share) => (share == null ? "—" : `${(share * 100).toFixed(1)}%`);

// How the added service came in (multi_service_sources buckets), in plain words.
const SOURCE_LABELS = {
  app: "Bought in the Waves app",
  service_report_card: "From the service report card",
  website_quote: "Website quote",
  estimate: "Estimate sent by the office",
  phone_call: "Phone call",
  imported: "Imported before the portal",
  office: "Added by the office",
};

function SourceList({ sources }) {
  const rows = Object.entries(sources || {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!rows.length) return null;
  return (
    <div className="mt-4">
      <div className="mb-1 font-medium text-ink-secondary">How the second service came in</div>
      <ul className="m-0 list-none space-y-1 p-0">
        {rows.map(([key, count]) => (
          <li key={key} className="flex items-baseline justify-between gap-3">
            <span>{SOURCE_LABELS[key] || key}</span>
            <span className="u-nums text-ink-secondary">{fmtInt(count)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Each name opens the customer, so a second service can be offered from there.
function PestOnlyList({ rows, total }) {
  const count = Math.max(Number(total) || 0, rows.length);
  return (
    <details className="mt-4">
      <summary className="flex min-h-11 cursor-pointer select-none items-center font-medium u-focus-ring">
        Pest-only customers ({fmtInt(count)})
      </summary>
      {count > rows.length && <div className="text-ink-secondary">Showing the first {fmtInt(rows.length)} by last name.</div>}
      {rows.length === 0 && <div className="text-ink-secondary">Every recurring customer has more than pest control.</div>}
      <ul className="m-0 list-none p-0">
        {rows.map((r) => (
          <li key={r.id} className="border-0 border-b border-solid border-[var(--border-default)] last:border-b-0">
            <RowLink href={`/admin/customers?customerId=${r.id}`} className="flex min-h-11 items-center justify-between gap-3 text-zinc-900 no-underline u-focus-ring">
              <span>{[r.firstName, r.lastName].filter(Boolean).join(" ") || "Unnamed"}</span>
              <span className="text-ink-secondary">{r.city || ""}</span>
            </RowLink>
          </li>
        ))}
      </ul>
    </details>
  );
}

export default function CrossSellCard({ data }) {
  if (!data) return <EmptyState>Loading…</EmptyState>;
  const now = data.now || {};
  const series = (data.series || []).map((m) => ({ label: fmtMonth(m.month), percent: m.share == null ? null : Math.round(m.share * 1000) / 10 }));
  return (
    <UiSurface className="text-14 text-zinc-900">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-28 font-medium u-nums">{pct(now.share)}</span>
        <span className="text-ink-secondary">of recurring customers have 2+ services</span>
      </div>
      <div className="mt-1 text-ink-secondary">
        {fmtInt(now.multiServiceCustomers)} of {fmtInt(now.recurringCustomers)}
        {now.asOf ? ` · as of ${formatETDateOnly(now.asOf, { month: "short", day: "numeric" })}` : ""}
      </div>
      <div className="mt-4">
        {series.length ? (
          <TrendLine data={series} dataKey="percent" label="Customers with 2+ services by month" format={(v) => `${v}%`} domain={[0, "auto"]} />
        ) : (
          <div className="text-ink-secondary">No stored months yet. The first one is written on the 2nd of the month.</div>
        )}
      </div>
      <SourceList sources={data.sources} />
      <PestOnlyList rows={data.pestOnly || []} total={data.pestOnlyTotal} />
    </UiSurface>
  );
}
