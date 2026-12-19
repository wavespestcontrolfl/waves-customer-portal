// Pop-over read-only stale/missing recovery sheet + state/UI helpers for Actionable Arrival Alerts (owner 2026-12-19).
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { buildScheduleMessageTarget } from '../../components/schedule/customerMessageHref';
import MobileAppointmentDetailSheet from '../../components/schedule/MobileAppointmentDetailSheet';
import { findStopMember, findTrackingNoticeForVisit, isStoredVisitGroupService, resolveAlertVisitTarget, serviceWindowLabel } from './routeStops';

function alertSummaryMeta(service, notice) {
  const p = notice?.payload || {};
  return {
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
    onQuickMove: () => { onClose(); onQuickMove(service, 'running_late'); },
    onMessage: canMessage ? () => { onClose(); onMessage(service); } : null,
    onEnRoute: canEnRoute ? () => { onClose(); onEnRoute(service.id); } : null,
    onOpenFullStop: () => { onClose(); onOpenFullStop(stop, service); },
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
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={onClose} className="flex-1 rounded-sm border-0 bg-[#065A8C] hover:bg-[#054A73] text-white font-bold u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Back to Today</button>
      {!loading && feedError && onRetry && (
        <button type="button" onClick={onRetry} className="flex-1 rounded-sm bg-white text-zinc-900 border border-hairline border-solid border-zinc-300 font-medium u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Try again</button>
      )}
      {!loading && isAdminRole && onOpenDispatch && (
        <button type="button" onClick={() => { onClose(); onOpenDispatch(); }} className="flex-1 rounded-sm bg-white text-zinc-900 border border-hairline border-solid border-zinc-300 font-medium u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Open Dispatch</button>
      )}
      {!loading && !feedError && notice && onDismissNotice && (
        <button type="button" onClick={() => { onDismissNotice(notice.id); onClose(); }} className="w-full rounded-sm bg-zinc-50 text-zinc-900 border border-hairline border-solid border-zinc-200 font-medium u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 14 }}>Got it</button>
      )}
    </div>
  );
}

export function ReadOnlyAlertVisitSheet({ target, isAdminRole, loading, feedError = false, onClose, onRetry, onDismissNotice, onOpenDispatch }) {
  if (typeof document === 'undefined') return null;
  const summary = readOnlySummary(target);
  const { title, body, testId } = readOnlyCopy({ loading, feedError, target });
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Arrival alert status" data-testid={testId} onClick={onClose}
      style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15, 23, 42, 0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, fontFamily: 'Roboto, system-ui, sans-serif' }}>
      <div onClick={(e) => e.stopPropagation()} className="w-full bg-white rounded-sm border border-hairline border-solid border-zinc-200" style={{ maxWidth: 440, padding: 20 }}>
        <div className="text-zinc-900 font-bold" style={{ fontSize: 18 }}>{title}</div>
        {summary && <div className="text-ink-secondary mt-1" style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{summary}</div>}
        <p role="status" className="text-zinc-900 mt-3 mb-4" style={{ fontSize: 15 }}>{body}</p>
        <ReadOnlySheetActions loading={loading} feedError={feedError} isAdminRole={isAdminRole} notice={target?.notice} onClose={onClose} onRetry={onRetry} onDismissNotice={onDismissNotice} onOpenDispatch={onOpenDispatch} />
      </div>
    </div>,
    document.body,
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
      <span>{Number(alert.notice.payload?.stage) === 2 ? 'Arrival window passed' : 'Arrival window ending soon'}</span>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" className="tf-button" onClick={() => onOpenActions(alert.service)}>Actions</button>
        {onDismiss && <button type="button" className="tf-button" onClick={() => onDismiss(alert.notice.id)}>Got it</button>}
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
      style={{
        position: 'fixed', bottom: stacked ? 68 : 16, left: 16, right: 16, zIndex: 1100,
        padding: '10px 14px', borderRadius: 6, fontSize: 14, fontWeight: 500,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
        background: isErr ? '#fef2f2' : '#f5f5f4',
        border: `1px solid ${isErr ? '#b91c1c' : '#1c1917'}`,
        color: isErr ? '#991b1b' : '#1c1917',
      }}
    >
      <span>{[customerName, enRouteState.message].filter(Boolean).join(' — ')}</span>
      {isErr && (
        <button type="button" onClick={onDismiss}
          style={{ border: '1px solid #b91c1c', borderRadius: 4, background: '#fff', color: '#991b1b', padding: '4px 10px', fontSize: 13, fontWeight: 600 }}>
          Dismiss
        </button>
      )}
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
    <div style={{
      position: 'fixed', bottom: 16, left: 16, right: 16, zIndex: 1100,
      padding: '10px 14px', borderRadius: 6, fontSize: 14, fontWeight: 500,
      background: '#f5f5f4', border: '1px solid #1c1917', color: '#1c1917',
    }}>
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
          onHoldChanged={refreshAfterChange}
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
