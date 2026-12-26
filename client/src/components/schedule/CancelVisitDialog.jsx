// admin-ui-standard: v1
// The one cancel window (owner 2026-12-26), opened from the visit panel, the phone visit sheet and Edit appointment: which
// visits, whether the customer gets a text, what the saved card is charged, and the skip choice where the opener offers it.
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, UiSurface } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import { formatETDateOnly } from '../../lib/timezone';
import CancelFeeNotice from './CancelFeeNotice';
import SkipVisitOption from './SkipVisitOption';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { formatTimeWindow } from './timeWindow';

const SCOPES = [
  ['this_only', 'This visit'],
  ['following', 'This and later visits'],
  ['series', 'Whole series'],
];
const TEXT_CHOICES = [
  [true, 'Text customer'],
  [false, 'Don\u2019t text'],
];
// How long the controls stay off after the phone stop menu opened this window, so a second tap on the menu row cannot land on
// Cancel appointment (its default is to text the customer).
const ARM_MS = 400;

function ChoiceButtons({ label, choices, value, onChange, disabled, className }) {
  return (
    <div role="group" aria-label={label} className={`grid gap-2 ${className}`}>
      {choices.map(([choice, text]) => (
        <button
          key={text}
          type="button"
          aria-pressed={value === choice}
          disabled={disabled}
          onClick={() => onChange(choice)}
          className={`min-h-12 rounded-[14px] border border-solid px-3 py-2 text-16 font-semibold text-[color:var(--text-primary)] disabled:opacity-50
            ${value === choice ? 'border-[var(--waves-ocean)] bg-[var(--waves-ice)]' : 'border-[var(--border-default)] bg-[var(--surface-primary)]'}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function VisitLines({ service }) {
  const day = service.scheduledDate
    && formatETDateOnly(String(service.scheduledDate).slice(0, 10), { weekday: 'short', month: 'short', day: 'numeric' });
  const when = [day, formatTimeWindow(service.windowStart, service.windowEnd) || service.windowDisplay].filter(Boolean).join(', ');
  return (
    <div className="space-y-1 break-words text-14 text-ink-secondary">
      <p className="text-16 font-medium text-ink-primary">{service.customerName}</p>
      <p>{service.serviceTypeDisplay || service.serviceType}</p>
      {when && <p>{when}</p>}
    </div>
  );
}

function useArmed(waitToArm) {
  const [armed, setArmed] = useState(!waitToArm);
  useEffect(() => {
    if (armed) return undefined;
    const timer = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  return armed;
}

async function sendCancel(serviceId, body) {
  const r = await adminFetch(`/admin/dispatch/${serviceId}/status`, { method: 'PUT', body: { status: 'cancelled', ...body } });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json?.error || `HTTP ${r.status}`);
  if (body.notifyCustomer && json?.notificationSent === false) {
    showScheduleSaveNotice(`Appointment cancelled, but the text failed: ${json.notificationError || 'customer was not notified'}`);
  }
}

/**
 * @param {object} props.service      the visit
 * @param {boolean} props.series      the visit belongs to a recurring plan: offer the three scopes
 * @param {boolean} [props.offerSkip] show "Skip this visit" when the server allows it
 * @param {string} props.origin       the opener, for the status history note
 * @param {boolean} [props.waitToArm] opened by a menu row: controls stay off for a moment
 * @param {Function} props.onDone     called with `service` once the cancel or the skip is saved
 */
export default function CancelVisitDialog({ service, series, offerSkip = false, origin, waitToArm = false, onClose, onDone }) {
  const [scope, setScope] = useState('this_only');
  const [notifyCustomer, setNotifyCustomer] = useState(true);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const armed = useArmed(waitToArm);
  const disabled = sending || !armed;

  const cancelVisit = async () => {
    // Busy before the fee check, so a slow check leaves nothing to press twice.
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError('');
    try {
      // A cancel that charges the saved card asks first: waive or charge. Backing out of that keeps the visit.
      const { proceed, waiveCardHoldFee } = await confirmCardHoldFeeChoice(service.id, { scope });
      if (!proceed) return;
      await sendCancel(service.id, { scope, notifyCustomer, waiveCardHoldFee, notes: `Cancelled from ${origin}` });
      onDone(service);
    } catch (err) {
      setError(`Failed to cancel appointment: ${err.message}`);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const verb = scope === 'this_only' ? 'Cancel appointment' : 'Cancel appointments';
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={sending ? undefined : onClose} layer={1100} aria-label="Cancel appointment">
        <DialogHeader><DialogTitle>Cancel appointment</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <VisitLines service={service} />
          {series && <ChoiceButtons label="Which visits to cancel" choices={SCOPES} value={scope} onChange={setScope} disabled={disabled} className="grid-cols-1" />}
          <ChoiceButtons label="Text the customer about this cancellation" choices={TEXT_CHOICES} value={notifyCustomer} onChange={setNotifyCustomer} disabled={disabled} className="grid-cols-2" />
          <CancelFeeNotice serviceId={service.id} scope={scope} />
          {error && <p role="alert" className="text-14 text-alert-fg">{error}</p>}
          {offerSkip && <SkipVisitOption service={service} enabled disabled={disabled} origin={origin} onSkipped={onDone} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={sending}>Keep appointment</Button>
          <Button onClick={cancelVisit} disabled={disabled}>{sending ? 'Cancelling…' : verb}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
