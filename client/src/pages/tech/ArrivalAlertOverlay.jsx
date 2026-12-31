import ActionSlider from '../../components/admin/ActionSlider';
import { Dialog, DialogBody } from '../../components/ui/Dialog';
import arrivalAlertTitle from '../../components/schedule/arrivalAlertTitle';
import { buildScheduleMessageTarget } from '../../components/schedule/customerMessageHref';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { visitCall } from '../../components/schedule/visitCall';
import { formatETTime } from '../../lib/timezone';
import { findStopMember, findTrackingNoticeForVisit, resolveAlertVisitTarget, serviceWindowLabel } from './routeStops';

// "Arrive by 2:00 PM · 12 min drive": the drive from the truck, as the server read it with the alert. Left out when unknown.
function leaveNowWhen(service, notice) {
  const minutes = notice.visits?.find((visit) => String(visit.id) === String(service.id))?.driveMinutes;
  const arriveBy = `Arrive by ${formatETTime(notice.payload.promised_window.end_at)}`;
  return minutes > 0 ? `${arriveBy} · ${minutes} min drive` : arriveBy;
}

function alertSummaryMeta(service, notice, canEnRoute) {
  const p = notice?.payload || {};
  const title = arrivalAlertTitle(p);
  const leaveNow = title === 'Leave now';
  return {
    title,
    customerName: service.customerName || service.customer_name || '',
    address: service.address || '',
    when: leaveNow ? leaveNowWhen(service, notice) : p.when || serviceWindowLabel(service) || '',
    mapHref: service.address ? stopDirectionsHref(service) : null,
    // Not on the way yet: finishing the visit waits until they are.
    beforeLeaving: leaveNow && Boolean(canEnRoute),
  };
}

export function buildArrivalAlertProps({ target, isAdminRole, onClose, onQuickMove, onMessage, onEnRoute, onDismissNotice }) {
  if (!target || target.status !== 'ready') return null;
  const { service, notice, canEnRoute } = target;
  const meta = alertSummaryMeta(service, notice, canEnRoute);
  const canMessage = Boolean(buildScheduleMessageTarget(service, isAdminRole));
  return {
    ...meta,
    onCall: visitCall(service, isAdminRole),
    // Without its own Move, the sheet's Move is used (ArrivalAlertHeader `onMoveHere`).
    onQuickMove: onQuickMove ? () => { onClose(); onQuickMove(service, 'running_late'); } : null,
    onMessage: canMessage ? () => { onClose(); onMessage(service); } : null,
    onEnRoute: canEnRoute ? () => { onClose(); onEnRoute(service.id); } : null,
    // The visit stays open under the alert.
    onDismissAlert: notice && onDismissNotice ? () => onDismissNotice(notice.id) : null,
  };
}

const firstText = (...vals) => vals.find(Boolean) || '';

function readOnlySummary(target) {
  const p = target?.notice?.payload || {};
  const s = target?.service || {};
  return [
    firstText(p.customer_full_name, p.customer_name, s.customerName, s.customer_name),
    firstText(p.service_type, s.serviceTypeDisplay, s.serviceType, s.service_type),
    firstText(p.when, serviceWindowLabel(s)),
  ].filter(Boolean).join(' · ');
}

function readOnlyCopy({ loading, feedError, target }) {
  if (loading) return { title: 'Loading arrival alert…', body: 'Checking today’s live schedule before showing any actions.', testId: 'arrival-alert-missing-sheet' };
  if (feedError && target?.status === 'stale') {
    return { title: 'Could not verify arrival alert', body: target.reasonLabel, testId: 'arrival-alert-error' };
  }
  if (target?.status === 'stale') return { title: 'Arrival alert no longer actionable', body: target.reasonLabel, testId: 'arrival-alert-stale' };
  return { title: 'Visit no longer on today’s route', body: 'This visit may have moved to another day, been reassigned, or already wrapped up. No changes were made.', testId: 'arrival-alert-missing-sheet' };
}

function ReadOnlySheetActions({ loading, feedError, isAdminRole, notice, onClose, onRetry, onDismissNotice, onOpenDispatch }) {
  const retry = !loading && feedError && onRetry;
  const acknowledge = !loading && !feedError && notice && onDismissNotice;
  const dispatch = !loading && isAdminRole && onOpenDispatch;
  const actions = [
    { key: 'back', label: 'Back', density: 'touch', quiet: true, onClick: onClose },
    retry && { key: 'retry', label: 'Retry', density: 'touch', onClick: onRetry },
    acknowledge && {
      key: 'acknowledge', label: 'Done', density: 'touch',
      onClick: () => { onDismissNotice(notice.id); onClose(); },
    },
    dispatch && {
      key: 'dispatch', label: 'Dispatch', density: 'touch', quiet: Boolean(retry || acknowledge),
      onClick: () => { onClose(); onOpenDispatch(); },
    },
  ].filter(Boolean);
  return (
    <ActionSlider
      label="Arrival alert actions"
      actions={actions}
      className={actions.length === 2
        ? 'max-md:!grid max-md:grid-cols-2 max-md:!items-stretch [&>button]:px-2'
        : 'u-scroll-strip [&>button]:px-2'}
    />
  );
}

export function ReadOnlyAlertVisitSheet({ target, isAdminRole, loading, feedError = false, onClose, onRetry, onDismissNotice, onOpenDispatch }) {
  if (typeof document === 'undefined') return null;
  const summary = readOnlySummary(target);
  const { title, body, testId } = readOnlyCopy({ loading, feedError, target });
  return (
    <Dialog open size="sm" layer={1000} onClose={onClose} aria-label="Arrival alert status">
      <DialogBody data-testid={testId}>
        <h2 className="m-0 text-18 font-bold text-[color:var(--text-primary)]">{title}</h2>
        {summary && <div className="text-ink-secondary mt-1 text-14 [overflow-wrap:anywhere]">{summary}</div>}
        <p role="status" className="text-[color:var(--text-primary)] mt-3 mb-4 text-16">{body}</p>
        <ReadOnlySheetActions loading={loading} feedError={feedError} isAdminRole={isAdminRole} notice={target?.notice} onClose={onClose} onRetry={onRetry} onDismissNotice={onDismissNotice} onOpenDispatch={onOpenDispatch} />
      </DialogBody>
    </Dialog>
  );
}

export function resolveActiveAlertSheet({ detailService, pinnedAlertService, alertTarget, stops, notices, todayET, routeLive, feedLive = true, routePending }) {
  const readyAlertFor = (visitId) => {
    const res = visitId ? resolveAlertVisitTarget(visitId, { stops, notices, todayET, routeLive, feedLive, pending: routePending }) : null;
    return res?.status === 'ready' ? res : null;
  };
  const activeSheetService = detailService || (alertTarget?.status === 'ready' ? alertTarget.service : pinnedAlertService);
  const activeSheetStop = activeSheetService ? findStopMember(stops, activeSheetService.id)?.stop : null;
  const activeSheetAlertTarget = detailService
    ? (findTrackingNoticeForVisit(notices, detailService.id)
      ? resolveAlertVisitTarget(detailService.id, { stops, notices, todayET, routeLive, feedLive, pending: routePending })
      : null)
    : alertTarget;
  return { readyAlertFor, activeSheetService, activeSheetStop, activeSheetAlertTarget };
}

