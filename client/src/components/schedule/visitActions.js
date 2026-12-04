// Which visits offer Cancel appointment and Reschedule: the appointment sheet, office sidebar and phone stop menu
// (owner 2026-12-03) share these rules. Cancel is office-only: the status route refuses a technician's cancel.
const ACTIVE_VISIT_STATUSES = new Set(['en_route', 'on_site', 'pending', 'confirmed', 'rescheduled']);
const UNMOVABLE_VISIT_STATUSES = new Set(['completed', 'skipped', 'cancelled', 'no_show']);

const statusOf = (service) => String(service?.status || '').toLowerCase();

export function cancelPermissionsFor(service, adminActions) {
  return {
    canCancelSeries: Boolean(adminActions && (service?.isRecurring || service?.recurringPattern)),
    canCancelVisit: Boolean(adminActions && ACTIVE_VISIT_STATUSES.has(statusOf(service))),
  };
}

// No office-review clause: #3361 removed the pending AI-booking hold; gating on source_action would hide a good move.
export function canRescheduleVisit(service) {
  return !UNMOVABLE_VISIT_STATUSES.has(statusOf(service));
}
