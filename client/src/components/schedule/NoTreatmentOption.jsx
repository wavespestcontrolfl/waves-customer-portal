// admin-ui-standard: v1
import { useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Textarea } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import { attachedVisitInvoice } from './visitInvoice';

// "No treatment needed" on the visit details sheet (owner 2026-12-20): the
// tech arrived, the problem was gone and the customer did not want a
// treatment. One tap and a confirm close the visit as completed with nothing
// applied, through the same completion endpoint every closeout uses:
// visitOutcome inspection_only, no products, no invoice, and the fixed
// "No treatment was needed during this visit" customer text. No review ask
// goes out with it. `noTreatmentNeeded` tells the server no findings form
// comes with this closeout.
//
// The confirm step promises no charge, so the choice is not offered on a
// visit that already carries an invoice or a prepayment.
//
// The first send fixes the attempt (its Idempotency-Key and its note) for the
// life of the sheet: a retry after "the text could not be sent" replays the
// same closeout instead of starting a second one, so the note locks once sent.

function carriesMoney(service) {
  return !!attachedVisitInvoice(service) || Number(service.prepaidAmount ?? service.checkoutPrepaidCredit) > 0;
}

function newAttemptKey(serviceId) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `no-treatment-${serviceId}-${random}`;
}

async function completeWithNoTreatment(serviceId, note, idempotencyKey) {
  const r = await adminFetch(`/admin/dispatch/${serviceId}/complete`, {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: {
      visitOutcome: 'inspection_only',
      noTreatmentNeeded: true,
      technicianNotes: note.trim(),
      products: [],
      areasServiced: [],
      sendCompletionSms: true,
      requestReview: false,
    },
  });
  if (!r.ok) {
    const json = await r.json().catch(() => ({}));
    throw new Error(json?.error || `HTTP ${r.status}`);
  }
}

/**
 * @param {object} props
 * @param {object} props.service        the visit (its `id` is read)
 * @param {boolean} [props.disabled]    another action on the sheet is running
 * @param {Function} props.beforeOpen   runs the open step once the sheet's unsaved appointment note is saved
 * @param {Function} [props.onCompleted] called with `service` once the visit is closed
 */
export default function NoTreatmentOption({ service, disabled = false, beforeOpen, onCompleted }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef(null);

  const confirm = async () => {
    setBusy(true);
    setError('');
    attempt.current ||= { key: newAttemptKey(service.id), note };
    try {
      await completeWithNoTreatment(service.id, attempt.current.note, attempt.current.key);
      setOpen(false);
      onCompleted?.(service);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (carriesMoney(service)) return null;

  return (
    <>
      <Button
        type="button"
        density="comfortable"
        onClick={() => beforeOpen(() => setOpen(true))}
        disabled={disabled}
        className="w-full"
        style={{ padding: '14px 20px', fontSize: 16 }}
      >
        No treatment needed
      </Button>
      <Dialog open={open} size="sm" layer={1400} onClose={() => { if (!busy) setOpen(false); }}>
        <DialogHeader><DialogTitle>No treatment needed</DialogTitle></DialogHeader>
        <DialogBody>
          <p className="text-16 leading-6 text-zinc-900">This marks the visit complete with nothing applied.</p>
          <ul className="mt-2 mb-4 list-disc pl-5 text-16 leading-6 text-zinc-900">
            <li>No charge for this visit</li>
            <li>The customer&rsquo;s text says no treatment was needed</li>
          </ul>
          <Field label="Note" error={error}>
            <Textarea rows={3} value={note} disabled={busy || !!attempt.current} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </DialogBody>
        <DialogFooter className="grid grid-cols-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Back</Button>
          <Button type="button" disabled={busy} onClick={confirm}>{busy ? 'Completing' : 'Complete visit'}</Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
