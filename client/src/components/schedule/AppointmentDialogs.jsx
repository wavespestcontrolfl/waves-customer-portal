// admin-ui-standard: v1
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { isCustomAmountPreset, isCustomPercentagePreset } from '../../lib/discountStack';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';

function DiscountDialog({ preset, onApply, onCancel }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const percent = isCustomPercentagePreset(preset);
  function submit(event) {
    event.preventDefault();
    event.stopPropagation();
    const value = Number(text);
    const amount = percent ? value : Math.round(value * 100) / 100;
    // Even a finite input can overflow during cent rounding.
    if (!Number.isFinite(amount) || amount <= 0 || (percent && amount > 100)) {
      setError(percent ? 'Enter a percentage above 0 and up to 100.' : 'Enter a discount of at least $0.01.');
      return;
    }
    onApply(amount);
  }
  return (
    <Dialog open size="sm" layer={1400} onClose={onCancel}>
      <DialogHeader><DialogTitle>{preset.name}</DialogTitle></DialogHeader>
      <form onSubmit={submit}>
        <DialogBody>
          <Field label={percent ? 'Discount percentage (%)' : 'Discount amount ($)'} error={error}>
            <Input autoFocus autoComplete="off" inputMode="decimal" value={text}
              onChange={(event) => { setError(''); setText(event.target.value); }} />
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit">Apply discount</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// Never apply an amount to a replacement line, account or discount catalog.
// On approval the current render re-runs the same checks as a fixed preset.
export function useDiscountEntry({ lines, presets, customerId, propertyId, visitId, stackingEnabled, stackingKnown }) {
  const scope = useMemo(() => ({}), [lines, presets, customerId, propertyId, visitId, stackingEnabled, stackingKnown]);
  const [entry, setEntry] = useState(null);
  const open = entry?.scope === scope;
  function needsAmount(preset, amount, lineKey) {
    if (amount != null || !(isCustomAmountPreset(preset) || isCustomPercentagePreset(preset))) return false;
    setEntry({ scope, preset, lineKey });
    return true;
  }
  function renderDiscount(onApply) {
    return open && <DiscountDialog preset={entry.preset} onCancel={() => setEntry(null)}
      onApply={(amount) => {
        setEntry(null);
        onApply(entry.preset, amount, entry.lineKey);
      }} />;
  }
  return { needsAmount, renderDiscount, open };
}

export function useBookingDialogs(customerId, propertyId) {
  const { ask, dialog } = useAdminDialogs(customerId);
  const [error, setError] = useState('');
  useEffect(() => { setError(''); }, [customerId, propertyId]);
  const askPrepay = (message) => ask(message, { title: 'Annual prepay', confirmLabel: 'Use new amount' });
  const notify = (message) => message && ask(message, { title: 'Appointment', confirmLabel: 'OK', cancelLabel: null });
  function showFailure(notice, setToast) {
    if (notice.toastText) setToast(notice.toastText);
    else setError(notice.alertText);
  }
  const clearError = () => setError('');
  return { askPrepay, notify, dialog, showFailure, clearError, error };
}

export function BookingError({ message, onDismiss }) {
  if (!message) return null;
  return (
    <div role="alert" className="flex max-h-[25dvh] shrink-0 items-start gap-3 overflow-y-auto px-4 py-3 text-ui-body"
      style={{ background: 'var(--waves-tint-alert-bg)', color: 'var(--waves-tint-alert-ink)' }}>
      <span className="flex-1 whitespace-pre-line break-words">{message}</span>
      <Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
    </div>
  );
}

export function CardSetupButton({ customer, busy, onSend }) {
  const who = customer.first_name || customer.name || 'this customer';
  return <SetupRequest key={who} who={who} busy={busy} onSend={onSend} />;
}

function SetupRequest({ who, busy, onSend }) {
  const { ask, dialog } = useAdminDialogs(who);
  async function requestLink() {
    if (await ask(`Text ${who} a secure card / Auto Pay setup link?`, { title: 'Card setup', confirmLabel: 'Text link' })) {
      onSend();
    }
  }
  return <>
    <Button className="mt-2" disabled={busy || Boolean(dialog)} onClick={requestLink}>
      {busy ? 'Sending...' : 'Text card / Auto Pay link'}
    </Button>
    {dialog}
  </>;
}

// The correction can finish after the editor closed. Never offer a second
// PATCH for a previous visit or ask an unmounted dialog to resolve it.
export function useJobCostRetry(visitId) {
  const { ask, dialog: retryDialog } = useAdminDialogs(visitId);
  const visit = useMemo(() => ({ active: true }), [visitId]);
  useEffect(() => {
    visit.active = true;
    return () => { visit.active = false; };
  }, [visit]);
  async function askRetry(message) {
    return visit.active && await ask(message, { title: 'Refresh job costs?', confirmLabel: 'Retry refresh', cancelLabel: 'Skip' }) && visit.active;
  }
  return { askRetry, retryDialog };
}

// Asks before leaving the editor with edits that were not saved. The first touch
// marks the start, so values that finish loading before it never count as edits.
export function useLeaveEditor(visitId, inputs) {
  const { ask, dialog: leaveDialog } = useAdminDialogs(visitId);
  const start = useRef(null);
  const latest = useRef(inputs);
  latest.current = inputs;
  const markStart = () => { start.current ??= latest.current; };
  async function confirmLeave() {
    const before = start.current || latest.current;
    const edited = Object.keys(before).some((key) => !Object.is(before[key], latest.current[key]));
    return !edited || Boolean(await ask('Your changes to this appointment are not saved.', {
      title: 'Leave without saving?', confirmLabel: 'Leave without saving', cancelLabel: 'Keep editing',
    }));
  }
  return { confirmLeave, leaveDialog, markStart };
}
