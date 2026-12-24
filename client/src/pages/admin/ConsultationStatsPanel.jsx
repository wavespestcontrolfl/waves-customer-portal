// Consultation (Waves Assessment) outcomes for Dashboard -> Growth, from
// GET /api/admin/consultations/stats (server/routes/admin-consultations.js).
import React from "react";
import { ChartFigures } from "../../components/dashboard/chartPrimitives";
import { BarRows, ChartSlides, Exhibit, TONE } from "../../components/dashboard/exhibits";
import { closeRateHeadline, consultationHeadline, leaderHeadline } from "../../lib/salesHeadlines";

// server/services/consultation-outcomes.js LOST_REASON_VALUES.
const LOST_REASON_LABELS = {
  price: "Price",
  competitor: "Competitor",
  diy: "DIY",
  not_ready: "Not ready",
  no_show: "No-show",
  other: "Other",
};
// Known won_via values (consultation-outcomes.js) — 'closeout_booking' is
// reachable only from a future tech-closeout caller, so this map is ready
// for it without needing a change here when that lane ships.
const WON_VIA_LABELS = {
  estimate_accept: "Accepted estimate",
  office_booking: "Office booking",
  closeout_booking: "Closed at the door",
};

function humanize(key) {
  return key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}
function pct(numerator, denominator) {
  if (!denominator) return "—";
  return `${((Number(numerator) / Number(denominator)) * 100).toFixed(1)}%`;
}
function sortedEntries(obj) {
  return Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
}

const reasonLabel = (key) => LOST_REASON_LABELS[key] || humanize(key);

// Booked, showed and won first, then where the rest went. "No result" is a visit that was cancelled, moved, still to come or never recorded.
function outcomeRows({ booked, showed, noShow, lost, open, won }) {
  const missed = Math.min(noShow, booked - showed);
  const rest = [
    ["No-show", missed, TONE.soft],
    ["Lost", lost, TONE.bad],
    ["Still open", open, TONE.soft],
    ["No result", booked - showed - missed + Math.max(0, showed - lost - open - won), TONE.soft],
  ].filter(([, amount]) => amount > 0);
  return [["Booked", booked], ["Showed", showed], ["Won", won], ...rest].map(([label, amount, color]) => ({
    key: label, label, amount, color,
    value: label === "Won" && showed > 0 ? `${amount}, ${Math.round((won / showed) * 100)}% of showed` : amount,
  }));
}

// `closing` rows are close rates: a leader needs enough visits to mean something. Otherwise the leader is the longest row.
function Breakdown({ title, rows, closing = false, emptyText }) {
  if (rows.length === 0) return <Exhibit headline={{ say: emptyText, sub: title }} />;
  return (
    <Exhibit headline={closing ? closeRateHeadline(rows, title) : leaderHeadline(rows, title)}>
      <BarRows rows={rows} max={closing ? 100 : undefined} />
    </Exhibit>
  );
}

// How many each reason or channel had, and its share of them all.
function shareRows(entries, labelOf) {
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  return entries.map(([key, count]) => ({ key, label: labelOf(key), amount: count, value: `${count}, ${pct(count, total)}` }));
}

// Close rate, on a scale that ends at 100%.
const rateRows = (rows) => rows.map(({ key, label, showed = 0, won = 0 }) => ({
  key, label, showed,
  amount: showed > 0 ? (won / showed) * 100 : 0,
  value: showed > 0 ? `${won} of ${showed}, ${pct(won, showed)}` : "None showed",
}));

export default function ConsultationStatsPanel({ stats: s }) {
  const booked = s.booked || 0;
  if (booked === 0) {
    return <div className="text-ink-secondary text-ui-body">No Waves Assessment visits in the last 90 days.</div>;
  }

  const showed = s.showed || 0;
  const won = s.won || 0;
  const warm = s.warm || 0;
  const cold = s.cold || 0;
  const noShow = s.no_show || 0;
  const lostReasons = sortedEntries(s.lost_by_reason);
  // A no-show is stored as lost, and it already has its own step.
  const lostAfter = lostReasons.filter(([key]) => key !== "no_show");
  const lost = lostAfter.reduce((sum, [, count]) => sum + count, 0);
  const topReason = lostAfter[0] && { label: reasonLabel(lostAfter[0][0]), count: lostAfter[0][1], total: lost };
  const wonByVia = sortedEntries(s.won_by_via);
  const byTechnician = rateRows((s.by_technician || []).map((row) => ({ ...row, key: row.technician_id || "unassigned", label: row.name || "Unassigned" })));
  const bySource = rateRows((s.by_source || []).map((row) => ({ ...row, key: row.lead_source || "unknown", label: row.lead_source || "Unknown" })));
  const medianDays =
    s.median_days_to_close != null
      ? `${Number(s.median_days_to_close).toFixed(1)} days`
      : "—";

  return (
    <div>
      <Exhibit card={false} className="mb-5" headline={consultationHeadline({ booked, won, open: warm + cold, noShow, topReason })}>
        <BarRows rows={outcomeRows({ booked, showed, noShow, lost, open: warm + cold, won })} />
        <div className="mt-3">
          <ChartFigures items={[["Warm", warm], ["Cold", cold], ["Usual time to close", medianDays]]} />
        </div>
      </Exhibit>
      <ChartSlides label="Consultation breakdowns">
        <Breakdown title="Lost by reason, last 90 days" rows={shareRows(lostReasons, reasonLabel)} emptyText="No lost consultations yet" />
        <Breakdown title="Won by channel, last 90 days" rows={shareRows(wonByVia, (key) => WON_VIA_LABELS[key] || humanize(key))} emptyText="No wins yet" />
        <Breakdown title="Close rate by technician, last 90 days" rows={byTechnician} closing emptyText="No technician data yet" />
        <Breakdown title="Close rate by lead source, last 90 days" rows={bySource} closing emptyText="No source data yet" />
      </ChartSlides>
    </div>
  );
}
