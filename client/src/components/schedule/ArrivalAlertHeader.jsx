// Actionable arrival-alert header & Waves press-1 Call button inside MobileAppointmentDetailSheet (owner 2026-12-19).
import { Phone } from 'lucide-react';
import { buttonStyles } from '../ui';

const ALERT_BTN = buttonStyles({ density: 'comfortable', className: 'flex-1' });
// Every alert action shares one size; each row splits its width evenly and never wraps.
const ALERT_BTN_STYLE = { boxSizing: 'border-box', minWidth: 0, minHeight: 44, padding: '10px 8px', fontSize: 15, whiteSpace: 'nowrap' };

function AlertBanner({ title, stage, serviceType, when, disabled, onDismiss }) {
  const overdue = Number(stage) === 2;
  const subline = [serviceType, when].filter(Boolean).join(' · ');
  const style = {
    padding: '10px 12px',
    background: overdue ? 'var(--waves-tint-alert-bg)' : 'var(--waves-tint-warn-bg)',
    borderColor: overdue ? 'var(--waves-tint-alert-border)' : 'var(--waves-tint-warn-border)',
  };
  return (
    <div data-testid="arrival-alert-banner" className="rounded-[14px] border border-solid mb-3" style={style}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div style={{ fontSize: 15, fontWeight: 700, color: overdue ? 'var(--waves-ring-alert)' : 'var(--waves-tint-warn-ink)' }}>
            {title}
          </div>
          {subline && <div style={{ fontSize: 14, color: 'var(--text-secondary)', marginTop: 2, overflowWrap: 'anywhere' }}>{subline}</div>}
        </div>
        {onDismiss && (
          <button type="button" disabled={disabled} onClick={onDismiss} className="shrink-0 rounded-sm bg-white border border-hairline border-solid border-zinc-300 text-zinc-900 font-medium u-focus-ring disabled:opacity-50" style={{ minHeight: 36, padding: '4px 10px', fontSize: 14 }}>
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

export function CustomerCallAction({ callAction, hidden = false }) {
  if (hidden || !callAction?.canCall) return null;
  return (
    <div className="mt-2">
      <button type="button" data-testid="detail-waves-call-btn" onClick={callAction.onCall} disabled={callAction.busy}
        className={`w-full ${ALERT_BTN} gap-2`} style={{ padding: '12px 16px', fontSize: 15, minHeight: 44 }}>
        <Phone size={16} aria-hidden="true" />
        {callAction.busy ? 'Calling…' : `Call${callAction.lineLabel ? ` (${callAction.lineLabel})` : ''}`}
      </button>
      <CallStatusLines callAction={callAction} />
    </div>
  );
}

function PrimaryAlertButtons({ onQuickMove, onMessage, callAction, disabled }) {
  return (
    <div className="flex gap-2" data-testid="arrival-alert-primary-actions">
      {onQuickMove && <button type="button" disabled={disabled} onClick={onQuickMove} className={ALERT_BTN} style={ALERT_BTN_STYLE}>Move</button>}
      {onMessage && <button type="button" disabled={disabled} onClick={onMessage} className={ALERT_BTN} style={ALERT_BTN_STYLE}>Message</button>}
      {callAction?.canCall && (
        <button type="button" data-testid="arrival-alert-call-btn" onClick={callAction.onCall} disabled={disabled || callAction.busy}
          className={`${ALERT_BTN} gap-1.5`} style={ALERT_BTN_STYLE}>
          <Phone size={15} aria-hidden="true" />{callAction.busy ? 'Calling…' : 'Call'}
        </button>
      )}
    </div>
  );
}

export default function ArrivalAlertHeader({ arrivalAlert, wrapAction = null, savingNote = false, canMoveHere = false, onMoveHere = null }) {
  if (!arrivalAlert) return null;
  const { title, stage, serviceType, when, callAction, onQuickMove, onMessage, onEnRoute, onOpenFullStop, onDismissAlert } = arrivalAlert;
  const run = (fn) => (fn ? () => (wrapAction ? wrapAction(fn) : fn()) : null);
  return (
    <section data-testid="arrival-alert-sheet-header" className="mb-4 pb-4 border-b border-hairline border-solid border-zinc-200">
      <AlertBanner title={title} stage={stage} serviceType={serviceType} when={when} disabled={savingNote} onDismiss={run(onDismissAlert)} />
      <PrimaryAlertButtons onQuickMove={run(onQuickMove || (canMoveHere ? onMoveHere : null))} onMessage={run(onMessage)} callAction={callAction} disabled={savingNote} />
      {(onEnRoute || onOpenFullStop) && (
        <div className="flex gap-2 mt-2">
          {onEnRoute && <button type="button" disabled={savingNote} onClick={run(onEnRoute)} className={ALERT_BTN} style={ALERT_BTN_STYLE}>En route</button>}
          {onOpenFullStop && <button type="button" disabled={savingNote} onClick={run(onOpenFullStop)} className={ALERT_BTN} style={ALERT_BTN_STYLE}>Open full stop</button>}
        </div>
      )}
      <CallStatusLines callAction={callAction} />
    </section>
  );
}
