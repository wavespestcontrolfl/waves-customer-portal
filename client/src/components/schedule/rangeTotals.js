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

// Totals for a loaded range of days, shared by the desktop grid and the phone
// week list so both show the same numbers. startDate and dayCount let the page
// reject totals that belong to a range it has already left.
// A visit without a price adds 0: a placeholder would inflate the revenue.
export function rangeTotals({ startDate, dayCount, services, minutesOf = effectiveDuration }) {
  const totalCount = services.length;
  const completedCount = services.filter((s) => s.status === 'completed').length;
  const skippedCount = services.filter((s) => s.status === 'skipped').length;
  const minutes = (rows) => rows.reduce((sum, s) => sum + minutesOf(s), 0);
  return {
    startDate,
    dayCount,
    totalCount,
    completedCount,
    skippedCount,
    remainingCount: totalCount - completedCount - skippedCount,
    revenue: services.reduce((sum, s) => sum + (typeof s.estimatedPrice === 'number' ? s.estimatedPrice : 0), 0),
    totalMin: minutes(services),
    remainingMin: minutes(services.filter((s) => s.status !== 'completed' && s.status !== 'skipped')),
    isSingleDay: dayCount === 1,
    services,
  };
}

export function workLabel(minutes) {
  const rest = minutes % 60;
  return `~${Math.floor(minutes / 60)}h${rest > 0 ? ` ${rest}m` : ''} total`;
}
