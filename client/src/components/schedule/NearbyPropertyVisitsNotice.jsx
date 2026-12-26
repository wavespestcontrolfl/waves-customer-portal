import React from 'react';

function formatShortDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return String(ymd || '');
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

function formatArrivalRange(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}/.test(hhmm)) return 'Time TBD';
  const [h, m] = hhmm.slice(0, 5).split(':').map(Number);
  const fmt = (hr, min) => {
    const h12 = hr % 12 || 12;
    const mer = hr >= 12 ? 'PM' : 'AM';
    return min ? `${h12}:${String(min).padStart(2, '0')} ${mer}` : `${h12} ${mer}`;
  };
  return `${fmt(h, m)}–${fmt((h + 2) % 24, m)}`;
}

function matchesDateAndTech(visit, { currentDate, techMode, techId }) {
  if (!visit || !currentDate) return false;
  if (String(currentDate).slice(0, 10) !== String(visit.date).slice(0, 10)) return false;
  if (visit.technicianId && (techMode !== 'choose' || String(techId || '') !== String(visit.technicianId))) {
    return false;
  }
  return true;
}

function isAlreadyPairedWithVisit(visit, state) {
  if (!visit?.wholeHourStart) return false;
  if (!matchesDateAndTech(visit, state)) return false;
  return Boolean(state.timeChosen && String(state.currentStart || '').slice(0, 5) === visit.wholeHourStart);
}

function isSameDateOnlyMatch(visit, state) {
  if (!visit || visit.wholeHourStart) return false;
  return matchesDateAndTech(visit, state);
}

const MAX_ROWS = 2;

// One row per stop: services at the same day, hour and technician share it.
// The stop the form already matches comes first.
function stopsOf(visits, state) {
  const stops = new Map();
  for (const visit of visits) {
    const key = `${visit.date}|${visit.windowStart || ''}|${visit.technicianId || ''}`;
    if (!stops.has(key)) stops.set(key, { key, visit, services: [] });
    stops.get(key).services.push(visit.serviceType);
  }
  const matched = (stop) => (stopStatus(stop.visit, state) ? 0 : 1);
  return [...stops.values()].sort((a, b) => matched(a) - matched(b)).slice(0, MAX_ROWS);
}

function stopStatus(visit, state) {
  if (isAlreadyPairedWithVisit(visit, state)) return 'Paired';
  return isSameDateOnlyMatch(visit, state) ? 'Same day' : null;
}

function StopRow({ stop, status, disabled, onPair }) {
  const { visit } = stop;
  const when = `${formatShortDate(visit.date)}, ${formatArrivalRange(visit.windowStart)}`;
  const action = visit.wholeHourStart ? 'Pair' : 'Same day';
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>{when}</div>
        <div style={{ color: 'var(--text-secondary, #475569)' }}>{[stop.services.join(' & '), visit.technicianName].filter(Boolean).join(' · ')}</div>
      </div>
      {status ? <strong>{status}</strong> : (
        <button
          type="button"
          disabled={disabled}
          aria-label={`${action}: ${when}`}
          onClick={() => onPair?.(visit)}
          style={{
            flex: '0 0 auto', minHeight: 44, padding: '8px 16px', borderRadius: 10, border: 0, fontFamily: 'inherit', fontSize: 16, fontWeight: 600,
            background: 'var(--waves-gold, #FFD700)', color: 'var(--waves-gold-ink, #04395E)',
            cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
          }}
        >
          {action}
        </button>
      )}
    </div>
  );
}

// Other visits booked at this property within 14 days (owner 2026-12-01),
// cut to the facts and one button (owner 2026-12-24).
export default function NearbyPropertyVisitsNotice({
  visits, currentDate, currentStart, timeChosen, techMode, techId, disabled = false, onPair, style,
}) {
  if (!Array.isArray(visits) || visits.length === 0) return null;
  const state = { currentDate, currentStart, timeChosen, techMode, techId };
  return (
    <div
      data-testid="nearby-property-visits-notice"
      role="status"
      style={{
        padding: 12, borderRadius: 14, border: '1px solid var(--border-default, #d7e4ef)', background: 'var(--surface-primary, #ffffff)',
        color: 'var(--text-primary, #1b2c5b)', fontSize: 14, lineHeight: 1.45, display: 'flex', flexDirection: 'column', gap: 8, ...style,
      }}
    >
      <div style={{ fontWeight: 700 }}>Also booked here</div>
      {stopsOf(visits, state).map((stop) => (
        <StopRow key={stop.key} stop={stop} status={stopStatus(stop.visit, state)} disabled={disabled} onPair={onPair} />
      ))}
    </div>
  );
}
