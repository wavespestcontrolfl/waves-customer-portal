// Pop-over read-only stale/missing recovery sheet + prop builder for Actionable Arrival Alerts (owner 2026-12-19).
import { createPortal } from 'react-dom';
import { buildScheduleMessageTarget } from '../../components/schedule/customerMessageHref';
import { serviceWindowLabel } from './routeStops';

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
  if (feedError && !target?.notice && target?.status === 'stale') {
    return { title: 'Could not verify arrival alert', body: target.reasonLabel, testId: 'arrival-alert-error' };
  }
  if (target?.status === 'stale') return { title: 'Arrival alert no longer actionable', body: target.reasonLabel, testId: 'arrival-alert-stale' };
  return { title: 'Visit no longer on today’s route', body: 'This visit may have moved to another day, been reassigned, or already wrapped up. No changes were made.', testId: 'arrival-alert-missing-sheet' };
}

function ReadOnlySheetActions({ loading, feedError, isAdminRole, notice, onClose, onRetry, onDismissNotice, onOpenDispatch }) {
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={onClose} className="flex-1 rounded-sm border-0 bg-[#065A8C] hover:bg-[#054A73] text-white font-bold u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Back to Today</button>
      {!loading && feedError && !notice && onRetry && (
        <button type="button" onClick={onRetry} className="flex-1 rounded-sm bg-white text-zinc-900 border border-hairline border-solid border-zinc-300 font-medium u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Try again</button>
      )}
      {!loading && isAdminRole && onOpenDispatch && (
        <button type="button" onClick={() => { onClose(); onOpenDispatch(); }} className="flex-1 rounded-sm bg-white text-zinc-900 border border-hairline border-solid border-zinc-300 font-medium u-focus-ring" style={{ minHeight: 44, padding: '10px 14px', fontSize: 15 }}>Open Dispatch</button>
      )}
      {!loading && notice && onDismissNotice && (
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
