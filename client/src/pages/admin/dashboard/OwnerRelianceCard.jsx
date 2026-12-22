// admin-ui-standard: v1
import { UiSurface } from "../../../components/ui";
import { EmptyState, fmtInt } from "../../../components/dashboard/charts";

// How much the business leans on the owner (/admin/dashboard/ops-buyer-metrics, read live). The feed's route fill and
// revenue per route day are on the Today scorecard. A metric that failed on the server is null and shows
// "Unavailable"; a ratio with no denominator is null and shows a dash, never a false zero.
const pct = (ratio) => (ratio == null ? "—" : `${Math.round(ratio * 100)}%`);
const hours = (value) => (value == null ? "—" : `${value.toFixed(1)} h`);

const HOURS_SOURCE = {
  time_clock: "from the time clock",
  stops_standard: "estimated from completed stops (no time-clock shifts)",
};
const sourceOf = (sources, window) => HOURS_SOURCE[sources?.[window]] || "source unknown";

export default function OwnerRelianceCard({ data }) {
  if (!data) return <EmptyState>Loading…</EmptyState>;
  const { ownerFieldHoursPerWeek: field, nonOwnerStopShare: share, unavailableReason: reason } = data.ownerReliance || {};
  if (!field || !share) {
    return <div className="text-14 text-ink-secondary">{reason ? `Unavailable. ${reason}` : "Unavailable. Try again shortly."}</div>;
  }
  const counts = share.ownerStops != null ? ` (${fmtInt(share.otherStops)} of ${fmtInt(share.ownerStops + share.otherStops)})` : "";
  return (
    <UiSurface className="text-14 text-ink-secondary">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-28 font-medium u-nums text-zinc-900">{hours(field.last4Weeks)}</span>
        <span>per week, last 4 weeks</span>
      </div>
      <div className="mt-1">Hours {sourceOf(field.sources, "last4Weeks")}</div>
      <div className="mt-1">{hours(field.last12Weeks)} per week over the last 12 weeks · {sourceOf(field.sources, "last12Weeks")}</div>
      <div className="mt-1">{pct(share.share)} of the last 12 months&rsquo; stops done by someone other than the owner{counts}</div>
    </UiSurface>
  );
}
