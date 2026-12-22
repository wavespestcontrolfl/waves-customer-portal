function minutesOf(hhmm) {
  const m = typeof hhmm === 'string' ? hhmm.match(/^(\d{1,2}):(\d{2})/) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Prefer the planned minutes, then the stored window (the DB's
// estimated_duration_minutes column is often null), then 30.
export function effectiveDuration(svc) {
  if (svc?.estimatedDuration && svc.estimatedDuration > 0) return svc.estimatedDuration;
  const start = minutesOf(svc?.windowStart);
  const end = minutesOf(svc?.windowEnd);
  if (start != null && end != null && end > start) return end - start;
  return 30;
}

// Totals for a loaded range of days, shared by the desktop grid and the phone
// week list so both show the same numbers. startDate and dayCount let the page
// reject totals that belong to a range it has already left.
// A visit without a price adds 0: a placeholder would inflate the revenue.
export function rangeTotals({ startDate, dayCount, services }) {
  const totalCount = services.length;
  const completedCount = services.filter((s) => s.status === 'completed').length;
  const skippedCount = services.filter((s) => s.status === 'skipped').length;
  const minutes = (rows) => rows.reduce((sum, s) => sum + effectiveDuration(s), 0);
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
