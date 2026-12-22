// The open-times box (owner 2026-10-25, layout A; refreshed 2026-12-02): the
// staff time picker on New Appointment, Edit appointment, Reschedule, the
// drag-and-drop confirm and Quick Move.
//   1. Only open times: no verdict sentence and no "doesn't fit" anywhere.
//   2. One list: up to 15 dates across four weeks (first 5 shown cleanly with
//      "Show N more dates" toggle — zero clipped inner scroll box).
//   3. Responsive layout: stacked 2-line rows under 560px (no wrapped 3-line
//      dates on phones), fixed 4-column alignment at 560px+.
//   4. #1 Best row highlighted in Waves Blue (#065A8C) + one "Far stop" note
//      when every shown option adds over 30 min (no all-amber row wash).
//   5. Best / Soonest + part-of-day filter + Date field search + Tech pick.
// Warn-only: tapping a row only fills fields (onPick), never saves.

import { useEffect, useRef, useState } from 'react';
import { fmtDay, fmtHour, EstimateLegend } from './AvailabilityStrip';

const LIST_SIZE = 15;
const INITIAL_VISIBLE = 5;
const WIDE_BREAKPOINT = 560;
// A day nobody could check: a far day whose lookup failed ('unchecked'), or
// a route the engine cannot verify ('unverified': a route under way, a stop
// with no map location). Neither is a day with no open times.
const NOT_CHECKED = new Set(['unchecked', 'unverified']);
const FAR_MINUTES = 30;
// Start hours in each part of the day (owner mock 2026-10-24).
const BANDS = [
  ['any', 'Any time', null],
  ['morning', 'Morning', [8, 11]],
  ['afternoon', 'Afternoon', [12, 15]],
  ['evening', 'Evening', [16, 19]],
];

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
const byBestHour = (a, b) => tier(a) - tier(b) || rankDetour(a) - rankDetour(b) || finite(a.detourMinutes) - finite(b.detourMinutes) || a.start.localeCompare(b.start);
const byBestDate = (a, b) => mowRank(a) - mowRank(b) || tier(a) - tier(b) || rankDetour(a) - rankDetour(b) || finite(a.detourMinutes) - finite(b.detourMinutes) || a.date.localeCompare(b.date);
const bySoonestHour = (a, b) => a.start.localeCompare(b.start) || finite(a.detourMinutes) - finite(b.detourMinutes);

// What the hour adds to the day's driving. "~" marks the straight-line
// model; a number Google priced on real roads carries none.
const isEstimate = (hour) => hour.detourMinutes != null && hour.driveSource !== 'google';
export function addsPhrase(hour) {
  if (hour.detourMinutes == null) return 'drive unknown';
  return `adds ${isEstimate(hour) ? '~' : ''}${Math.max(0, Math.round(hour.detourMinutes))} min`;
}

function inBand(hour, band) {
  const range = BANDS.find(([key]) => key === band)?.[2];
  if (!range) return true;
  const h = parseInt(String(hour.start).slice(0, 2), 10);
  return h >= range[0] && h <= range[1];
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

/** The rows on screen: { rows, empty } for the all-dates list or one day. */
export function openTimesRows(days, { mode, band, techId, focusDate }) {
  const options = (day) => (day.closed ? [] : day.hours.filter((hour) => (!techId || String(hour.technicianId) === String(techId)) && inBand(hour, band)));
  if (focusDate) {
    const day = days.find((d) => d.date === focusDate);
    if (NOT_CHECKED.has(day?.status)) return { rows: [], empty: 'Could not check this day' };
    const rows = day ? [...options(day)].sort(mode === 'soonest' ? bySoonestHour : byBestHour) : [];
    return { rows, empty: 'No open times this day' };
  }
  // A last-resort day is listed only when no other day has an open time.
  const bestOf = (list) => list.map((day) => [...options(day)].sort(byBestHour)[0]).filter(Boolean);
  let picks = bestOf(days.filter((day) => !day.closed && !day.last_resort));
  if (!picks.length) picks = bestOf(days.filter((day) => !day.closed && day.last_resort));
  picks.sort(mode === 'soonest' ? (a, b) => a.date.localeCompare(b.date) : byBestDate);
  return { rows: picks.slice(0, LIST_SIZE), empty: 'No open times' };
}

// The day's booked stops already arrive after their windows: plain note on the row.
export const ALREADY_LATE_TAG = 'already late';
// The van reaches this stop more than END_OF_WINDOW_MINUTES after the hour.
export const END_OF_WINDOW_TAG = 'end of window';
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
const SURFACE_PAGE = 'var(--surface-page, #f3f7fa)';
const SURFACE_HOVER = 'var(--surface-hover, #edf5fb)';
const BORDER_SUBTLE = 'var(--border-subtle, #e6eff6)';
const BORDER_DEFAULT = 'var(--border-default, #d7e4ef)';
const BORDER_STRONG = 'var(--border-strong, #bfd2e2)';
const TEXT_PRIMARY = 'var(--text-primary, #1b2c5b)';
const TEXT_SECONDARY = 'var(--text-secondary, #475569)';
const OCEAN = 'var(--waves-ocean, var(--tf-ocean, #065a8c))';
const ICE = 'var(--waves-ice, var(--tf-ice, #e3f5fd))';
const ICE_BORDER = 'var(--waves-ice-border, var(--tf-ice-border, #b8e3fa))';
const ALERT = 'var(--waves-ring-alert, var(--tfx-red, #c8312f))';

const card = {
  borderRadius: 14, padding: 12, background: SURFACE_PRIMARY, border: `1px solid ${BORDER_DEFAULT}`,
  color: TEXT_PRIMARY, display: 'flex', flexDirection: 'column', gap: 10,
};
const segWrap = {
  display: 'grid', gridTemplateColumns: '1fr 1fr', width: '100%', gap: 4,
  background: SURFACE_PAGE, border: `1px solid ${BORDER_DEFAULT}`, borderRadius: 10, padding: 4,
};
const bandWrapStyle = (isWide) => ({
  display: 'grid',
  gridTemplateColumns: isWide ? 'repeat(4, minmax(0, 1fr))' : 'repeat(2, minmax(0, 1fr))',
  width: '100%', gap: 4,
  background: SURFACE_PAGE, border: `1px solid ${BORDER_DEFAULT}`, borderRadius: 10, padding: 4,
});
const segBtn = (on) => ({
  minHeight: 44, border: `1px solid ${on ? ICE_BORDER : 'transparent'}`, borderRadius: 8,
  fontFamily: 'inherit', fontSize: 14, fontWeight: on ? 600 : 500, cursor: 'pointer', padding: '0 8px',
  background: on ? ICE : 'transparent', color: on ? OCEAN : TEXT_SECONDARY,
});
const ghostBtn = {
  minHeight: 44, padding: '0 14px', borderRadius: 10, fontFamily: 'inherit', fontSize: 14, fontWeight: 600,
  cursor: 'pointer', border: `1px solid ${BORDER_DEFAULT}`, background: SURFACE_HOVER, color: OCEAN,
};
const listStyle = { display: 'flex', flexDirection: 'column', gap: 8 };
const noteBanner = {
  background: SURFACE_HOVER, border: `1px solid ${BORDER_DEFAULT}`, borderRadius: 10,
  padding: '8px 12px', fontSize: 14, color: TEXT_PRIMARY,
};

function rowBaseStyle({ current, isBest, takeable }) {
  const bg = current ? ICE : (isBest ? SURFACE_PRIMARY : SURFACE_HOVER);
  const borderColor = current ? ICE_BORDER : (isBest ? BORDER_STRONG : BORDER_SUBTLE);
  const leftColor = current || isBest ? OCEAN : 'transparent';
  return {
    width: '100%', textAlign: 'left', fontFamily: 'inherit', fontVariantNumeric: 'tabular-nums',
    borderRadius: 10, minHeight: 58, padding: '10px 12px',
    border: `1px solid ${borderColor}`, borderLeft: `4px solid ${leftColor}`,
    background: bg, color: TEXT_PRIMARY,
    cursor: takeable ? 'pointer' : 'default',
  };
}

function noteElements({ hour, focusDate, isBest, band }) {
  const items = [];
  if (isBest) {
    items.push(
      <span key="best" style={{ fontWeight: 700, color: OCEAN }}>
        {band === 'any' ? 'Best route' : 'Shortest in filter'}
      </span>,
    );
  }
  if (arrivesAtWindowEnd(hour)) {
    items.push(
      <span
        key="eow"
        data-testid="end-of-window-tag"
        title={`Arrives about ${fmtHour(hour.estimatedArrival)}`}
        style={{ color: TEXT_SECONDARY }}
      >
        {END_OF_WINDOW_TAG}
      </span>,
    );
  }
  if (hour.dayAlreadyLate && !focusDate) {
    items.push(
      <span key="late" data-testid="already-late-tag" style={{ color: ALERT, fontWeight: 700 }}>
        {ALREADY_LATE_TAG}
      </span>,
    );
  }
  const mowTag = !focusDate ? mowTagFor(hour.mow) : null;
  if (mowTag) {
    items.push(
      <span key="mow" data-testid="mow-day-tag" style={{ color: TEXT_SECONDARY, fontWeight: 600 }}>
        {mowTag}
      </span>,
    );
  }
  return items;
}

function joinInline(parts) {
  const out = [];
  parts.forEach((part, idx) => {
    if (idx > 0) out.push(<span key={`sep-${idx}`} aria-hidden="true"> · </span>);
    out.push(part);
  });
  return out;
}

function OpenTimeRow({ hour, focusDate, isWide, isBest, band, current, far, takeable, onTake }) {
  const notes = noteElements({ hour, focusDate, isBest, band });
  const addsColor = current || isBest ? OCEAN : TEXT_PRIMARY;
  const addsWeight = current || isBest ? 700 : 500;
  const muted = TEXT_SECONDARY;
  const common = {
    type: 'button',
    'data-testid': 'open-time-row',
    'data-far': far || undefined,
    'data-best': isBest || undefined,
    'aria-pressed': current,
    disabled: !takeable,
    onClick: () => onTake(hour),
  };

  if (isWide && !focusDate) {
    return (
      <button
        {...common}
        style={{
          ...rowBaseStyle({ current, isBest, takeable }),
          display: 'grid', gridTemplateColumns: '128px 110px minmax(0, 1fr) 124px',
          alignItems: 'center', gap: 12,
        }}
      >
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 16, fontWeight: 700, whiteSpace: 'nowrap' }}>{fmtDay(hour.date)}</span>
          {hour.technicianName ? <span style={{ display: 'block', fontSize: 14, color: muted }}>{hour.technicianName}</span> : null}
        </span>
        <span style={{ fontSize: 16, fontWeight: 700, whiteSpace: 'nowrap' }}>{fmtHour(hour.start)}</span>
        <span style={{ fontSize: 14, color: muted }}>{joinInline(notes)}</span>
        <span style={{ textAlign: 'right', fontSize: 16, fontWeight: addsWeight, color: addsColor, whiteSpace: 'nowrap' }}>
          {addsPhrase(hour)}
        </span>
      </button>
    );
  }

  const subParts = [];
  if (hour.technicianName) subParts.push(<span key="tech">{hour.technicianName}</span>);
  notes.forEach((n) => subParts.push(n));

  return (
    <button
      {...common}
      style={{
        ...rowBaseStyle({ current, isBest, takeable }),
        display: 'flex', flexDirection: 'column', gap: 2,
      }}
    >
      <span style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'baseline', gap: 12, width: '100%' }}>
        <span style={{ fontSize: 16, fontWeight: 700, whiteSpace: 'nowrap' }}>
          {focusDate ? fmtHour(hour.start) : `${fmtDay(hour.date)} · ${fmtHour(hour.start)}`}
        </span>
        <span style={{ fontSize: 16, fontWeight: addsWeight, color: addsColor, textAlign: 'right', whiteSpace: 'nowrap' }}>
          {addsPhrase(hour)}
        </span>
      </span>
      {subParts.length > 0 && (
        <span style={{ fontSize: 14, color: muted }}>{joinInline(subParts)}</span>
      )}
    </button>
  );
}

function useIsWideBox(ref) {
  const [isWide, setIsWide] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const sync = (w) => setIsWide(w >= WIDE_BREAKPOINT);
    sync(el.getBoundingClientRect?.().width || 0);
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (Number.isFinite(w)) sync(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return isWide;
}

function OpenTimesControls({ mode, setMode, band, setBand, isWide, showTech, techs, activeTech, setTechId, focusDate, focusAlreadyLate, focusMowTag, onAllDates }) {
  return (
    <>
      <div role="group" aria-label="Order" style={segWrap}>
        <button type="button" aria-pressed={mode === 'best'} style={segBtn(mode === 'best')} onClick={() => setMode('best')}>Best</button>
        <button type="button" aria-pressed={mode === 'soonest'} style={segBtn(mode === 'soonest')} onClick={() => setMode('soonest')}>Soonest</button>
      </div>
      <div role="group" aria-label="Part of the day" data-layout={isWide ? '4-col' : '2x2'} style={bandWrapStyle(isWide)}>
        {BANDS.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={band === key} style={segBtn(band === key)} onClick={() => setBand(key)}>{label}</button>
        ))}
      </div>
      {showTech && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: TEXT_SECONDARY }}>
          Tech
          <select
            aria-label="Tech"
            value={activeTech}
            onChange={(e) => setTechId(e.target.value)}
            style={{ flex: 1, minHeight: 44, fontFamily: 'inherit', fontSize: 16, color: TEXT_PRIMARY, border: `1px solid ${BORDER_STRONG}`, borderRadius: 10, background: SURFACE_PRIMARY, padding: '0 10px' }}
          >
            <option value="">Any tech</option>
            {techs.map((tech) => <option key={tech.id} value={tech.id}>{tech.name}</option>)}
          </select>
        </label>
      )}
      {focusDate && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <b style={{ fontSize: 16, fontWeight: 700, color: TEXT_PRIMARY }}>
            {fmtDay(focusDate)}
            {focusAlreadyLate ? (
              <span data-testid="already-late-tag" style={{ marginLeft: 8, fontSize: 14, fontWeight: 700, color: ALERT }}>
                {ALREADY_LATE_TAG}
              </span>
            ) : null}
            {focusMowTag ? (
              <span data-testid="mow-day-tag" style={{ marginLeft: 8, fontSize: 14, fontWeight: 600, color: TEXT_SECONDARY }}>
                {focusMowTag}
              </span>
            ) : null}
          </b>
          <button type="button" style={ghostBtn} onClick={onAllDates}>All dates</button>
        </div>
      )}
    </>
  );
}

function focusDayDetails(days, focusDate) {
  const day = focusDate ? days.find((d) => d.date === focusDate) : null;
  return { found: Boolean(day), alreadyLate: Boolean(day?.alreadyLate), mowTag: mowTagFor(day?.mow) };
}

function computeOpenTimesView({ availability, mode, band, techId, focusDate, showAll, techPick }) {
  const days = availability.days || [];
  const techs = techsOf(days);
  const showTech = techPick && techs.length > 1;
  const activeTech = showTech && techs.some((tech) => String(tech.id) === String(techId)) ? techId : '';
  const { rows, empty } = openTimesRows(days, { mode, band, techId: activeTech, focusDate });
  const visibleRows = focusDate || showAll ? rows : rows.slice(0, INITIAL_VISIBLE);
  const hiddenCount = focusDate ? 0 : Math.max(0, rows.length - INITIAL_VISIBLE);
  const allFar = rows.length > 0 && rows.every((h) => Number.isFinite(h.detourMinutes) && h.detourMinutes > FAR_MINUTES);
  const minFarAdd = allFar ? Math.max(0, Math.round(Math.min(...rows.map((h) => h.detourMinutes)))) : 0;
  const focus = focusDayDetails(days, focusDate);
  const emptyText = availability.stale && focusDate && !focus.found ? 'Finding open times…' : empty;
  return { techs, showTech, activeTech, visibleRows, hiddenCount, allFar, minFarAdd, focusAlreadyLate: focus.alreadyLate, focusMowTag: focus.mowTag, emptyText };
}

function matchesCurrentSlot(hour, { currentDate, currentStart, currentTechnicianId }) {
  return hour.date === currentDate
    && sameStart(hour.start, currentStart)
    && (!hour.technicianId || String(hour.technicianId) === String(currentTechnicianId ?? ''));
}

export default function OpenTimesBox({
  availability, currentDate, currentStart, currentTechnicianId, onPick, techPick = false, style,
}) {
  const [mode, setMode] = useState('best');
  const [band, setBand] = useState('any');
  const [techId, setTechId] = useState('');
  const [focusDate, setFocusDate] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const boxRef = useRef(null);
  const isWide = useIsWideBox(boxRef);
  const shownDate = useRef(currentDate);
  useEffect(() => {
    if (currentDate && currentDate !== shownDate.current) setFocusDate(currentDate);
    shownDate.current = currentDate;
  }, [currentDate]);

  if (availability.openTimes?.pending) {
    return (
      <div ref={boxRef} data-testid="open-times-box" role="status" style={{ ...card, color: TEXT_SECONDARY, fontSize: 14, ...style }}>
        Finding open times…
      </div>
    );
  }
  const view = computeOpenTimesView({ availability, mode, band, techId, focusDate, showAll, techPick });
  const pick = availability.stale ? undefined : onPick;
  const take = (hour) => {
    if (!pick) return;
    setFocusDate(hour.date);
    pick({ ...hour, pickTech: techPick });
  };

  return (
    <div ref={boxRef} data-testid="open-times-box" style={{ ...card, fontSize: 14, opacity: availability.stale ? 0.6 : 1, ...style }}>
      <OpenTimesControls
        mode={mode} setMode={setMode} band={band} setBand={setBand} isWide={isWide}
        showTech={view.showTech} techs={view.techs} activeTech={view.activeTech} setTechId={setTechId}
        focusDate={focusDate} focusAlreadyLate={view.focusAlreadyLate} focusMowTag={view.focusMowTag} onAllDates={() => setFocusDate(null)}
      />
      {view.allFar && (
        <div data-testid="far-stop-note" style={noteBanner}>
          <strong>Far stop:</strong>{' '}
          {`every open time shown adds ${view.minFarAdd}+ min. Blue marks the shortest route.`}
        </div>
      )}
      <div role="list" aria-label={focusDate ? `Open times ${fmtDay(focusDate)}` : 'Open dates'} style={listStyle}>
        {view.visibleRows.length ? view.visibleRows.map((hour, idx) => {
          const current = matchesCurrentSlot(hour, { currentDate, currentStart, currentTechnicianId });
          const far = Number.isFinite(hour.detourMinutes) && hour.detourMinutes > FAR_MINUTES;
          const isBest = !focusDate && mode === 'best' && idx === 0 && !current && !hour.mow;
          return (
            <div role="listitem" key={`${hour.date}-${hour.start}-${hour.technicianId || ''}`}>
              <OpenTimeRow
                hour={hour} focusDate={focusDate} isWide={isWide} isBest={isBest} band={band}
                current={current} far={far} takeable={!!pick && !current} onTake={take}
              />
            </div>
          );
        }) : (
          <div role="listitem" style={{ minHeight: 48, display: 'flex', alignItems: 'center', padding: '0 14px', borderRadius: 10, background: SURFACE_HOVER, color: TEXT_SECONDARY }}>
            {view.emptyText}
          </div>
        )}
      </div>
      {view.hiddenCount > 0 && (
        <button
          type="button"
          data-testid="open-times-toggle-more"
          style={{ ...ghostBtn, width: '100%' }}
          onClick={() => setShowAll((prev) => !prev)}
        >
          {showAll ? 'Show fewer dates' : `Show ${view.hiddenCount} more dates`}
        </button>
      )}
      {view.visibleRows.some(isEstimate) ? <EstimateLegend roadLimit={availability.roadLimit} /> : null}
    </div>
  );
}
