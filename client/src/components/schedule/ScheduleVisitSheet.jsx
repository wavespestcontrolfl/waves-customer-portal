// admin-ui-standard: v1
// The appointment sheet on Schedule. Opened from a "leave now" alert, it starts with the alert and what to do about it,
// as it did on Today (owner 2026-12-24).
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import { buildArrivalAlertProps } from '../../pages/tech/ArrivalAlertOverlay';
import { groupServicesIntoStops, resolveAlertVisitTarget } from '../../pages/tech/routeStops';
import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';

export default function ScheduleVisitSheet({ arrival, onArrivalClosed, dayServices, offlineSnapshotAt, onEnRoute, ...sheet }) {
  const { service, adminActions, onClose, onMessage } = sheet;
  const mine = String(arrival?.payload?.visit_id || '') === String(service?.id);
  // Nothing shows for an alert the visit has outrun (finished, on site, moved), or while the day is a saved copy.
  const target = mine ? resolveAlertVisitTarget(service.id, {
    stops: groupServicesIntoStops(dayServices || []), notices: [arrival], todayET: etDateString(), routeLive: !offlineSnapshotAt,
  }) : null;
  const closeAlert = (id) => {
    adminFetch(`/tech/notifications/${id}/dismiss`, { method: 'POST' }).catch(() => {});
    onArrivalClosed();
  };
  const arrivalAlert = buildArrivalAlertProps({
    target, isAdminRole: adminActions, onClose, onMessage, onDismissNotice: closeAlert, onEnRoute: () => onEnRoute(service),
  });
  // The alert's own Message stands in for the sheet's.
  return <MobileAppointmentDetailSheet {...sheet} arrivalAlert={arrivalAlert} onMessage={arrivalAlert?.onMessage ? null : onMessage} beforeLeaving={arrivalAlert?.beforeLeaving} />;
}
