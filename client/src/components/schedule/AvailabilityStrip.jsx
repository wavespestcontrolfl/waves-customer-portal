// Availability picker wrapper under an admin date/time picker (useBestTimes).
// Draws the open-times box (layout A: only open times, no verdict). Warn-only:
// picking a row only fills fields (onPick), never submits, and no consumer
// disables a save on this data. Renders nothing without an availability answer.

import OpenTimesBox from './OpenTimesBox';

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseYmd(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtHour(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return hhmm || '';
  const h = parseInt(m[1], 10);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${m[2] === '00' ? h12 : `${h12}:${m[2]}`} ${h >= 12 ? 'PM' : 'AM'}`;
}

export function fmtDay(ymd) {
  const d = parseYmd(ymd);
  return d ? `${DOW[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${d.getUTCDate()}` : String(ymd || '');
}

/** True when the open-times box (or its pending/stale state) covers the route
 *  warning, so a consumer drops the slot-check's route warning instead of
 *  showing "doesn't fit"; the double-booking notice stays. */
export function stripCoversRouteWarning(availability) {
  return Boolean(availability?.stale || availability?.openTimes);
}

export const noticeCardStyle = {
  borderRadius: 6, padding: 12, lineHeight: 1.5, background: '#FAFAFA', border: '0.5px solid #D4D4D8',
};
export const noticeDotStyle = { flex: '0 0 auto', width: 6, height: 6, marginTop: 8, borderRadius: '50%' };

export default function AvailabilityStrip({ availability, currentDate, currentStart, currentTechnicianId, onPick, style, techPick = false }) {
  if (!availability?.openTimes) return null;
  return (
    <OpenTimesBox
      availability={availability}
      currentDate={currentDate}
      currentStart={currentStart}
      currentTechnicianId={currentTechnicianId}
      onPick={onPick}
      techPick={techPick}
      style={style}
    />
  );
}

// The "~" legend. When Google road times are stopped by a spending limit the
// server says so (`roadLimit`), and the one line sits under the legend. No
// line = the legend alone.
export function EstimateLegend({ roadLimit }) {
  const legend = <div style={{ color: 'var(--text-secondary, #475569)' }}>~ = straight-line estimate, not a road time.</div>;
  if (!roadLimit) return legend;
  return (
    <div>
      {legend}
      <div data-testid="road-limit-note" style={{ color: 'var(--text-secondary, #475569)' }}>{roadLimit}</div>
    </div>
  );
}
