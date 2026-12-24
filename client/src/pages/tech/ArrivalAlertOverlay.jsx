// Pop-over read-only stale/missing recovery sheet + state/UI helpers for Actionable Arrival Alerts (owner 2026-12-19).
import { useCallback, useEffect, useRef, useState } from 'react';
import ActionSlider from '../../components/admin/ActionSlider';
import { Button } from '../../components/ui/Button';
import { Dialog, DialogBody } from '../../components/ui/Dialog';
import arrivalAlertTitle from '../../components/schedule/arrivalAlertTitle';
import { buildScheduleMessageTarget } from '../../components/schedule/customerMessageHref';
import MobileAppointmentDetailSheet from '../../components/schedule/MobileAppointmentDetailSheet';
import { findStopMember, findTrackingNoticeForVisit, isStoredVisitGroupService, resolveAlertVisitTarget, serviceWindowLabel } from './routeStops';

function alertSummaryMeta(service, notice) {
  const p = notice?.payload || {};
  return {
    title: arrivalAlertTitle(p),
    stage: Number(p.stage) === 2 ? 2 : 1,
    serviceType: p.service_type || service.serviceTypeDisplay || service.serviceType || service.service_type || 'Service',
    when: p.when || serviceWindowLabel(service) || '',
  };
}

export function buildArrivalAlertProps({ target, isAdminRole, callBridge, onClose, onQuickMove, onMessage, onEnRoute, onOpenFullStop, onDismissNotice }) {
  if (!target || target.status !== 'ready') return null;
  const { stop, service, notice, canEnRoute } = target;
  const meta = alertSummaryMeta(service, notice);
  const dismissNotice = notice && onDismissNotice ? () => onDismissNotice(notice.id) : null;
  const canMessage = Boolean(buildScheduleMessageTarget(service, isAdminRole));
  return {
    ...meta,
    callAction: callBridge.forService(service),
    // Without its own Move, the sheet's Move is used (ArrivalAlertHeader `onMoveHere`).
    onQuickMove: onQuickMove ? () => { onClose(); onQuickMove(service, 'running_late'); } : null,
    onMessage: canMessage ? () => { onClose(); onMessage(service); } : null,
    onEnRoute: canEnRoute ? () => { onClose(); onEnRoute(service.id); } : null,
    onOpenFullStop: onOpenFullStop ? () => { onClose(); onOpenFullStop(stop, service); } : null,
    onDismissAlert: dismissNotice ? () => { dismissNotice(); onClose(); } : null,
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

export function useTrackingFeedState(alertVisitId, detailService, refreshSchedule = null) {
  const [trackingFeed, setTrackingFeed] = useState({ notices: [], dismiss: null, loaded: false, error: false, refresh: null });
  const [alertFeedPending, setAlertFeedPending] = useState(false);
  const [pinnedAlertService, setPinnedAlertService] = useState(null);
  const detailRef = useRef(detailService);
  detailRef.current = detailService;
  const refreshRef = useRef(null);
  refreshRef.current = trackingFeed.refresh;
  const scheduleRef = useRef(null);
  scheduleRef.current = refreshSchedule;
  useEffect(() => {
    if (!alertVisitId || !refreshRef.current) return undefined;
    let active = true;
    setAlertFeedPending(true);
    const jobs = [Promise.resolve(refreshRef.current())];
    if (scheduleRef.current) jobs.push(Promise.resolve(scheduleRef.current()));
    Promise.allSettled(jobs).finally(() => { if (active) setAlertFeedPending(false); });
    return () => { active = false; };
  }, [alertVisitId]);
  const handleActiveFlowChange = useCallback((open, svc) => {
    setPinnedAlertService((cur) => (open && !detailRef.current ? (cur || svc) : null));
  }, []);
  const clearPinnedAlert = useCallback(() => setPinnedAlertService(null), []);
  return { trackingFeed, setTrackingFeed, alertFeedPending, pinnedAlertService, handleActiveFlowChange, clearPinnedAlert };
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

export function VisitArrivalBanner({ alert, onOpenActions, onDismiss }) {
  if (!alert) return null;
  return (
    <div className="tf-alert" data-testid="visit-arrival-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
      <span>{arrivalAlertTitle(alert.notice?.payload)}</span>
      <div className={onDismiss ? 'grid w-full grid-cols-2 gap-2 md:w-auto' : 'w-full md:w-auto'}>
        <Button density="touch" className="w-full" onClick={() => onOpenActions(alert.service)}>Actions</Button>
        {onDismiss && <Button density="touch" variant="ghost" className="w-full" onClick={() => onDismiss(alert.notice.id)}>Done</Button>}
      </div>
    </div>
  );
}

export function TodayEnRouteFeedbackToast({ enRouteState, customerName, hidden, stacked, onDismiss }) {
  if (!enRouteState?.message || hidden) return null;
  const isErr = Boolean(enRouteState.isError);
  return (
    <div
      data-testid="today-en-route-feedback"
      role={isErr ? 'alert' : 'status'}
      className={`fixed inset-x-4 z-[1100] rounded-md bg-[var(--surface-primary)] text-[color:var(--text-primary)] shadow-md ${stacked ? 'bottom-[68px]' : 'bottom-4'} ${isErr ? 'max-md:!bottom-[140px]' : ''}`}
    >
      <div className={`flex items-center justify-between gap-2 rounded-md px-3 py-2 text-14 font-medium ${isErr ? 'waves-tint-alert' : 'border-hairline border-solid border-[color:var(--border-default)]'}`}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{[customerName, enRouteState.message].filter(Boolean).join(' — ')}</span>
        {isErr && <Button variant="ghost" density="touch" className="shrink-0" onClick={onDismiss}>Dismiss</Button>}
      </div>
    </div>
  );
}

export function buildCloseActiveDetailSheet({ detailService, alertVisitId, clearPinnedAlert, setDetailService, closeAlertVisit }) {
  return () => {
    clearPinnedAlert();
    if (detailService && alertVisitId && String(detailService.id) === String(alertVisitId)) closeAlertVisit();
    if (detailService) setDetailService(null);
    else if (alertVisitId) closeAlertVisit();
  };
}

export function isEnRouteShownInVisit({ selectedVisit, section, loading, scheduleError, selectedTargetService, enRouteState, visitActionService }) {
  return Boolean(
    selectedVisit && section === 'today' && !loading && !scheduleError
    && String(visitActionService(selectedVisit, selectedTargetService)?.id) === String(enRouteState.serviceId)
  );
}

export function computeArrivalAlertView({
  alertVisitId, detailService, pinnedAlertService, stops, trackingFeed, alertFeedPending,
  todayET, loading, scheduleError, routeNotice, routePending,
}) {
  const routeLive = !loading && !scheduleError && !routeNotice;
  const feedLive = trackingFeed.loaded && !trackingFeed.error;
  const alertTarget = alertVisitId
    ? resolveAlertVisitTarget(alertVisitId, { stops, notices: trackingFeed.notices, todayET, routeLive, feedLive: feedLive && !alertFeedPending, pending: routePending, feedError: trackingFeed.error })
    : null;
  const sheet = resolveActiveAlertSheet({
    detailService, pinnedAlertService, alertTarget, stops, notices: trackingFeed.notices, todayET, routeLive, feedLive, routePending,
  });
  return { routeLive, feedLive, alertTarget, ...sheet };
}

export function RainOutResultBanner({ message }) {
  if (!message) return null;
  return (
    <div className="fixed inset-x-4 bottom-4 z-[1100] rounded-md border-hairline border-solid border-[color:var(--border-default)] bg-[var(--surface-primary)] px-3 py-2 text-14 font-medium text-[color:var(--text-primary)] shadow-md">
      {message}
    </div>
  );
}

export function ArrivalAlertSheets({
  detailService, pinnedAlertService, alertVisitId, alertTarget, activeSheetService, activeSheetStop,
  activeArrivalAlert, callBridge, isAdminRole, visitHold, loading, alertFeedPending, trackingFeed,
  scheduleError, fastSheetBehindDetails, onCloseAlert, onCloseDetail, onActiveFlowChange,
  onRetry, onOpenDispatch, onCloseFastSheets, onFetchSchedule, onCompleteService,
  onOpenDispatchDetails, onMessage,
}) {
  const showReadOnly = !detailService && !pinnedAlertService && alertVisitId && alertTarget && alertTarget.status !== 'ready';
  const notesLoaded = Boolean(activeSheetService && Object.prototype.hasOwnProperty.call(activeSheetService, 'notes') && activeSheetService.notes !== undefined);
  const refreshAfterChange = () => { onCloseFastSheets(); onCloseDetail(); onFetchSchedule(); };
  return (
    <>
      {showReadOnly && (
        <ReadOnlyAlertVisitSheet
          target={alertTarget}
          isAdminRole={isAdminRole}
          loading={loading || alertFeedPending || (!trackingFeed.loaded && !trackingFeed.error)}
          feedError={trackingFeed.error || Boolean(scheduleError)}
          onClose={onCloseAlert}
          onRetry={onRetry}
          onDismissNotice={trackingFeed.dismiss}
          onOpenDispatch={onOpenDispatch}
        />
      )}
      {activeSheetService && (
        <MobileAppointmentDetailSheet
          key={`detail:${activeSheetService.id}`}
          service={activeSheetService}
          onClose={onCloseDetail}
          adminActions={isAdminRole}
          visitHold={visitHold}
          isStoredVisitGroup={isStoredVisitGroupService(activeSheetStop, activeSheetService)}
          notesEditable={notesLoaded}
          onActiveFlowChange={onActiveFlowChange}
          arrivalAlert={activeArrivalAlert}
          callAction={callBridge.forService(activeSheetService)}
          onHoldChanged={refreshAfterChange} onAddressChanged={refreshAfterChange}
          onCancelled={refreshAfterChange}
          onRescheduled={() => { onCloseFastSheets(); onFetchSchedule(); }}
          onBillingChanged={refreshAfterChange}
          onAccessChanged={async () => {
            const rows = await onFetchSchedule();
            return (rows || []).find((r) => String(r.id) === String(activeSheetService.id)) || null;
          }}
          onCompleteService={(svc) => {
            onCloseDetail();
            if (!fastSheetBehindDetails) onCompleteService(svc);
          }}
          onEdit={onOpenDispatchDetails}
          onMessage={(svc) => { onCloseFastSheets(); onMessage(svc); }}
          onReviewCheckout={onOpenDispatchDetails}
          onTreatmentPlan={onOpenDispatchDetails}
          onBookNext={onOpenDispatchDetails}
        />
      )}
    </>
  );
}
