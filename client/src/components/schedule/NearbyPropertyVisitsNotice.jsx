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

export function isAlreadyPairedWithVisit(visit, { currentDate, currentStart, timeChosen, techMode, techId }) {
  if (!visit || !currentDate) return false;
  if (String(currentDate).slice(0, 10) !== String(visit.date).slice(0, 10)) return false;
  if (visit.wholeHourStart) {
    if (!timeChosen || String(currentStart || '').slice(0, 5) !== visit.wholeHourStart) return false;
  }
  if (visit.technicianId && (techMode !== 'choose' || String(techId || '') !== String(visit.technicianId))) {
    return false;
  }
  return true;
}

export default function NearbyPropertyVisitsNotice({
  visits,
  currentDate,
  currentStart,
  timeChosen,
  techMode,
  techId,
  disabled = false,
  onPair,
  style,
}) {
  if (!Array.isArray(visits) || visits.length === 0) return null;
  const pairedVisit = visits.find((v) => isAlreadyPairedWithVisit(v, { currentDate, currentStart, timeChosen, techMode, techId }));
  const primary = pairedVisit || visits[0];
  const extraCount = visits.length - 1;
  const techLabel = primary.technicianName ? ` · ${primary.technicianName}` : '';
  const windowLabel = primary.windowStart ? ` (${formatArrivalRange(primary.windowStart)})` : '';

  if (pairedVisit) {
    return (
      <div
        data-testid="nearby-property-visits-notice"
        role="status"
        style={{
          padding: '10px 12px',
          borderRadius: 6,
          border: '1px solid #BBF7D0',
          background: '#F0FDF4',
          color: '#166534',
          fontSize: 13,
          lineHeight: 1.45,
          ...style,
        }}
      >
        <strong>Paired at same arrival hour</strong>
        {' — '}
        {primary.serviceType} on {formatShortDate(primary.date)}
        {windowLabel}
        {techLabel}
        . Separate visits &amp; invoices; one arrival reminder.
      </div>
    );
  }

  return (
    <div
      data-testid="nearby-property-visits-notice"
      role="status"
      style={{
        padding: '10px 12px',
        borderRadius: 6,
        border: '1px solid #FDE68A',
        background: '#FFFBEB',
        color: '#92400E',
        fontSize: 13,
        lineHeight: 1.45,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        ...style,
      }}
    >
      <div>
        <strong>Already visiting this property within 14 days</strong>
        {' — '}
        {primary.serviceType} on {formatShortDate(primary.date)}
        {windowLabel}
        {techLabel}
        {extraCount > 0 ? ` (+${extraCount} more nearby)` : ''}
        . Pair at the same arrival hour to save a return trip and send one reminder.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {visits.slice(0, 2).map((visit) => (
          <button
            key={visit.id}
            type="button"
            disabled={disabled}
            onClick={() => onPair?.(visit)}
            style={{
              minHeight: 36,
              padding: '6px 12px',
              borderRadius: 6,
              border: '1px solid #D97706',
              background: '#FFFFFF',
              color: '#92400E',
              fontSize: 13,
              fontWeight: 600,
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.5 : 1,
            }}
          >
            {visit.wholeHourStart
              ? `Pair at same arrival hour (${formatShortDate(visit.date)}, ${formatArrivalRange(visit.wholeHourStart)})`
              : `Use same date (${formatShortDate(visit.date)})`}
          </button>
        ))}
      </div>
    </div>
  );
}
