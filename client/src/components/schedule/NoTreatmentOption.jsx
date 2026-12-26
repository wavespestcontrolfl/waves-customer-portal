// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Textarea } from '../ui';
import DictationButton from '../tech/DictationButton';
import useDictationPending from '../../hooks/dictationPending';
import { adminFetch } from '../../lib/adminFetch';
import { attachedVisitInvoice } from './visitInvoice';

// "No treatment needed" on the visit details sheet (owner 2026-12-20): the
// tech arrived, the problem was gone and the customer did not want a
// treatment. The tech may write (or dictate) a text to the customer; there is
// no default wording, and an empty box texts nobody (owner 2026-12-26).
// Confirm then runs up to three existing requests in order:
//
//   1. with the review box ticked, the composer's review link for this
//      customer (POST /admin/communications/customer-link), which opens the
//      Google profile of the office that serves their address;
//   2. the closeout (POST /admin/dispatch/:id/complete): inspection_only, no
//      products, no invoice, no automatic completion text and no automatic
//      review ask. `noTreatmentNeeded` tells the server no findings form comes
//      with it. The tech's words are saved as the visit note;
//   3. only when the tech wrote one: the text, with the review line under it
//      (POST /admin/communications/sms, the staff composer's send).
//
// The review link goes under the tech's words, so its box needs words first.
//
// The closeout mints no invoice, so the choice is not offered on a visit that
// already carries an invoice or a prepayment.
//
// The first confirm fixes the attempt (its Idempotency-Key, its words and its
// review link) for the life of the sheet, so the box locks once sent. A retry
// repeats only what has not happened yet: a closed visit is never closed
// again, and a refused text is sent again with the same words. A text whose
// send got no definite answer is never sent again from here.

// Texts over 1,600 characters are refused (sms-guard). The cap leaves room for the review line, so a
// text this box accepts is never refused for length after the visit has closed.
const MAX_TEXT_CHARS = 1400;

function carriesMoney(service) {
  return !!attachedVisitInvoice(service) || Number(service.prepaidAmount) > 0;
}

// An open visit closed one service at a time by this route: not a project-backed completion (its own
// closeout) and not a grouped visit (closed as a group). The step offers a text, so it needs a number to text.
function offeredFor(service, visit) {
  return visit.canCompleteService && !!service.customerPhone && !visit.projectBackedCompletion && !visit.isStoredVisitGroup && !carriesMoney(service);
}

function newAttemptKey(serviceId) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `no-treatment-${serviceId}-${random}`;
}

async function post(path, body, headers) {
  const r = await adminFetch(path, { method: 'POST', headers, body });
  const json = await r.json().catch(() => ({}));
  if (r.ok) return json;
  const refusal = new Error(json?.error || json?.reason || `HTTP ${r.status}`);
  // The server answered and nothing left: a refusal before the send, or the provider's definite no.
  refusal.nothingSent = json?.deliveryOutcome ? json.deliveryOutcome === 'not_sent' : r.status < 500;
  throw refusal;
}

async function reviewLinkFor(service) {
  const link = await post('/admin/communications/customer-link', {
    kind: 'review_request', channel: 'sms', phone: service.customerPhone, customerId: service.customerId, serviceId: service.id,
  });
  if (!link.url) throw new Error('No review link came back. Untick the review link to send the text without it.');
  return { requestId: link.requestId, line: String(link.line || '').trim() || link.url };
}

function closeVisit(service, attempt) {
  return post(`/admin/dispatch/${service.id}/complete`, {
    visitOutcome: 'inspection_only',
    noTreatmentNeeded: true,
    technicianNotes: attempt.text,
    products: [],
    areasServiced: [],
    sendCompletionSms: false,
    requestReview: false,
  }, { 'Idempotency-Key': attempt.key });
}

function textCustomer(service, attempt) {
  const link = attempt.link;
  return post('/admin/communications/sms', {
    to: service.customerPhone,
    customerId: service.customerId,
    body: link ? `${attempt.text}\n\n${link.line}` : attempt.text,
    ...(link?.requestId ? { reviewRequestId: link.requestId } : {}),
  });
}

// Runs what is left of the attempt and records each step as it lands.
async function runAttempt(service, attempt) {
  if (attempt.wantsReviewLink && !attempt.link) attempt.link = await reviewLinkFor(service);
  if (!attempt.closed) {
    await closeVisit(service, attempt);
    attempt.closed = true;
  }
  if (!attempt.text) return;
  try {
    await textCustomer(service, attempt);
  } catch (err) {
    if (err.nothingSent) throw new Error(`The visit is complete, but the text was not sent: ${err.message}`);
    // No answer, or the provider may hold the text: a second send could reach the customer twice.
    attempt.textUncertain = true;
    throw new Error('The visit is complete. The text may have gone out, so it was not sent again. Check the customer\'s messages before texting them.');
  }
}

/**
 * @param {object} props
 * @param {object} props.service        the visit (`id`, `customerId`, `customerPhone` are read)
 * @param {object} props.visit          the sheet's facts about it: `canCompleteService`, `projectBackedCompletion`,
 *                                      `isStoredVisitGroup`, `actionBusy`, `savingNote`, and `adminActions` (an admin
 *                                      login; the review link route is admin-only)
 * @param {Function} props.beforeOpen   runs the open step once the sheet's unsaved appointment note is saved
 * @param {Function} props.onActiveChange told whether the confirm step is open, so the sheet stays mounted under it
 * @param {Function} [props.onCompleted] called with `service` once the visit is closed and any text is sent
 */
export default function NoTreatmentOption({ service, visit, beforeOpen, onActiveChange, onCompleted }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [addReviewLink, setAddReviewLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef(null);
  const locked = busy || !!attempt.current;
  const wantsReviewLink = addReviewLink && !!text.trim();
  // Words still being transcribed have not reached the box: completing now would send the text without them.
  const dictationPending = useDictationPending();
  // Reported only once the step has been opened, so the sheet's other flows keep their own say until then.
  const opened = useRef(false);
  useEffect(() => {
    if (!open && !opened.current) return undefined;
    opened.current = true;
    onActiveChange(open);
    return () => onActiveChange(false);
  }, [open, onActiveChange]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    attempt.current ||= { key: newAttemptKey(service.id), text: text.trim(), wantsReviewLink };
    try {
      await runAttempt(service, attempt.current);
      setOpen(false);
      onCompleted?.(service);
    } catch (err) {
      // Nothing has happened yet (the review link was refused): the tech may change the words or untick the link.
      if (attempt.current.wantsReviewLink && !attempt.current.link) attempt.current = null;
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Leaving after the visit closed (the text was refused) still tells the sheet the visit is done.
  const leave = () => {
    if (busy) return;
    setOpen(false);
    if (attempt.current?.closed) onCompleted?.(service);
  };

  if (!offeredFor(service, visit)) return null;
  return (
    <>
      <Button
        type="button"
        density="comfortable"
        onClick={() => beforeOpen(() => setOpen(true))}
        disabled={!!visit.actionBusy || visit.savingNote}
        className="w-full"
        style={{ padding: '14px 20px', fontSize: 16 }}
      >
        No treatment needed
      </Button>
      <Dialog open={open} size="sm" layer={1400} onClose={leave}>
        <DialogHeader><DialogTitle>No treatment needed</DialogTitle></DialogHeader>
        <DialogBody>
          <div className="relative">
            <Field label="Text to customer (optional)">
              <Textarea data-own-mic="true" rows={4} value={text} disabled={locked} maxLength={MAX_TEXT_CHARS} onChange={(e) => setText(e.target.value)} style={{ paddingRight: 56 }} />
            </Field>
            <span className="absolute bottom-3 right-3">
              <DictationButton
                onAppend={(words) => setText((prev) => `${prev}${prev ? ' ' : ''}${words}`.slice(0, MAX_TEXT_CHARS))}
                size={36}
                title="Talk your text"
                disabled={locked}
                dictationContext={{ customerId: service.customerId, serviceId: service.id }}
              />
            </span>
          </div>
          {error && <div role="alert" className="mt-2 text-ui-caption text-alert-fg">{error}</div>}
          {visit.adminActions && (
            <div className="mt-4"><Checkbox id="no-treatment-review" checked={wantsReviewLink} disabled={locked || !text.trim()} onChange={(e) => setAddReviewLink(e.target.checked)} label="Add review link" /></div>
          )}
        </DialogBody>
        <DialogFooter className="grid grid-cols-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={leave}>Back</Button>
          <Button type="button" disabled={busy || dictationPending || !!attempt.current?.textUncertain} onClick={confirm}>{busy ? 'Completing' : 'Complete visit'}</Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
