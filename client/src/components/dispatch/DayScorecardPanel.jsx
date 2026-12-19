// client/src/components/dispatch/DayScorecardPanel.jsx
// Admin-only per-day drive-vs-stops scorecard (GATE_ROUTE_SCORECARD). Rendered
// by AdminDispatchPage only after its own /status check reports the gate on.
// Read-only: one GET, no writes, no customer surface. V2 monochrome tokens,
// same alert-fg-for-genuine-alerts rule as InsightsPanelV2 — this panel
// raises no alerts of its own, it just reports numbers.
import { useState, useEffect } from 'react';
import { Button, Card, CardBody, Table, THead, TBody, TR, TH, TD, UiSurface, cn } from '../ui';
import useIsMobile from '../../hooks/useIsMobile';
import { adminFetch } from '../../lib/adminFetch';
import { etDateString, addETDays } from '../../lib/timezone';

const DEFAULT_FROM = () => etDateString(addETDays(new Date(), -7));
const DEFAULT_TO = () => etDateString(addETDays(new Date(), 7));

function fmtMinutes(value) {
  if (!Number.isFinite(value)) return 'unknown';
  // Round the TOTAL once before splitting hours/minutes — rounding each
  // piece separately (Math.floor on the raw total, Math.round on the raw
  // remainder) can carry a fractional minute past 59 on its own and print
  // "1h 60m" instead of "2h 0m" (Codex P2).
  const total = Math.round(Math.abs(value));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  const sign = value < 0 ? '-' : '';
  return hours > 0 ? `${sign}${hours}h ${mins}m` : `${sign}${mins}m`;
}

// A return minute can run past midnight (a late route finishing the next
// calendar day) — % 24 alone silently drops that day and shows an early-
// morning time for what's really a next-day return (Codex P2, round 11).
// Round the TOTAL once (same reasoning as fmtMinutes above) so the day
// offset, hour and minute all derive from the same whole-minute value.
function fmtClock(minuteOfDay) {
  if (!Number.isFinite(minuteOfDay)) return 'unknown';
  const total = Math.round(minuteOfDay);
  const dayOffset = Math.floor(total / 1440);
  const minuteOfThatDay = total - dayOffset * 1440;
  const hour24 = Math.floor(minuteOfThatDay / 60);
  const mins = minuteOfThatDay % 60;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const dayNote = dayOffset === 0 ? '' : ` (${dayOffset > 0 ? '+' : ''}${dayOffset} day${Math.abs(dayOffset) === 1 ? '' : 's'})`;
  return `${hour12}:${String(mins).padStart(2, '0')} ${hour24 < 12 ? 'AM' : 'PM'}${dayNote}`;
}

function fmtPercent(value) {
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : 'unknown';
}

function fmtRate(value) {
  return Number.isFinite(value) ? value.toFixed(1) : 'unknown';
}

function fmtCount(value) {
  return Number.isFinite(value) ? value : 'unknown';
}

// On-site minutes, ACTUAL side: the sum is only ever over the recorded rows
// (RECORDED_EVIDENCE on the server), so it's shown with its own coverage
// rather than as a plain total that could pass for a complete day. No
// recorded stop at all reads as fully unknown, never "0m". `unbaselined` is
// a job added to the route after the saved snapshot and completed the same
// day — it's real work the covered/total pair can't see at all (the
// snapshot never named it), so it always marks the day partial too.
function fmtOnSite(m) {
  if (!m?.onSiteCoverage) return fmtMinutes(m?.onSiteMinutes); // planned side — no coverage concept
  const { covered, total, unbaselined = 0, gps } = m.onSiteCoverage;
  const addedNote = unbaselined > 0 ? ` +${unbaselined} added same day not counted` : '';
  if (!covered) return unbaselined > 0 ? `unknown${addedNote} (partial)` : 'unknown';
  // Minutes from the truck GPS are marked as such; the rest were not measured by GPS.
  const source = Number.isFinite(gps) ? ` (${gps} GPS, ${covered - gps} not GPS)` : '';
  const text = `${fmtMinutes(m.onSiteMinutes)} · ${covered}/${total} recorded${source}`;
  return (covered < total || unbaselined > 0) ? `${text}${addedNote} (partial)` : text;
}

// Actual drive and span (Codex P2, round 7) carry their own coverage the
// same way on-site does: a trip with no recorded duration, or a completed
// stop missing an arrival/completion, leaves the value a lower bound, so
// it's marked partial rather than passed off as the whole day.
function fmtWithCoverage(value, coverage, covered, noun) {
  if (!coverage || covered >= coverage.total) return fmtMinutes(value);
  return `${fmtMinutes(value)} · ${covered}/${coverage.total} ${noun} (partial)`;
}

// Physical stops when the server could prove them; an explicit null
// physicalStops means it couldn't (a saved snapshot or recorded rows that
// can't rule out an unrecognized co-visit/allocation — Codex P2, round 9),
// so the raw row count is shown and labeled rather than passed off as
// physical stops.
function fmtStops(m) {
  if (m?.physicalStops === null && Number.isFinite(m?.stops)) return `${m.stops} rows · physical unknown`;
  return fmtCount(m?.physicalStops ?? m?.stops);
}

// One metric column shared by the planned and actual sub-rows so the two
// never drift into different formatting.
const METRICS = [
  { key: 'stops', label: 'Stops', format: fmtStops },
  { key: 'onSiteMinutes', label: 'On-site', format: fmtOnSite },
  { key: 'driveMinutes', label: 'Drive', format: (m) => fmtWithCoverage(m?.driveMinutes, m?.driveCoverage, m?.driveCoverage?.timed, 'trips timed') },
  { key: 'driveShare', label: 'Drive share', format: (m) => fmtPercent(m?.driveShare) },
  { key: 'stopsPerHour', label: 'Stops/hr', format: (m) => fmtRate(m?.stopsPerHour) },
  { key: 'waitMinutes', label: 'Wait', format: (m) => fmtMinutes(m?.waitMinutes) },
  // Planned only (day-scorecard.js never sets this on an actual row) —
  // unknown, not 0, on every Actual sub-row and on any planned row with no
  // simulation to count lateness from (e.g. a past PLANNED snapshot).
  { key: 'lateVisits', label: 'Late', format: (m) => fmtCount(m?.lateVisits) },
  { key: 'returnMinute', label: 'Return', format: (m) => fmtClock(m?.returnMinute) },
  // Actual only (first recorded arrival to last recorded completion) — no
  // planned-side equivalent, so a Planned sub-row always reads "unknown"
  // here rather than a fabricated span.
  // Coverage unit follows the server (Codex P2, round 11): physical stops
  // when the Stops cell shows them, otherwise rows — never "stops" that
  // disagree with the stop count beside it.
  { key: 'spanMinutes', label: 'Span', format: (m) => fmtWithCoverage(m?.spanMinutes, m?.spanCoverage, m?.spanCoverage?.covered,
    m?.spanCoverage?.unit === 'rows' ? 'rows timed' : 'stops timed') },
];

// The footer's note for the current drive model. 'calibrated' stays for plans
// saved before the drive clock became the only calibrated model.
const DRIVE_MODEL_NOTE = {
  drive_clock: 'drive clock (fitted from our own GPS, parking time added to Google road times)',
  calibrated: 'calibrated (fitted from real trips)',
  legacy: 'legacy (straight-line estimate)',
};

// row.driveModel is THIS row's own saved/current drive model, not the
// footer's single global value — a past row's snapshot can have been
// captured under a different drive-time model than the one live today.
function modelLabel(value) {
  if (value === 'calibrated') return 'calibrated';
  if (value === 'drive_clock') return 'drive clock';
  if (value === 'legacy') return 'legacy';
  return 'unknown';
}

// The Planned/Board basis label names its OWN row's drive model (past rows
// use the model the saved snapshot was captured under, never the footer's
// current-day value). A null planned row says which of the two distinct
// reasons applies — a definite no_saved_plan, or the newest-500-planner-
// runs cap that may have evicted a real one (see day-scorecard.js).
// Today's row (Codex P2, round 7) names which of the two it shows: the
// saved pre-service plan, or — with none saved — the live board's
// REMAINING route, which drops each visit as it completes.
function basisLabel(row, isPast) {
  if (!isPast && row.plannedBasis === 'saved_plan') return `Planned (${modelLabel(row.driveModel)})`;
  if (!isPast && row.plannedBasis === 'remaining_route') return `Remaining route (${modelLabel(row.driveModel)})`;
  if (!isPast) return `Board (${modelLabel(row.driveModel)})`;
  if (row.planned) return `Planned (${modelLabel(row.driveModel)})`;
  // Completed work with no technician at all has no route to plan.
  if (row.plannedUnavailableReason === 'unassigned') return 'Unassigned (no plan)';
  return row.plannedUnavailableReason === 'may_be_truncated' ? 'Planned (baseline may be truncated)' : 'Planned (no saved plan)';
}

// Two stacked sub-rows (Planned / Actual) for a past tech-day, one row for a
// future/today tech-day (nothing recorded yet). Date and, when more than one
// technician is in range, the technician name are rowSpan'd across both.
//
// A closed date (global blackout or scheduled day off — day.closed, Codex
// P2, round 11) is labeled, and its planned return/wait/lateness/stops-per-
// hour read unknown: those come from simulating the route as an ordinary
// workday, which a closed date isn't. Recorded actuals stay as recorded.
const SIMULATED_KEYS = ['returnMinute', 'waitMinutes', 'lateVisits', 'stopsPerHour'];
function withoutSimulation(planned) {
  if (!planned) return planned;
  return { ...planned, ...Object.fromEntries(SIMULATED_KEYS.map((key) => [key, null])) };
}

const NOWRAP_KEYS = new Set(['driveMinutes', 'waitMinutes', 'returnMinute', 'driveShare', 'stopsPerHour', 'lateVisits']);

function TechDayRows({ date, closed, row, isPast, showTechName }) {
  const span = isPast ? 2 : 1;
  const planned = closed ? withoutSimulation(row.planned) : row.planned;
  return (
    <>
      <TR>
        <TD className="font-medium text-ink-primary whitespace-nowrap" rowSpan={span}>
          {date}
          {closed && <div className="text-14 text-ink-secondary">Closed</div>}
        </TD>
        {showTechName && <TD className="text-ink-secondary whitespace-nowrap" rowSpan={span}>{row.technician || row.technicianId}</TD>}
        <TD className="text-14 text-ink-secondary">{basisLabel(row, isPast)}</TD>
        {METRICS.map((metric) => <TD key={metric.key} nums align="right" className={NOWRAP_KEYS.has(metric.key) ? 'whitespace-nowrap' : undefined}>{metric.format(planned)}</TD>)}
      </TR>
      {isPast && (
        <TR>
          <TD className="text-14 text-ink-secondary">Actual</TD>
          {METRICS.map((metric) => <TD key={metric.key} nums align="right" className={NOWRAP_KEYS.has(metric.key) ? 'whitespace-nowrap' : undefined}>{metric.format(row.actual)}</TD>)}
        </TR>
      )}
    </>
  );
}

function MetricBlock({ title, data }) {
  return (
    <div className="waves-surface-tile p-3 space-y-2">
      <div className="text-14 font-semibold waves-heading">{title}</div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-14">
        {METRICS.map((m) => (
          <div key={m.key} className="min-w-0">
            <div className="text-ink-secondary">{m.label}</div>
            <div className="font-medium text-ink-primary u-nums">{m.format(data)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ScorecardMobileList({ rows, showTechName }) {
  if (!rows.length) {
    return <Card><CardBody className="text-14 text-ink-secondary py-6 text-center">No scheduled days in range</CardBody></Card>;
  }
  return (
    <div className="space-y-3" data-testid="scorecard-mobile-list">
      {rows.map(({ date, closed, row }) => {
        const isPast = row.actual != null;
        return (
          <Card key={`${date}|${row.technicianId}`}>
            <CardBody className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-16 font-semibold waves-heading">{date}</div>
                  {showTechName && <div className="text-14 text-ink-secondary">{row.technician || row.technicianId}</div>}
                </div>
                {closed && <span className="waves-surface-tile px-2.5 py-0.5 text-14 font-medium text-ink-secondary">Closed</span>}
              </div>
              <MetricBlock title={basisLabel(row, isPast)} data={closed ? withoutSimulation(row.planned) : row.planned} />
              {isPast && <MetricBlock title="Actual" data={row.actual} />}
            </CardBody>
          </Card>
        );
      })}
    </div>
  );
}

// GATE_ROUTE_ENGINE_SUMMARY: the server adds an `engine` block to the payload.
// One plain sentence group above the table, counts only (no drive-time figure:
// see route-engine-summary.js); a sentence whose number is 0 or null is left
// out. Alert color only when a night failed.
function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function heldSentence({ heldVisits, heldThenMoved }, cap) {
  if (!(heldVisits > 0)) return null;
  const later = heldThenMoved > 0 ? `; ${heldThenMoved} moved on a later night` : '';
  return `The ${cap ? `${cap}-move ` : 'move '}cap held ${plural(heldVisits, 'visit', 'visits')}${later}.`;
}

function nightsSentence(n, what) {
  return n > 0 ? `${plural(n, 'night', 'nights')} ${what}.` : null;
}

function engineSentences({ totals, cap, windowNights }) {
  const moves = totals.movesMade > 0 ? `${plural(totals.movesMade, 'move', 'moves')}.` : null;
  const parts = [moves, heldSentence(totals, cap), nightsSentence(totals.withErrorsNights, 'finished with errors')].filter(Boolean);
  const failed = nightsSentence(totals.failedNights, 'failed');
  if (!parts.length && !failed) parts.push('No moves made.');
  return { head: `Route engine, last ${windowNights} nights:`, parts, failed };
}

function EngineSummary({ engine }) {
  if (!engine) return null;
  if (engine.unavailable) return <div className="text-14 text-ink-tertiary mb-3">Route engine summary unavailable.</div>;
  if (!engine.totals) return null;
  const { head, parts, failed } = engineSentences(engine);
  return (
    <div className="text-14 text-ink-secondary mb-3" data-testid="route-engine-summary">
      {[head, ...parts].filter(Boolean).join(' ')}
      {failed && <span className="text-alert-fg">{' '}{failed}</span>}
    </div>
  );
}

function ScorecardContent({ isMobile, rows, showTechName }) {
  if (isMobile) return <ScorecardMobileList rows={rows} showTechName={showTechName} />;
  return (
    <Card>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR>
              <TH>Date</TH>
              {showTechName && <TH>Technician</TH>}
              <TH>Basis</TH>
              {METRICS.map((metric) => <TH key={metric.key} align="right">{metric.label}</TH>)}
            </TR>
          </THead>
          <TBody>
            {rows.map(({ date, closed, row }) => (
              <TechDayRows
                key={`${date}|${row.technicianId}`}
                date={date}
                closed={closed}
                row={row}
                isPast={row.actual != null}
                showTechName={showTechName}
              />
            ))}
            {!rows.length && (
              // A day can exist with an empty byTech array (e.g. a closed
              // day) and render zero rows — days.length alone would miss
              // that and leave a blank table with no empty-state message
              // (Codex P2).
              <TR><TD colSpan={2 + METRICS.length + (showTechName ? 1 : 0)} className="text-14 text-ink-tertiary py-6 text-center">No scheduled days in range</TD></TR>
            )}
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

export default function DayScorecardPanel() {
  const isMobile = useIsMobile();
  const [range] = useState({ from: DEFAULT_FROM(), to: DEFAULT_TO() });
  const [request, setRequest] = useState({ loading: true, data: null, error: false });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setRequest({ loading: true, data: null, error: false });
    adminFetch(`/admin/route-scorecard?from=${range.from}&to=${range.to}`)
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load the scorecard');
        return res.json();
      })
      .then((data) => { if (active) setRequest({ loading: false, data, error: false }); })
      .catch(() => { if (active) setRequest({ loading: false, data: null, error: true }); });
    return () => { active = false; };
  }, [range.from, range.to, reload]);

  if (request.loading) {
    return <div role="status" className="text-14 text-ink-secondary py-6 text-center">Loading scorecard…</div>;
  }
  if (request.error) {
    return (
      <Card><CardBody className="p-4 text-center">
        <div role="alert" className="text-14 text-alert-fg mb-3">Failed to load the scorecard</div>
        <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>Retry</Button>
      </CardBody></Card>
    );
  }

  const days = request.data?.days || [];
  // Distinct technicianIds across the WHOLE result, not the busiest single
  // day (Codex P2): two different technicians on two different days each
  // have a per-day max of 1 and would otherwise never get a Technician
  // column to tell their rows apart.
  const technicianIds = new Set(days.flatMap((day) => day.byTech.map((row) => row.technicianId)));
  const showTechName = technicianIds.size > 1;
  const rows = days.flatMap((day) => day.byTech.map((row) => ({ date: day.date, closed: Boolean(day.closed), row })));
  // The server's own caveat for past PLANNED on-site minutes (a saved
  // snapshot can't detect a co-visit and may double-count one — see
  // day-scorecard.js PLANNED_ONSITE_NOTE). Shown whenever a saved-plan
  // value (a past row, or today's saved plan) is on screen, so an inflated
  // number never reads as authoritative (Codex P2).
  const plannedOnSiteNote = rows.some(({ row }) => row.planned != null && (row.actual != null || row.plannedBasis === 'saved_plan'))
    ? request.data?.assumptions?.plannedOnSiteMinutes : null;

  return (
    <UiSurface density="comfortable" className="pb-36 sm:pb-8">
      <div className="text-14 text-ink-secondary mb-3">
        {range.from} – {range.to}. Future/today rows are planned only; today shows its saved plan when one
        exists, else the remaining route. Past rows compare the saved
        pre-service plan with recorded work — a null shows as "unknown", never 0.
      </div>
      <EngineSummary engine={request.data?.engine} />
      <ScorecardContent isMobile={isMobile} rows={rows} showTechName={showTechName} />
      {days.some((day) => day.unallocated?.visits > 0) && (
        <div className="text-14 text-ink-secondary mt-3">
          Not shown per technician (unassigned, or assigned to an ineligible/offboarding technician): {days
            .filter((day) => day.unallocated?.visits > 0)
            .map((day) => `${day.date} (${day.unallocated.visits} stop${day.unallocated.visits === 1 ? '' : 's'}, ${fmtMinutes(day.unallocated.serviceMinutes)})`)
            .join('; ')}.
        </div>
      )}
      <div className={cn('text-14 text-ink-secondary mt-3')}>
        Future/today drive model: {DRIVE_MODEL_NOTE[request.data?.driveModel] || DRIVE_MODEL_NOTE.legacy}.
        {' '}Past rows label their own saved model instead. Actual drive minutes exclude personal and commute trips; unclassified trips are counted as day driving.
      </div>
      {plannedOnSiteNote && <div className="text-14 text-ink-secondary mt-3">{plannedOnSiteNote}</div>}
    </UiSurface>
  );
}
