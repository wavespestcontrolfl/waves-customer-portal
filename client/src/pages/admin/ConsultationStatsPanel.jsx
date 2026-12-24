// Consultation (Waves Assessment) outcomes for Dashboard -> Growth, from
// GET /api/admin/consultations/stats (server/routes/admin-consultations.js).
import React from "react";
import {
  Card,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
} from "../../components/ui";
import { BarList, ChartFigures } from "../../components/dashboard/chartPrimitives";
import { Exhibit, TONE } from "../../components/dashboard/exhibits";
import { Waterfall } from "../../components/dashboard/Waterfall";
import { consultationTitle } from "../../lib/salesHeadlines";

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

// Every booked visit goes down one step. "No result" is a visit that was cancelled, moved, still to come or never recorded.
function outcomeSteps({ booked, showed, noShow, lost, open, won }) {
  const drops = [
    ["noShow", "No-show", Math.min(noShow, booked - showed), TONE.rest],
    ["before", "No result", booked - showed - Math.min(noShow, booked - showed), TONE.rest],
  ];
  const after = [
    ["lost", "Lost", lost, TONE.bad],
    ["open", "Still open", open, TONE.pale],
    ["unrecorded", "No result", Math.max(0, showed - lost - open - won), TONE.rest],
  ];
  const steps = [];
  let level = booked;
  const drop = ([key, label, amount, color]) => {
    if (amount <= 0) return;
    steps.push({ key, label, from: level - amount, to: level, color });
    level -= amount;
  };
  steps.push({ key: "booked", label: "Booked", from: 0, to: booked, color: TONE.navy, total: true });
  drops.forEach(drop);
  steps.push({ key: "showed", label: "Showed", from: 0, to: showed, color: TONE.navy, total: true });
  after.forEach(drop);
  steps.push({ key: "won", label: "Won", from: 0, to: won, color: TONE.main, total: true });
  return steps;
}

function BreakdownCard({ title, entries, labelOf, emptyText }) {
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  return (
    <Card className="flex-[1_1_260px] p-5">
      <h3 className="m-0 mb-[12px] text-zinc-900 text-ui-body font-medium">
        {title}
      </h3>
      {entries.length === 0 ? (
        <div className="text-ink-secondary text-ui-body">{emptyText}</div>
      ) : (
        <BarList
          label={title}
          rows={entries.map(([key, count]) => ({ key, label: labelOf(key), amount: count, value: `${count} · ${pct(count, total)}` }))}
        />
      )}
    </Card>
  );
}

function RateTable({ title, rows, nameLabel, emptyText }) {
  return (
    <Card className="flex-[1_1_320px] p-[0px] overflow-auto">
      <div className="border-b border-hairline border-zinc-200 px-5 py-4">
        <h3 className="m-0 text-zinc-900 text-ui-body font-medium">{title}</h3>
      </div>
      <Table className="w-full min-w-[420px]">
        <THead>
          <TR>
            <TH>{nameLabel}</TH>
            <TH align="right">Showed</TH>
            <TH align="right">Won</TH>
            <TH align="right">Close rate</TH>
          </TR>
        </THead>
        <TBody>
          {rows.map((row) => (
            <TR key={row.key}>
              <TD className="text-zinc-900">{row.label}</TD>
              <TD align="right" className="text-zinc-900">
                {row.showed}
              </TD>
              <TD align="right" className="text-zinc-700">
                {row.won}
              </TD>
              <TD align="right" className="text-zinc-700">
                {pct(row.won, row.showed)}
              </TD>
            </TR>
          ))}
          {rows.length === 0 && (
            <TR>
              <TD colSpan={4} className="p-[30px] text-center text-ink-secondary">
                {emptyText}
              </TD>
            </TR>
          )}
        </TBody>
      </Table>
    </Card>
  );
}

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
  const byTechnician = (s.by_technician || []).map((t) => ({
    key: t.technician_id || "unassigned",
    label: t.name || "Unassigned",
    showed: t.showed || 0,
    won: t.won || 0,
  }));
  const bySource = (s.by_source || []).map((row) => ({
    key: row.lead_source || "unknown",
    label: row.lead_source || "Unknown",
    showed: row.showed || 0,
    won: row.won || 0,
  }));
  const medianDays =
    s.median_days_to_close != null
      ? `${Number(s.median_days_to_close).toFixed(1)} days`
      : "—";

  return (
    <div>
      <Exhibit card={false} className="mb-5" title={consultationTitle({ booked, won, open: warm + cold, noShow, topReason })}>
        <Waterfall
          steps={outcomeSteps({ booked, showed, noShow, lost, open: warm + cold, won })}
          result={showed > 0 ? { from: "showed", value: `${Math.round((won / showed) * 100)}%`, label: "close" } : null}
        />
        <div className="mt-3">
          <ChartFigures items={[["Warm", warm], ["Cold", cold], ["Usual time to close", medianDays]]} />
        </div>
      </Exhibit>
      <div className="flex gap-[16px] flex-wrap mb-[16px]">
        <BreakdownCard
          title="Lost by reason"
          entries={lostReasons}
          labelOf={reasonLabel}
          emptyText="No lost consultations yet"
        />
        <BreakdownCard
          title="Won by channel"
          entries={wonByVia}
          labelOf={(k) => WON_VIA_LABELS[k] || humanize(k)}
          emptyText="No wins yet"
        />
      </div>
      <div className="flex gap-[16px] flex-wrap">
        <RateTable
          title="By technician"
          rows={byTechnician}
          nameLabel="Technician"
          emptyText="No technician data yet"
        />
        <RateTable
          title="By lead source"
          rows={bySource}
          nameLabel="Source"
          emptyText="No source data yet"
        />
      </div>
    </div>
  );
}
