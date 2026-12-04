// Which visits offer Cancel appointment and Reschedule. The appointment sheet's cancel panel, the office sidebar's
// Reschedule button and the phone stop menu (owner 2026-12-03) read these rules, so the menu never offers an action
// the visit's own screen would not show. Cancel is office-only: the status route refuses a technician's cancel.
const ACTIVE_VISIT_STATUSES = new Set(['en_route', 'on_site', 'pending', 'confirmed', 'rescheduled']);
const UNMOVABLE_VISIT_STATUSES = new Set(['completed', 'skipped', 'cancelled', 'no_show']);

const statusOf = (service) => String(service?.status || '').toLowerCase();

export function cancelPermissionsFor(service, adminActions) {
  return {
    canCancelSeries: Boolean(adminActions && (service?.isRecurring || service?.recurringPattern)),
    canCancelVisit: Boolean(adminActions && ACTIVE_VISIT_STATUSES.has(statusOf(service))),
  };
}

// No office-review clause: the dispatch route no longer 409s a pending AI-created booking (#3361 removed the hold
// end to end), so gating on source_action would hide a reschedule that now succeeds.
export function canRescheduleVisit(service) {
  return !UNMOVABLE_VISIT_STATUSES.has(statusOf(service));
}
