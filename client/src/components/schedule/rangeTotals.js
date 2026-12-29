import { NOT_OCCUPYING } from './openHours';

function clockMinutes(hhmm) {
  const m = typeof hhmm === 'string' ? hhmm.match(/^(\d{1,2}):(\d{2})/) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Prefer the planned minutes, then the stored window (the DB's
// estimated_duration_minutes column is often null), then 30.
export function effectiveDuration(svc) {
  if (svc?.estimatedDuration && svc.estimatedDuration > 0) return svc.estimatedDuration;
  const start = clockMinutes(svc?.windowStart);
  const end = clockMinutes(svc?.windowEnd);
  if (start != null && end != null && end > start) return end - start;
  return 30;
}

// Planned minutes only: a visit without them adds 0.
export const plannedMinutes = (svc) => (typeof svc.estimatedDuration === 'number' ? svc.estimatedDuration : 0);

// Totals for a loaded range of days. startDate and dayCount let the page
// reject totals that belong to a range it has already left.
// A visit without a price adds 0: a placeholder would inflate the revenue.
// A skipped visit is not work for the day, so no total counts it (owner 2026-12-29).
export function rangeTotals({ startDate, dayCount, services: loaded, minutesOf = effectiveDuration }) {
  const services = loaded.filter((s) => s.status !== 'skipped');
  const totalCount = services.length;
  const completedCount = services.filter((s) => s.status === 'completed').length;
  return {
    startDate,
    dayCount,
    totalCount,
    completedCount,
    // A no-show visit is neither done nor left, as on the phone.
    remainingCount: services.filter((s) => !NOT_OCCUPYING.has(s.status)).length,
    revenue: services.reduce((sum, s) => sum + (typeof s.estimatedPrice === 'number' ? s.estimatedPrice : 0), 0),
    totalMin: services.reduce((sum, s) => sum + minutesOf(s), 0),
    isSingleDay: dayCount === 1,
    services,
  };
}

export function workLabel(minutes) {
  const rest = minutes % 60;
  return `~${Math.floor(minutes / 60)}h${rest > 0 ? ` ${rest}m` : ''} total`;
}
