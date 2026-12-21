// admin-ui-standard: v1
import { UiSurface } from "../../../components/ui";
import { CHART_SUCCESS, EmptyState, TrendLine, fmtInt, fmtMoney, fmtMonth } from "../../../components/dashboard/charts";

// Office cost per stop (/admin/dashboard/office-cost-per-stop), from the stored monthly snapshots
// (services/monthly-financial-snapshot.js). The big number is the last three stored months. A month with no paid
// stops has no cost per stop, so that line breaks instead of drawing a false zero.
const perStop = (v) => fmtMoney(v, { cents: true });

// "Aug ’26 – Oct ’26", or one month's label.
const rangeLabel = (months) => [...new Set([months[0], months[months.length - 1]])].map(fmtMonth).join(" – ");

// How many of the trailing months used the owner's office-time allowance.
const OWNER_TIME_NOTE = {
  none: () => "Your own office time is not counted yet. Add your hours and rate in Settings → Financials → Costs.",
  some: (o) => `Your own office time is counted in ${o.monthsWithAllowance} of the last ${o.months} months `
    + "(it was added to Settings partway through), so this figure mixes the two.",
};

function Trend({ title, ...line }) {
  return (
    <div>
      <div className="mb-1 text-14 font-medium text-ink-secondary">{title}</div>
      <TrendLine label={title} {...line} />
    </div>
  );
}

export default function OfficeCostPerStopCard({ data }) {
  const months = data?.months || [];
  if (!months.length) {
    return <EmptyState>No monthly snapshots yet — the first one is written on the 2nd of the month</EmptyState>;
  }
  const series = months.map((m) => ({ ...m, label: fmtMonth(m.month) }));
  const trailing = { months: [], officeCost: 0, paidStops: 0, ...data.trailing };
  // From what each stored month used (owner_allowance), not from today's settings.
  const owner = data.ownerOfficeTime || { status: "none" };
  const ownerNote = OWNER_TIME_NOTE[owner.status]?.(owner);
  return (
    <UiSurface>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-14 text-ink-secondary">
        <span className="text-28 font-medium u-nums text-zinc-900">
          {trailing.officeCostPerStop != null ? perStop(trailing.officeCostPerStop) : "—"}
        </span>
        <span>per stop, last {trailing.months.length} months</span>
      </div>
      <div className="mt-1 text-14 text-ink-secondary">
        {trailing.months.length > 0 && `${rangeLabel(trailing.months)} · `}
        {fmtMoney(trailing.officeCost)} office cost over {fmtInt(trailing.paidStops)} paid stops
      </div>
      {ownerNote && <div className="mt-2 text-14 text-ink-secondary">{ownerNote}</div>}
      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        <Trend title="Office cost per stop" data={series} dataKey="officeCostPerStop" format={perStop} />
        <Trend title="Paid stops" data={series} dataKey="paidStops" format={fmtInt} color={CHART_SUCCESS} />
      </div>
    </UiSurface>
  );
}
