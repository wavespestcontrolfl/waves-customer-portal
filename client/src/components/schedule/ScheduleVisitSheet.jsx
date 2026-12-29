// admin-ui-standard: v1
// The appointment sheet on Schedule. Opened from a "leave now" alert, it starts with the alert and what to do about it,
// as it did on Today (owner 2026-12-24).
import { useEffect, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import { buildArrivalAlertProps } from '../../pages/tech/ArrivalAlertOverlay';
import { groupServicesIntoStops, resolveAlertVisitTarget } from '../../pages/tech/routeStops';
import useWavesBridgeCall from '../../pages/tech/useWavesBridgeCall';
import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';

// The Waves line the call goes through. Unknown until read: Call stays hidden.
function useLineFor(needed) {
  const [line, setLine] = useState({ unknown: true });
  useEffect(() => {
    if (!needed) return undefined;
    let live = true;
    adminFetch('/tech/line').then((answer) => { if (live) setLine(answer); }).catch(() => {});
    return () => { live = false; };
  }, [needed]);
  return line;
}

export default function ScheduleVisitSheet({ arrival, onArrivalClosed, dayServices, offlineSnapshotAt, onEnRoute, ...sheet }) {
  const { service, adminActions, onClose, onMessage } = sheet;
  const mine = String(arrival?.payload?.visit_id || '') === String(service?.id);
  const callBridge = useWavesBridgeCall({ techLine: useLineFor(mine), request: adminFetch });
  // Nothing shows for an alert the visit has outrun (finished, on site, moved), or while the day is a saved copy.
  const target = mine ? resolveAlertVisitTarget(service.id, {
    stops: groupServicesIntoStops(dayServices || []), notices: [arrival], todayET: etDateString(), routeLive: !offlineSnapshotAt,
  }) : null;
  const closeAlert = (id) => {
    adminFetch(`/tech/notifications/${id}/dismiss`, { method: 'POST' }).catch(() => {});
    onArrivalClosed();
  };
  const arrivalAlert = buildArrivalAlertProps({
    target, isAdminRole: adminActions, callBridge, onClose, onMessage, onDismissNotice: closeAlert, onEnRoute: () => onEnRoute(service),
  });
  return (
    <>
      {/* The alert's own Message stands in for the sheet's. */}
      <MobileAppointmentDetailSheet {...sheet} arrivalAlert={arrivalAlert} callAction={arrivalAlert?.callAction}
        onMessage={arrivalAlert?.onMessage ? null : onMessage} beforeLeaving={arrivalAlert?.beforeLeaving} />
      {callBridge.confirmDialog}
    </>
  );
}
