// Actionable arrival-alert header & Waves press-1 Call button inside MobileAppointmentDetailSheet (owner 2026-12-19).
import { Phone } from 'lucide-react';
import ActionSlider from '../admin/ActionSlider';
import { buttonStyles, CloseButton } from '../ui';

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
        className={buttonStyles({ density: 'comfortable', className: 'w-full gap-2' })} style={{ padding: '12px 16px', fontSize: 15, minHeight: 44 }}>
        <Phone size={16} aria-hidden="true" />
        {callAction.busy ? 'Calling…' : `Call${callAction.lineLabel ? ` (${callAction.lineLabel})` : ''}`}
      </button>
      <CallStatusLines callAction={callAction} />
    </div>
  );
}

// Red words on the sheet's own white card, then every action in one row, Map first (owner 2026-12-29).
export default function ArrivalAlertHeader({ arrivalAlert, wrapAction = null, savingNote = false, canMoveHere = false, onMoveHere = null }) {
  if (!arrivalAlert) return null;
  const { title, customerName, address, when, mapHref, callAction, onQuickMove, onMessage, onEnRoute, onDismissAlert } = arrivalAlert;
  const action = (key, label, fn) => fn && { key, label, density: 'touch', disabled: savingNote, onClick: () => (wrapAction ? wrapAction(fn) : fn()) };
  const actions = [
    mapHref && { key: 'map', label: 'Map', density: 'touch', onClick: () => { window.open(mapHref, '_blank', 'noopener,noreferrer'); } },
    action('enroute', 'En route', onEnRoute),
    action('message', 'Message', onMessage),
    callAction?.canCall && { key: 'call', label: callAction.busy ? 'Calling…' : 'Call', density: 'touch', disabled: savingNote || callAction.busy, onClick: callAction.onCall },
    action('move', 'Move', onQuickMove || (canMoveHere ? onMoveHere : null)),
  ];
  return (
    <section data-testid="arrival-alert-sheet-header" className="mb-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
      <div className="flex items-start justify-between gap-2">
        <h2 className="m-0 text-18 font-bold text-alert-fg">{title}</h2>
        <CloseButton label="Dismiss alert" density="touch" className="-mt-3 -mr-3 shrink-0" onClick={onDismissAlert} />
      </div>
      <div className="mb-4 text-16 text-zinc-900 [overflow-wrap:anywhere]">
        {customerName && <div className="font-bold">{customerName}</div>}
        {address && <div>{address}</div>}
        <div className="u-nums">{when}</div>
      </div>
      <ActionSlider label="Leave now actions" actions={actions} />
      <CallStatusLines callAction={callAction} />
    </section>
  );
}
