// Actionable arrival-alert header inside MobileAppointmentDetailSheet (owner 2026-12-19).
import ActionSlider from '../admin/ActionSlider';
import { CloseButton } from '../ui';

// Red words on the sheet's own white card, then every action in one row, Map first (owner 2026-12-29).
export default function ArrivalAlertHeader({ arrivalAlert, wrapAction = null, savingNote = false, canMoveHere = false, onMoveHere = null }) {
  if (!arrivalAlert) return null;
  const { title, customerName, address, when, mapHref, onCall, onQuickMove, onMessage, onEnRoute, onDismissAlert } = arrivalAlert;
  const action = (key, label, fn) => fn && { key, label, density: 'touch', disabled: savingNote, onClick: () => (wrapAction ? wrapAction(fn) : fn()) };
  const actions = [
    mapHref && { key: 'map', label: 'Map', density: 'touch', onClick: () => { window.open(mapHref, '_blank', 'noopener,noreferrer'); } },
    action('enroute', 'En route', onEnRoute),
    action('message', 'Message', onMessage),
    onCall && { key: 'call', label: 'Call', density: 'touch', disabled: savingNote, onClick: onCall },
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
    </section>
  );
}
