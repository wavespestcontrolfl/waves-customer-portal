import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { etDateString } from '../../lib/timezone';
import { blockOfflineEnRoute } from '../../pages/admin/dispatchOfflineSupport';
import useWavesBridgeCall from '../../pages/tech/useWavesBridgeCall';
import { useCustomerSms } from '../admin/customer360/CustomerSmsPanel';
import { buildScheduleMessageTarget } from '../schedule/customerMessageHref';
import { confirmEnRouteWithOpenOnSiteStop } from '../schedule/DispatchStagedHoldStrip';
import RainOutSheet from '../schedule/RainOutSheet';
import { appointmentUrl, canMarkEnRoute, canRescheduleVisit, finishVisitUrl, scheduleDayUrl } from '../schedule/visitActions';

const CLOCK_PAGES = new Set(['/admin/today', '/admin/schedule', '/admin/dispatch']);

const readDay = (request, date) => request(`/admin/schedule?date=${encodeURIComponent(date)}`);
const inDay = (day, id) => (day?.services || []).find((s) => String(s.id) === String(id)) || null;

// The Map link for a visit. The schedule knows the community gate a visitor may use, so the link waits for that
// read: a plain address can lead to a residents-only gate. A failed read falls back to the address.
export function useVisitDirections(visit, request) {
  const [href, setHref] = useState(null);
  const { id, date, address } = visit || {};
  useEffect(() => {
    setHref(null);
    if (!id || !address) return undefined;
    let live = true;
    readDay(request, date).then((day) => inDay(day, id)).catch(() => null)
      .then((service) => { if (live) setHref(stopDirectionsHref(service?.address ? service : { address })); });
    return () => { live = false; };
  }, [id, date, address, request]);
  return href;
}

// Quick Move for the visit an alert names. The schedule under the alerts is read again once the visit moved.
function useQuickMoveSheet(onVisitMoved) {
  const [move, setMove] = useState(null);
  const moved = useRef(false);
  const close = () => {
    setMove(null);
    if (moved.current) { onVisitMoved?.(); move?.onMoved?.(); }
    moved.current = false;
  };
  const sheet = move && (
    <RainOutSheet service={move.service} initialReason={move.reason} allowRouteScope={false} onClose={close}
      onDone={(result) => {
        moved.current = result?.movedCount > 0;
        // The sheet stays open to say what went wrong; closing it then refreshes the schedule.
        if (!result?.failedCount && !result?.notTexted && !result?.overlapCount) close();
      }} />
  );
  return [setMove, sheet];
}

/**
 * The buttons an alert can offer. Each maker returns { key, label, run }, or nothing when it cannot work for that visit,
 * so a card lists what it wants and shows what is left. `visit` comes from the feed (server tech-notice-visits.js).
 * Today passes its own `onQuickMove` and `onEnRoute`, which know its route; elsewhere they work as on Schedule.
 */
export default function useNoticeActions({ techLine, request, onVisitMoved, onChanged, onQuickMove, onEnRoute }) {
  const navigate = useNavigate();
  const openMessages = useCustomerSms();
  const bridge = useWavesBridgeCall({ techLine, request });
  const [, confirmDialog, confirm] = useLockedConfirm();
  const [setMove, moveSheet] = useQuickMoveSheet(onVisitMoved);

  const markEnRoute = useCallback(async (visit) => {
    if (blockOfflineEnRoute(confirm)) return;
    const day = await readDay(request, visit.date);
    const service = inDay(day, visit.id);
    if (!canMarkEnRoute(service)) throw new Error('This visit changed. Open it to see where it stands.');
    if (!(await confirmEnRouteWithOpenOnSiteStop(day, service, confirm))) return;
    // The feed holds only this person's own visits, so this is Today's route: it moves their other visits in that driveway too.
    await request(`/tech/services/${visit.id}/en-route`, { method: 'POST' });
    onVisitMoved?.();
    onChanged?.();
  }, [request, confirm, onVisitMoved, onChanged]);

  const go = (key, label, url) => ({ key, label, run: () => navigate(url) });
  const actions = {
    open: (visit) => visit && go('open', 'Open', appointmentUrl(visit.id, visit.date)),
    finish: (visit) => visit && visit.status !== 'completed' && go('finish', 'Finish', finishVisitUrl(visit.id, visit.date)),
    closeOut: (visit, minutes) => visit && go('close-out', 'Close out', finishVisitUrl(visit.id, visit.date, minutes)),
    messages: () => go('messages', 'Messages', '/admin/communications'),
    scoreboard: () => go('scoreboard', 'Scoreboard', '/admin/dispatch?tab=scoreboard'),
    // Today and Schedule show the clock themselves.
    clock: () => !CLOCK_PAGES.has(window.location.pathname) && go('clock', 'Clock', '/admin/dispatch?tab=schedule'),
    day: (date) => ({ key: 'day', label: 'Schedule', run: () => {
      navigate(scheduleDayUrl(date || etDateString()));
      // The alerts sit above the schedule, which may already show that day.
      document.querySelector('[aria-label="Schedule content"]')?.scrollIntoView?.({ behavior: 'smooth' });
    } }),
    map: (visit, href) => visit?.address && { key: 'map', label: 'Map', disabled: !href, run: () => { window.open(href, '_blank', 'noopener,noreferrer'); } },
    message: (visit) => {
      const target = openMessages && buildScheduleMessageTarget(visit, false);
      return target && { key: 'message', label: 'Message', run: () => openMessages(target.customer, {
        layout: 'sheet', subtitle: target.subtitle,
      }) };
    },
    call: (visit) => {
      const call = bridge.forService(visit);
      return call.canCall && { key: 'call', label: 'Call', disabled: call.busy, run: call.onCall };
    },
    quickMove: (visit, reason, onMoved) => visit && canRescheduleVisit(visit) && visit.status !== 'on_site' && {
      key: 'move', label: 'Move', run: () => (onQuickMove
        ? onQuickMove(visit, reason)
        : setMove({ service: { id: visit.id, customerName: visit.customerName }, reason, onMoved })),
    },
    enRoute: (visit) => visit && visit.date === etDateString() && canMarkEnRoute(visit) && {
      key: 'enroute', label: 'En route', run: () => (onEnRoute ? onEnRoute(visit) : markEnRoute(visit)),
    },
  };
  const callNote = (visit) => { const { note, error } = bridge.forService(visit); return { note, error }; };
  return { actions, callNote, dialogs: <>{confirmDialog}{bridge.confirmDialog}{moveSheet}</> };
}
