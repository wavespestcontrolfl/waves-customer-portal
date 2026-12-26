// Which visits offer Cancel appointment and Reschedule: the appointment sheet, office sidebar and phone stop menu
// (owner 2026-12-03) share these rules. Cancel is office-only: the status route refuses a technician's cancel.
const ACTIVE_VISIT_STATUSES = new Set(['en_route', 'on_site', 'pending', 'confirmed', 'rescheduled']);
const UNMOVABLE_VISIT_STATUSES = new Set(['completed', 'skipped', 'cancelled', 'no_show']);

const statusOf = (service) => String(service?.status || '').toLowerCase();

// The office, or a technician while GATE_TECH_CANCEL_VISITS is on (the day view's techCancelVisits).
export function cancelPermissionsFor(service, office, techCancelVisits) {
  const mayCancel = Boolean(office || techCancelVisits);
  return {
    mayCancel,
    canCancelSeries: Boolean(mayCancel && (service?.isRecurring || service?.recurringPattern)),
    canCancelVisit: Boolean(mayCancel && ACTIVE_VISIT_STATUSES.has(statusOf(service))),
  };
}

// No office-review clause: #3361 removed the pending AI-booking hold; gating on source_action would hide a good move.
export function canRescheduleVisit(service) {
  return !UNMOVABLE_VISIT_STATUSES.has(statusOf(service));
}

// A quick link can only open the move form for the exact live day and visit.
// Normal appointment links, stale data and read-only snapshots open details.
export function canOpenMoveLink(visit, { moveId, targetDate, dataDate, isAdminRole, offlineSnapshotAt, hasScheduleError, online }) {
  if (!visit || !isAdminRole || offlineSnapshotAt || hasScheduleError || online === false) return false;
  return Boolean(targetDate && targetDate === dataDate && moveId === String(visit.id) && canRescheduleVisit(visit));
}

export function canMarkEnRoute(service) {
  return ['pending', 'confirmed', 'rescheduled'].includes(service?.status);
}

// A stop under way looks like the rest (owner 2026-12-24). Keep assignment and recovery tools exposed for stops that need attention.
export function compactDayStop(service, date) {
  return Boolean(service?.id && service.technicianId && service.technicianName && service.customerName?.trim()
    && service.scheduledDate === date
    && (canMarkEnRoute(service) || ['en_route', 'on_site'].includes(service.status)));
}

export function scheduleDayUrl(date) {
  return `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}`;
}

// Always re-open the stop on its scheduled day. The schedule resolves the
// current record before it offers any action.
export function appointmentUrl(id, scheduledDate) {
  return `${scheduleDayUrl(String(scheduledDate).slice(0, 10))}&appointment=${encodeURIComponent(id)}`;
}

// Opens the visit's own finish form on its scheduled day. `minutes` fills in its time on site.
export function finishVisitUrl(id, scheduledDate, minutes = null) {
  return `${scheduleDayUrl(String(scheduledDate).slice(0, 10))}&completeService=${encodeURIComponent(id)}&completeSheet=1${minutes ? `&onSiteMinutes=${minutes}` : ''}`;
}
