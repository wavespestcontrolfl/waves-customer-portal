// The open-times box: the staff time picker on New Appointment, Edit
// appointment, Reschedule, the drag-and-drop confirm and Quick Move
// (calendar layout, owner 2026-12-22; replaces the 2026-10-25 list).
//   1. Best and closest: up to 6 times in one row that swipes (owner 2026-12-24).
//   2. A calendar in date order, each open day with the minutes its best hour
//      adds; tap a day to see it. Two weeks show, the rest open with "More days"
//      (owner 2026-12-24).
//   3. The shown day's open hours, stacked best first: 3, then "Show more times"
//      (owner 2026-12-22).
// Only open times: no verdict sentence and no "doesn't fit" anywhere.
// Warn-only: tapping a time only fills fields (onPick), never saves.

import { useEffect, useRef, useState } from 'react';
import { fmtDay, fmtHour } from './AvailabilityStrip';

const SUGGESTIONS = 6;
const CALENDAR_DAYS_SHOWN = 14; // two calendar rows
const DAY_TIMES = 3;
// A day nobody could check: a far day whose lookup failed ('unchecked'), or
// a route the engine cannot verify ('unverified': a route under way, a stop
// with no map location). Neither is a day with no open times.
const NOT_CHECKED = new Set(['unchecked', 'unverified']);
const FAR_MINUTES = 30;

const finite = (v) => (Number.isFinite(v) ? v : Infinity);
const FAMILY_TIE_MAX = 1.5;
const rankDetour = (hour) => {
  if (!Number.isFinite(hour.detourMinutes)) return Infinity;
  const tie = Number.isFinite(hour.serviceFamilyScore)
    ? Math.max(-FAMILY_TIE_MAX, Math.min(FAMILY_TIE_MAX, hour.serviceFamilyScore))
    : 0;
  return hour.detourMinutes - tie;
};
const sameStart = (a, b) => !!a && !!b && String(a).slice(0, 5) === String(b).slice(0, 5);
// The rain tier (0 sorts first) only orders an outdoor booking's hours; none = drive order.
// Mow days sort after non-mow days in Best (owner 2026-12-21); staff can still pick them.
const tier = (hour) => (Number.isFinite(hour.rainTier) ? hour.rainTier : 0);
const mowRank = (hour) => (hour?.mow ? 1 : 0);
// Hours within the same minute of added drive: one the van reaches late in its window goes last.
const lateRank = (hour) => (arrivesAtWindowEnd(hour) ? 1 : 0);
const byRoute = (a, b) => tier(a) - tier(b) || Math.round(rankDetour(a)) - Math.round(rankDetour(b)) || lateRank(a) - lateRank(b)
  || rankDetour(a) - rankDetour(b) || finite(a.detourMinutes) - finite(b.detourMinutes);
const byBestHour = (a, b) => byRoute(a, b) || a.start.localeCompare(b.start);
// Best and closest (owner 2026-12-24): coming a day sooner is worth a minute of driving.
const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / 86400000;
const waitAndDrive = (hour) => Math.round(rankDetour(hour)) + dayNumber(hour.date);
const byBestDate = (a, b) => mowRank(a) - mowRank(b) || tier(a) - tier(b)
  || finite(waitAndDrive(a)) - finite(waitAndDrive(b)) || lateRank(a) - lateRank(b) || a.date.localeCompare(b.date);

// What the hour adds to the day's driving. The Dispatch board marks the
// straight-line model with "~"; the box says "about". A number Google priced
// on real roads carries neither.
const isEstimate = (hour) => hour.detourMinutes != null && hour.driveSource !== 'google';
const addedMinutes = (hour) => Math.max(0, Math.round(hour.detourMinutes));
export function addsPhrase(hour) {
  if (hour.detourMinutes == null) return 'drive unknown';
  return `adds ${isEstimate(hour) ? '~' : ''}${addedMinutes(hour)} min`;
}
export function addedDrive(hour) {
  if (hour.detourMinutes == null) return 'drive unknown';
  return `${isEstimate(hour) ? 'about ' : ''}+${addedMinutes(hour)} min`;
}

// Every technician the answer covers, in the order they first appear.
function techsOf(days) {
  const seen = new Map();
  for (const day of days) {
    for (const hour of day.hours) {
      if (hour.technicianId && !seen.has(hour.technicianId)) seen.set(hour.technicianId, hour.technicianName || 'Technician');
    }
  }
  return [...seen].map(([id, name]) => ({ id, name }));
}

const openHours = (day, techId) => (day.closed ? [] : day.hours.filter((hour) => !techId || String(hour.technicianId) === String(techId)));
const hoursBestFirst = (day, techId) => [...openHours(day, techId)].sort(byBestHour);
const bestHour = (day, techId) => hoursBestFirst(day, techId)[0];

/** The best hour of each of the best dates, best and closest first. */
export function suggestedTimes(days, techId = '') {
  // A last-resort day is suggested only when no other day has an open time.
  const bestOf = (list) => list.map((day) => bestHour(day, techId)).filter(Boolean);
  let picks = bestOf(days.filter((day) => !day.last_resort));
  if (!picks.length) picks = bestOf(days.filter((day) => day.last_resort));
  return picks.sort(byBestDate).slice(0, SUGGESTIONS);
}

/** One day's open hours, best first: { hours, empty }. */
export function dayHours(days, date, techId = '') {
  const day = days.find((d) => d.date === date);
  if (NOT_CHECKED.has(day?.status)) return { hours: [], empty: 'Could not check this day' };
  return { hours: day ? hoursBestFirst(day, techId) : [], empty: 'No open times this day' };
}

// The weeks the answer covers, Sunday first: null pads the first week.
function calendarDates({ from, to }) {
  const cursor = new Date(`${from}T12:00:00Z`);
  const last = new Date(`${to}T12:00:00Z`);
  const dates = Array(cursor.getUTCDay()).fill(null);
  for (; cursor <= last; cursor.setUTCDate(cursor.getUTCDate() + 1)) dates.push(cursor.toISOString().slice(0, 10));
  return dates;
}

// The day's booked stops already arrive after their windows: plain note on the row.
export const ALREADY_LATE_TAG = 'already late';
// The van reaches this stop more than END_OF_WINDOW_MINUTES after the hour:
// the hour loses a tie. No arrival time on screen (owner 2026-12-22).
export const END_OF_WINDOW_MINUTES = 90;
// Lawn Care Service mowing-day labels (owner 2026-12-21; warn-only, staff can still pick).
export const MOW_DAY_TAG = 'mow day';
export const MOW_BEFORE_TAG = 'day before mowing';
export function mowTagFor(mow) {
  if (mow === 'day') return MOW_DAY_TAG;
  if (mow === 'before') return MOW_BEFORE_TAG;
  return null;
}
const minuteOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
export function arrivesAtWindowEnd(hour) {
  const start = minuteOf(hour?.start);
  const arrival = minuteOf(hour?.estimatedArrival);
  return start != null && arrival != null && arrival - start > END_OF_WINDOW_MINUTES;
}

const SURFACE_PRIMARY = 'var(--surface-primary, #ffffff)';
const SURFACE_HOVER = 'var(--surface-hover, #edf5fb)';
const BORDER_DEFAULT = 'var(--border-default, #d7e4ef)';
const BORDER_STRONG = 'var(--border-strong, #bfd2e2)';
const TEXT_PRIMARY = 'var(--text-primary, #1b2c5b)';
const TEXT_SECONDARY = 'var(--text-secondary, #475569)';
const OCEAN = 'var(--waves-ocean, var(--tf-ocean, #065a8c))';
const ICE = 'var(--waves-ice, var(--tf-ice, #e3f5fd))';
const ALERT = 'var(--waves-ring-alert, var(--tfx-red, #c8312f))';

const card = {
  borderRadius: 14, padding: 12, background: SURFACE_PRIMARY, border: `1px solid ${BORDER_DEFAULT}`,
  color: TEXT_PRIMARY, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14,
};
const heading = { margin: 0, fontSize: 14, fontWeight: 700, color: TEXT_PRIMARY };
const panel = { background: SURFACE_HOVER, border: `1px solid ${BORDER_DEFAULT}`, borderRadius: 10, padding: '8px 12px', color: TEXT_PRIMARY };
const gridOf = (columns, gap) => ({ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap });
const moreButton = { minHeight: 44, border: 0, background: 'transparent', color: OCEAN, fontFamily: 'inherit', fontSize: 16, fontWeight: 700, cursor: 'pointer' };
const muted = { fontSize: 14, fontWeight: 400, color: TEXT_SECONDARY };

function tapStyle(selected, enabled) {
  return {
    minHeight: 44, borderRadius: 10, fontFamily: 'inherit', fontVariantNumeric: 'tabular-nums', color: TEXT_PRIMARY,
    border: `1px solid ${selected ? OCEAN : BORDER_DEFAULT}`, boxShadow: selected ? `inset 0 0 0 1px ${OCEAN}` : 'none',
    background: selected ? ICE : SURFACE_PRIMARY, cursor: enabled ? 'pointer' : 'default',
  };
}

function DayTags({ late, mow, separator = ' · ' }) {
  const mowTag = mowTagFor(mow);
  return (
    <>
      {late ? <span data-testid="already-late-tag" style={{ color: ALERT, fontWeight: 700 }}>{`${separator}${ALREADY_LATE_TAG}`}</span> : null}
      {mowTag ? <span data-testid="mow-day-tag" style={{ ...muted, fontWeight: 600 }}>{`${separator}${mowTag}`}</span> : null}
    </>
  );
}

// One time as a full-width row: the time and what it adds. No technician name
// (owner 2026-12-22): the Tech select and the form say who.
function TimeRow({ testId, label, hour, current, onTake }) {
  return (
    <div role="listitem">
      <button
        type="button" data-testid={testId} aria-pressed={current} disabled={!onTake || current} onClick={() => onTake(hour)}
        style={{ ...tapStyle(current, onTake && !current), width: '100%', textAlign: 'left', padding: '8px 12px' }}
      >
        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 16 }}>
          <strong style={{ fontWeight: 700 }}>{label}</strong>
          <span style={{ whiteSpace: 'nowrap' }}>{addedDrive(hour)}</span>
        </span>
      </button>
    </div>
  );
}

// The same hour open on two routes is one row: the one in the fields, else the better one.
const onePerStart = (hours, isCurrent) => hours.filter((hour, i) => isCurrent(hour)
  || !hours.some((other, j) => sameStart(other.start, hour.start) && (j < i || isCurrent(other))));

// One suggestion as a card in the swipe row: day, time, added drive.
function TimeCard({ hour, current, onTake }) {
  return (
    <div role="listitem" style={{ flex: '0 0 auto', scrollSnapAlign: 'start' }}>
      <button
        type="button" data-testid="open-time-row" aria-pressed={current} disabled={!onTake || current} onClick={() => onTake(hour)}
        style={{ ...tapStyle(current, onTake && !current), minWidth: 128, height: '100%', padding: '10px 12px', textAlign: 'left', lineHeight: 1.35, whiteSpace: 'nowrap' }}
      >
        <span style={{ display: 'block', fontSize: 14 }}>{fmtDay(hour.date)}</span>
        <strong style={{ display: 'block', fontSize: 18, fontWeight: 700 }}>{fmtHour(hour.start)}</strong>
        <span style={{ display: 'block', fontSize: 14, color: OCEAN }}>{addedDrive(hour)}</span>
        <DayTags late={hour.dayAlreadyLate} mow={hour.mow} separator="" />
      </button>
    </div>
  );
}

function Suggestions({ hours, isCurrent, onTake }) {
  return (
    <>
      <h3 style={heading}>Best and closest</h3>
      <div
        role="list" aria-label="Best and closest" className="u-scroll-strip"
        style={{ display: 'flex', gap: 8, margin: '0 -12px', padding: '0 12px', scrollPadding: '0 12px', scrollSnapType: 'x proximity' }}
      >
        {hours.map((hour) => (
          <TimeCard key={`${hour.date}-${hour.technicianId || ''}`} hour={hour} current={isCurrent(hour)} onTake={onTake} />
        ))}
      </div>
    </>
  );
}

function CalendarDay({ date, day, techId, shown, onShow }) {
  const best = day && bestHour(day, techId);
  const unchecked = NOT_CHECKED.has(day?.status);
  const number = Number(date.slice(8));
  if (!best && !unchecked) {
    return <span aria-label={`${fmtDay(date)}, no open times`} role="img" style={{ ...muted, display: 'grid', placeItems: 'center', minHeight: 44 }}>{number}</span>;
  }
  const minutes = best?.detourMinutes == null ? '?' : `+${addedMinutes(best)}`;
  return (
    <button
      type="button" data-testid="open-day" aria-pressed={shown} onClick={() => onShow(date)}
      aria-label={`${fmtDay(date)}, ${best ? addedDrive(best) : 'could not check'}`}
      style={{ ...tapStyle(shown, true), padding: 0, lineHeight: 1.25 }}
    >
      <span style={{ display: 'block', fontSize: 16, fontWeight: 700 }}>{number}</span>
      <span style={{ display: 'block', fontSize: 14, color: OCEAN }}>{minutes}</span>
    </button>
  );
}

function Calendar({ range, days, techId, shownDate, onShow }) {
  const [open, setOpen] = useState(false);
  const byDate = new Map(days.map((day) => [day.date, day]));
  const dates = calendarDates(range);
  // A shown day in the later weeks is never hidden.
  const all = open || dates.indexOf(shownDate) >= CALENDAR_DAYS_SHOWN;
  return (
    <>
      <div role="group" aria-label="Open days" style={{ ...gridOf(7, 4), textAlign: 'center' }}>
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((letter, i) => <span key={`head-${i}`} aria-hidden="true" style={muted}>{letter}</span>)}
        {(all ? dates : dates.slice(0, CALENDAR_DAYS_SHOWN)).map((date, i) => (date
          ? <CalendarDay key={date} date={date} day={byDate.get(date)} techId={techId} shown={date === shownDate} onShow={onShow} />
          : <span key={`pad-${i}`} />))}
      </div>
      {!all && dates.length > CALENDAR_DAYS_SHOWN ? <button type="button" onClick={() => setOpen(true)} style={moreButton}>More days</button> : null}
    </>
  );
}

function DayTimes({ date, day, hours, empty, isCurrent, onTake }) {
  const [showAll, setShowAll] = useState(false);
  // The time in the fields stays in view even when it is not one of the best.
  const times = onePerStart(hours, isCurrent);
  const shown = showAll ? times : times.filter((hour, i) => i < DAY_TIMES || isCurrent(hour));
  return (
    <>
      <h3 style={heading}>{fmtDay(date)}<DayTags late={day?.alreadyLate} mow={day?.mow} /></h3>
      {hours.length ? (
        <div role="list" aria-label={`Open times ${fmtDay(date)}`} style={gridOf(1, 8)}>
          {shown.map((hour) => (
            <TimeRow
              key={`${hour.start}-${hour.technicianId || ''}`} testId="open-hour" label={fmtHour(hour.start)}
              hour={hour} current={isCurrent(hour)} onTake={onTake}
            />
          ))}
        </div>
      ) : <div style={panel}>{empty}</div>}
      {shown.length < times.length ? (
        <button
          type="button" onClick={() => setShowAll(true)} style={moreButton}
        >
          Show more times
        </button>
      ) : null}
    </>
  );
}

function TechSelect({ techs, value, onChange }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: TEXT_SECONDARY }}>
      Tech
      <select
        aria-label="Tech" value={value} onChange={(e) => onChange(e.target.value)}
        style={{ flex: 1, minHeight: 44, fontFamily: 'inherit', fontSize: 16, color: TEXT_PRIMARY, border: `1px solid ${BORDER_STRONG}`, borderRadius: 10, background: SURFACE_PRIMARY, padding: '0 10px' }}
      >
        <option value="">Any tech</option>
        {techs.map((tech) => <option key={tech.id} value={tech.id}>{tech.name}</option>)}
      </select>
    </label>
  );
}

// The visit's own time beside the one in the fields, once they differ.
function MoveSummary({ visit, date, start }) {
  const was = String(visit?.scheduledDate || '').slice(0, 10);
  if (!was || !visit.windowStart || !date || !start) return null;
  if (was === date && sameStart(visit.windowStart, start)) return null;
  return (
    <div data-testid="move-summary" aria-live="polite" style={panel}>
      <div style={muted}>{`Now: ${fmtDay(was)}, ${fmtHour(visit.windowStart)}`}</div>
      <strong style={{ fontSize: 16, fontWeight: 700 }}>{`New: ${fmtDay(date)}, ${fmtHour(start)}`}</strong>
    </div>
  );
}

// "Every open time adds N+ min" when the nearest option is still a far one.
function farNote(days, techId) {
  const added = days.flatMap((day) => openHours(day, techId)).map((hour) => hour.detourMinutes);
  if (!added.length || !added.every((min) => Number.isFinite(min) && min > FAR_MINUTES)) return null;
  return `every open time adds ${Math.round(Math.min(...added))}+ min.`;
}

function computeView({ availability, techPick, techId, focusDate, currentDate }) {
  const days = availability.days || [];
  const techs = techsOf(days);
  const showTech = techPick && techs.length > 1;
  const activeTech = showTech && techs.some((tech) => String(tech.id) === String(techId)) ? techId : '';
  const suggestions = suggestedTimes(days, activeTech);
  const opening = dayHours(days, currentDate, activeTech).hours.length ? currentDate : suggestions[0]?.date;
  const shownDate = focusDate || opening || currentDate;
  const day = days.find((d) => d.date === shownDate);
  const { hours, empty } = dayHours(days, shownDate, activeTech);
  return {
    days, techs, showTech, activeTech, suggestions, shownDate, day, hours,
    empty: availability.stale && !day ? 'Finding open times…' : empty,
    far: farNote(days, activeTech),
    limitNote: [...suggestions, ...hours].some(isEstimate) ? availability.roadLimit : null,
  };
}

export default function OpenTimesBox({
  availability, currentDate, currentStart, currentTechnicianId, onPick, techPick = false, visit = null, style,
}) {
  const [techId, setTechId] = useState('');
  const [focusDate, setFocusDate] = useState(null);
  const lastDate = useRef(currentDate);
  // The Date field searches: a new date shows that day.
  useEffect(() => {
    if (currentDate && currentDate !== lastDate.current) setFocusDate(currentDate);
    lastDate.current = currentDate;
  }, [currentDate]);

  if (availability.openTimes?.pending) {
    return <div data-testid="open-times-box" role="status" style={{ ...card, color: TEXT_SECONDARY, ...style }}>Finding open times…</div>;
  }
  const view = computeView({ availability, techPick, techId, focusDate, currentDate });
  const isCurrent = (hour) => hour.date === currentDate && sameStart(hour.start, currentStart)
    && (!hour.technicianId || String(hour.technicianId) === String(currentTechnicianId ?? ''));
  const take = onPick && !availability.stale ? (hour) => {
    setFocusDate(hour.date);
    onPick({ ...hour, pickTech: techPick });
  } : null;

  return (
    <div data-testid="open-times-box" style={{ ...card, opacity: availability.stale ? 0.6 : 1, ...style }}>
      <MoveSummary visit={visit} date={currentDate} start={currentStart} />
      {view.showTech && <TechSelect techs={view.techs} value={view.activeTech} onChange={setTechId} />}
      {view.far && <div data-testid="far-stop-note" style={panel}><strong>Far stop:</strong>{` ${view.far}`}</div>}
      {view.suggestions.length
        ? <Suggestions hours={view.suggestions} isCurrent={isCurrent} onTake={take} />
        : <div style={panel}>No open times</div>}
      <Calendar range={availability.openTimes} days={view.days} techId={view.activeTech} shownDate={view.shownDate} onShow={setFocusDate} />
      {view.shownDate && (
        <DayTimes
          key={`${view.shownDate}-${view.activeTech}`}
          date={view.shownDate} day={view.day} hours={view.hours} empty={view.empty}
          isCurrent={isCurrent} onTake={take}
        />
      )}
      {view.limitNote ? <div data-testid="road-limit-note" style={muted}>{view.limitNote}</div> : null}
    </div>
  );
}
