// Actionable arrival-alert header & Waves press-1 Call button inside MobileAppointmentDetailSheet (owner 2026-12-19).
import { Phone } from 'lucide-react';

const BTN_PRIMARY = 'flex-1 rounded-sm border-0 bg-[#065A8C] hover:bg-[#054A73] text-white font-bold u-focus-ring';
const BTN_SECONDARY = 'flex-1 rounded-sm bg-white text-zinc-900 border border-hairline border-solid border-zinc-300 font-bold u-focus-ring';
const BTN_SUBTLE = 'flex-1 rounded-sm bg-zinc-50 text-zinc-900 border border-hairline border-solid border-zinc-200 font-medium u-focus-ring';

function AlertBanner({ stage, serviceType, when, onDismiss }) {
  const overdue = Number(stage) === 2;
  const subline = [serviceType, when].filter(Boolean).join(' · ');
  const style = {
    padding: '10px 12px',
    background: overdue ? '#FEF2F2' : '#FFFBEB',
    borderColor: overdue ? '#FCA5A5' : '#FCD34D',
    borderLeftWidth: 4,
    borderLeftColor: overdue ? '#B91C1C' : '#B45309',
  };
  return (
    <div data-testid="arrival-alert-banner" className="rounded-sm border border-hairline border-solid mb-3" style={style}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div style={{ fontSize: 15, fontWeight: 700, color: overdue ? '#991B1B' : '#92400E' }}>
            {overdue ? 'Arrival window passed' : 'Arrival window ending soon'}
          </div>
          {subline && <div style={{ fontSize: 14, color: overdue ? '#7F1D1D' : '#78350F', marginTop: 2, overflowWrap: 'anywhere' }}>{subline}</div>}
        </div>
        {onDismiss && (
          <button type="button" onClick={onDismiss} className="shrink-0 rounded-sm bg-white border border-hairline border-solid border-zinc-300 text-zinc-900 font-medium u-focus-ring" style={{ minHeight: 36, padding: '4px 10px', fontSize: 14 }}>
            Got it
          </button>
        )}
      </div>
    </div>
  );
}

function CallStatusLines({ callAction }) {
  if (!callAction) return null;
  return (
    <>
      {callAction.note && <div role="status" className="text-ink-secondary mt-2" style={{ fontSize: 14 }}>{callAction.note}</div>}
      {callAction.error && <div role="alert" className="text-alert-fg mt-2" style={{ fontSize: 14 }}>{callAction.error}</div>}
    </>
  );
}

export function CustomerCallAction({ callAction }) {
  if (!callAction?.canCall) return null;
  return (
    <div className="mt-2">
      <button type="button" data-testid="detail-waves-call-btn" onClick={callAction.onCall} disabled={callAction.busy}
        className={`w-full ${BTN_SECONDARY} inline-flex items-center justify-center gap-2 disabled:opacity-50`} style={{ padding: '12px 16px', fontSize: 15, minHeight: 44 }}>
        <Phone size={16} aria-hidden="true" />
        {callAction.busy ? 'Calling…' : `Call${callAction.lineLabel ? ` (${callAction.lineLabel})` : ''}`}
      </button>
      <CallStatusLines callAction={callAction} />
    </div>
  );
}

function PrimaryAlertButtons({ onQuickMove, onMessage, callAction }) {
  return (
    <div className="flex flex-wrap gap-2" data-testid="arrival-alert-primary-actions">
      {onQuickMove && <button type="button" onClick={onQuickMove} className={BTN_PRIMARY} style={{ minWidth: 112, minHeight: 44, padding: '10px 12px', fontSize: 15 }}>Quick Move</button>}
      {onMessage && <button type="button" onClick={onMessage} className={BTN_SECONDARY} style={{ minWidth: 100, minHeight: 44, padding: '10px 12px', fontSize: 15 }}>Message</button>}
      {callAction?.canCall && (
        <button type="button" data-testid="arrival-alert-call-btn" onClick={callAction.onCall} disabled={callAction.busy}
          className={`${BTN_SECONDARY} inline-flex items-center justify-center gap-1.5 disabled:opacity-50`} style={{ minWidth: 96, minHeight: 44, padding: '10px 12px', fontSize: 15 }}>
          <Phone size={15} aria-hidden="true" />{callAction.busy ? 'Calling…' : 'Call'}
        </button>
      )}
    </div>
  );
}

export default function ArrivalAlertHeader({ arrivalAlert }) {
  if (!arrivalAlert) return null;
  const { stage, serviceType, when, staleMessage, callAction, onQuickMove, onMessage, onEnRoute, onOpenFullStop, onDismissAlert } = arrivalAlert;
  return (
    <section data-testid="arrival-alert-sheet-header" className="mb-4 pb-4 border-b border-hairline border-solid border-zinc-200">
      <AlertBanner stage={stage} serviceType={serviceType} when={when} onDismiss={onDismissAlert} />
      {staleMessage ? (
        <div data-testid="arrival-alert-stale" role="status" className="rounded-sm border border-hairline border-solid border-zinc-200 bg-zinc-50 text-zinc-900" style={{ padding: '10px 12px', fontSize: 14 }}>
          {staleMessage}
        </div>
      ) : (
        <>
          <PrimaryAlertButtons onQuickMove={onQuickMove} onMessage={onMessage} callAction={callAction} />
          {(onEnRoute || onOpenFullStop) && (
            <div className="flex flex-wrap gap-2 mt-2">
              {onEnRoute && <button type="button" onClick={onEnRoute} className={`${BTN_SECONDARY} font-medium`} style={{ minWidth: 120, minHeight: 44, padding: '10px 12px', fontSize: 14 }}>En route</button>}
              {onOpenFullStop && <button type="button" onClick={onOpenFullStop} className={BTN_SUBTLE} style={{ minWidth: 120, minHeight: 44, padding: '10px 12px', fontSize: 14 }}>Open full stop</button>}
            </div>
          )}
          <CallStatusLines callAction={callAction} />
        </>
      )}
    </section>
  );
}
