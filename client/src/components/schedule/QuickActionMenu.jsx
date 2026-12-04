import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, MessageSquare, Phone, XCircle } from 'lucide-react';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { callViaBridge } from '../admin/CallBridgeLink';
import { customerMessageHref, stopPhone } from './customerMessageHref';
import { stopSubtitle } from './timeWindow';
import { cancelPermissionsFor, canRescheduleVisit } from './visitActions';

// A row acts only on a press that began inside the open menu, once the menu has settled: the finger that
// long-pressed the card, or the second tap of a double tap on ⋯, never lands on a row. Keyboard presses
// (click detail 0) act at once.
export const MENU_SETTLE_MS = 350;

const rowClass = 'flex items-center gap-3 w-full min-h-[48px] text-left px-4 py-3 text-14 text-zinc-900 bg-white border-0 no-underline hover:bg-zinc-50 active:bg-zinc-100 u-focus-ring';
const iconProps = { size: 18, strokeWidth: 1.5, className: 'text-zinc-500', 'aria-hidden': true };

// The ⋯ stop menu on phone schedule cards (owner 2026-12-03). Each row closes the menu and opens a screen a person
// finishes: the message sheet, the Waves-line call confirm (office) or the phone's dialer (technician), the move
// window, or the visit's cancel panel. The menu itself never sends a text, places a call or changes the visit.
// Open while `service` is set. `office` is the verified admin login; any other login gets the technician rows.
export default function QuickActionMenu({ service, office, onMessage, onReschedule, onCancel, onClose }) {
  const openedAt = useRef(0);
  const pressInside = useRef(false);
  const dialogRef = useModalFocus(Boolean(service), onClose);
  useLockBodyScroll(Boolean(service));
  useEffect(() => {
    openedAt.current = Date.now();
    pressInside.current = false;
  }, [service]);
  if (!service) return null;

  const name = String(service.customerName || '').trim();
  const phone = stopPhone(service);
  const subtitle = stopSubtitle(service);
  const showMessage = Boolean(customerMessageHref(service, { requireCustomerId: !office }));
  const showReschedule = Boolean(office && canRescheduleVisit(service));
  const { canCancelVisit } = cancelPermissionsFor(service, office);

  const rowAction = (run) => (event) => {
    const settled = event.detail === 0 || (pressInside.current && Date.now() - openedAt.current >= MENU_SETTLE_MS);
    if (!settled) {
      event.preventDefault();
      return;
    }
    onClose();
    if (run) run();
  };

  return createPortal(
    <div onPointerDown={() => { pressInside.current = true; }}>
      <div
        aria-hidden
        data-testid="stop-menu-backdrop"
        className="fixed inset-0 bg-black/30 z-[9998]"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (pressInside.current) onClose();
        }}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={name ? `Actions for ${name}` : 'Stop actions'}
        className="fixed bottom-0 left-0 right-0 bg-white rounded-t-xl z-[9999]"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <div className="flex justify-center pt-2 pb-1">
          <div className="w-10 h-1 rounded-full bg-zinc-300" />
        </div>
        <div className="px-4 pb-3 border-0 border-b-hairline border-solid border-zinc-200">
          <div className="text-16 font-bold text-zinc-900 truncate">{name || 'Appointment'}</div>
          {subtitle && <div className="text-14 text-zinc-500 truncate">{subtitle}</div>}
        </div>
        {showMessage && (
          <button type="button" className={rowClass} onClick={rowAction(() => onMessage(service))}>
            <MessageSquare {...iconProps} />
            Message
          </button>
        )}
        {phone && (office ? (
          // After the menu closes: the bridge's own confirm is the tap that places (and pays for) the call.
          <button type="button" className={rowClass} onClick={rowAction(() => setTimeout(() => callViaBridge(phone, name, undefined, service.customerId), 0))}>
            <Phone {...iconProps} />
            Call
          </button>
        ) : (
          <a href={`tel:${phone}`} className={rowClass} onClick={rowAction()}>
            <Phone {...iconProps} />
            Call
          </a>
        ))}
        {showReschedule && (
          <button type="button" className={rowClass} onClick={rowAction(() => onReschedule(service))}>
            <CalendarDays {...iconProps} />
            Reschedule
          </button>
        )}
        {canCancelVisit && (
          <button type="button" className={rowClass} onClick={rowAction(() => onCancel(service))}>
            <XCircle {...iconProps} />
            Cancel appointment
          </button>
        )}
        <button
          type="button"
          className="w-full min-h-[48px] text-center py-3 text-14 text-zinc-700 font-medium bg-white border-0 border-t-hairline border-solid border-zinc-200 u-focus-ring"
          onClick={onClose}
        >
          Close
        </button>
      </div>
    </div>,
    document.body,
  );
}
